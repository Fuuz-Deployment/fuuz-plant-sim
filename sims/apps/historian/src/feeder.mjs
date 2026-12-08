#!/usr/bin/env node
/*
 * The historian's feeder: makes the tables, backfills up to a day (its TTL) of 1-minute history (and its events) into QuestDB, then
 * keeps appending one value per tag per minute. On a restart it fills only the minutes that are missing (like a
 * collector's store-and-forward), so the history has no hole where the feeder was down.
 *
 * Environment:
 *   QDB_URL          http://historian:9000     QuestDB REST endpoint
 *   QDB_USER / QDB_PASSWORD   admin / quest    HTTP Basic auth of QuestDB's REST API (sim-only defaults)
 *   HISTORY_DAYS     28                        how far back the backfill reaches (never past the TTL)
 *   HISTORY_TTL_HOURS 24                       QuestDB TTL on tag_history and events: older days are dropped; 0 keeps all
 *   HISTORY_END      (now)                     ISO time to end the backfill at instead of now; turns LIVE off unless LIVE=1
 *   LIVE             1                         append a value per tag every minute
 *   SEED             20261203                  model seed: the same seed gives the same history
 *   RESET            0                         1: drop the tables and backfill again
 *   STATUS_PORT      8080                      GET /health, GET /status
 *   BATCH_LINES      25000                     ILP lines per POST
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModel, minuteOf, MINUTE } from './model.mjs';
import { historyLine, eventLine } from './ilp.mjs';
import { questdb } from './questdb.mjs';
import { ensureSchema, walApplied } from './schema.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CATALOG_FILE = path.resolve(HERE, '..', 'catalog', 'tags.json');
export const loadCatalog = () => JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8'));
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* write minutes [m0, m1) of history and events, a day at a time */
export async function fill(qdb, model, m0, m1, { source = 'seed', batch = 25000, onDay } = {}) {
  let rows = 0, events = 0, buf = [];
  const flush = async () => { if (buf.length) { await qdb.write(buf); buf = []; } };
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
export async function lastFed(qdb) {
  const r = await qdb.rows("SELECT max(ts) AS last FROM tag_history WHERE source IN ('seed', 'live')");
  return r[0]?.last ? minuteOf(Date.parse(r[0].last)) : null;
}

export async function run(env = process.env) {
  const cfg = {
    url: env.QDB_URL || 'http://historian:9000', user: env.QDB_USER ?? 'admin', password: env.QDB_PASSWORD ?? 'quest',
    days: Number(env.HISTORY_DAYS || 28), end: env.HISTORY_END || '', seed: env.SEED || '20261203',
    ttlHours: Math.max(0, Math.floor(Number(env.HISTORY_TTL_HOURS ?? 24))),
    reset: env.RESET === '1', port: Number(env.STATUS_PORT || 8080), batch: Number(env.BATCH_LINES || 25000)
  };
  cfg.live = env.LIVE ? env.LIVE === '1' : !cfg.end;
  const catalog = loadCatalog();
  const model = createModel({ catalog, seed: cfg.seed });
  const qdb = questdb(cfg);
  const status = { state: 'starting', questdb: cfg.url, seed: cfg.seed, tags: catalog.tags.length, sites: catalog.sites.map(s => s.site),
    historyDays: cfg.days, ttlHours: cfg.ttlHours, live: cfg.live, backfill: null, lastMinute: null, liveRows: 0, error: null };

  const server = http.createServer((req, res) => {
    let u;   /* a malformed request line answers 400 and must not end the process */
    try { u = new URL(req.url, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body, null, 1)); };
    if (u.pathname === '/health') { return send(status.state === 'ready' ? 200 : 503, { state: status.state }); }
    if (u.pathname === '/status' || u.pathname === '/') { return send(200, status); }
    if (u.pathname === '/catalog') { return send(200, catalog); }
    send(404, { error: 'not found' });
  });
  server.listen(cfg.port, () => log(`status on :${cfg.port}`));

  while (!(await qdb.ping())) { status.state = 'waiting for QuestDB'; await new Promise(r => setTimeout(r, 2000)); }
  await ensureSchema(qdb, catalog, { reset: cfg.reset, ttlHours: cfg.ttlHours });
  const end = cfg.end ? minuteOf(Date.parse(cfg.end)) : minuteOf(Date.now());
  /* never backfill what the TTL would drop straight away */
  const earliest = end - Math.min(cfg.days * 1440, cfg.ttlHours > 0 ? cfg.ttlHours * 60 : Infinity);
  const last = await lastFed(qdb);
  const start = last === null ? earliest : Math.max(earliest, last + 1);
  if (start < end) {
    status.state = 'backfilling';
    const t0 = Date.now();
    status.backfill = { from: new Date(start * MINUTE).toISOString(), to: new Date(end * MINUTE).toISOString(), rows: 0, events: 0 };
    log(`backfill ${status.backfill.from} .. ${status.backfill.to}`);
    const r = await fill(qdb, model, start, end, { batch: cfg.batch, onDay: (b, rows, events) => Object.assign(status.backfill, { at: new Date(b * MINUTE).toISOString(), rows, events }) });
    await walApplied(qdb);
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
          const r = await fill(qdb, model, next, now + 1, { source: 'live', batch: cfg.batch });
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
