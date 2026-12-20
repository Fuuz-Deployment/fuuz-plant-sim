#!/usr/bin/env node
/*
 * The historian's feeder: makes the databases, backfills up to a day (the retention) of 1-minute history (and its
 * events) into InfluxDB, then keeps appending one value per tag per minute. On a restart it fills only the minutes that
 * are missing (like a collector's store-and-forward), so the history has no hole where the feeder was down.
 * src/main.mjs runs it next to the InfluxDB it starts; on its own it feeds any InfluxDB 3.
 *
 * Environment:
 *   HISTORIAN_URL    http://127.0.0.1:9124     InfluxDB 3 HTTP API
 *   HISTORIAN_TOKEN  (none)                    an InfluxDB token, when the server has authentication on
 *   HISTORY_DAYS     28                        how far back the backfill reaches (never past the retention)
 *   HISTORY_TTL_HOURS 24                       retention of the historian database: older rows are dropped; 0 keeps all
 *   HISTORY_END      (now)                     ISO time to end the backfill at instead of now; turns LIVE off unless LIVE=1
 *   LIVE             1                         append a value per tag every minute
 *   SEED             20261203                  model seed: the same seed gives the same history
 *   RESET            0                         1: delete the history and backfill again
 *   STATUS_PORT      (none)                    GET /health, GET /status, GET /catalog (run on its own)
 *   BATCH_LINES      25000                     line-protocol lines per POST
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModel, minuteOf, MINUTE } from './model.mjs';
import { historyLine, eventLine } from './ilp.mjs';
import { influxdb, ms } from './influxdb.mjs';
import { ensureSchema, DB } from './schema.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CATALOG_FILE = path.resolve(HERE, '..', 'catalog', 'tags.json');
export const loadCatalog = () => JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8'));
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* write minutes [m0, m1) of history and events, a day at a time */
export async function fill(idb, model, m0, m1, { source = 'seed', batch = 25000, onDay } = {}) {
  let rows = 0, events = 0, buf = [];
  const flush = async () => { if (buf.length) { await idb.write(DB, buf); buf = []; } };
  for (let a = m0; a < m1; a += 1440) {
    const b = Math.min(m1, a + 1440);
    const g = model.generate(a, b);
    for (const r of g.rows) { buf.push(historyLine(r, source)); if (buf.length >= batch) { await flush(); } }
    for (const e of g.events) { buf.push(eventLine(e, source)); }
    rows += g.rows.length; events += g.events.length;
    onDay?.(b, rows, events);
  }
  await flush();
  return { rows, events };
}

/* the newest minute the feeder wrote (rows written by Fuuz or anyone else do not count) */
export async function lastFed(idb) {
  let r;
  try { r = await idb.query(DB, "SELECT max(time) AS last FROM tag_history WHERE source IN ('seed', 'live')"); } catch (e) {
    if (/not found/i.test(e.message)) { return null; }   /* a new database: no table yet */
    throw e;
  }
  return r[0]?.last ? minuteOf(ms(r[0].last)) : null;
}

export async function run(env = process.env) {
  const cfg = {
    url: env.HISTORIAN_URL || 'http://127.0.0.1:9124', token: env.HISTORIAN_TOKEN || '',
    days: Number(env.HISTORY_DAYS || 28), end: env.HISTORY_END || '', seed: env.SEED || '20261203',
    ttlHours: Math.max(0, Math.floor(Number(env.HISTORY_TTL_HOURS ?? 24))),
    reset: env.RESET === '1', port: env.STATUS_PORT ? Number(env.STATUS_PORT) : null, batch: Number(env.BATCH_LINES || 25000)
  };
  cfg.live = env.LIVE ? env.LIVE === '1' : !cfg.end;
  const catalog = loadCatalog();
  const model = createModel({ catalog, seed: cfg.seed });
  const idb = influxdb(cfg);
  const status = { state: 'starting', influxdb: cfg.url, database: DB, seed: cfg.seed, tags: catalog.tags.length, sites: catalog.sites.map(s => s.site),
    historyDays: cfg.days, ttlHours: cfg.ttlHours, live: cfg.live, backfill: null, lastMinute: null, liveRows: 0, error: null };

  const server = cfg.port === null ? null : http.createServer((req, res) => {
    let u;   /* a malformed request line answers 400 and must not end the process */
    try { u = new URL(req.url, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body, null, 1)); };
    if (u.pathname === '/health') { return send(status.state === 'ready' ? 200 : 503, { state: status.state }); }
    if (u.pathname === '/status' || u.pathname === '/') { return send(200, status); }
    if (u.pathname === '/catalog') { return send(200, catalog); }
    send(404, { error: 'not found' });
  });
  server?.listen(cfg.port, () => log(`status on :${cfg.port}`));

  while (!(await idb.ping())) { status.state = 'waiting for InfluxDB'; await new Promise(r => setTimeout(r, 1000)); }
  await ensureSchema(idb, catalog, { reset: cfg.reset, ttlHours: cfg.ttlHours });
  const end = cfg.end ? minuteOf(Date.parse(cfg.end)) : minuteOf(Date.now());
  /* never backfill what the TTL would drop straight away */
  const earliest = end - Math.min(cfg.days * 1440, cfg.ttlHours > 0 ? cfg.ttlHours * 60 : Infinity);
  const last = await lastFed(idb);
  const start = last === null ? earliest : Math.max(earliest, last + 1);
  if (start < end) {
    status.state = 'backfilling';
    const t0 = Date.now();
    status.backfill = { from: new Date(start * MINUTE).toISOString(), to: new Date(end * MINUTE).toISOString(), rows: 0, events: 0 };
    log(`backfill ${status.backfill.from} .. ${status.backfill.to}`);
    const r = await fill(idb, model, start, end, { batch: cfg.batch, onDay: (b, rows, events) => Object.assign(status.backfill, { at: new Date(b * MINUTE).toISOString(), rows, events }) });
    Object.assign(status.backfill, r, { seconds: Math.round((Date.now() - t0) / 1000) });
    log(`backfill done: ${r.rows} rows, ${r.events} events in ${status.backfill.seconds} s`);
  } else {
    log('history is up to date');
  }
  status.lastMinute = new Date((Math.max(start, end) - 1) * MINUTE).toISOString();
  status.state = 'ready';

  if (cfg.live) {
    let next = Math.max(start, end);
    const tick = async () => {
      const now = minuteOf(Date.now());
      if (now >= next) {
        try {
          const r = await fill(idb, model, next, now + 1, { source: 'live', batch: cfg.batch });
          status.liveRows += r.rows;
          next = now + 1;
          status.lastMinute = new Date(now * MINUTE).toISOString();
          status.error = null;
        } catch (e) { status.error = e.message; log('live write failed:', e.message); }
      }
      setTimeout(tick, (60 - new Date().getSeconds()) * 1000 + 1500);
    };
    tick();
  }
  return { server, status };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  run().catch(e => { console.error(e); process.exit(1); });
  for (const s of ['SIGINT', 'SIGTERM']) { process.on(s, () => process.exit(0)); }
}
