const test = require('node:test'), assert = require('node:assert/strict');
const R = require('../public/rules');

const flag = (env = {}) => ({ key: 'flag-f', salt: 'salt', type: 'string', variations: [{ value: 'a' }, { value: 'b' }, { value: 'c' }], environments: { prod: { on: true, offVariation: 2, targets: {}, rules: [], fallthrough: { variation: 0 }, ...env } } });

test('murmur3 matches the reference implementation', () => {
  assert.equal(R.murmur3(''), 0);
  assert.equal(R.murmur3('hello'), 613153351);
  assert.equal(R.murmur3('The quick brown fox jumps over the lazy dog'), 776992547);
});

test('evaluation order: off → targets → rules → fallthrough', () => {
  const f = flag({ targets: { 1: ['vip'] }, rules: [{ id: 'r', clauses: [{ attr: 'country', op: 'in', values: ['UZ'] }], serve: { variation: 2 } }] });
  assert.deepEqual(R.evaluate(f, 'prod', { key: 'vip', country: 'UZ' }).reason, { kind: 'TARGET_MATCH' });
  assert.equal(R.evaluate(f, 'prod', { key: 'x', country: 'UZ' }).value, 'c');
  assert.equal(R.evaluate(f, 'prod', { key: 'x', country: 'US' }).reason.kind, 'FALLTHROUGH');
  f.environments.prod.on = false;
  assert.deepEqual(R.evaluate(f, 'prod', { key: 'vip' }), { value: 'c', variation: 2, reason: { kind: 'OFF' } });
  assert.equal(R.evaluate(f, 'nope', {}).reason.error, 'FLAG_NOT_FOUND');
});

test('operators', () => {
  const m = (attr, op, values, ctx, negate) => R.clauseMatches({ attr, op, values, negate }, ctx, {});
  assert.ok(m('email', 'endsWith', ['@acme.com'], { email: 'a@acme.com' }));
  assert.ok(m('plan', 'notIn', ['free'], { plan: 'pro' }));
  assert.ok(!m('plan', 'notIn', ['free'], {}), 'missing attribute never matches notIn');
  assert.ok(m('tags', 'in', ['beta'], { tags: ['x', 'beta'] }), 'array attributes match any');
  assert.ok(m('age', 'gte', [18], { age: '18' }) && !m('age', 'lt', [18], { age: 30 }));
  assert.ok(m('v', 'semverGte', ['3.2.0'], { v: '3.10.0' }) && m('v', 'semverLt', ['3.2.0'], { v: 'v3.1.9' }));
  assert.ok(m('d', 'after', ['2024-01-01'], { d: '2024-06-01' }) && !m('d', 'before', ['2024-01-01'], { d: 'nope' }));
  assert.ok(m('name', 'matches', ['^an'], { name: 'anna' }) && !m('name', 'matches', ['(['], { name: 'x' }));
  assert.ok(m('user.org.id', 'in', ['7'], { user: { org: { id: 7 } } }), 'nested attributes');
  assert.ok(m('plan', 'exists', [], { plan: 'x' }) && !m('plan', 'exists', [], {}));
  assert.ok(m('plan', 'in', ['free'], { plan: 'pro' }, true), 'negate');
});

test('percentage rollouts are deterministic and close to the configured split', () => {
  const f = flag({ fallthrough: { rollout: [{ variation: 0, weight: 10000 }, { variation: 1, weight: 30000 }, { variation: 2, weight: 60000 }] } });
  const counts = [0, 0, 0];
  for (let i = 0; i < 30000; i++) counts[R.evaluate(f, 'prod', { key: 'u' + i }).variation]++;
  [0.1, 0.3, 0.6].forEach((p, i) => assert.ok(Math.abs(counts[i] / 30000 - p) < 0.015, `variation ${i}: ${counts[i]}`));
  const a = R.evaluate(f, 'prod', { key: 'stable' }), b = R.evaluate(f, 'prod', { key: 'stable' });
  assert.deepEqual(a, b); assert.equal(a.reason.inRollout, true);
  // growing a rollout from 10% → 40% keeps everyone who already had variation 0
  const g = flag({ fallthrough: { rollout: [{ variation: 0, weight: 40000 }, { variation: 1, weight: 60000 }] } });
  const s = flag({ fallthrough: { rollout: [{ variation: 0, weight: 10000 }, { variation: 1, weight: 90000 }] } });
  for (let i = 0; i < 3000; i++) if (R.evaluate(s, 'prod', { key: 'k' + i }).variation === 0) assert.equal(R.evaluate(g, 'prod', { key: 'k' + i }).variation, 0);
  // bucketing by another attribute groups users of the same org
  const o = flag({ fallthrough: { bucketBy: 'org', rollout: [{ variation: 0, weight: 50000 }, { variation: 1, weight: 50000 }] } });
  assert.equal(R.evaluate(o, 'prod', { key: 'a', org: 'acme' }).variation, R.evaluate(o, 'prod', { key: 'b', org: 'acme' }).variation);
});

test('segments: included/excluded keys, rules and loop protection', () => {
  const segs = { beta: { key: 'beta', included: ['in'], excluded: ['out'], rules: [{ clauses: [{ attr: 'email', op: 'endsWith', values: ['@corp.io'] }] }] }, loop: { key: 'loop', included: [], excluded: [], rules: [{ clauses: [{ op: 'inSegment', values: ['loop'] }] }] } };
  const f = flag({ rules: [{ id: 'r', clauses: [{ op: 'inSegment', values: ['beta'] }], serve: { variation: 1 } }] });
  assert.equal(R.evaluate(f, 'prod', { key: 'in' }, segs).value, 'b');
  assert.equal(R.evaluate(f, 'prod', { key: 'z', email: 'z@corp.io' }, segs).value, 'b');
  assert.equal(R.evaluate(f, 'prod', { key: 'out', email: 'o@corp.io' }, segs).value, 'a');
  assert.equal(R.segmentMatches(segs.loop, { key: 'x' }, segs), false);
});

test('validation catches broken flags', () => {
  assert.deepEqual(R.validateFlag(flag()), []);
  assert.match(R.validateFlag({ ...flag(), key: 'Bad Key' })[0], /key/);
  assert.match(R.validateFlag(flag({ fallthrough: { rollout: [{ variation: 0, weight: 5000 }] } })).join(), /100%/);
  assert.match(R.validateFlag(flag({ rules: [{ clauses: [], serve: { variation: 0 } }] })).join(), /at least one condition/);
  assert.match(R.validateFlag(flag({ rules: [{ clauses: [{ op: 'inSegment', values: ['ghost'] }], serve: { variation: 0 } }] })).join(), /unknown segment/);
  assert.match(R.validateFlag({ ...flag(), type: 'boolean' }).join(), /boolean/);
});
