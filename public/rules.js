/* FlagForge evaluation engine (UMD — used by the server, the dashboard simulator and the SDK).
 * evaluate(flag, envKey, context, segments) → { value, variation, reason }
 * Order: flag off → individual targets → rules (first match) → fallthrough (fixed or % rollout). */
(function (root, f) { if (typeof module === 'object' && module.exports) module.exports = f(); else root.Rules = f(); })(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const OPS = {
    in: { label: 'is one of', multi: true }, notIn: { label: 'is not one of', multi: true },
    contains: { label: 'contains' }, startsWith: { label: 'starts with' }, endsWith: { label: 'ends with' }, matches: { label: 'matches regex' },
    lt: { label: '<', num: true }, lte: { label: '≤', num: true }, gt: { label: '>', num: true }, gte: { label: '≥', num: true },
    semverLt: { label: 'semver <' }, semverGte: { label: 'semver ≥' },
    before: { label: 'date before' }, after: { label: 'date after' },
    exists: { label: 'is set', noValue: true }, inSegment: { label: 'in segment', segment: true }, notInSegment: { label: 'not in segment', segment: true },
  };

  // MurmurHash3 (x86, 32-bit) — fast, well distributed, identical in every runtime.
  function murmur3(str, seed = 0) {
    let h = seed >>> 0, i = 0; const bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(str) : Buffer.from(str, 'utf8');
    const c1 = 0xcc9e2d51, c2 = 0x1b873593, n = bytes.length & ~3;
    for (; i < n; i += 4) {
      let k = bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
      k = Math.imul(k, c1); k = (k << 15) | (k >>> 17); k = Math.imul(k, c2);
      h ^= k; h = (h << 13) | (h >>> 19); h = (Math.imul(h, 5) + 0xe6546b64) | 0;
    }
    let k = 0; const r = bytes.length & 3;
    if (r === 3) k ^= bytes[i + 2] << 16; if (r >= 2) k ^= bytes[i + 1] << 8;
    if (r >= 1) { k ^= bytes[i]; k = Math.imul(k, c1); k = (k << 15) | (k >>> 17); k = Math.imul(k, c2); h ^= k; }
    h ^= bytes.length; h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
    return h >>> 0;
  }
  // Stable bucket in [0, 100000): the same user always lands in the same bucket for a flag.
  const bucket = (flagKey, salt, bucketBy) => murmur3(`${flagKey}.${salt}.${bucketBy}`) % 100000;

  function getAttr(ctx, path) {
    if (!ctx) return undefined;
    let v = ctx; for (const p of String(path).split('.')) { if (v == null) return undefined; v = v[p]; } return v;
  }
  function semverCmp(a, b) {
    const pa = String(a).replace(/^v/, '').split(/[.-]/), pb = String(b).replace(/^v/, '').split(/[.-]/);
    for (let i = 0; i < 3; i++) { const x = parseInt(pa[i] || '0', 10), y = parseInt(pb[i] || '0', 10); if (isNaN(x) || isNaN(y)) return NaN; if (x !== y) return x < y ? -1 : 1; }
    return 0;
  }
  const regexCache = new Map();
  function safeRegex(src) {
    if (!regexCache.has(src)) { if (regexCache.size > 500) regexCache.clear(); try { regexCache.set(src, src.length <= 200 ? new RegExp(src) : null); } catch { regexCache.set(src, null); } }
    return regexCache.get(src);
  }

  function clauseMatches(cl, ctx, segments, depth = 0) {
    let res;
    if (cl.op === 'inSegment' || cl.op === 'notInSegment') {
      const hit = (cl.values || []).some(sk => segments?.[sk] && segmentMatches(segments[sk], ctx, segments, depth + 1));
      res = cl.op === 'inSegment' ? hit : !hit;
    } else {
      const raw = getAttr(ctx, cl.attr), vals = cl.values || [];
      const list = Array.isArray(raw) ? raw : [raw];
      const test = v => {
        if (v === undefined || v === null) return false;
        const s = String(v);
        switch (cl.op) {
          case 'in': return vals.some(x => String(x) === s);
          case 'notIn': return !vals.some(x => String(x) === s);
          case 'contains': return vals.some(x => s.includes(String(x)));
          case 'startsWith': return vals.some(x => s.startsWith(String(x)));
          case 'endsWith': return vals.some(x => s.endsWith(String(x)));
          case 'matches': return vals.some(x => safeRegex(String(x))?.test(s));
          case 'lt': case 'lte': case 'gt': case 'gte': {
            const n = Number(v); if (!Number.isFinite(n)) return false;
            return vals.some(x => { const m = Number(x); return Number.isFinite(m) && (cl.op === 'lt' ? n < m : cl.op === 'lte' ? n <= m : cl.op === 'gt' ? n > m : n >= m); });
          }
          case 'semverLt': return vals.some(x => semverCmp(s, x) === -1);
          case 'semverGte': return vals.some(x => { const c = semverCmp(s, x); return c === 0 || c === 1; });
          case 'before': case 'after': { const t = Date.parse(s); if (isNaN(t)) return false; return vals.some(x => { const u = Date.parse(x); return !isNaN(u) && (cl.op === 'before' ? t < u : t > u); }); }
          case 'exists': return true;
          default: return false;
        }
      };
      // notIn must hold for every value of an array attribute; others need any value to match
      res = cl.op === 'notIn' ? (raw !== undefined && raw !== null && list.every(test)) : list.some(test);
    }
    return cl.negate ? !res : res;
  }
  function segmentMatches(seg, ctx, segments, depth = 0) {
    if (depth > 5) return false; // guard against segments referencing each other in a loop
    const key = ctx?.key != null ? String(ctx.key) : null;
    if (key && seg.excluded?.includes(key)) return false;
    if (key && seg.included?.includes(key)) return true;
    return (seg.rules || []).some(r => r.clauses?.length && r.clauses.every(c => clauseMatches(c, ctx, segments, depth)));
  }

  function pickRollout(rollout, flagKey, salt, ctx, bucketBy = 'key') {
    const by = getAttr(ctx, bucketBy);
    if (by === undefined || by === null) return { index: rollout[0]?.variation ?? 0, bucket: null };
    const b = bucket(flagKey, salt, String(by));
    let acc = 0;
    for (const r of rollout) { acc += r.weight; if (b < acc) return { index: r.variation, bucket: b }; }
    return { index: rollout[rollout.length - 1].variation, bucket: b };
  }
  function serve(flag, serveSpec, ctx, why) {
    if (serveSpec.rollout) {
      const p = pickRollout(serveSpec.rollout, flag.key, flag.salt || flag.key, ctx, serveSpec.bucketBy || 'key');
      return { variation: p.index, reason: { ...why, inRollout: true, bucket: p.bucket } };
    }
    return { variation: serveSpec.variation ?? 0, reason: why };
  }

  function evaluate(flag, envKey, ctx, segments) {
    const env = flag?.environments?.[envKey];
    if (!flag || !env) return { value: null, variation: null, reason: { kind: 'ERROR', error: 'FLAG_NOT_FOUND' } };
    const out = (variation, reason) => ({ value: flag.variations[variation]?.value ?? null, variation, reason });
    if (flag.archived) return out(env.offVariation ?? 0, { kind: 'OFF', archived: true });
    if (!env.on) return out(env.offVariation ?? 0, { kind: 'OFF' });
    const key = ctx?.key != null ? String(ctx.key) : null;
    if (key) for (const [vi, keys] of Object.entries(env.targets || {})) if (keys.includes(key)) return out(Number(vi), { kind: 'TARGET_MATCH' });
    for (let i = 0; i < (env.rules || []).length; i++) {
      const r = env.rules[i];
      if (r.clauses?.length && r.clauses.every(c => clauseMatches(c, ctx, segments))) { const s = serve(flag, r.serve, ctx, { kind: 'RULE_MATCH', ruleIndex: i, ruleId: r.id, ruleName: r.name }); return out(s.variation, s.reason); }
    }
    const s = serve(flag, env.fallthrough || { variation: 0 }, ctx, { kind: 'FALLTHROUGH' });
    return out(s.variation, s.reason);
  }

  // Validation shared by server and editor; returns a list of human-readable problems.
  function validateFlag(flag, segments = {}) {
    const errs = [];
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(flag.key || '')) errs.push('key must be 2–64 chars: lowercase letters, digits, . _ -');
    if (!['boolean', 'string', 'number', 'json'].includes(flag.type)) errs.push('type must be boolean, string, number or json');
    const vs = flag.variations || [];
    if (vs.length < 2 || vs.length > 20) errs.push('a flag needs 2–20 variations');
    if (flag.type === 'boolean' && (vs.length !== 2 || vs[0].value !== true || vs[1].value !== false)) errs.push('boolean flags have exactly two variations: true, false');
    vs.forEach((v, i) => {
      if (flag.type === 'number' && typeof v.value !== 'number') errs.push(`variation ${i + 1} must be a number`);
      if (flag.type === 'string' && typeof v.value !== 'string') errs.push(`variation ${i + 1} must be a string`);
    });
    const vOk = i => Number.isInteger(i) && i >= 0 && i < vs.length;
    const checkServe = (s, where) => {
      if (!s) return errs.push(`${where}: missing serve`);
      if (s.rollout) {
        if (!Array.isArray(s.rollout) || !s.rollout.length) return errs.push(`${where}: rollout is empty`);
        const sum = s.rollout.reduce((a, r) => a + r.weight, 0);
        if (sum !== 100000) errs.push(`${where}: rollout weights must add up to 100% (now ${sum / 1000}%)`);
        if (s.rollout.some(r => !vOk(r.variation) || !Number.isInteger(r.weight) || r.weight < 0)) errs.push(`${where}: invalid rollout entry`);
      } else if (!vOk(s.variation)) errs.push(`${where}: unknown variation`);
    };
    for (const [ek, env] of Object.entries(flag.environments || {})) {
      if (!vOk(env.offVariation ?? 0)) errs.push(`${ek}: off variation is invalid`);
      checkServe(env.fallthrough, `${ek} default rule`);
      (env.rules || []).forEach((r, i) => {
        if (!r.clauses?.length) errs.push(`${ek} rule ${i + 1}: add at least one condition`);
        (r.clauses || []).forEach((c, j) => {
          const op = OPS[c.op]; if (!op) return errs.push(`${ek} rule ${i + 1}: unknown operator`);
          if (!op.segment && !c.attr) errs.push(`${ek} rule ${i + 1} condition ${j + 1}: attribute is required`);
          if (!op.noValue && !(c.values || []).length) errs.push(`${ek} rule ${i + 1} condition ${j + 1}: add a value`);
          if (op.segment) (c.values || []).forEach(s => { if (!segments[s]) errs.push(`${ek} rule ${i + 1}: unknown segment "${s}"`); });
          if (c.op === 'matches') (c.values || []).forEach(s => { if (!safeRegex(String(s))) errs.push(`${ek} rule ${i + 1}: invalid regex`); });
        });
        checkServe(r.serve, `${ek} rule ${i + 1}`);
      });
      for (const vi of Object.keys(env.targets || {})) if (!vOk(Number(vi))) errs.push(`${ek}: targets reference an unknown variation`);
    }
    return errs;
  }

  return { OPS, murmur3, bucket, evaluate, clauseMatches, segmentMatches, validateFlag, semverCmp, getAttr };
});
