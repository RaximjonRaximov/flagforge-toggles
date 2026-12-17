/* FlagForge dashboard (vanilla JS SPA). Uses the shared Rules engine for the live simulator. */
'use strict';
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAL = ['#7c5cff', '#22d3ee', '#f59e0b', '#22c55e', '#f472b6', '#60a5fa', '#fb7185', '#a3e635', '#e879f9', '#2dd4bf'];
const col = i => PAL[i % PAL.length];
const clone = o => JSON.parse(JSON.stringify(o));
const S = { key: localStorage.ffKey || '', actor: localStorage.ffActor || 'admin', env: localStorage.ffEnv || 'production', envs: [], ops: {}, flags: [], segments: [], flag: null, draft: null, tab: 'targeting', es: null };

function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2600); }
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + S.key, 'X-Actor': S.actor, ...(opts.headers || {}) }, body: opts.body && JSON.stringify(opts.body) });
  if (r.status === 401) { logout(); throw new Error('Session expired'); }
  if (r.status === 204) return null;
  const d = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error(d.error || r.statusText); e.errors = d.errors; throw e; } return d;
}
const fmtVal = v => typeof v === 'string' ? `"${v}"` : JSON.stringify(v);
const vchip = (f, i) => i == null ? '<span class="muted">—</span>' : `<span class="vchip"><i style="background:${col(i)}"></i>${esc(f.variations[i]?.name ?? '?')}</span>`;
const envMeta = k => S.envs.find(e => e.key === k);
function ago(iso) { const s = (Date.now() - Date.parse(iso)) / 1000; if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago'; if (s < 86400) return Math.floor(s / 3600) + 'h ago'; return new Date(iso).toLocaleDateString(); }
function serveSummary(f, s) {
  if (!s) return '';
  if (s.rollout) return `<div class="serve-bar" title="${s.rollout.map(r => `${f.variations[r.variation]?.name}: ${r.weight / 1000}%`).join(', ')}">${s.rollout.map(r => `<span style="width:${r.weight / 1000}%;background:${col(r.variation)}"></span>`).join('')}</div>`;
  return vchip(f, s.variation);
}

// ---------- auth ----------
async function login(key, actor) {
  S.key = key; S.actor = actor || 'admin';
  S.envs = await api('/api/environments'); localStorage.ffKey = key; localStorage.ffActor = S.actor;
  S.ops = (await api('/api/meta')).operators;
  if (!envMeta(S.env)) S.env = S.envs[0].key;
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  renderEnvs(); connectStream(); route();
}
function logout() { localStorage.removeItem('ffKey'); S.key = ''; S.es?.close(); $('#app').classList.add('hidden'); $('#login').classList.remove('hidden'); }
$('#login-form').onsubmit = async e => { e.preventDefault(); $('#login-err').textContent = ''; try { await login($('#login-key').value.trim(), $('#login-name').value.trim()); } catch (er) { $('#login-err').textContent = 'Invalid admin key'; } };
$('#logout').onclick = logout;
$('#login-name').value = S.actor === 'admin' ? '' : S.actor;

function renderEnvs() {
  $('#envs').innerHTML = S.envs.map(e => `<button data-env="${e.key}" class="${e.key === S.env ? 'on' : ''}"><i style="background:${e.color}"></i>${e.name}</button>`).join('');
  $$('#envs button').forEach(b => b.onclick = () => {
    if (S.draft && dirty() && !confirm('Discard unsaved targeting changes?')) return;
    S.env = localStorage.ffEnv = b.dataset.env; renderEnvs(); connectStream(); route();
  });
}
// Live updates: the dashboard listens on the same SSE stream SDKs use.
function connectStream() {
  S.es?.close(); const e = envMeta(S.env); if (!e) return;
  S.es = new EventSource('/sdk/stream?key=' + encodeURIComponent(e.clientKey));
  S.es.addEventListener('change', ev => {
    const d = JSON.parse(ev.data); clearTimeout(S.liveT);
    S.liveT = setTimeout(async () => {
      const r = location.hash.split('/');
      if (r[1] === 'flags' && r[2]) { if (S.draft && dirty()) { if (decodeURIComponent(r[2]) === d.key) toast('⚠ This flag was changed elsewhere'); } else await openFlag(decodeURIComponent(r[2]), true); }
      else if (r[1] === 'flags' || !r[1]) await renderFlags(); else if (r[1] === 'audit') renderAudit();
    }, 150);
  });
  refreshConn(); clearInterval(S.connT); S.connT = setInterval(refreshConn, 8000);
}
async function refreshConn() { try { const c = await api('/api/connections'); $('#conn').innerHTML = c.map(x => `${esc(envMeta(x.env)?.name)}: <b>${x.server + x.client}</b> live`).join('<br>'); } catch {} }
$('#open-demo').onclick = e => { e.preventDefault(); const env = envMeta(S.env); window.open(`/demo.html#key=${encodeURIComponent(env.clientKey)}&env=${env.key}`, '_blank'); };

// ---------- router ----------
window.addEventListener('hashchange', () => route());
window.addEventListener('beforeunload', e => { if (S.draft && dirty()) { e.preventDefault(); e.returnValue = ''; } });
function show(v) { $$('.view').forEach(x => x.classList.toggle('hidden', x.id !== 'v-' + v)); $$('.nav a[data-nav]').forEach(a => a.classList.toggle('on', a.dataset.nav === (v === 'flag' ? 'flags' : v))); }
async function route() {
  if (!S.key || !S.envs.length) return;
  const [, page, arg] = (location.hash || '#/flags').split('/');
  if (page !== 'flags' || !arg) S.draft = null;
  try {
    if (page === 'flags' && arg) { show('flag'); await openFlag(decodeURIComponent(arg)); }
    else if (page === 'segments') { show('segments'); await renderSegments(); }
    else if (page === 'audit') { show('audit'); await renderAudit(); }
    else if (page === 'sdk') { show('sdk'); renderSdk(); }
    else { show('flags'); await renderFlags(); }
  } catch (e) { toast(e.message); }
}

// ---------- flags list ----------
S.q = ''; S.tagF = ''; S.arch = false;
async function renderFlags() {
  S.flags = await api(`/api/flags?archived=${S.arch}`);
  const tags = [...new Set(S.flags.flatMap(f => f.tags))].sort();
  const list = S.flags.filter(f => (!S.q || (f.key + f.name + f.description).toLowerCase().includes(S.q.toLowerCase())) && (!S.tagF || f.tags.includes(S.tagF)));
  $('#v-flags').innerHTML = `
    <div class="head"><h1>Feature flags</h1><span class="muted">${S.flags.length} ${S.arch ? 'archived' : 'active'}</span><div class="sp"></div><button class="btn primary" id="new-flag">+ New flag</button></div>
    <div class="filters"><input id="q" placeholder="Search flags…" value="${esc(S.q)}" /><select id="tagf"><option value="">All tags</option>${tags.map(t => `<option ${t === S.tagF ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select><select id="archf"><option value="false">Active</option><option value="true" ${S.arch ? 'selected' : ''}>Archived</option></select></div>
    <div class="card" style="padding:0;overflow:auto">${list.length ? `<table><thead><tr><th>Flag</th><th>${esc(envMeta(S.env).name)}</th><th>Serving</th><th>Environments</th><th>Evaluations (48h)</th><th>Updated</th></tr></thead><tbody>
    ${list.map(f => { const e = f.environments[S.env]; return `<tr class="fl" data-key="${esc(f.key)}">
      <td class="fname"><b>${esc(f.name)}</b><small>${esc(f.key)}</small><div><span class="tag type">${f.type}</span>${f.temporary ? '<span class="tag t">temporary</span>' : ''}${f.tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div></td>
      <td>${S.arch ? '<span class="muted">archived</span>' : `<button class="sw ${e.on ? 'on' : ''}" data-toggle="${esc(f.key)}" title="Toggle in ${esc(envMeta(S.env).name)}"></button>`}</td>
      <td>${e.on ? serveSummary(f, e.fallthrough) + (e.rules.length ? `<div class="small muted">+ ${e.rules.length} rule${e.rules.length > 1 ? 's' : ''}</div>` : '') : vchip(f, e.offVariation)}</td>
      <td><div class="dots">${S.envs.map(x => `<span class="dot ${f.environments[x.key]?.on ? 'on' : ''}" title="${esc(x.name)}: ${f.environments[x.key]?.on ? 'ON' : 'OFF'}"></span>`).join('')}</div></td>
      <td class="mono">${(f.stats?.[S.env] || 0).toLocaleString()}</td><td class="muted small">${ago(f.updatedAt)}</td></tr>`; }).join('')}</tbody></table>` : `<div class="empty">${S.flags.length ? 'No flags match your filters.' : 'No flags yet. Create your first one!'}</div>`}</div>`;
  $('#q').oninput = e => { S.q = e.target.value; clearTimeout(S.qT); S.qT = setTimeout(async () => { await renderFlags(); const q = $('#q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }, 200); };
  $('#tagf').onchange = e => { S.tagF = e.target.value; renderFlags(); };
  $('#archf').onchange = e => { S.arch = e.target.value === 'true'; renderFlags(); };
  $('#new-flag').onclick = openNew;
  $$('tr.fl').forEach(tr => tr.onclick = e => { if (!e.target.closest('[data-toggle]')) location.hash = '#/flags/' + encodeURIComponent(tr.dataset.key); });
  $$('[data-toggle]').forEach(b => b.onclick = async () => quickToggle(b.dataset.toggle, !b.classList.contains('on')));
}
async function quickToggle(key, on) {
  if (S.env === 'production' && !confirm(`Turn ${key} ${on ? 'ON' : 'OFF'} in Production?`)) return;
  try { await api(`/api/flags/${encodeURIComponent(key)}/environments/${S.env}/toggle`, { method: 'POST', body: { on } }); toast(`${key} is ${on ? 'ON' : 'OFF'} in ${envMeta(S.env).name}`); } catch (e) { toast(e.message); }
}

// ---------- create flag ----------
function openNew() {
  $('#new-form').reset(); $('#n-err').textContent = ''; $('#n-key').dataset.touched = ''; nVars = [{ name: 'Control', value: '' }, { name: 'Treatment', value: '' }]; renderNVars(); $('#n-vars').classList.add('hidden'); $('#m-new').classList.remove('hidden'); $('#n-name').focus();
}
let nVars = [];
function renderNVars() {
  $('#n-var-list').innerHTML = nVars.map((v, i) => `<div class="var-row"><input data-i="${i}" data-f="name" value="${esc(v.name)}" placeholder="Name" /><input data-i="${i}" data-f="value" value="${esc(v.value)}" placeholder="Value" class="mono" />${nVars.length > 2 ? `<button type="button" class="btn sm ghost" data-rm="${i}">✕</button>` : '<span></span>'}</div>`).join('');
  $$('#n-var-list input').forEach(x => x.oninput = () => nVars[x.dataset.i][x.dataset.f] = x.value);
  $$('#n-var-list [data-rm]').forEach(b => b.onclick = () => { nVars.splice(+b.dataset.rm, 1); renderNVars(); });
}
$('#n-add-var').onclick = () => { nVars.push({ name: `Variation ${nVars.length + 1}`, value: '' }); renderNVars(); };
$('#n-type').onchange = e => $('#n-vars').classList.toggle('hidden', e.target.value === 'boolean');
$('#n-name').oninput = e => { if (!$('#n-key').dataset.touched) $('#n-key').value = e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64); };
$('#n-key').oninput = e => e.target.dataset.touched = '1';
$$('[data-close]').forEach(b => b.onclick = () => b.closest('.modal').classList.add('hidden'));
function parseVal(type, s) {
  if (type === 'number') { const n = Number(s); if (s === '' || !Number.isFinite(n)) throw new Error(`"${s}" is not a number`); return n; }
  if (type === 'json') { try { return JSON.parse(s); } catch { throw new Error(`invalid JSON: ${s}`); } }
  return String(s);
}
$('#new-form').onsubmit = async e => {
  e.preventDefault(); $('#n-err').textContent = '';
  try {
    const type = $('#n-type').value;
    const body = { key: $('#n-key').value.trim(), name: $('#n-name').value.trim(), type, description: $('#n-desc').value, tags: $('#n-tags').value.split(','), temporary: $('#n-temp').checked };
    if (type !== 'boolean') body.variations = nVars.map(v => ({ name: v.name, value: parseVal(type, v.value) }));
    const f = await api('/api/flags', { method: 'POST', body }); $('#m-new').classList.add('hidden'); toast('Flag created'); location.hash = '#/flags/' + encodeURIComponent(f.key);
  } catch (er) { $('#n-err').textContent = er.message; }
};

// ---------- flag detail ----------
async function openFlag(key, live) {
  const [f, segs] = await Promise.all([api('/api/flags/' + encodeURIComponent(key)), api('/api/segments')]);
  S.flag = f; S.segments = segs; S.segMap = Object.fromEntries(segs.map(s => [s.key, s])); S.draft = clone(f.environments[S.env]);
  renderFlag(); if (live) toast('↻ Updated live');
}
const dirty = () => S.flag && S.draft && JSON.stringify(S.draft) !== JSON.stringify(S.flag.environments[S.env]);
function renderFlag() {
  const f = S.flag, env = envMeta(S.env);
  $('#v-flag').innerHTML = `
    <div class="head"><a class="link" href="#/flags">← Flags</a></div>
    <div class="head"><div><h1>${esc(f.name)}</h1><div class="small muted mono" style="margin-top:4px">${esc(f.key)} · <span class="tag type">${f.type}</span>${f.archived ? '<span class="tag t">archived</span>' : ''}${f.tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>${f.description ? `<p class="muted" style="margin-top:6px">${esc(f.description)}</p>` : ''}</div><div class="sp"></div>
      ${f.archived ? `<button class="btn" id="restore">Restore</button><button class="btn danger" id="del">Delete</button>` : `<button class="btn ghost" id="archive">Archive</button>`}</div>
    <div class="tabs">${['targeting', 'variations', 'insights', 'history'].map(t => `<button data-tab="${t}" class="${S.tab === t ? 'on' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
    <div id="tab"></div>`;
  $$('[data-tab]').forEach(b => b.onclick = () => { if (S.tab === 'targeting' && dirty() && !confirm('Discard unsaved changes?')) return; if (S.tab === 'targeting') S.draft = clone(f.environments[S.env]); S.tab = b.dataset.tab; renderFlag(); });
  $('#archive') && ($('#archive').onclick = async () => { if (confirm('Archive this flag? SDKs will stop receiving it.')) { await api(`/api/flags/${encodeURIComponent(f.key)}/archive`, { method: 'POST', body: { archived: true } }); toast('Archived'); location.hash = '#/flags'; } });
  $('#restore') && ($('#restore').onclick = async () => { await api(`/api/flags/${encodeURIComponent(f.key)}/archive`, { method: 'POST', body: { archived: false } }); openFlag(f.key); });
  $('#del') && ($('#del').onclick = async () => { if (confirm('Permanently delete this flag?')) { await api('/api/flags/' + encodeURIComponent(f.key), { method: 'DELETE' }); location.hash = '#/flags'; } });
  ({ targeting: renderTargeting, variations: renderVariations, insights: renderInsights, history: renderHistory })[S.tab]();
  void env;
}

function varOptions(f, sel, withRollout) {
  return f.variations.map((v, i) => `<option value="${i}" ${sel === i ? 'selected' : ''}>${esc(v.name)} · ${esc(fmtVal(v.value)).slice(0, 30)}</option>`).join('') + (withRollout ? `<option value="rollout" ${sel === 'rollout' ? 'selected' : ''}>⚖ Percentage rollout</option>` : '');
}
function serveEditor(f, s, path) {
  const mode = s.rollout ? 'rollout' : s.variation;
  let h = `<div class="serve"><span>Serve</span><select data-serve="${path}">${varOptions(f, mode, true)}</select>`;
  if (s.rollout) {
    const sum = s.rollout.reduce((a, r) => a + r.weight, 0);
    h += `<span class="muted small">bucket by</span><input data-bucket="${path}" value="${esc(s.bucketBy || 'key')}" style="width:120px" class="mono" /><div class="rollout">${f.variations.map((v, i) => { const w = s.rollout.find(r => r.variation === i)?.weight || 0; return `<div class="ro-row"><i style="background:${col(i)}"></i><span>${esc(v.name)}</span><input type="range" min="0" max="100" step="0.5" value="${w / 1000}" data-ro="${path}" data-v="${i}" /><input type="number" min="0" max="100" step="0.1" value="${w / 1000}" data-ro="${path}" data-v="${i}" /></div>`; }).join('')}
      ${serveSummary(f, s)}<div class="ro-sum ${sum !== 100000 ? 'bad' : 'muted'}" data-sum="${path}">${sum !== 100000 ? `⚠ Total is ${(sum / 1000).toFixed(1)}%, it must be 100%` : '✓ 100% allocated · users stay in the same bucket when you change the percentages'}</div></div>`;
  }
  return h + '</div>';
}
const getPath = (obj, p) => p.split('.').reduce((o, k) => o[k], obj);
function clauseRow(c, ri, ci) {
  const op = S.ops[c.op] || {};
  const valueInput = op.noValue ? '<span class="muted small">—</span>' : op.segment
    ? `<select data-cv="${ri}.${ci}">${S.segments.length ? S.segments.map(s => `<option value="${esc(s.key)}" ${c.values[0] === s.key ? 'selected' : ''}>${esc(s.name)}</option>`).join('') : '<option value="">No segments yet</option>'}</select>`
    : `<input data-cv="${ri}.${ci}" value="${esc((c.values || []).join(', '))}" placeholder="${op.multi ? 'value1, value2' : 'value'}" class="mono" />`;
  return `<div class="clause"><span class="kw">${ci ? 'and' : 'if'}</span>${op.segment ? '<span class="muted small" style="padding-left:4px">user</span>' : `<input data-ca="${ri}.${ci}" value="${esc(c.attr)}" placeholder="attribute e.g. country" class="mono" list="attrs" />`}
    <select data-co="${ri}.${ci}">${Object.entries(S.ops).map(([k, o]) => `<option value="${k}" ${k === c.op ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>${valueInput}<button class="btn sm ghost" data-crm="${ri}.${ci}" title="Remove condition">✕</button></div>`;
}
function renderTargeting() {
  const f = S.flag, d = S.draft, env = envMeta(S.env);
  const targets = f.variations.map((v, i) => `<div class="tg">${vchip(f, i)}<input data-tg="${i}" value="${esc((d.targets[i] || []).join(', '))}" placeholder="user keys, comma separated" class="mono" /></div>`).join('');
  $('#tab').innerHTML = `<datalist id="attrs"><option value="key"><option value="email"><option value="country"><option value="plan"><option value="platform"><option value="appVersion"><option value="createdAt"><option value="beta"></datalist>
  <div class="grid"><div>
    <div class="card"><div class="state"><button class="sw lg ${d.on ? 'on' : ''}" id="t-on"></button><div><b>${d.on ? 'Targeting is ON' : 'Targeting is OFF'}</b> <span class="muted">in <span style="color:${env.color}">●</span> ${esc(env.name)}</span><div class="small muted">${d.on ? 'Rules below decide what each user gets.' : 'Everyone gets the off variation.'}</div></div><div class="sp"></div>
      <span class="muted small">When off, serve</span><select id="t-offv" style="width:auto">${varOptions(f, d.offVariation, false)}</select></div></div>
    <div class="card targets"><h3>🎯 Individual targets <span class="muted small">checked first; override every rule</span></h3>${targets}</div>
    <div class="card"><h3>⚑ Rules <span class="muted small">checked in order, top to bottom: the first match wins</span><div class="sp"></div><button class="btn sm" id="add-rule">+ Add rule</button></h3>
      ${d.rules.length ? d.rules.map((r, ri) => `<div class="rule"><div class="rh"><span class="num">${ri + 1}</span><input data-rn="${ri}" value="${esc(r.name)}" placeholder="Rule name" /><div class="sp"></div>
        <button class="btn sm ghost" data-up="${ri}" ${ri ? '' : 'disabled'}>↑</button><button class="btn sm ghost" data-down="${ri}" ${ri < d.rules.length - 1 ? '' : 'disabled'}>↓</button><button class="btn sm ghost danger" data-rrm="${ri}">Delete</button></div>
        ${r.clauses.map((c, ci) => clauseRow(c, ri, ci)).join('')}<button class="link small" data-cadd="${ri}">+ add condition</button>
        ${serveEditor(f, r.serve, 'rules.' + ri + '.serve')}</div>`).join('') : '<p class="muted small">No rules yet. Everyone gets the default rule.</p>'}</div>
    <div class="card"><h3>⤵ Default rule <span class="muted small">for users who match nothing above</span></h3>${serveEditor(f, d.fallthrough, 'fallthrough')}</div>
    <div class="card"><h3>⇄ Copy targeting</h3><div class="row" style="margin:0"><span class="muted small">Copy rules from</span><select id="copy-from" style="width:auto">${S.envs.filter(e => e.key !== S.env).map(e => `<option value="${e.key}">${esc(e.name)}</option>`).join('')}</select><span class="muted small">into ${esc(env.name)} (the on/off state stays the same)</span><button class="btn sm" id="copy-go">Copy</button></div></div>
    <div id="savebar"></div>
  </div>
  <div class="card sim" style="position:sticky;top:14px"><h3>🧪 Simulator</h3><p class="muted small">Checks your <b>unsaved</b> draft locally with the same engine the server uses.</p>
    <label>Context (JSON)<textarea id="sim-ctx" rows="9">${esc(localStorage.ffSim || JSON.stringify({ key: 'user-1234', email: 'ann@example.com', country: 'UZ', plan: 'pro', platform: 'ios', appVersion: '3.4.1' }, null, 2))}</textarea></label>
    <div id="sim-out"></div>
    <label style="margin-top:14px">Distribution across 10,000 random users</label><canvas id="sim-dist" height="90"></canvas></div></div>`;
  bindTargeting(); simulate(); updateSavebar();
}
function simulate() {
  const out = $('#sim-out'); if (!out) return; let ctx;
  try { ctx = JSON.parse($('#sim-ctx').value); localStorage.ffSim = $('#sim-ctx').value; } catch { out.innerHTML = '<div class="result"><span class="err">Invalid JSON</span></div>'; return; }
  const f = { ...S.flag, environments: { [S.env]: S.draft } };
  const r = Rules.evaluate(f, S.env, ctx, S.segMap);
  const why = { OFF: 'Targeting is off', TARGET_MATCH: 'Individually targeted', RULE_MATCH: `Matched rule ${(r.reason.ruleIndex ?? 0) + 1}${r.reason.ruleName ? ` “${esc(r.reason.ruleName)}”` : ''}`, FALLTHROUGH: 'No rule matched, so the default rule applied', ERROR: r.reason.error }[r.reason.kind];
  out.innerHTML = `<div class="result" style="border-color:${col(r.variation)}">${vchip(S.flag, r.variation)}<div class="v" style="color:${col(r.variation)}">${esc(fmtVal(r.value))}</div><div class="why">${why}${r.reason.inRollout ? ` · rollout bucket ${r.reason.bucket == null ? 'n/a (no bucketing attribute)' : (r.reason.bucket / 1000).toFixed(2) + '%'}` : ''}</div></div>`;
  // Monte-Carlo distribution with randomised keys (other attributes from the context)
  const cv = $('#sim-dist'), dpr = devicePixelRatio || 1, W = cv.clientWidth, H = 90; cv.width = W * dpr; cv.height = H * dpr; const g = cv.getContext('2d'); g.scale(dpr, dpr);
  const counts = S.flag.variations.map(() => 0); for (let i = 0; i < 10000; i++) { const x = Rules.evaluate(f, S.env, { ...ctx, key: 'sim-' + i }, S.segMap); if (x.variation != null) counts[x.variation]++; }
  let x0 = 0; g.font = '600 11px Inter'; g.textBaseline = 'middle';
  counts.forEach((c, i) => { const w = c / 10000 * W; if (!w) return; g.fillStyle = col(i); g.fillRect(x0, 8, w, 26); if (w > 40) { g.fillStyle = '#0b0d12'; g.fillText((c / 100).toFixed(1) + '%', x0 + 6, 21); } x0 += w; });
  counts.forEach((c, i) => { g.fillStyle = col(i); g.fillRect((i % 2) * W / 2, 48 + Math.floor(i / 2) * 18, 10, 10); g.fillStyle = '#8a91a6'; g.fillText(`${S.flag.variations[i].name} ${(c / 100).toFixed(1)}%`, (i % 2) * W / 2 + 16, 53 + Math.floor(i / 2) * 18); });
}
function updateSavebar() {
  const sb = $('#savebar'); if (!sb) return;
  if (!dirty()) { sb.innerHTML = ''; return; }
  const errs = Rules.validateFlag({ ...S.flag, environments: { [S.env]: S.draft } }, S.segMap);
  sb.innerHTML = `<div class="savebar"><b>Unsaved changes</b><span class="${errs.length ? 'err' : 'muted small'}" style="margin:0">${errs.length ? '⚠ ' + esc(errs[0]) : `Saving pushes the change live to every SDK in ${esc(envMeta(S.env).name)}`}</span><div class="sp"></div><button class="btn ghost" id="discard">Discard</button><button class="btn primary" id="save" ${errs.length ? 'disabled' : ''}>Save changes</button></div>`;
  $('#discard').onclick = () => { S.draft = clone(S.flag.environments[S.env]); renderTargeting(); };
  $('#save').onclick = saveTargeting;
}
async function saveTargeting() {
  if (S.env === 'production' && !confirm('Save these targeting changes to Production?')) return;
  try { S.flag = await api(`/api/flags/${encodeURIComponent(S.flag.key)}/environments/${S.env}`, { method: 'PUT', body: S.draft }); S.draft = clone(S.flag.environments[S.env]); toast('✓ Saved and pushed to SDKs'); renderTargeting(); } catch (e) { toast(e.message); }
}
function changed(rerender) { if (rerender) renderTargeting(); else { updateSavebar(); simulate(); } }
function bindTargeting() {
  const d = S.draft, f = S.flag;
  $('#t-on').onclick = () => { d.on = !d.on; changed(true); };
  $('#t-offv').onchange = e => { d.offVariation = +e.target.value; changed(); };
  $$('[data-tg]').forEach(x => x.oninput = () => { const keys = x.value.split(',').map(s => s.trim()).filter(Boolean); if (keys.length) d.targets[x.dataset.tg] = keys; else delete d.targets[x.dataset.tg]; changed(); });
  $('#add-rule').onclick = () => { d.rules.push({ id: Math.random().toString(36).slice(2, 7), name: '', clauses: [{ attr: 'country', op: 'in', values: [] }], serve: { variation: 0 } }); changed(true); };
  $$('[data-rn]').forEach(x => x.oninput = () => { d.rules[x.dataset.rn].name = x.value; changed(); });
  $$('[data-rrm]').forEach(b => b.onclick = () => { d.rules.splice(+b.dataset.rrm, 1); changed(true); });
  $$('[data-up]').forEach(b => b.onclick = () => { const i = +b.dataset.up; [d.rules[i - 1], d.rules[i]] = [d.rules[i], d.rules[i - 1]]; changed(true); });
  $$('[data-down]').forEach(b => b.onclick = () => { const i = +b.dataset.down; [d.rules[i + 1], d.rules[i]] = [d.rules[i], d.rules[i + 1]]; changed(true); });
  $$('[data-cadd]').forEach(b => b.onclick = () => { d.rules[b.dataset.cadd].clauses.push({ attr: '', op: 'in', values: [] }); changed(true); });
  const cl = s => { const [ri, ci] = s.split('.').map(Number); return d.rules[ri].clauses[ci]; };
  $$('[data-crm]').forEach(b => b.onclick = () => { const [ri, ci] = b.dataset.crm.split('.').map(Number); d.rules[ri].clauses.splice(ci, 1); changed(true); });
  $$('[data-ca]').forEach(x => x.oninput = () => { cl(x.dataset.ca).attr = x.value.trim(); changed(); });
  $$('[data-co]').forEach(x => x.onchange = () => { const c = cl(x.dataset.co), o = S.ops[x.value]; c.op = x.value; if (o.segment) { c.attr = ''; c.values = S.segments[0] ? [S.segments[0].key] : []; } else if (o.noValue) c.values = []; changed(true); });
  $$('[data-cv]').forEach(x => x[x.tagName === 'SELECT' ? 'onchange' : 'oninput'] = () => {
    const c = cl(x.dataset.cv), o = S.ops[c.op];
    c.values = o.segment ? [x.value].filter(Boolean) : x.value.split(',').map(s => s.trim()).filter(Boolean).map(v => o.num && Number.isFinite(Number(v)) ? Number(v) : v); changed();
  });
  $$('[data-serve]').forEach(x => x.onchange = () => {
    const p = x.dataset.serve, parts = p.split('.'), key = parts.pop(), parent = parts.length ? getPath(d, parts.join('.')) : d;
    if (x.value === 'rollout') { const n = f.variations.length, base = Math.floor(100000 / n); parent[key] = { rollout: f.variations.map((_, i) => ({ variation: i, weight: base + (i === 0 ? 100000 - base * n : 0) })), bucketBy: 'key' }; }
    else parent[key] = { variation: +x.value }; changed(true);
  });
  $$('[data-bucket]').forEach(x => x.oninput = () => { getPath(d, x.dataset.bucket).bucketBy = x.value.trim() || 'key'; changed(); });
  $$('[data-ro]').forEach(x => x.oninput = () => {
    const s = getPath(d, x.dataset.ro), v = +x.dataset.v, w = Math.round(Math.min(100, Math.max(0, +x.value || 0)) * 1000);
    let r = s.rollout.find(r => r.variation === v); if (!r) s.rollout.push(r = { variation: v, weight: 0 }); r.weight = w;
    // With two variations, keep the total at 100% automatically
    if (f.variations.length === 2) { const o = s.rollout.find(r => r.variation !== v) || (s.rollout.push({ variation: 1 - v, weight: 0 }), s.rollout.at(-1)); o.weight = 100000 - w; }
    s.rollout.sort((a, b) => a.variation - b.variation);
    $$(`[data-ro="${x.dataset.ro}"]`).forEach(y => { if (y !== x) y.value = (s.rollout.find(r => r.variation === +y.dataset.v)?.weight || 0) / 1000; });
    const sum = s.rollout.reduce((a, r) => a + r.weight, 0), el = $(`[data-sum="${x.dataset.ro}"]`); el.className = 'ro-sum ' + (sum !== 100000 ? 'bad' : 'muted'); el.textContent = sum !== 100000 ? `⚠ Total is ${(sum / 1000).toFixed(1)}%, it must be 100%` : '✓ 100% allocated';
    const bar = el.previousElementSibling; if (bar?.classList.contains('serve-bar')) bar.outerHTML = serveSummary(f, s);
    changed();
  });
  $('#sim-ctx').oninput = () => { clearTimeout(S.simT); S.simT = setTimeout(simulate, 150); };
  $('#copy-go') && ($('#copy-go').onclick = async () => { const from = $('#copy-from').value; if (!confirm(`Replace ${envMeta(S.env).name} rules with the ones from ${envMeta(from).name}?`)) return; try { S.flag = await api(`/api/flags/${encodeURIComponent(f.key)}/copy`, { method: 'POST', body: { from, to: S.env } }); S.draft = clone(S.flag.environments[S.env]); toast('Targeting copied'); renderTargeting(); } catch (e) { toast(e.message); } });
}

function renderVariations() {
  const f = S.flag, vs = clone(f.variations);
  $('#tab').innerHTML = `<div class="card"><h3>Variations</h3>${vs.map((v, i) => `<div class="var-row" style="grid-template-columns:14px 1fr 1fr 2fr"><i style="width:12px;height:12px;border-radius:3px;background:${col(i)};align-self:center"></i><input data-vn="${i}" value="${esc(v.name)}" /><input data-vv="${i}" value="${esc(f.type === 'string' ? v.value : JSON.stringify(v.value))}" class="mono" ${f.type === 'boolean' ? 'disabled' : ''} /><input data-vd="${i}" value="${esc(v.description)}" placeholder="Description" /></div>`).join('')}
    ${f.type !== 'boolean' ? '<button class="link" id="v-add">+ add variation</button>' : ''}</div>
    <div class="card"><h3>Details</h3><label>Name<input id="d-name" value="${esc(f.name)}" /></label><label>Description<input id="d-desc" value="${esc(f.description)}" /></label><label>Tags<input id="d-tags" value="${esc(f.tags.join(', '))}" /></label><label class="check"><input type="checkbox" id="d-temp" ${f.temporary ? 'checked' : ''} /> Temporary flag</label>
    <p class="err" id="d-err"></p><button class="btn primary" id="d-save">Save</button></div>`;
  $('#v-add') && ($('#v-add').onclick = () => { f.variations.push({ name: `Variation ${f.variations.length + 1}`, value: f.type === 'number' ? 0 : f.type === 'json' ? {} : 'value-' + (f.variations.length + 1), description: '' }); renderVariations(); f.variations.pop(); });
  $('#d-save').onclick = async () => {
    try {
      const variations = vs.map((v, i) => ({ name: $(`[data-vn="${i}"]`).value, description: $(`[data-vd="${i}"]`).value, value: f.type === 'boolean' ? v.value : parseVal(f.type, $(`[data-vv="${i}"]`).value) }));
      S.flag = await api('/api/flags/' + encodeURIComponent(f.key), { method: 'PATCH', body: { variations, name: $('#d-name').value, description: $('#d-desc').value, tags: $('#d-tags').value.split(','), temporary: $('#d-temp').checked } });
      S.draft = clone(S.flag.environments[S.env]); toast('Saved'); renderFlag();
    } catch (e) { $('#d-err').textContent = e.message; }
  };
}

async function renderInsights() {
  $('#tab').innerHTML = `<div class="card"><h3>📈 Evaluations per hour, last 24h · ${esc(envMeta(S.env).name)}</h3><canvas id="ins" height="260"></canvas><div id="ins-legend" class="row"></div></div>`;
  const d = await api(`/api/flags/${encodeURIComponent(S.flag.key)}/insights?env=${S.env}`);
  const totals = d.variations.map((_, i) => d.hours.reduce((a, h) => a + h.counts[i], 0)), all = totals.reduce((a, b) => a + b, 0);
  $('#ins-legend').innerHTML = d.variations.map((n, i) => `<span class="vchip"><i style="background:${col(i)}"></i>${esc(n)} <b>${totals[i].toLocaleString()}</b> <span class="muted">(${all ? (totals[i] / all * 100).toFixed(1) : 0}%)</span></span>`).join('&nbsp;&nbsp;&nbsp;');
  const cv = $('#ins'), dpr = devicePixelRatio || 1, W = cv.clientWidth, H = 260, P = { l: 44, r: 10, t: 10, b: 26 }; cv.width = W * dpr; cv.height = H * dpr; const g = cv.getContext('2d'); g.scale(dpr, dpr);
  const max = Math.ceil(Math.max(1, ...d.hours.map(h => h.counts.reduce((a, b) => a + b, 0))) / 4) * 4, bw = (W - P.l - P.r) / d.hours.length;
  g.font = '11px Inter'; g.fillStyle = '#8a91a6'; g.strokeStyle = '#232836';
  for (let i = 0; i <= 4; i++) { const y = P.t + (H - P.t - P.b) * i / 4; g.beginPath(); g.moveTo(P.l, y); g.lineTo(W - P.r, y); g.stroke(); g.fillText(Math.round(max * (1 - i / 4)).toLocaleString(), 4, y + 4); }
  let t0 = null; const anim = ts => {
    t0 ??= ts; const k = Math.min(1, (ts - t0) / 600), e = 1 - Math.pow(1 - k, 3);
    g.clearRect(P.l, P.t - 1, W, H - P.b - P.t + 1);
    d.hours.forEach((h, i) => { let y = H - P.b; h.counts.forEach((c, vi) => { const hh = c / max * (H - P.t - P.b) * e; g.fillStyle = col(vi); g.fillRect(P.l + i * bw + 2, y - hh, Math.max(1, bw - 4), hh); y -= hh; }); });
    if (k < 1) requestAnimationFrame(anim);
  };
  requestAnimationFrame(anim);
  g.fillStyle = '#8a91a6'; d.hours.forEach((h, i) => { if (i % 4 === 0) g.fillText(new Date(h.hour).getHours().toString().padStart(2, '0') + ':00', P.l + i * bw, H - 8); });
  if (!all) { g.fillStyle = '#8a91a6'; g.font = '13px Inter'; g.fillText('No evaluations yet. Open the live demo store to generate some.', P.l + 20, H / 2); }
}

// ---------- audit ----------
function diffHtml(a, b) {
  const A = JSON.stringify(a, null, 2)?.split('\n') || [], B = JSON.stringify(b, null, 2)?.split('\n') || [];
  // LCS line diff
  const n = A.length, m = B.length, L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n || j < m) { if (i < n && j < m && A[i] === B[j]) { out.push(['', A[i]]); i++; j++; } else if (i < n && (j === m || L[i + 1][j] >= L[i][j + 1])) { out.push(['r', A[i++]]); } else out.push(['a', B[j++]]); }
  return out.filter((l, k) => l[0] || out.slice(Math.max(0, k - 2), k + 3).some(x => x[0])).map(([t, s]) => `<div class="${t}">${t === 'a' ? '+ ' : t === 'r' ? '- ' : '  '}${esc(s)}</div>`).join('');
}
function auditRows(list) {
  return list.map(a => `<div class="audit-row"><time title="${a.at}">${new Date(a.at).toLocaleString()}</time><b>${esc(a.actor)}</b>
    <div><span class="act ${a.action.endsWith('.on') ? 'on' : a.action.endsWith('.off') || a.action.includes('delete') ? 'off' : ''}">${esc(a.action)}</span> <a class="link mono" href="#/flags/${encodeURIComponent(a.target)}">${esc(a.target)}</a>
    ${a.before || a.after ? `<details><summary>View change</summary><div class="diff">${diffHtml(a.before, a.after)}</div></details>` : ''}</div>
    <span class="small">${a.env ? `<span style="color:${envMeta(a.env)?.color}">●</span> ${esc(envMeta(a.env)?.name)}` : '<span class="muted">all envs</span>'}</span></div>`).join('') || '<div class="empty">Nothing yet</div>';
}
async function renderHistory() { $('#tab').innerHTML = `<div class="card">${auditRows(await api(`/api/audit?flag=${encodeURIComponent(S.flag.key)}&limit=100`))}</div>`; }
async function renderAudit() { $('#v-audit').innerHTML = `<div class="head"><h1>Audit log</h1><span class="muted">every change, who made it and the exact diff</span></div><div class="card">${auditRows(await api('/api/audit?limit=200'))}</div>`; }

// ---------- segments ----------
async function renderSegments() {
  S.segments = await api('/api/segments');
  $('#v-segments').innerHTML = `<div class="head"><h1>Segments</h1><span class="muted">reusable groups of users for targeting rules</span><div class="sp"></div><button class="btn primary" id="seg-new">+ New segment</button></div><div id="seg-list"></div>`;
  $('#seg-new').onclick = () => { const k = prompt('Segment key (e.g. enterprise-customers)'); if (k) editSegment({ key: k.trim().toLowerCase(), name: k, description: '', included: [], excluded: [], rules: [], isNew: true }); };
  $('#seg-list').innerHTML = S.segments.map(s => `<div class="card"><h3>◎ ${esc(s.name)} <span class="muted mono small">${esc(s.key)}</span><div class="sp"></div><button class="btn sm" data-sedit="${esc(s.key)}">Edit</button><button class="btn sm ghost danger" data-sdel="${esc(s.key)}">Delete</button></h3>
    <p class="muted small">${esc(s.description)}</p><div class="small" style="margin-top:6px">${s.included.length} included · ${s.excluded.length} excluded · ${s.rules.length} rule${s.rules.length === 1 ? '' : 's'} · used by ${s.usedBy.length ? s.usedBy.map(k => `<a class="link mono" href="#/flags/${encodeURIComponent(k)}">${esc(k)}</a>`).join(', ') : '<span class="muted">no flags</span>'}</div></div>`).join('') || '<div class="card empty">No segments yet</div>';
  $$('[data-sedit]').forEach(b => b.onclick = () => editSegment(clone(S.segments.find(s => s.key === b.dataset.sedit))));
  $$('[data-sdel]').forEach(b => b.onclick = async () => { if (!confirm('Delete segment?')) return; try { await api('/api/segments/' + b.dataset.sdel, { method: 'DELETE' }); toast('Deleted'); renderSegments(); } catch (e) { toast(e.message); } });
}
function editSegment(s) {
  const box = document.createElement('div'); box.className = 'modal';
  const draw = () => {
    box.innerHTML = `<div class="card sheet" style="max-width:720px"><h2>${s.isNew ? 'New' : 'Edit'} segment <span class="mono muted small">${esc(s.key)}</span></h2>
      <label>Name<input id="s-name" value="${esc(s.name)}" /></label><label>Description<input id="s-desc" value="${esc(s.description)}" /></label>
      <label>Always include (user keys)<textarea id="s-inc" rows="2">${esc(s.included.join(', '))}</textarea></label><label>Always exclude (user keys)<textarea id="s-exc" rows="2">${esc(s.excluded.join(', '))}</textarea></label>
      <label>Or match any of these rules</label>${s.rules.map((r, ri) => `<div class="rule">${r.clauses.map((c, ci) => `<div class="clause"><span class="kw">${ci ? 'and' : 'if'}</span><input data-sa="${ri}.${ci}" value="${esc(c.attr)}" class="mono" placeholder="attribute" /><select data-so="${ri}.${ci}">${Object.entries(S.ops).filter(([, o]) => !o.segment).map(([k, o]) => `<option value="${k}" ${k === c.op ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select><input data-sv="${ri}.${ci}" value="${esc(c.values.join(', '))}" class="mono" /><button class="btn sm ghost" data-srm="${ri}.${ci}">✕</button></div>`).join('')}<button class="link small" data-sca="${ri}">+ condition</button></div>`).join('')}
      <button class="link" id="s-rule">+ add rule</button><p class="err" id="s-err"></p>
      <div class="row"><div class="sp"></div><button class="btn ghost" id="s-cancel">Cancel</button><button class="btn primary" id="s-save">Save segment</button></div></div>`;
    const read = () => { s.name = $('#s-name').value; s.description = $('#s-desc').value; s.included = $('#s-inc').value.split(',').map(x => x.trim()).filter(Boolean); s.excluded = $('#s-exc').value.split(',').map(x => x.trim()).filter(Boolean); };
    const c = p => { const [ri, ci] = p.split('.').map(Number); return s.rules[ri].clauses[ci]; };
    box.querySelectorAll('[data-sa]').forEach(x => x.oninput = () => c(x.dataset.sa).attr = x.value.trim());
    box.querySelectorAll('[data-so]').forEach(x => x.onchange = () => c(x.dataset.so).op = x.value);
    box.querySelectorAll('[data-sv]').forEach(x => x.oninput = () => c(x.dataset.sv).values = x.value.split(',').map(v => v.trim()).filter(Boolean));
    box.querySelectorAll('[data-srm]').forEach(b => b.onclick = () => { read(); const [ri, ci] = b.dataset.srm.split('.').map(Number); s.rules[ri].clauses.splice(ci, 1); if (!s.rules[ri].clauses.length) s.rules.splice(ri, 1); draw(); });
    box.querySelectorAll('[data-sca]').forEach(b => b.onclick = () => { read(); s.rules[b.dataset.sca].clauses.push({ attr: '', op: 'in', values: [] }); draw(); });
    box.querySelector('#s-rule').onclick = () => { read(); s.rules.push({ clauses: [{ attr: 'plan', op: 'in', values: [] }] }); draw(); };
    box.querySelector('#s-cancel').onclick = () => box.remove();
    box.querySelector('#s-save').onclick = async () => { read(); try { await api('/api/segments/' + encodeURIComponent(s.key), { method: 'PUT', body: s }); box.remove(); toast('Segment saved'); renderSegments(); } catch (e) { $('#s-err').textContent = e.message; } };
  };
  document.body.appendChild(box); draw();
}

// ---------- SDK ----------
function renderSdk() {
  const e = envMeta(S.env), base = location.origin;
  $('#v-sdk').innerHTML = `<div class="head"><h1>SDK &amp; keys</h1></div>
  <div class="card keys"><h3>Keys</h3><p class="muted small" style="margin-bottom:6px">The <b>server key</b> downloads the full rules so your backend can evaluate flags locally. Keep it secret. The <b>client key</b> only gets back evaluated values, so it is safe to put in a browser or mobile app.</p>
    ${S.envs.map(x => `<div class="k"><b><span style="color:${x.color}">●</span> ${esc(x.name)}</b><code title="click to copy" data-copy="${esc(x.sdkKey)}">${esc(x.sdkKey.slice(0, 10))}••••••••••••</code><code title="click to copy" data-copy="${esc(x.clientKey)}">${esc(x.clientKey)}</code><button class="btn sm ghost danger" data-rot="${x.key}">Rotate server key</button></div>`).join('')}</div>
  <div class="card"><h3>Browser (client key: the server evaluates, updates arrive live over SSE)</h3><pre class="code">&lt;script src="${base}/rules.js"&gt;&lt;/script&gt;
&lt;script src="${base}/sdk.js"&gt;&lt;/script&gt;
&lt;script&gt;
  const ff = await FlagForge.init({ baseUrl: '${base}', key: '${esc(e.clientKey)}',
    context: { key: 'user-42', country: 'UZ', plan: 'pro' } });
  render(ff.variation('banner-theme', 'classic'));
  ff.on('change', keys =&gt; render(ff.variation('banner-theme', 'classic')));
&lt;/script&gt;</pre></div>
  <div class="card"><h3>Node.js (server key: local evaluation in microseconds, no network call per check)</h3><pre class="code">const FlagForge = require('./sdk.js');   // copy public/sdk.js and public/rules.js
const ff = await FlagForge.init({ baseUrl: '${base}', key: process.env.FLAGFORGE_SDK_KEY });

app.get('/checkout', (req, res) =&gt; {
  const ctx = { key: req.user.id, email: req.user.email, country: req.geo.country };
  if (ff.variation('new-checkout', false, ctx)) return res.render('checkout-v2');
  res.render('checkout');
});</pre></div>
  <div class="card"><h3>REST</h3><pre class="code">curl -X POST ${base}/sdk/evaluate \\
  -H "Authorization: Bearer ${esc(e.clientKey)}" -H "Content-Type: application/json" \\
  -d '{"context":{"key":"user-42","country":"UZ"},"withReasons":true}'</pre></div>`;
  $$('[data-copy]').forEach(c => c.onclick = () => { navigator.clipboard?.writeText(c.dataset.copy); toast('Copied'); });
  $$('[data-rot]').forEach(b => b.onclick = async () => { if (!confirm('Rotate this key? Server SDKs that use the old key will disconnect.')) return; await api(`/api/environments/${b.dataset.rot}/rotate`, { method: 'POST' }); S.envs = await api('/api/environments'); toast('Key rotated'); renderSdk(); });
}

if (S.key) login(S.key, S.actor).catch(() => logout()); else $('#login').classList.remove('hidden');
