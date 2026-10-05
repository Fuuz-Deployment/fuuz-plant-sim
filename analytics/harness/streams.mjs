/*
 * streams.mjs — the 5-minute push streams with watermarks (data-classes.md § 5-minute push, PLAN §9).
 *
 * Every run, per stream:  window = [wm, end) with end = floor5(min(now − 2 min, wm + maxChunk)).
 *   health     evaluate (pipeline.mjs) at tEval = end — or at floor5(now − 2 min) while the sink is
 *              offline, so the local view keeps moving — and write asset_health (the outbox); then push
 *              what asset_health recorded in (wm, end]: signal actions (latest per id) + health snapshots.
 *   usage      usage_counters.sql at end → usage_push.jsonata.
 *   aggregate  aggregate_5m.sql over [wm, end) → aggregate_push.jsonata.
 *   quality    quality_uow.sql over [wm, end) → quality_push.jsonata.
 * Then push to the sink; ONLY if that succeeds, write sync_state ok=true (the new watermark). A failed
 * push writes ok=false and the watermark holds; the next runs catch up in maxChunk steps. The number of
 * queries per run is fixed (no per-tag loops). JS here only orchestrates; logic is in sql/ + jsonata/.
 */
import { queryPayload, transform } from './files.mjs';
import { runContext } from './sqlfile.mjs';
import { healthFeatures, healthPrev, evaluateHealth } from './pipeline.mjs';
import { Link } from './link.mjs';

export const STREAMS = ['health', 'usage', 'aggregate', 'quality'];
const FIVE = 300000;
export const floor5 = ms => Math.floor(ms / FIVE) * FIVE;
const iso = ms => new Date(ms).toISOString();

export class Harness {
  /*
   * opts: { qdb, sink, cfg (plant config), clock: async () => ms (sim time), maxChunkMin = 60,
   *         everySec = 300, startAt (ms: watermark when a stream has none), log, fastCatchUp }
   */
  constructor(opts) {
    Object.assign(this, { maxChunkMin: 60, everySec: 300, log: () => {}, fastCatchUp: false }, opts);
    if (!this.link) { this.link = new Link({ sink: this.sink, netctlUrl: null }); }
    this.lastPushAt = new Map();
    this.wm = new Map();
    this.lastRun = new Map();
    this.catchUp = new Map();
    this.offlineSeen = new Map();
    this.running = false;
    this.timer = null;
    this.nextRunAt = null;
    this.lastEvalTs = null;
    this.runSeq = 0;
  }

  async init() {
    await this.qdb.applyDdl();
    const rows = await this.qdb.query(queryPayload('watermarks', {}));
    for (const r of rows) { this.wm.set(r.stream, Date.parse(r.window_end)); }
    const le = await this.qdb.query({ query: 'SELECT max(ts) ts FROM asset_health', parameters: [] });
    this.lastEvalTs = le[0]?.ts ? Date.parse(le[0].ts) : null;
  }

  async now() { return this.clock(); }

  watermark(stream, now) {
    if (this.wm.has(stream)) { return this.wm.get(stream); }
    const start = this.startAt ?? floor5(now - 3600000);
    return floor5(start);
  }

  window(stream, now) {
    const wm = this.watermark(stream, now);
    const end = floor5(Math.min(now - 120000, wm + this.maxChunkMin * 60000));
    return { wm, end, windows: Math.max(0, (end - wm) / FIVE) };
  }

  async writeSync({ stream, ws, we, rows, ok, message, runId, now }) {
    const ilp = await transform('ilp_sync_state', { ts: iso(Math.max(Date.now(), now)), stream, windowStart: iso(ws), windowEnd: iso(we), rows, ok, message: message ?? null, runId });
    await this.qdb.writeRaw({ data: ilp.data });
  }

  /* compute the payload of one stream window; health also evaluates + writes asset_health */
  async compute(stream, { wm, end, now, runId, linkDown = false }) {
    const ctx = runContext({ tEval: end, windowStart: wm, windowEnd: end });
    const cfg = this.cfg;
    if (stream === 'health') {
      const evalT = linkDown ? floor5(now - 120000) : end;
      let evaluated = 0;
      if (evalT > wm && (this.lastEvalTs === null || evalT > this.lastEvalTs)) {
        const t = iso(evalT);
        const [features, prev] = await Promise.all([healthFeatures(this.qdb, t), healthPrev(this.qdb, t)]);
        const out = await evaluateHealth({ cfg, tEval: evalT, runId, features, prev });
        const ilp = await transform('ilp_asset_health', { rows: out.rows });
        await this.qdb.writeRaw({ data: ilp.data });
        await this.qdb.waitApplied('asset_health');
        this.lastEvalTs = evalT;
        evaluated = out.rows.length;
      }
      if (linkDown) { return { evaluated, records: [], snapshots: [] }; }
      const rows = await this.qdb.query(queryPayload('health_push', ctx));
      const p = await transform('health_push', { ctx, cfg: { assets: cfg.assets }, rows });
      return { evaluated, records: p?.signals || [], snapshots: p?.snapshots || [] };
    }
    if (stream === 'usage') {
      const rows = await this.qdb.query(queryPayload('usage_counters', ctx));
      const p = await transform('usage_push', { ctx, cfg: { counters: cfg.counters, usage: cfg.usage }, rows });
      return { records: p?.records || [] };
    }
    if (stream === 'aggregate') {
      const rows = await this.qdb.query(queryPayload('aggregate_5m', ctx));
      const p = await transform('aggregate_push', { ctx, cfg: { push5m: cfg.push5m }, rows });
      return { records: p?.records || [] };
    }
    if (stream === 'quality') {
      const rows = await this.qdb.query(queryPayload('quality_uow', ctx));
      const p = await transform('quality_push', { ctx, rows });
      return { records: p?.records || [] };
    }
    throw new Error('unknown stream ' + stream);
  }

  async runStream(stream, now, runId) {
    const t0 = Date.now();
    const { wm, end, windows } = this.window(stream, now);
    const res = { at: new Date().toISOString(), ok: true, windows: 0, rows: 0, ms: 0, message: null, windowStart: iso(wm), windowEnd: iso(end) };
    const linkDown = !(await this.link.state()).up;
    if (windows <= 0) {
      res.message = 'up to date';
      if (stream === 'health' && linkDown) {
        /* nothing to push, but keep the local evaluation moving */
        try { await this.compute(stream, { wm, end: wm, now, runId, linkDown }); } catch (e) { res.ok = false; res.message = e.message; }
      }
      res.ms = Date.now() - t0;
      this.lastRun.set(stream, res);
      return res;
    }
    try {
      const out = await this.compute(stream, { wm, end, now, runId, linkDown });
      const n = out.records.length + (out.snapshots?.length || 0);
      try {
        await this.link.assertUp();
        this.sink.push({ stream, windowStart: iso(wm), windowEnd: iso(end), runId, records: out.records, snapshots: out.snapshots || [] });
      } catch (e) {
        this.offlineSeen.set(stream, true);
        await this.writeSync({ stream, ws: wm, we: end, rows: n, ok: false, message: e.message, runId, now });
        Object.assign(res, { ok: false, message: e.message + (out.evaluated ? ' (evaluated ' + out.evaluated + ' rows locally)' : '') });
        res.ms = Date.now() - t0;
        this.lastRun.set(stream, res);
        return res;
      }
      await this.writeSync({ stream, ws: wm, we: end, rows: n, ok: true, message: null, runId, now });
      this.wm.set(stream, end);
      this.lastPushAt.set(stream, new Date().toISOString());
      Object.assign(res, { windows, rows: n, message: out.evaluated !== undefined ? 'evaluated ' + out.evaluated : null });
      this.trackCatchUp(stream, { wm, end, windows, rows: n, now });
    } catch (e) {
      Object.assign(res, { ok: false, message: e.message });
      this.log('[harness] ' + stream + ' failed: ' + e.message);
    }
    res.ms = Date.now() - t0;
    this.lastRun.set(stream, res);
    return res;
  }

  trackCatchUp(stream, { wm, end, windows, rows, now }) {
    const pending = this.window(stream, now).windows;
    let c = this.catchUp.get(stream);
    if (this.offlineSeen.get(stream) && windows > 1 && !(c && c.finishedAt === null)) {
      c = { from: iso(wm), to: iso(end), windows: 0, rows: 0, startedAt: new Date().toISOString(), finishedAt: null };
      this.catchUp.set(stream, c);
    }
    if (c && c.finishedAt === null) {
      c.to = iso(end); c.windows += windows; c.rows += rows;
      if (pending <= 1) { c.finishedAt = new Date().toISOString(); this.offlineSeen.set(stream, false); }
    } else if (pending <= 1) {
      this.offlineSeen.set(stream, false);
    }
  }

  async run(streams = STREAMS) {
    if (this.running) { throw Object.assign(new Error('a run is already in progress'), { status: 409 }); }
    this.running = true;
    try {
      const now = await this.now();
      const runId = 'r' + (++this.runSeq) + '-' + iso(floor5(now));
      const out = {};
      for (const s of streams) { out[s] = await this.runStream(s, now, runId); }
      return out;
    } finally { this.running = false; }
  }

  /* run back-to-back until every stream is within one window of now (used by catch-up / scoring) */
  async drain({ maxRuns = 10000, streams = STREAMS, onRun } = {}) {
    for (let k = 0; k < maxRuns; k++) {
      const r = await this.run(streams);
      if (onRun) { onRun(r, k); }
      const now = await this.now();
      if (streams.every(s => this.window(s, now).windows <= 0)) { return k + 1; }
      if (Object.values(r).some(x => !x.ok)) { return k + 1; }
    }
    return maxRuns;
  }

  async streams() {
    const now = await this.now();
    return STREAMS.map(s => {
      const wm = this.wm.has(s) ? this.wm.get(s) : null;
      const w = this.window(s, now);
      return {
        stream: s, watermark: wm === null ? null : iso(wm), lagSec: wm === null ? null : Math.round((now - wm) / 1000),
        lastRun: this.lastRun.get(s) || null,
        pendingWindows: Math.max(0, Math.floor((floor5(now - 120000) - w.wm) / FIVE)),
        lastCatchUp: this.catchUp.get(s) || null
      };
    });
  }

  schedule() {
    this.stopSchedule();
    const tick = async () => {
      this.nextRunAt = null;
      try {
        if (this.fastCatchUp) { await this.drain(); } else { await this.run(); }
      } catch (e) { this.log('[harness] run: ' + e.message); }
      this.nextRunAt = new Date(Date.now() + this.everySec * 1000).toISOString();
      this.timer = setTimeout(tick, this.everySec * 1000);
    };
    this.nextRunAt = new Date(Date.now() + 2000).toISOString();
    this.timer = setTimeout(tick, 2000);
  }

  stopSchedule() { if (this.timer) { clearTimeout(this.timer); this.timer = null; } this.nextRunAt = null; }

  /* signals mesIsa95 holds (the sink) and the ones computed but not yet delivered */
  async signals() {
    const open = this.sink.openSignals();
    let pending = [];
    /* everything asset_health recorded after the health watermark has not been delivered yet */
    const now = await this.now();
    const wm = this.watermark('health', now);
    const end = Math.max(now, this.lastEvalTs ?? 0) + 86400000;
    {
      const ctx = runContext({ tEval: end, windowStart: wm, windowEnd: end });
      const rows = await this.qdb.query(queryPayload('health_push', ctx));
      const p = await transform('health_push', { ctx, cfg: { assets: this.cfg.assets }, rows });
      pending = (p?.signals || []).filter(s => {
        const have = this.sink.records.health.get(s.id);
        return !have || have.updatedAt !== s.updatedAt || have.state !== s.state;
      });
    }
    return { open, pending };
  }
}
