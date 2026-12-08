#!/usr/bin/env node
/*
 * The high-rate feeder (container historian-hf): writes the condition-monitoring model of src/hf-model.mjs into
 * QuestDB's tag_raw table, every sample at 10 Hz by default, in one line-protocol POST a second. This is the raw edge
 * data of the edge data reduction scenario: it stays on-prem, QuestDB drops partitions older than HF_TTL_HOURS, and
 * the edge flow of sims/apps/historian/fuuz-edge sends only per-window aggregates to Fuuz.
 *
 * On start it fills the last HF_BACKFILL_MINUTES (so the first edge run has a full window), or, after a restart, the
 * time it was down (at most HF_TTL_HOURS). The table deduplicates on (ts, tag), so an overlap does no harm.
 *
 * Environment:
 *   QDB_URL / QDB_USER / QDB_PASSWORD   http://historian:9000, admin / quest
 *   HF_ASSETS            8      assets, 12 tags each (1..16: 12..192 tags)
 *   HF_RATE_HZ           10     samples per second per tag
 *   HF_TTL_HOURS         4      raw retention: QuestDB drops hourly partitions older than this (TTL)
 *   HF_BACKFILL_MINUTES  15     how much to fill on first start
 *   HF_SEED              20261203
 *   HF_END               (none) ISO time: fill the backfill up to this instant and stop (tests); no live writing
 *   HF_RESET             0      1: empty tag_raw first
 *   STATUS_PORT          8080   GET /health, GET /status, GET /tags
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHfModel, HF_TABLE } from './hf-model.mjs';
import { line } from './ilp.mjs';
import { questdb } from './questdb.mjs';

const log = (...a) => console.log(new Date().toISOString(), '[hf]', ...a);

export const hfDdl = ttlHours => `CREATE TABLE IF NOT EXISTS ${HF_TABLE} (ts TIMESTAMP, site SYMBOL, asset SYMBOL, tag SYMBOL CAPACITY 512, value DOUBLE, unit SYMBOL, quality SYMBOL) ` +
  `TIMESTAMP(ts) PARTITION BY HOUR TTL ${ttlHours} HOURS WAL DEDUP UPSERT KEYS(ts, tag)`;

export const rawLine = r => line(HF_TABLE, { site: r.site, asset: r.asset, tag: r.tag, unit: r.unit, quality: r.quality }, { value: r.value }, r.ts);

export async function ensureHfSchema(qdb, { ttlHours = 4, reset = false } = {}) {
  await qdb.exec(hfDdl(ttlHours));
  /* TRUNCATE rather than DROP: QuestDB's line-protocol writers keep a dropped table's handle for a while, and the
     first rows written after a DROP and CREATE of the same name were lost (questdb 10.0.1) */
  if (reset) { await qdb.exec(`TRUNCATE TABLE ${HF_TABLE}`); }
  /* an existing table keeps its own TTL: set it to this run's */
  await qdb.exec(`ALTER TABLE ${HF_TABLE} SET TTL ${ttlHours} HOURS`);
}

/* write samples in [from, to), a chunk at a time so a long catch-up does not build one huge request */
export async function fillRaw(qdb, model, from, to, { chunkMs = 10000 } = {}) {
  let rows = 0;
  for (let a = from; a < to; a += chunkMs) {
    const g = model.generate(a, Math.min(to, a + chunkMs));
    if (g.length) { await qdb.write(g.map(rawLine)); }
    rows += g.length;
  }
  return rows;
}

/* wait until tag_raw has applied what was written (QuestDB applies WAL asynchronously) */
export async function rawApplied(qdb, { timeoutMs = 120000 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const [r] = await qdb.rows(`SELECT suspended, writerTxn, sequencerTxn FROM wal_tables() WHERE name = '${HF_TABLE}'`);
    if (r?.suspended) { throw new Error(`WAL table ${HF_TABLE} is suspended`); }
    if (!r || Number(r.writerTxn) >= Number(r.sequencerTxn)) { return; }
    if (Date.now() > until) { throw new Error('timed out waiting for the WAL to apply'); }
    await new Promise(res => setTimeout(res, 200));
  }
}

export async function lastRaw(qdb) {
  const r = await qdb.rows(`SELECT max(ts) AS last FROM ${HF_TABLE}`);
  return r[0]?.last ? Date.parse(r[0].last) : null;
}

export async function runHf(env = process.env) {
  const cfg = {
    url: env.QDB_URL || 'http://historian:9000', user: env.QDB_USER ?? 'admin', password: env.QDB_PASSWORD ?? 'quest',
    assets: Number(env.HF_ASSETS || 8), rateHz: Number(env.HF_RATE_HZ || 10), ttlHours: Math.max(1, Math.floor(Number(env.HF_TTL_HOURS || 4))),
    backfillMinutes: Number(env.HF_BACKFILL_MINUTES ?? 15), seed: env.HF_SEED || '20261203', end: env.HF_END || '',
    reset: env.HF_RESET === '1', port: Number(env.STATUS_PORT ?? 8080)
  };
  const model = createHfModel({ seed: cfg.seed, assets: cfg.assets, rateHz: cfg.rateHz });
  const qdb = questdb(cfg);
  const status = {
    state: 'starting', questdb: cfg.url, table: HF_TABLE, seed: cfg.seed, assets: model.assets.length, tags: model.tags.length,
    rateHz: model.rateHz, rowsPerSecond: model.tags.length * 1000 / model.periodMs, ttlHours: cfg.ttlHours,
    rowsPerDay: Math.round(model.tags.length * 86400000 / model.periodMs), backfill: null, written: 0, lastTs: null, error: null
  };
  const server = http.createServer((req, res) => {
    let u;   /* a malformed request line answers 400 and must not end the process */
    try { u = new URL(req.url, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body, null, 1)); };
    if (u.pathname === '/health') { return send(status.state === 'ready' || status.state === 'live' ? 200 : 503, { state: status.state }); }
    if (u.pathname === '/status' || u.pathname === '/') { return send(200, status); }
    if (u.pathname === '/tags') { return send(200, model.tags); }
    send(404, { error: 'not found' });
  });
  await new Promise(r => server.listen(cfg.port, r));
  log(`status on :${server.address().port}; ${model.tags.length} tags at ${model.rateHz} Hz = ${status.rowsPerSecond} rows/s`);

  while (!(await qdb.ping())) { status.state = 'waiting for QuestDB'; await new Promise(r => setTimeout(r, 2000)); }
  await ensureHfSchema(qdb, cfg);
  const end = cfg.end ? Date.parse(cfg.end) : Date.now();
  const last = await lastRaw(qdb);
  const earliest = end - (last === null ? cfg.backfillMinutes * 60000 : cfg.ttlHours * 3600000);
  let next = Math.floor(Math.max(earliest, last === null ? earliest : last + model.periodMs) / model.periodMs) * model.periodMs;
  if (next < end) {
    status.state = 'backfilling';
    const t0 = Date.now();
    const rows = await fillRaw(qdb, model, next, end);
    status.backfill = { from: new Date(next).toISOString(), to: new Date(end).toISOString(), rows, seconds: Math.round((Date.now() - t0) / 1000) };
    status.written += rows;
    log(`backfill ${status.backfill.from} .. ${status.backfill.to}: ${rows} rows in ${status.backfill.seconds} s`);
    next = Math.ceil(end / model.periodMs) * model.periodMs;
  }
  status.lastTs = new Date(next - model.periodMs).toISOString();
  status.state = 'ready';
  if (cfg.end) { return { server, status, model, qdb }; }

  status.state = 'live';
  let stopped = false;
  const tick = async () => {
    if (stopped) { return; }
    const now = Date.now();
    try {
      if (now > next) {
        const rows = await fillRaw(qdb, model, next, now);
        next = Math.ceil(now / model.periodMs) * model.periodMs;
        status.written += rows;
        status.lastTs = new Date(next - model.periodMs).toISOString();
        status.error = null;
      }
    } catch (e) { status.error = e.message; log('write failed:', e.message); }
    setTimeout(tick, 1000);
  };
  tick();
  return { server, status, model, qdb, stop: () => { stopped = true; server.close(); } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runHf().catch(e => { console.error(e); process.exit(1); });
  for (const s of ['SIGINT', 'SIGTERM']) { process.on(s, () => process.exit(0)); }
}
