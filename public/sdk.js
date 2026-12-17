/* FlagForge SDK — works in browsers (client key: server evaluates) and Node 18+ (server key: local evaluation).
 *   const ff = await FlagForge.init({ baseUrl, key, context });
 *   ff.variation('new-checkout', false); ff.on('change', keys => ...); ff.identify(newContext);
 */
(function (root, f) { if (typeof module === 'object' && module.exports) module.exports = f(require('./rules')); else root.FlagForge = f(root.Rules); })(typeof self !== 'undefined' ? self : this, function (Rules) {
  'use strict';
  class Client {
    constructor(o) {
      this.baseUrl = (o.baseUrl || '').replace(/\/$/, ''); this.key = o.key; this.context = o.context || {};
      this.mode = o.mode || (String(o.key).startsWith('sdk-') ? 'server' : 'client');
      this.values = {}; this.ruleset = null; this.listeners = { change: [], ready: [], error: [] }; this.counts = new Map(); this.closed = false;
      this.stream = o.stream !== false;
    }
    on(ev, fn) { (this.listeners[ev] ||= []).push(fn); return () => { this.listeners[ev] = this.listeners[ev].filter(x => x !== fn); }; }
    emit(ev, ...a) { for (const fn of this.listeners[ev] || []) { try { fn(...a); } catch (e) { console.error(e); } } }
    async req(path, body) {
      const r = await fetch(this.baseUrl + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + this.key, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      if (!r.ok) throw new Error(`FlagForge ${r.status}: ${(await r.json().catch(() => ({}))).error || r.statusText}`); return r.json();
    }
    async refresh() {
      const before = JSON.stringify(this.snapshot());
      if (this.mode === 'server') this.ruleset = await this.req('/sdk/ruleset');
      else this.values = (await this.req('/sdk/evaluate', { context: this.context, withReasons: true })).flags;
      const after = this.snapshot(), prev = JSON.parse(before), changed = Object.keys({ ...prev, ...after }).filter(k => JSON.stringify(prev[k]) !== JSON.stringify(after[k]));
      if (changed.length) this.emit('change', changed);
    }
    snapshot() { const out = {}; for (const k of this.keys()) out[k] = this.variationDetail(k, null, this.context, false).value; return out; }
    keys() { return this.mode === 'server' ? Object.keys(this.ruleset?.flags || {}) : Object.keys(this.values); }
    variationDetail(key, fallback, ctx = this.context, track = true) {
      if (this.mode === 'server') {
        const f = this.ruleset?.flags[key]; if (!f) return { value: fallback, reason: { kind: 'ERROR', error: 'FLAG_NOT_FOUND' } };
        const r = Rules.evaluate(f, this.ruleset.environment, ctx, this.ruleset.segments);
        if (track && r.variation != null) { const k = key + '|' + r.variation; this.counts.set(k, (this.counts.get(k) || 0) + 1); }
        return r.value === null ? { ...r, value: fallback } : r;
      }
      const v = this.values[key]; return v ? v : { value: fallback, reason: { kind: 'ERROR', error: 'FLAG_NOT_FOUND' } };
    }
    variation(key, fallback, ctx) { return this.variationDetail(key, fallback, ctx).value; }
    allFlags() { return this.snapshot(); }
    async identify(context) { this.context = context; await this.refresh(); }
    async flushEvents() {
      if (this.mode !== 'server' || !this.counts.size) return;
      const counts = [...this.counts].map(([k, count]) => { const i = k.lastIndexOf('|'); return { flag: k.slice(0, i), variation: +k.slice(i + 1), count }; });
      this.counts.clear(); await this.req('/sdk/events', { counts }).catch(e => this.emit('error', e));
    }
    connect() {
      if (!this.stream || this.closed) return;
      const url = `${this.baseUrl}/sdk/stream?key=${encodeURIComponent(this.key)}`;
      const onChange = () => { clearTimeout(this.deb); this.deb = setTimeout(() => this.refresh().catch(e => this.emit('error', e)), 50); };
      if (typeof EventSource !== 'undefined') {
        this.es = new EventSource(url); this.es.addEventListener('change', onChange);
        this.es.addEventListener('hello', () => { this.connected = true; this.emit('connection', true); });
        this.es.onerror = () => { this.connected = false; this.emit('connection', false); };
      } else { // Node: read the SSE stream with fetch, reconnect with backoff
        const ctrl = this.ctrl = new AbortController(); let delay = 1000;
        const run = async () => {
          while (!this.closed) {
            try {
              const r = await fetch(url, { signal: ctrl.signal }); const reader = r.body.getReader(), dec = new TextDecoder(); let buf = ''; delay = 1000;
              this.connected = true; this.emit('connection', true);
              for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const msg = buf.slice(0, i); buf = buf.slice(i + 2); if (msg.includes('event: change')) onChange(); } }
            } catch (e) { if (this.closed) return; }
            this.connected = false; this.emit('connection', false);
            await new Promise(r => setTimeout(r, delay)); delay = Math.min(30000, delay * 2);
            await this.refresh().catch(() => {});
          }
        };
        run();
      }
    }
    close() { this.closed = true; this.es?.close(); this.ctrl?.abort(); clearInterval(this.flushTimer); return this.flushEvents(); }
  }
  async function init(o) {
    const c = new Client(o); await c.refresh(); c.connect();
    if (c.mode === 'server') { c.flushTimer = setInterval(() => c.flushEvents(), o.flushInterval || 10000); c.flushTimer.unref?.(); }
    c.emit('ready'); return c;
  }
  return { init, Client };
});
