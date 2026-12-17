const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { createApp } = require('../server');
const FlagForge = require('../public/sdk');

async function boot(opts = {}) {
  const app = createApp({ adminKey: 'test-admin', ...opts });
  const srv = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, p, body, key = 'test-admin') => { const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, 'X-Actor': 'tester' }, body: body && JSON.stringify(body) }); return { status: r.status, body: r.status === 204 ? null : await r.json() }; };
  const env = k => app.locals.db.environments.find(e => e.key === k);
  return { app, base, call, env, close: () => { app.locals.close(); srv.closeAllConnections?.(); srv.close(); } };
}

test('admin API requires the admin key and seeds demo data', async () => {
  const t = await boot();
  try {
    assert.equal((await t.call('GET', '/api/flags', null, 'wrong')).status, 401);
    const r = await t.call('GET', '/api/flags');
    assert.equal(r.status, 200); assert.ok(r.body.find(f => f.key === 'new-checkout'));
    assert.equal((await t.call('GET', '/api/health', null, '')).body.status, 'ok');
  } finally { t.close(); }
});

test('flag lifecycle: create, validate, target, toggle, archive, delete, audit', async () => {
  const t = await boot({ seed: false });
  try {
    assert.equal((await t.call('POST', '/api/flags', { key: 'Bad Key', type: 'boolean' })).status, 400);
    const bad = await t.call('POST', '/api/flags', { key: 'price', type: 'number', variations: [{ value: 1 }, { value: 'x' }] });
    assert.equal(bad.status, 400); assert.match(bad.body.error, /number/);
    const c = await t.call('POST', '/api/flags', { key: 'dark-mode', name: 'Dark mode', type: 'boolean', tags: ['UI'] });
    assert.equal(c.status, 201); assert.equal(c.body.environments.production.on, false); assert.deepEqual(c.body.tags, ['ui']);
    assert.equal((await t.call('POST', '/api/flags', { key: 'dark-mode', type: 'boolean' })).status, 409);

    const badRules = await t.call('PUT', '/api/flags/dark-mode/environments/production', { fallthrough: { rollout: [{ variation: 0, weight: 1 }] } });
    assert.equal(badRules.status, 400); assert.match(badRules.body.error, /100%/);
    const put = await t.call('PUT', '/api/flags/dark-mode/environments/production', { on: true, targets: { 0: ['ann', 'ann', ' bob '] }, rules: [{ name: 'UZ', clauses: [{ attr: 'country', op: 'in', values: ['UZ'] }], serve: { variation: 0 } }], fallthrough: { variation: 1 } });
    assert.equal(put.status, 200); assert.deepEqual(put.body.environments.production.targets['0'], ['ann', 'bob']);
    assert.equal(put.body.environments.staging.on, false, 'other environments untouched');

    const tog = await t.call('POST', '/api/flags/dark-mode/environments/production/toggle', {});
    assert.equal(tog.body.on, false);
    const ev = await t.call('POST', '/api/evaluate', { flagKey: 'dark-mode', env: 'production', context: { key: 'x', country: 'UZ' } });
    assert.equal(ev.body.reason.kind, 'OFF');

    const cp = await t.call('POST', '/api/flags/dark-mode/copy', { from: 'production', to: 'staging' });
    assert.equal(cp.body.environments.staging.rules.length, 1); assert.equal(cp.body.environments.staging.on, false);

    assert.equal((await t.call('DELETE', '/api/flags/dark-mode')).status, 409, 'must archive first');
    await t.call('POST', '/api/flags/dark-mode/archive', { archived: true });
    assert.equal((await t.call('GET', '/api/flags')).body.length, 0);
    assert.equal((await t.call('DELETE', '/api/flags/dark-mode')).status, 204);

    const audit = (await t.call('GET', '/api/audit?flag=dark-mode')).body.map(a => a.action);
    assert.deepEqual(audit, ['flag.delete', 'flag.archive', 'targeting.copy', 'flag.off', 'targeting.update', 'flag.create']);
    assert.equal((await t.call('GET', '/api/audit')).body[0].actor, 'tester');
  } finally { t.close(); }
});

test('segments are validated and cannot be deleted while in use', async () => {
  const t = await boot();
  try {
    assert.equal((await t.call('PUT', '/api/segments/self', { rules: [{ clauses: [{ op: 'inSegment', values: ['self'] }] }] })).status, 400);
    const bad = await t.call('PUT', '/api/flags/new-checkout/environments/production', { rules: [{ clauses: [{ op: 'inSegment', values: ['ghost'] }], serve: { variation: 0 } }] });
    assert.equal(bad.status, 400);
    const del = await t.call('DELETE', '/api/segments/beta-testers');
    assert.equal(del.status, 409); assert.match(del.body.error, /new-checkout/);
    const seg = (await t.call('GET', '/api/segments')).body.find(s => s.key === 'beta-testers');
    assert.deepEqual(seg.usedBy, ['new-checkout']);
  } finally { t.close(); }
});

test('SDK keys: client key evaluates only, server key gets rules; insights are recorded', async () => {
  const t = await boot();
  try {
    const prod = t.env('production');
    assert.equal((await t.call('GET', '/sdk/ruleset', null, prod.clientKey)).status, 401, 'client key cannot read rules');
    const rs = await t.call('GET', '/sdk/ruleset', null, prod.sdkKey);
    assert.equal(rs.body.environment, 'production'); assert.ok(rs.body.flags['banner-theme'].environments.production);
    assert.equal(rs.body.flags['banner-theme'].environments.staging, undefined, 'only its own environment');
    const ev = await t.call('POST', '/sdk/evaluate', { context: { key: 'u1', country: 'UZ' }, withReasons: true }, prod.clientKey);
    assert.equal(ev.body.flags['banner-theme'].value, 'winter'); assert.equal(ev.body.flags['banner-theme'].reason.kind, 'RULE_MATCH');
    const ev2 = await t.call('POST', '/sdk/evaluate', { context: { key: 'u2', email: 'x@flagforge.dev' } }, prod.clientKey);
    assert.equal(ev2.body.flags['new-checkout'].value, true, 'beta segment rule');
    assert.equal((await t.call('POST', '/sdk/evaluate', {}, prod.clientKey)).status, 400);
    assert.equal((await t.call('POST', '/sdk/events', { counts: [{ flag: 'banner-theme', variation: 2, count: 5 }, { flag: 'ghost', variation: 0 }] }, prod.sdkKey)).body.accepted, 1);
    const ins = await t.call('GET', '/api/flags/banner-theme/insights?env=production');
    const tot = ins.body.variations.map((_, i) => ins.body.hours.reduce((a, h) => a + h.counts[i], 0));
    assert.deepEqual(tot, [1, 1, 5], 'u2 has no country → classic, u1 → winter, 5 reported neon');
    const old = prod.sdkKey; await t.call('POST', '/api/environments/production/rotate');
    assert.equal((await t.call('GET', '/sdk/ruleset', null, old)).status, 401);
  } finally { t.close(); }
});

test('Node SDK evaluates locally and receives live updates over SSE', async () => {
  const t = await boot();
  try {
    const ff = await FlagForge.init({ baseUrl: t.base, key: t.env('production').sdkKey, flushInterval: 60000 });
    assert.equal(ff.mode, 'server');
    assert.equal(ff.variation('banner-theme', 'x', { key: 'a', country: 'UZ' }), 'winter');
    assert.equal(ff.variation('missing', 'fallback', { key: 'a' }), 'fallback');
    assert.equal(ff.variation('search-page-size', 0, { key: 'a', platform: 'ios', appVersion: '3.2.0' }), 10);
    await new Promise(r => setTimeout(r, 150));
    const changed = new Promise(r => ff.on('change', r));
    await t.call('POST', '/api/flags/kill-switch.recommendations/environments/production/toggle', { on: false });
    assert.deepEqual(await changed, ['kill-switch.recommendations']);
    assert.equal(ff.variation('kill-switch.recommendations', true, { key: 'a' }), false);
    await ff.close();
    const ins = await t.call('GET', '/api/flags/banner-theme/insights?env=production');
    assert.equal(ins.body.hours.at(-1).counts[1], 1, 'flushed evaluation counts');

    const cli = await FlagForge.init({ baseUrl: t.base, key: t.env('staging').clientKey, context: { key: 'z' }, stream: false });
    assert.equal(cli.mode, 'client'); assert.equal(cli.variation('banner-theme'), 'neon');
    await cli.identify({ key: 'z2' }); assert.equal(cli.variationDetail('banner-theme').reason.kind, 'FALLTHROUGH');
  } finally { t.close(); }
});

test('data persists to disk', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-')), 'db.json');
  const a = createApp({ dataFile: file, adminKey: 'k' }); a.locals.flush();
  const b = createApp({ dataFile: file });
  assert.equal(b.locals.db.adminKey, 'k'); assert.ok(b.locals.db.flags['new-checkout']);
  assert.equal(b.locals.db.environments[0].sdkKey, a.locals.db.environments[0].sdkKey);
});
