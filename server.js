const express = require('express');
const path = require('path');
const crypto = require('crypto');
const R = require('./public/rules');
const { createStore } = require('./src/store');

const ENVS = [{ key: 'development', name: 'Development', color: '#38bdf8' }, { key: 'staging', name: 'Staging', color: '#f59e0b' }, { key: 'production', name: 'Production', color: '#ef4444' }];
const rnd = (n = 12) => crypto.randomBytes(n).toString('base64url');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const clone = o => JSON.parse(JSON.stringify(o));
class HttpError extends Error { constructor(s, m, extra) { super(m); this.status = s; this.extra = extra; } }
const bad = (m, extra) => { throw new HttpError(400, m, extra); };
const HOUR = 3600e3;

function initData() {
  return { adminKey: 'ff_admin_' + rnd(18), environments: ENVS.map(e => ({ ...e, sdkKey: `sdk-${e.key.slice(0, 3)}-${rnd(16)}`, clientKey: `cli-${e.key.slice(0, 3)}-${rnd(9)}` })), flags: {}, segments: {}, audit: [], insights: {}, version: 0 };
}

function createApp({ dataFile, adminKey, now = () => Date.now(), seed = true } = {}) {
  const store = createStore(dataFile, initData), db = store.data;
  if (adminKey) db.adminKey = adminKey;
  const app = express(), streams = new Set();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '200kb' }));
  app.use(express.static(path.join(__dirname, 'public')));
  app.use((req, res, next) => { if (req.path.startsWith('/sdk/')) { res.set('Access-Control-Allow-Origin', '*').set('Access-Control-Allow-Headers', 'Authorization, Content-Type'); if (req.method === 'OPTIONS') return res.status(204).end(); } next(); });

  const envOf = key => db.environments.find(e => e.key === key);
  const bump = (envKeys, kind, key) => {
    db.version++; store.save();
    for (const s of streams) if (envKeys.includes(s.env)) s.res.write(`event: change\ndata: ${JSON.stringify({ version: db.version, kind, key })}\n\n`);
  };
  const audit = (actor, action, target, before, after, env) => {
    db.audit.unshift({ id: rnd(6), at: new Date(now()).toISOString(), actor, action, target, env: env || null, before: before ?? null, after: after ?? null });
    if (db.audit.length > 1000) db.audit.length = 1000;
  };

  // ---------- auth ----------
  const admin = (req, res, next) => {
    const k = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!safeEq(k, db.adminKey)) return next(new HttpError(401, 'admin key required'));
    req.actor = String(req.get('x-actor') || 'admin').slice(0, 40); next();
  };
  // server SDK key → full ruleset; client key → evaluated values only
  const sdk = kind => (req, res, next) => {
    const k = (req.get('authorization') || '').replace(/^Bearer\s+/i, '') || req.query.key || '';
    const env = db.environments.find(e => safeEq(k, e.sdkKey) || (kind === 'client' && safeEq(k, e.clientKey)));
    if (!env) return next(new HttpError(401, 'invalid SDK key'));
    req.env = env; next();
  };

  // ---------- flags ----------
  function defaultEnv(type) { return { on: false, offVariation: type === 'boolean' ? 1 : 0, targets: {}, rules: [], fallthrough: { variation: 0 } }; }
  function normalizeFlag(body, existing) {
    const type = existing ? existing.type : body.type;
    let variations = body.variations ?? existing?.variations;
    if (type === 'boolean' && !variations) variations = [{ value: true, name: 'On' }, { value: false, name: 'Off' }];
    if (!Array.isArray(variations)) bad('variations are required');
    variations = variations.map((v, i) => ({ value: v.value, name: String(v.name ?? '').slice(0, 40) || `Variation ${i + 1}`, description: String(v.description ?? '').slice(0, 200) }));
    const flag = {
      key: existing ? existing.key : String(body.key || '').trim(),
      name: String(body.name ?? existing?.name ?? '').trim().slice(0, 80) || String(body.key || ''),
      description: String(body.description ?? existing?.description ?? '').slice(0, 500),
      type, variations,
      tags: (body.tags ?? existing?.tags ?? []).map(t => String(t).toLowerCase().trim().slice(0, 24)).filter(Boolean).slice(0, 10),
      temporary: body.temporary ?? existing?.temporary ?? true,
      archived: existing?.archived || false,
      salt: existing?.salt || rnd(6),
      environments: existing ? clone(existing.environments) : Object.fromEntries(db.environments.map(e => [e.key, defaultEnv(type)])),
      createdAt: existing?.createdAt || new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString(),
    };
    const errs = R.validateFlag(flag, db.segments);
    if (errs.length) bad(errs[0], { errors: errs });
    return flag;
  }
  const getFlag = key => { const f = db.flags[key]; if (!f) throw new HttpError(404, 'flag not found'); return f; };

  app.get('/api/health', (req, res) => res.json({ status: 'ok', service: 'flagforge-toggles', flags: Object.keys(db.flags).length, version: db.version }));
  app.get('/api/meta', (req, res) => res.json({ operators: R.OPS }));
  app.get('/api/environments', admin, (req, res) => res.json(db.environments));
  app.post('/api/environments/:env/rotate', admin, (req, res) => {
    const e = envOf(req.params.env); if (!e) throw new HttpError(404, 'environment not found');
    e.sdkKey = `sdk-${e.key.slice(0, 3)}-${rnd(16)}`; audit(req.actor, 'sdk-key.rotate', e.key, null, null, e.key);
    for (const s of [...streams]) if (s.env === e.key && s.kind === 'server') s.res.end();
    store.save(); res.json(e);
  });

  app.get('/api/flags', admin, (req, res) => {
    const q = String(req.query.q || '').toLowerCase(), tag = req.query.tag, arch = req.query.archived === 'true';
    const list = Object.values(db.flags).filter(f => f.archived === arch && (!q || (f.key + ' ' + f.name + ' ' + f.description).toLowerCase().includes(q)) && (!tag || f.tags.includes(tag)));
    res.json(list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(f => ({ ...f, stats: flagStats(f.key) })));
  });
  app.post('/api/flags', admin, (req, res) => {
    const b = req.body || {}; if (!b.key) bad('key is required');
    if (db.flags[b.key]) throw new HttpError(409, 'a flag with this key already exists');
    if (Object.keys(db.flags).length >= 2000) bad('flag limit reached');
    const f = normalizeFlag(b); db.flags[f.key] = f;
    audit(req.actor, 'flag.create', f.key, null, { name: f.name, type: f.type }); bump(db.environments.map(e => e.key), 'flag', f.key);
    res.status(201).json(f);
  });
  app.get('/api/flags/:key', admin, (req, res) => res.json({ ...getFlag(req.params.key), stats: flagStats(req.params.key) }));
  app.patch('/api/flags/:key', admin, (req, res) => {
    const old = getFlag(req.params.key), f = normalizeFlag(req.body || {}, old);
    db.flags[f.key] = f; audit(req.actor, 'flag.update', f.key, pick(old), pick(f)); bump(db.environments.map(e => e.key), 'flag', f.key);
    res.json(f);
  });
  const pick = f => ({ name: f.name, description: f.description, tags: f.tags, variations: f.variations, temporary: f.temporary });

  // Replace one environment's targeting. Validated as a whole before it is saved.
  app.put('/api/flags/:key/environments/:env', admin, (req, res) => {
    const f = getFlag(req.params.key), e = envOf(req.params.env); if (!e) throw new HttpError(404, 'environment not found');
    const b = req.body || {}, before = f.environments[e.key];
    const next = {
      on: !!(b.on ?? before.on), offVariation: b.offVariation ?? before.offVariation,
      targets: Object.fromEntries(Object.entries(b.targets ?? before.targets).map(([vi, keys]) => [vi, [...new Set((keys || []).map(String).map(s => s.trim()).filter(Boolean))].slice(0, 1000)]).filter(([, k]) => k.length)),
      rules: (b.rules ?? before.rules).slice(0, 50).map(r => ({ id: r.id || rnd(5), name: String(r.name || '').slice(0, 60), clauses: (r.clauses || []).slice(0, 20).map(c => ({ attr: String(c.attr || '').slice(0, 60), op: c.op, values: (c.values || []).slice(0, 500).map(v => typeof v === 'number' ? v : String(v)), negate: !!c.negate })), serve: r.serve })),
      fallthrough: b.fallthrough ?? before.fallthrough,
    };
    const errs = R.validateFlag({ ...f, environments: { [e.key]: next } }, db.segments);
    if (errs.length) bad(errs[0], { errors: errs });
    f.environments[e.key] = next; f.updatedAt = new Date(now()).toISOString();
    audit(req.actor, before.on !== next.on && JSON.stringify({ ...before, on: 0 }) === JSON.stringify({ ...next, on: 0 }) ? (next.on ? 'flag.on' : 'flag.off') : 'targeting.update', f.key, before, next, e.key);
    bump([e.key], 'flag', f.key); res.json(f);
  });
  app.post('/api/flags/:key/environments/:env/toggle', admin, (req, res) => {
    const f = getFlag(req.params.key), e = envOf(req.params.env); if (!e) throw new HttpError(404, 'environment not found');
    const env = f.environments[e.key], before = clone(env); env.on = typeof req.body?.on === 'boolean' ? req.body.on : !env.on; f.updatedAt = new Date(now()).toISOString();
    audit(req.actor, env.on ? 'flag.on' : 'flag.off', f.key, before, clone(env), e.key); bump([e.key], 'flag', f.key);
    res.json({ key: f.key, env: e.key, on: env.on });
  });
  app.post('/api/flags/:key/archive', admin, (req, res) => {
    const f = getFlag(req.params.key); f.archived = req.body?.archived !== false; f.updatedAt = new Date(now()).toISOString();
    audit(req.actor, f.archived ? 'flag.archive' : 'flag.restore', f.key); bump(db.environments.map(e => e.key), 'flag', f.key); res.json(f);
  });
  app.delete('/api/flags/:key', admin, (req, res) => {
    const f = getFlag(req.params.key); if (!f.archived) throw new HttpError(409, 'archive the flag before deleting it');
    delete db.flags[f.key]; audit(req.actor, 'flag.delete', f.key, pick(f), null); bump(db.environments.map(e => e.key), 'flag', f.key); res.status(204).end();
  });
  // Copy targeting from one environment to another (e.g. promote staging → production, left OFF for safety).
  app.post('/api/flags/:key/copy', admin, (req, res) => {
    const f = getFlag(req.params.key), from = envOf(req.body?.from), to = envOf(req.body?.to);
    if (!from || !to || from === to) bad('pick two different environments');
    const before = f.environments[to.key]; f.environments[to.key] = { ...clone(f.environments[from.key]), on: before.on };
    audit(req.actor, 'targeting.copy', f.key, before, f.environments[to.key], to.key); bump([to.key], 'flag', f.key); res.json(f);
  });

  // ---------- segments ----------
  app.get('/api/segments', admin, (req, res) => res.json(Object.values(db.segments).map(s => ({ ...s, usedBy: Object.values(db.flags).filter(f => JSON.stringify(f.environments).includes(`"${s.key}"`)).map(f => f.key) }))));
  app.put('/api/segments/:key', admin, (req, res) => {
    const key = req.params.key; if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(key)) bad('segment key must be 2–64 chars: lowercase letters, digits, . _ -');
    const b = req.body || {}, before = db.segments[key];
    const seg = { key, name: String(b.name || key).slice(0, 80), description: String(b.description || '').slice(0, 300), included: [...new Set((b.included || []).map(String))].slice(0, 5000), excluded: [...new Set((b.excluded || []).map(String))].slice(0, 5000), rules: (b.rules || []).slice(0, 20).map(r => ({ id: r.id || rnd(5), clauses: (r.clauses || []).map(c => ({ attr: String(c.attr || ''), op: c.op, values: c.values || [], negate: !!c.negate })) })), updatedAt: new Date(now()).toISOString() };
    for (const r of seg.rules) for (const c of r.clauses) { if (!R.OPS[c.op]) bad('unknown operator in segment rule'); if (R.OPS[c.op].segment && c.values.includes(key)) bad('a segment cannot include itself'); }
    db.segments[key] = seg; audit(req.actor, before ? 'segment.update' : 'segment.create', key, before || null, seg);
    bump(db.environments.map(e => e.key), 'segment', key); res.status(before ? 200 : 201).json(seg);
  });
  app.delete('/api/segments/:key', admin, (req, res) => {
    const s = db.segments[req.params.key]; if (!s) throw new HttpError(404, 'segment not found');
    const used = Object.values(db.flags).filter(f => JSON.stringify(f.environments).includes(`"${s.key}"`)).map(f => f.key);
    if (used.length) throw new HttpError(409, `segment is used by: ${used.join(', ')}`);
    delete db.segments[s.key]; audit(req.actor, 'segment.delete', s.key, s, null); bump(db.environments.map(e => e.key), 'segment', s.key); res.status(204).end();
  });

  app.get('/api/audit', admin, (req, res) => {
    const { flag, env } = req.query, limit = Math.min(200, Number(req.query.limit) || 50);
    res.json(db.audit.filter(a => (!flag || a.target === flag) && (!env || a.env === env)).slice(0, limit));
  });
  // Dry-run evaluation for the dashboard simulator (also accepts an unsaved draft environment).
  app.post('/api/evaluate', admin, (req, res) => {
    const { flagKey, env, context, draft } = req.body || {};
    const f = getFlag(flagKey); if (!envOf(env)) bad('unknown environment');
    const flag = draft ? { ...f, environments: { ...f.environments, [env]: draft } } : f;
    res.json(R.evaluate(flag, env, context || {}, db.segments));
  });

  // ---------- insights (evaluation counters in hourly buckets, 48h kept) ----------
  function record(env, key, variation, n = 1) {
    const hour = Math.floor(now() / HOUR) * HOUR, k = `${env}|${key}`;
    const series = db.insights[k] ||= {}; const b = series[hour] ||= {};
    b[variation] = (b[variation] || 0) + n;
    for (const h of Object.keys(series)) if (+h < hour - 47 * HOUR) delete series[h];
  }
  function flagStats(key) {
    const out = {}; for (const e of db.environments) { const s = db.insights[`${e.key}|${key}`] || {}; let t = 0; for (const b of Object.values(s)) for (const n of Object.values(b)) t += n; out[e.key] = t; } return out;
  }
  app.get('/api/flags/:key/insights', admin, (req, res) => {
    const f = getFlag(req.params.key), env = envOf(req.query.env) ? req.query.env : 'production', series = db.insights[`${env}|${f.key}`] || {};
    const end = Math.floor(now() / HOUR) * HOUR, hours = [];
    for (let h = end - 23 * HOUR; h <= end; h += HOUR) hours.push({ hour: new Date(h).toISOString(), counts: f.variations.map((_, i) => series[h]?.[i] || 0) });
    res.json({ env, variations: f.variations.map(v => v.name), hours });
  });

  // ---------- SDK ----------
  const rulesetFor = env => ({ version: db.version, environment: env.key, flags: Object.fromEntries(Object.values(db.flags).filter(f => !f.archived).map(f => [f.key, { key: f.key, type: f.type, salt: f.salt, variations: f.variations, environments: { [env.key]: f.environments[env.key] } }])), segments: db.segments });
  app.get('/sdk/ruleset', sdk('server'), (req, res) => res.json(rulesetFor(req.env)));
  app.post('/sdk/evaluate', sdk('client'), (req, res) => {
    const ctx = req.body?.context; if (!ctx || typeof ctx !== 'object') bad('context object is required');
    const only = Array.isArray(req.body.flags) ? new Set(req.body.flags) : null, out = {};
    for (const f of Object.values(db.flags)) {
      if (f.archived || (only && !only.has(f.key))) continue;
      const r = R.evaluate(f, req.env.key, ctx, db.segments); out[f.key] = req.body.withReasons ? r : { value: r.value, variation: r.variation };
      record(req.env.key, f.key, r.variation);
    }
    store.save(); res.json({ version: db.version, flags: out });
  });
  // Server SDKs evaluate locally and report counts here.
  app.post('/sdk/events', sdk('server'), (req, res) => {
    const ev = Array.isArray(req.body?.counts) ? req.body.counts.slice(0, 5000) : bad('counts array required');
    let n = 0; for (const c of ev) if (db.flags[c.flag] && Number.isInteger(c.variation) && c.variation >= 0 && c.variation < db.flags[c.flag].variations.length) { record(req.env.key, c.flag, c.variation, Math.min(1e6, Math.max(1, c.count | 0))); n++; }
    store.save(); res.json({ accepted: n });
  });
  app.get('/sdk/stream', sdk('client'), (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }).flushHeaders();
    res.write(`event: hello\ndata: ${JSON.stringify({ version: db.version, environment: req.env.key })}\n\n`);
    const s = { res, env: req.env.key, kind: safeEq(req.get('authorization')?.replace(/^Bearer\s+/i, '') || req.query.key || '', req.env.sdkKey) ? 'server' : 'client' };
    streams.add(s); const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); streams.delete(s); });
  });
  app.get('/api/connections', admin, (req, res) => res.json(db.environments.map(e => ({ env: e.key, server: [...streams].filter(s => s.env === e.key && s.kind === 'server').length, client: [...streams].filter(s => s.env === e.key && s.kind === 'client').length }))));

  app.use(['/api', '/sdk'], (req, res) => res.status(404).json({ error: 'not found' }));
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    if (!err.status) console.error(err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'internal error', ...(err.extra || {}) });
  });

  if (seed && !Object.keys(db.flags).length) seedDemo();
  function seedDemo() {
    const mk = (b, envs = {}) => { const f = normalizeFlag(b); for (const [k, v] of Object.entries(envs)) Object.assign(f.environments[k], v); db.flags[f.key] = f; };
    db.segments['beta-testers'] = { key: 'beta-testers', name: 'Beta testers', description: 'Internal staff and opted-in customers', included: ['user-42', 'user-7'], excluded: [], rules: [{ id: 'r', clauses: [{ attr: 'email', op: 'endsWith', values: ['@flagforge.dev'], negate: false }] }], updatedAt: new Date(now()).toISOString() };
    const all = env => ({ on: true, ...env });
    mk({ key: 'new-checkout', name: 'New checkout flow', description: 'One-page checkout with saved cards', type: 'boolean', tags: ['checkout', 'web'] }, {
      development: all({}), staging: all({}),
      production: all({ rules: [{ id: 'beta', name: 'Beta testers first', clauses: [{ attr: '', op: 'inSegment', values: ['beta-testers'] }], serve: { variation: 0 } }], fallthrough: { rollout: [{ variation: 0, weight: 25000 }, { variation: 1, weight: 75000 }] } }),
    });
    mk({ key: 'banner-theme', name: 'Promo banner theme', description: 'Which seasonal banner the storefront shows', type: 'string', tags: ['marketing'], temporary: false, variations: [{ name: 'Classic', value: 'classic' }, { name: 'Winter', value: 'winter' }, { name: 'Neon', value: 'neon' }] }, {
      development: all({ fallthrough: { variation: 1 } }), staging: all({ fallthrough: { variation: 2 } }),
      production: all({ rules: [{ id: 'uz', name: 'Uzbekistan', clauses: [{ attr: 'country', op: 'in', values: ['UZ'] }], serve: { variation: 1 } }], fallthrough: { variation: 0 } }),
    });
    mk({ key: 'search-page-size', name: 'Search results per page', type: 'number', tags: ['search'], temporary: false, variations: [{ name: 'Small', value: 10 }, { name: 'Medium', value: 20 }, { name: 'Large', value: 50 }] }, {
      development: all({ fallthrough: { variation: 2 } }),
      production: all({ rules: [{ id: 'mob', name: 'Mobile app ≥ 3.2', clauses: [{ attr: 'platform', op: 'in', values: ['ios', 'android'] }, { attr: 'appVersion', op: 'semverGte', values: ['3.2.0'] }], serve: { variation: 0 } }], fallthrough: { variation: 1 } }),
    });
    mk({ key: 'kill-switch.recommendations', name: 'Recommendations kill switch', description: 'Turn OFF to disable the recommendation engine instantly', type: 'boolean', tags: ['ops'], temporary: false }, { development: all({}), staging: all({}), production: all({}) });
    audit('system', 'seed', 'demo', null, { flags: Object.keys(db.flags) }); store.save();
  }

  app.locals.db = db; app.locals.flush = () => store.flush(); app.locals.close = () => { for (const s of streams) s.res.end(); };
  return app;
}

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  const app = createApp({ dataFile: process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json'), adminKey: process.env.ADMIN_KEY });
  app.listen(PORT, () => {
    console.log(`FlagForge running at http://localhost:${PORT}`);
    if (!process.env.ADMIN_KEY) console.log(`Admin key (saved in the data file; set ADMIN_KEY to override): ${app.locals.db.adminKey}`);
  });
}
module.exports = { createApp };
