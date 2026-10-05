/*
 * ingest.mjs — edge store monitoring: GET /ingest and GET /offline-budget
 * (contracts/harness-api.md § Edge store monitoring and the offline model, v1.3).
 *
 * Every figure is measured from QuestDB (tables(), table_partitions(), wal_tables(), signal_raw,
 * sync_state, plc_fact), the volume (statfs) or the harness's own forwarding state; nothing is configured.
 * This is harness-side observability, not 5-minute flow logic: the SQL lives here, next to the probes
 * (in Phase F the gateway's own metrics replace it).
 */
import fs from 'node:fs';
import { computeBudget, STREAM_SOURCES } from './budget.mjs';

const iso = ms => new Date(ms).toISOString();
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TTL_DAYS = { HOUR: 1 / 24, DAY: 1, WEEK: 7, MONTH: 30, YEAR: 365 };
const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
const DAY = 86400000;

export class IngestMonitor {
  /* harness: the 5-minute Harness · facts: FactsForwarder · link: Link · volumePath: '/qdb' */
  constructor({ qdb, harness = null, facts = null, link = null, volumePath = process.env.QDB_VOLUME || '/qdb', metricsUrl = process.env.QDB_METRICS_URL ?? 'http://questdb:9003/metrics' }) {
    Object.assign(this, { qdb, harness, facts, link, volumePath, metricsUrl });
    this.samples = [];   /* [{ at: wall ms, rows: {table: n} }] */
    this.timer = null;
  }

  async tablesMeta() {
    return this.qdb.query({ query: 'SELECT table_name, ttlValue, ttlUnit, partitionBy, matView, table_row_count, table_min_timestamp, table_max_timestamp, table_suspended FROM tables()', parameters: [] });
  }

  async sample() {
    const meta = await this.tablesMeta();
    this.samples.push({ at: Date.now(), rows: Object.fromEntries(meta.map(t => [t.table_name, Number(t.table_row_count)])) });
    if (this.samples.length > 12) { this.samples.shift(); }
    return meta;
  }

  startSampling(everyMs = 10000) { this.stopSampling(); this.timer = setInterval(() => { this.sample().catch(() => {}); }, everyMs); }
  stopSampling() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  /* rows/s per table from the oldest and newest samples at least 1 s apart (a second sample is taken
     when there is none yet). TTL partition drops make a count go down; that is clamped to 0. */
  async rates() {
    if (!this.samples.length) { await this.sample(); }
    if (Date.now() - this.samples[0].at < 1000) { await new Promise(r => setTimeout(r, 1000 - (Date.now() - this.samples[0].at))); }
    await this.sample();
    const a = this.samples[0], b = this.samples[this.samples.length - 1];
    const dt = (b.at - a.at) / 1000;
    const out = {};
    for (const [t, n] of Object.entries(b.rows)) { out[t] = dt > 0 ? Math.max(0, (n - (a.rows[t] ?? n)) / dt) : 0; }
    return { perTable: out, windowSec: Math.round(dt * 10) / 10 };
  }

  async tableDetail(t) {
    const name = t.table_name;
    if (!NAME.test(name)) { return null; }
    const parts = await this.qdb.query({ query: `SELECT name, numRows, diskSize, minTimestamp, maxTimestamp FROM table_partitions('${name}')`, parameters: [] });
    const bytes = parts.reduce((s, p) => s + Number(p.diskSize || 0), 0);
    const rows = Number(t.table_row_count || 0);
    let byDay;
    if (t.partitionBy === 'DAY') {
      byDay = parts.map(p => ({ day: String(p.name).slice(0, 10), rows: Number(p.numRows), bytes: Number(p.diskSize) }));
    } else {
      /* MONTH/NONE partitions: rows per day measured, bytes apportioned by rows */
      const d = t.table_max_timestamp ? await this.qdb.query({ query: `SELECT ts, count() n FROM "${name}" WHERE ts >= dateadd('d', -14, $1) SAMPLE BY 1d ALIGN TO CALENDAR`, parameters: [{ value: t.table_max_timestamp }] }) : [];
      byDay = d.map(x => ({ day: String(x.ts).slice(0, 10), rows: Number(x.n), bytes: rows > 0 ? Math.round(bytes * Number(x.n) / rows) : 0 }));
    }
    const ttl = num(t.ttlValue) > 0 ? num(t.ttlValue) * (TTL_DAYS[t.ttlUnit] ?? 1) : null;
    return { table: name, rows, bytes, ttlDays: ttl, oldest: t.table_min_timestamp || null, newest: t.table_max_timestamp || null, matView: !!t.matView, byDay };
  }

  async latency(newest) {
    if (!newest) { return { p50: null, p95: null, n: 0 }; }
    const where = "FROM signal_raw WHERE ts >= dateadd('m', -1, $1) AND ts <= $1 AND rt IS NOT NULL";
    const c = await this.qdb.query({ query: 'SELECT count() n ' + where, parameters: [{ value: newest }] });
    const n = Number(c[0]?.n || 0);
    if (!n) { return { p50: null, p95: null, n: 0 }; }
    /* QuestDB has no percentile function for signed values: sort and take the k-th row (LIMIT k, k+1) */
    const at = async q => {
      const k = Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1));
      const r = await this.qdb.query({ query: `SELECT (rt::long - ts::long) / 1000.0 lat ${where} ORDER BY lat LIMIT ${k}, ${k + 1}`, parameters: [{ value: newest }] });
      return r[0] ? Math.round(Number(r[0].lat)) : null;
    };
    return { p50: await at(0.5), p95: await at(0.95), n };
  }

  /*
   * QuestDB memory from its Prometheus endpoint (metrics.enabled=true; QDB_METRICS_URL, default
   * http://questdb:9003/metrics). Gauges exposed by 10.0.1 (checked on a local instance):
   *   jvmUsedBytes = questdb_memory_jvm_total − questdb_memory_jvm_free   (heap committed − free)
   *   jvmMaxBytes  = questdb_memory_jvm_max
   *   nativeBytes  = questdb_memory_mem_used    (all native memory QuestDB tracks: malloc + mmap, every memory_tag)
   * null when the endpoint is unreachable or the gauges are missing.
   */
  async memory() {
    if (!this.metricsUrl) { return null; }
    try {
      const r = await fetch(this.metricsUrl, { signal: AbortSignal.timeout(1500) });
      if (!r.ok) { return null; }
      return parseMemoryMetrics(await r.text());
    } catch { return null; }
  }

  volume() {
    try {
      if (!this.volumePath || !fs.existsSync(this.volumePath)) { return null; }
      const s = fs.statfsSync(this.volumePath);
      const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
      return { path: this.volumePath, totalBytes: total, freeBytes: free, usedPct: total ? Math.round((1 - free / total) * 1000) / 10 : null };
    } catch { return null; }
  }

  async forward() {
    const streams = [];
    if (this.harness) {
      const now = await this.harness.now();
      const fwd24 = await this.qdb.query({ query: 'SELECT stream, sum(rows) n FROM sync_state WHERE ok AND window_end >= $1 GROUP BY stream', parameters: [{ value: iso(now - DAY) }] });
      const f24 = Object.fromEntries(fwd24.map(r => [r.stream, Number(r.n)]));
      for (const s of await this.harness.streams()) {
        const wm = this.harness.watermark(s.stream, now);
        const pending = s.pendingWindows > 0;
        let waiting = 0;
        if (pending) {
          const p = [{ value: iso(wm) }, { value: iso(now) }];
          if (s.stream === 'aggregate') { waiting = Number((await this.qdb.query({ query: "SELECT count() n FROM signal_5m WHERE ts >= $1 AND ts < $2 AND signal !~ '^(Events|PLC)/'", parameters: p }))[0].n); }
          else if (s.stream === 'quality') { waiting = Number((await this.qdb.query({ query: 'SELECT count() n FROM quality_measure WHERE ts >= $1 AND ts < $2', parameters: p }))[0].n); }
          else if (s.stream === 'health') { waiting = Number((await this.qdb.query({ query: "SELECT count() n FROM asset_health WHERE ts > $1 AND ts <= $2 AND (indicator = 'health_index' OR detail ~ '\"action\":\"')", parameters: p }))[0].n); }
          else if (s.stream === 'usage') { waiting = this.harness.cfg.counters.length + this.harness.cfg.usage.length; }
        }
        streams.push({ stream: s.stream, watermark: s.watermark, waitingRows: waiting, oldestUnsentAgeSec: pending ? Math.round((now - wm) / 1000) : 0, forwardedRows24h: f24[s.stream] || 0, lastPushAt: this.harness.lastPushAt.get(s.stream) || null });
      }
      if (this.facts) {
        const b = await this.facts.backlog();
        const fr = Number((await this.qdb.query({ query: "SELECT sum(rows) n FROM sync_state WHERE ok AND stream = 'facts' AND window_end >= $1", parameters: [{ value: iso(now - DAY) }] }))[0]?.n || 0);
        streams.push({ stream: 'facts', watermark: iso(this.facts.cursor), waitingRows: b.rows, oldestUnsentAgeSec: b.oldest ? Math.max(0, Math.round((now - Date.parse(b.oldest)) / 1000)) : 0, forwardedRows24h: fr, lastPushAt: this.facts.lastPushAt });
      }
    }
    return { streams, totalWaitingRows: streams.reduce((s, x) => s + x.waitingRows, 0), oldestUnsentAgeSec: streams.reduce((m, x) => Math.max(m, x.oldestUnsentAgeSec), 0) };
  }

  async ingest() {
    const [meta, rates, wal, build] = await Promise.all([
      this.tablesMeta(), this.rates(),
      this.qdb.query({ query: 'SELECT name, suspended, writerTxn, sequencerTxn FROM wal_tables()', parameters: [] }),
      this.qdb.query({ query: 'SELECT build() b', parameters: [] }).catch(() => [])
    ]);
    const tables = [];
    for (const t of meta) { const d = await this.tableDetail(t); if (d) { tables.push(d); } }
    const raw = tables.find(t => t.table === 'signal_raw');
    const base = tables.filter(t => !t.matView);
    const link = this.link ? await this.link.state() : { up: true, source: 'none', since: null };
    return {
      at: new Date().toISOString(),
      link,
      qdb: {
        up: true, version: (String(build[0]?.b || '').match(/QuestDB ([0-9.]+)/) || [])[1] || null,
        tablesBytes: tables.reduce((s, t) => s + t.bytes, 0),
        volume: this.volume(),
        memory: await this.memory(),
        walQueueTxns: wal.reduce((s, w) => s + Math.max(0, Number(w.sequencerTxn) - Number(w.writerTxn)), 0),
        suspendedTables: wal.filter(w => w.suspended).map(w => w.name)
      },
      ingest: {
        rowsPerSec: round2(base.reduce((s, t) => s + (rates.perTable[t.table] || 0), 0)),
        pointsPerSec: round2(rates.perTable.signal_raw || 0),
        sampleWindowSec: rates.windowSec,
        arrivalLatencyMs: await this.latency(raw?.newest),
        byTable: base.map(t => ({ table: t.table, rowsPerSec: round2(rates.perTable[t.table] || 0) }))
      },
      tables: tables.map(({ matView, ...t }) => ({ ...t, view: matView })),
      forward: await this.forward()
    };
  }

  /* GET /offline-budget */
  async budget({ outageH = 24, writeRate = Number(process.env.FACTS_FORWARD_RATE || 50), reserveGb = 2 } = {}) {
    const ing = await this.ingest();
    const assumptions = [];
    const byName = Object.fromEntries(ing.tables.map(t => [t.table, t]));
    /* growth: total bytes per data day over the last complete days (not the first or the newest day) */
    const days = new Map();
    for (const t of ing.tables) { for (const d of t.byDay) { days.set(d.day, (days.get(d.day) || 0) + d.bytes); } }
    /* complete days: the days signal_raw (the bulk of the store) has, minus its first and newest
       (both partial); a day only a small table touched is not a data day */
    const rawDays = (byName.signal_raw?.byDay || []).map(d => d.day).sort();
    const sorted = rawDays.length ? rawDays : [...days.keys()].sort();
    const complete = sorted.slice(1, -1).slice(-3);
    let growth;
    if (complete.length >= 1) {
      growth = complete.reduce((s, d) => s + days.get(d), 0) / complete.length;
      assumptions.push(`growth = mean bytes/day of the last ${complete.length} complete data day(s) (${complete.join(', ')}), all tables`);
    } else {
      const totalRows = ing.tables.reduce((s, t) => s + t.rows, 0);
      const bytesPerRow = totalRows ? ing.qdb.tablesBytes / totalRows : 0;
      growth = bytesPerRow * ing.ingest.rowsPerSec * 86400;
      assumptions.push(`less than one complete day of data: growth extrapolated from the current ${ing.ingest.rowsPerSec} rows/s × ${Math.round(bytesPerRow)} bytes/row`);
    }
    assumptions.push('TTL drops (signal_raw 14 d, signal_1m 30 d, signal_5m 180 d) are not netted out of the growth: disk headroom is conservative');
    const free = ing.qdb.volume ? ing.qdb.volume.freeBytes : null;
    if (free === null) { assumptions.push('QuestDB volume not mounted at ' + this.volumePath + ': disk headroom unknown'); }
    /* stream rates for the catch-up bound */
    const fwd = Object.fromEntries(ing.forward.streams.map(s => [s.stream, s]));
    const rowsPerHour = Object.fromEntries(Object.keys(STREAM_SOURCES).map(s => [s, (fwd[s]?.forwardedRows24h || 0) / 24]));
    assumptions.push('rows per hour per stream = rows forwarded in the last 24 h (sync_state) ÷ 24');
    const factsArrival = (ing.ingest.byTable.find(t => t.table === 'plc_fact')?.rowsPerSec) || (rowsPerHour.facts / 3600);
    const out = computeBudget({
      freeBytes: free, reserveBytes: reserveGb * 1e9, growthBytesPerDay: growth, outageH, writeRate,
      ingestRowsPerSec: ing.ingest.rowsPerSec, scheduleSec: this.harness ? this.harness.everySec || 300 : 300,
      maxChunkMin: this.harness ? this.harness.maxChunkMin : 60,
      retention: Object.entries(STREAM_SOURCES).map(([stream, s]) => ({ stream, source: s.source, ttlDays: byName[s.source]?.ttlDays ?? null, lookbackDays: s.lookbackDays })),
      rowsPerHour, factsArrivalPerSec: factsArrival
    });
    out.assumptions = [...assumptions, ...out.assumptions];
    return out;
  }
}

const round2 = v => Math.round(v * 100) / 100;

/* Prometheus text → { jvmUsedBytes, jvmMaxBytes, nativeBytes } | null (gauge names: see memory()) */
export function parseMemoryMetrics(text) {
  const g = {};
  for (const line of String(text).split('\n')) {
    const m = /^(questdb_memory_(?:jvm_total|jvm_free|jvm_max|mem_used))(?:\{[^}]*\})?\s+([0-9.eE+-]+)/.exec(line);
    if (m) { g[m[1]] = Number(m[2]); }
  }
  const total = g.questdb_memory_jvm_total, free = g.questdb_memory_jvm_free;
  if (![total, free, g.questdb_memory_jvm_max, g.questdb_memory_mem_used].every(Number.isFinite)) { return null; }
  return { jvmUsedBytes: total - free, jvmMaxBytes: g.questdb_memory_jvm_max, nativeBytes: g.questdb_memory_mem_used };
}
