/*
 * writer.mjs — ILP over HTTP to QuestDB with a BOUNDED buffer.
 *
 *   POST <QDB_HTTP>/write?precision=ms   body = newline-separated ILP lines   → 204 on success
 *
 * - Batching: a flush is attempted every flushMs (default 1000) or as soon as batchRows lines are
 *   waiting, whichever comes first. One request in flight at a time, so order is preserved.
 * - QuestDB down / 5xx / timeout: the batch goes back to the FRONT of the buffer and the writer
 *   backs off exponentially (backoffMinMs → backoffMaxMs, with jitter). Nothing is lost while the
 *   buffer has room.
 * - Bounded memory: two queues. Event-class rows (facts, events, quality, alarms) have their own
 *   cap and are flushed first; raw signals are dropped OLDEST-FIRST when their cap is reached.
 *   Every dropped row is counted per table, and the first drop of an outage is logged loudly.
 * - 400 (a malformed line or a type clash) would otherwise block the queue forever: the batch is
 *   bisected until the bad line(s) are isolated, those are dropped as "rejected" (counted, logged
 *   with the server's message) and the rest are written.
 */
class Deque {
  constructor() { this.a = []; this.h = 0; }
  get length() { return this.a.length - this.h; }
  push(x) { this.a.push(x); }
  shift() { if (this.h >= this.a.length) { return undefined; } const x = this.a[this.h]; this.a[this.h++] = undefined; this.compact(); return x; }
  take(n) { const out = this.a.slice(this.h, this.h + n); this.h += out.length; this.compact(); return out; }
  unshiftAll(items) { this.a = items.concat(this.a.slice(this.h)); this.h = 0; }
  compact() { if (this.h > 4096 && this.h * 2 > this.a.length) { this.a = this.a.slice(this.h); this.h = 0; } }
}

const RATE_WINDOW_MS = 10000;

export class IlpWriter {
  constructor({
    url, batchRows = 5000, flushMs = 1000, maxSignalRows = 200000, maxEventRows = 50000,
    backoffMinMs = 500, backoffMaxMs = 30000, timeoutMs = 10000, log = console, fetchImpl = globalThis.fetch
  }) {
    this.url = url.replace(/\/$/, '') + '/write?precision=ms';
    Object.assign(this, { batchRows, flushMs, maxSignalRows, maxEventRows, backoffMinMs, backoffMaxMs, timeoutMs, log, fetchImpl });
    this.signals = new Deque();
    this.events = new Deque();
    this.inflight = false;
    this.timer = null;
    this.lastAttempt = 0;
    this.nextRetryAt = 0;
    this.backoffMs = 0;
    this.consecutiveFailures = 0;
    this.up = null;
    this.lastFlush = null;            /* {at, rows, ms} of the last successful POST */
    this.lastError = null;            /* {at, message, status?} */
    this.highWater = 0;
    this.written = {};                /* table → rows written */
    this.dropped = {};                /* table → rows dropped because the buffer was full */
    this.rejected = {};               /* table → rows QuestDB refused (400) */
    this.dropLogged = false;
    this.rateLog = [];                /* [{t, table, n}] for rows/s */
    this.gate = () => true;           /* the collector closes it until the DDL is applied */
  }

  get depth() { return this.signals.length + this.events.length; }

  /* line: ILP text without newline; table: its measurement (for per-table accounting). */
  push(table, line) {
    const isSignal = table === 'signal_raw';
    const q = isSignal ? this.signals : this.events;
    const cap = isSignal ? this.maxSignalRows : this.maxEventRows;
    if (q.length >= cap) {
      const old = q.shift();
      this.dropped[old.t] = (this.dropped[old.t] || 0) + 1;
      if (!this.dropLogged) {
        this.dropLogged = true;
        this.log.error(`[collector] buffer FULL (${isSignal ? 'signals' : 'events'} cap ${cap}): dropping oldest rows until QuestDB accepts writes again`);
      }
    }
    q.push({ t: table, l: line });
    if (this.depth > this.highWater) { this.highWater = this.depth; }
    if (this.depth >= this.batchRows) { this.kick(); }
  }

  start() {
    if (!this.timer) { this.timer = setInterval(() => this.kick(), Math.min(200, this.flushMs)); this.timer.unref?.(); }
    return this;
  }

  async stop({ drain = true, timeoutMs = 5000 } = {}) {
    clearInterval(this.timer); this.timer = null;
    if (!drain || !this.gate()) { return; }
    const until = Date.now() + timeoutMs;
    while (this.depth && Date.now() < until) {
      if (!this.inflight) { const ok = await this.flush(); if (!ok) { break; } } else { await new Promise(r => setTimeout(r, 20)); }
    }
  }

  kick() {
    if (this.inflight || !this.depth || !this.gate()) { return; }
    const now = Date.now();
    if (now < this.nextRetryAt) { return; }
    if (this.depth >= this.batchRows || now - this.lastAttempt >= this.flushMs) { this.flush(); }
  }

  /* One batch: event rows first (they are the reconciliation-critical ones), then signals. */
  async flush() {
    if (this.inflight || !this.depth) { return true; }
    this.inflight = true;
    this.lastAttempt = Date.now();
    const batch = this.events.take(this.batchRows);
    if (batch.length < this.batchRows) { batch.push(...this.signals.take(this.batchRows - batch.length)); }
    try {
      const res = await this.post(batch);
      if (res.ok) { this.success(batch, res.ms); return true; }
      if (res.status === 400) { await this.bisect(batch, res.message); return true; }
      this.failure(batch, res.message, res.status);
      return false;
    } catch (e) {
      this.failure(batch, e.message);
      return false;
    } finally {
      this.inflight = false;
    }
  }

  async post(batch) {
    const t0 = Date.now();
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const r = await this.fetchImpl(this.url, { method: 'POST', body: batch.map(x => x.l).join('\n') + '\n', signal: ac.signal, headers: { 'content-type': 'text/plain' } });
      const ms = Date.now() - t0;
      if (r.status === 204 || r.status === 200) { await r.arrayBuffer?.().catch(() => {}); return { ok: true, ms }; }
      let message = '';
      try { message = await r.text(); } catch { /* ignore */ }
      try { message = JSON.parse(message).message || message; } catch { /* plain text */ }
      return { ok: false, status: r.status, message: ('HTTP ' + r.status + ' ' + message).slice(0, 500) };
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? 'timeout after ' + this.timeoutMs + ' ms' : (e.cause?.code || e.message));
    } finally { clearTimeout(to); }
  }

  success(batch, ms) {
    const at = Date.now();
    const per = {};
    for (const x of batch) { per[x.t] = (per[x.t] || 0) + 1; }
    for (const [t, n] of Object.entries(per)) {
      this.written[t] = (this.written[t] || 0) + n;
      this.rateLog.push({ t: at, table: t, n });
    }
    this.lastFlush = { at: new Date(at).toISOString(), rows: batch.length, ms };
    if (this.up === false) { this.log.log(`[collector] QuestDB writes recovered after ${this.consecutiveFailures} failed attempt(s); draining ${this.depth} buffered rows`); }
    this.up = true;
    this.consecutiveFailures = 0;
    this.backoffMs = 0;
    this.nextRetryAt = 0;
    this.dropLogged = false;
  }

  failure(batch, message, status) {
    /* back to the FRONT, in order */
    const ev = batch.filter(x => x.t !== 'signal_raw');
    const sg = batch.filter(x => x.t === 'signal_raw');
    if (ev.length) { this.events.unshiftAll(ev); }
    if (sg.length) { this.signals.unshiftAll(sg); }
    /* re-apply the caps (a failed batch put back must not grow memory past them) */
    while (this.signals.length > this.maxSignalRows) { const o = this.signals.shift(); this.dropped[o.t] = (this.dropped[o.t] || 0) + 1; }
    while (this.events.length > this.maxEventRows) { const o = this.events.shift(); this.dropped[o.t] = (this.dropped[o.t] || 0) + 1; }
    this.consecutiveFailures++;
    this.backoffMs = Math.min(this.backoffMaxMs, this.backoffMs ? this.backoffMs * 2 : this.backoffMinMs);
    const jitter = Math.round(this.backoffMs * 0.2 * Math.random());
    this.nextRetryAt = Date.now() + this.backoffMs + jitter;
    this.lastError = { at: new Date().toISOString(), message, status: status ?? null };
    if (this.up !== false || this.consecutiveFailures % 10 === 1) {
      this.log.error(`[collector] QuestDB write failed (${message}); ${this.depth} rows buffered, retry in ${this.backoffMs + jitter} ms`);
    }
    this.up = false;
  }

  /* Split a 400'd batch until the offending lines are isolated. Transient errors mid-way requeue
     what is left and fall back to the normal backoff. */
  async bisect(batch, firstMessage) {
    const stack = [batch];
    let message = firstMessage;
    while (stack.length) {
      const part = stack.shift();
      if (part.length === 1) {
        const x = part[0];
        this.rejected[x.t] = (this.rejected[x.t] || 0) + 1;
        this.lastError = { at: new Date().toISOString(), message, status: 400 };
        this.log.error(`[collector] QuestDB rejected a ${x.t} row and it was dropped: ${message}\n    ${x.l.slice(0, 300)}`);
        continue;
      }
      const mid = part.length >> 1;
      const halves = [part.slice(0, mid), part.slice(mid)];
      for (let i = 0; i < halves.length; i++) {
        const half = halves[i];
        let res;
        try { res = await this.post(half); } catch (e) { res = { ok: false, status: 0, message: e.message }; }
        if (res.ok) { this.success(half, res.ms); continue; }
        if (res.status === 400) { message = res.message; stack.push(half); continue; }
        /* transient: requeue this half, the untried one and everything still on the stack */
        const rest = [...halves.slice(i), ...stack.splice(0)].flat();
        this.failure(rest, res.message, res.status);
        return;
      }
    }
  }

  rates() {
    const now = Date.now();
    while (this.rateLog.length && this.rateLog[0].t < now - RATE_WINDOW_MS) { this.rateLog.shift(); }
    const per = {};
    let total = 0;
    for (const r of this.rateLog) { per[r.table] = (per[r.table] || 0) + r.n; total += r.n; }
    const sec = RATE_WINDOW_MS / 1000;
    return { windowSec: sec, total: +(total / sec).toFixed(1), byTable: Object.fromEntries(Object.entries(per).map(([k, v]) => [k, +(v / sec).toFixed(1)])) };
  }

  stats() {
    const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
    return {
      url: this.url,
      up: this.up,
      lastFlush: this.lastFlush,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
      backoffMs: this.backoffMs,
      nextRetryAt: this.nextRetryAt ? new Date(this.nextRetryAt).toISOString() : null,
      buffer: {
        rows: this.depth, signalRows: this.signals.length, eventRows: this.events.length,
        maxSignalRows: this.maxSignalRows, maxEventRows: this.maxEventRows, highWater: this.highWater
      },
      written: { total: sum(this.written), byTable: { ...this.written } },
      dropped: { total: sum(this.dropped), byTable: { ...this.dropped } },
      rejected: { total: sum(this.rejected), byTable: { ...this.rejected } },
      rowsPerSec: this.rates()
    };
  }
}
