/*
 * facts.mjs — the `facts` stream: the local stand-in for the store-and-forward path
 * (contracts/harness-api.md § Edge store monitoring and the offline model, v1.3).
 *
 * Every tick (10 s) it forwards the plc_fact rows after its cursor to the sink, per WorkUnit in seq order,
 * at most FACTS_FORWARD_RATE rows per second of elapsed time. A batch always ends on a complete
 * timestamp, so the cursor (the last forwarded ts) never splits rows that share one: every fact is
 * forwarded exactly once. The cursor lives in sync_state (stream `facts`, window_end = last forwarded
 * ts, rows) and is written only after the sink accepted the batch. While the link is down nothing is
 * forwarded and the backlog grows; on restore it drains at the configured rate.
 * Known limit: a fact written to QuestDB with a ts OLDER than the cursor (a late replay) is not
 * forwarded; the Phase F EdgeFactCursor keys on (WorkUnit, seq) instead.
 */
import { queryPayload, transform } from './files.mjs';

const iso = ms => new Date(ms).toISOString();

export class FactsForwarder {
  constructor({ qdb, sink, link, rate = Number(process.env.FACTS_FORWARD_RATE || 50), everySec = 10, startAt = null, clock = async () => Date.now(), log = () => {} }) {
    Object.assign(this, { qdb, sink, link, rate, everySec, startAt, clock, log });
    this.cursor = null;
    this.lastTick = null;
    this.lastRun = null;
    this.lastPushAt = null;
    this.catchUp = null;
    this.downSeen = false;
    this.timer = null;
    this.busy = false;
  }

  async init() {
    const rows = await this.qdb.query(queryPayload('watermarks', {}));
    const r = rows.find(x => x.stream === 'facts');
    if (r) { this.cursor = Date.parse(r.window_end); }
    else {
      const now = await this.clock();
      this.cursor = this.startAt ?? (now - 3600000);
    }
  }

  async backlog() {
    const r = await this.qdb.query(queryPayload('facts_backlog', { cursor: iso(this.cursor) }));
    return { rows: Number(r[0]?.n || 0), oldest: r[0]?.oldest || null };
  }

  /* one forwarding step; elapsedSec = the time this tick stands for (the rate budget) */
  async tick({ elapsedSec } = {}) {
    if (this.busy) { return this.lastRun; }
    this.busy = true;
    const t0 = Date.now();
    const el = elapsedSec ?? (this.lastTick ? Math.min(this.everySec * 3, (t0 - this.lastTick) / 1000) : this.everySec);
    this.lastTick = t0;
    const res = { at: new Date().toISOString(), ok: true, windows: 0, rows: 0, ms: 0, message: null, windowStart: iso(this.cursor), windowEnd: iso(this.cursor) };
    try {
      const st = await this.link.state();
      if (!st.up) {
        this.downSeen = true;
        Object.assign(res, { ok: false, message: 'link down (' + st.source + '): holding ' + (await this.backlog()).rows + ' facts' });
        return res;
      }
      const budget = Math.max(1, Math.floor(this.rate * el));
      let rows = await this.qdb.query(queryPayload('facts_forward', { cursor: iso(this.cursor), limit: budget + 1 }));
      if (rows.length > budget) {
        /* end the batch on a complete timestamp: drop the trailing rows that share the last ts */
        const lastTs = rows[budget].ts;
        let k = budget;
        while (k > 0 && rows[k - 1].ts === lastTs) { k--; }
        if (k > 0) { rows = rows.slice(0, k); }
        else {
          /* one timestamp holds more than a budget: send that whole timestamp (never split it) */
          const all = await this.qdb.query(queryPayload('facts_forward', { cursor: iso(this.cursor), limit: budget * 100 + 1 }));
          rows = all.filter(r => r.ts === lastTs);
        }
      }
      if (!rows.length) { res.message = 'up to date'; this.finishCatchUp(0); return res; }
      const records = rows.map(r => {
        let payload = r.payload;
        try { payload = JSON.parse(r.payload); } catch { /* keep text */ }
        return { id: r.fact_id, workunit: r.workunit, seq: Number(r.seq), type: r.type, occurredAt: r.ts, payload };
      });
      const from = this.cursor;
      const to = Date.parse(rows[rows.length - 1].ts);
      await this.link.assertUp();
      this.sink.push({ stream: 'facts', windowStart: iso(from), windowEnd: iso(to), runId: 'facts', records });
      const ilp = await transform('ilp_sync_state', { ts: iso(Math.max(Date.now(), to)), stream: 'facts', windowStart: iso(from), windowEnd: iso(to), rows: records.length, ok: true, message: null, runId: 'facts' });
      await this.qdb.writeRaw({ data: ilp.data });
      this.cursor = to;
      this.lastPushAt = new Date().toISOString();
      Object.assign(res, { windows: 1, rows: records.length, windowStart: iso(from), windowEnd: iso(to) });
      /* catch-up bookkeeping: a drain after the link was down */
      if (this.downSeen && !(this.catchUp && this.catchUp.finishedAt === null)) {
        this.catchUp = { from: iso(from), to: iso(to), windows: 0, rows: 0, startedAt: new Date().toISOString(), finishedAt: null };
        this.downSeen = false;
      }
      if (this.catchUp && this.catchUp.finishedAt === null) {
        this.catchUp.to = iso(to); this.catchUp.windows += 1; this.catchUp.rows += records.length;
      }
      this.finishCatchUp((await this.backlog()).rows);
    } catch (e) {
      Object.assign(res, { ok: false, message: e.message });
    } finally {
      res.ms = Date.now() - t0;
      this.lastRun = res;
      this.busy = false;
    }
    return res;
  }

  finishCatchUp(waiting) {
    if (this.catchUp && this.catchUp.finishedAt === null && waiting === 0) { this.catchUp.finishedAt = new Date().toISOString(); }
  }

  async stream() {
    const now = await this.clock();
    const b = await this.backlog();
    return {
      stream: 'facts', watermark: iso(this.cursor), lagSec: Math.round((now - this.cursor) / 1000),
      lastRun: this.lastRun, pendingWindows: b.rows > 0 ? 1 : 0, waitingRows: b.rows, lastCatchUp: this.catchUp
    };
  }

  schedule() {
    this.stop();
    const run = async () => { try { await this.tick(); } catch (e) { this.log('[facts] ' + e.message); } this.timer = setTimeout(run, this.everySec * 1000); };
    this.timer = setTimeout(run, 1000);
  }

  stop() { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }
}
