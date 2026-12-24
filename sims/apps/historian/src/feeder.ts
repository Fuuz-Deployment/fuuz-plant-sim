#!/usr/bin/env node
/*
 * The historian's feeder: makes the databases, backfills up to a day (the retention) of 1-minute history (and its
 * events) into InfluxDB, then keeps appending one value per tag per minute. On a restart it fills only the minutes that
 * are missing, and the last one again (like a collector's store-and-forward), so the history has no hole where the feeder was down.
 * src/main.ts runs it next to the InfluxDB it starts; on its own it feeds any InfluxDB 3.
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
import { createModel, minuteOf, MINUTE, type HistEvent, type Model } from './model.ts';
import { historyLine, eventLine } from './ilp.ts';
import { influxdb, ms, type Influx } from './influxdb.ts';
import { ensureSchema, DB } from './schema.ts';
import { decodeCatalog, decodeFeederEnv, type Catalog, type Env } from './schemas.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CATALOG_FILE = path.resolve(HERE, '..', 'catalog', 'tags.json');
export const loadCatalog = (): Catalog => decodeCatalog(JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8')), CATALOG_FILE);
const log = (...a: unknown[]): void => console.log(new Date().toISOString(), ...a);

export interface FeederStatus {
  state: string; influxdb: string; database: string; seed: string; tags: number; sites: string[];
  historyDays: number; ttlHours: number; live: boolean;
  backfill: { from: string; to: string; rows: number; events: number; at?: string; seconds?: number } | null;
  lastMinute: string | null; liveRows: number; error: string | null;
}

/* write minutes [m0, m1) of history and events, a day at a time, oldest first: whatever interrupts it, all before the newest minute is there */
export async function fill(idb: Pick<Influx, 'write'>, model: Pick<Model, 'generate'>, m0: number, m1: number,
  { source = 'seed', batch = 25000, onDay }: { source?: string; batch?: number; onDay?: (b: number, rows: number, events: number) => void } = {}): Promise<{ rows: number; events: number }> {
  let rows = 0, events = 0, buf: string[] = [];
  const flush = async () => { if (buf.length) { await idb.write(DB, buf); buf = []; } };
  for (let a = m0; a < m1; a += 1440) {
    const b = Math.min(m1, a + 1440);
    const g = model.generate(a, b);
    const lines = [...g.rows.map(r => ({ ts: r.ts, text: historyLine(r, source) })), ...g.events.map(e => ({ ts: e.ts, text: eventLine(e, source) }))].sort((x, y) => x.ts - y.ts);
    for (const l of lines) { buf.push(l.text); if (buf.length >= batch) { await flush(); } }
    rows += g.rows.length; events += g.events.length;
    onDay?.(b, rows, events);
  }
  await flush();
  return { rows, events };
}

/* the newest minute the feeder wrote (rows written by Fuuz or anyone else do not count) */
export async function lastFed(idb: Pick<Influx, 'query'>): Promise<number | null> {
  let r;
  try { r = await idb.query(DB, "SELECT max(time) AS last FROM tag_history WHERE source IN ('seed', 'live')"); } catch (e) {
    if (/not found/i.test((e as Error).message)) { return null; }   /* a new database: no table yet */
    throw e;
  }
  const last = r[0]?.['last'];
  return last ? minuteOf(ms(String(last))) : null;
}

/*
 * The startup event. The Fuuz package reads `SELECT time, site, asset, tag, kind, state, code, severity, message, value
 * FROM events`. InfluxDB 3 adds a column to a table only when a row carrying it is written, and downtime and comm
 * events have no tag, so a fresh database could answer that SELECT with "No field named tag" until the first alarm.
 * When the events table or its tag column is missing, the feeder writes this one row, which carries every column. It
 * is marked as the historian's own (site HISTORIAN, kind system, source system), not plant data.
 */
export const startupEvent = (ts: number): HistEvent => ({
  ts, site: 'HISTORIAN', asset: 'historian', tag: 'startup', kind: 'system', state: 'START', severity: 0, code: 'STARTUP',
  message: 'Historian started: the events table now has every column (a system row, not plant data)', value: 0
});

/* write the startup event when events has no tag column yet; true when it was written */
export async function ensureEventColumns(idb: Pick<Influx, 'query' | 'write'>, now: number = Date.now()): Promise<boolean> {
  try { await idb.query(DB, 'SELECT tag FROM events LIMIT 1'); return false; } catch (e) {
    if (!/not found|no field named/i.test((e as Error).message)) { throw e; }   /* no events table, or no tag column */
  }
  await idb.write(DB, [eventLine(startupEvent(now), 'system')]);
  return true;
}

export async function run(env: Env = process.env) {
  const cfg = decodeFeederEnv(env);
  const catalog = loadCatalog();
  const model = createModel({ catalog, seed: cfg.seed });
  const idb = influxdb(cfg);
  const status: FeederStatus = { state: 'starting', influxdb: cfg.url, database: DB, seed: cfg.seed, tags: catalog.tags.length, sites: catalog.sites.map(s => s.site),
    historyDays: cfg.days, ttlHours: cfg.ttlHours, live: cfg.live, backfill: null, lastMinute: null, liveRows: 0, error: null };

  const server = cfg.port === null ? null : http.createServer((req, res) => {
    let u;   /* a malformed request line answers 400 and must not end the process */
    try { u = new URL(String(req.url), 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body, null, 1)); };
    if (u.pathname === '/health') { return send(status.state === 'ready' ? 200 : 503, { state: status.state }); }
    if (u.pathname === '/status' || u.pathname === '/') { return send(200, status); }
    if (u.pathname === '/catalog') { return send(200, catalog); }
    send(404, { error: 'not found' });
  });
  server?.listen(cfg.port as number, () => log(`status on :${cfg.port}`));

  while (!(await idb.ping())) { status.state = 'waiting for InfluxDB'; await new Promise(r => setTimeout(r, 1000)); }
  await ensureSchema(idb, catalog, { reset: cfg.reset, ttlHours: cfg.ttlHours });
  if (await ensureEventColumns(idb)) { log('events: wrote the startup event, so every column the Fuuz package reads exists'); }
  const end = cfg.end ? minuteOf(Date.parse(cfg.end)) : minuteOf(Date.now());
  /* never backfill what the TTL would drop straight away */
  const earliest = end - Math.min(cfg.days * 1440, cfg.ttlHours > 0 ? cfg.ttlHours * 60 : Infinity);
  const last = await lastFed(idb);
  /* the last minute again: a write may have ended inside it, and the same row twice is one row */
  const start = last === null ? earliest : Math.max(earliest, last);
  if (start < end) {
    status.state = 'backfilling';
    const t0 = Date.now();
    status.backfill = { from: new Date(start * MINUTE).toISOString(), to: new Date(end * MINUTE).toISOString(), rows: 0, events: 0 };
    log(`backfill ${status.backfill.from} .. ${status.backfill.to}`);
    const backfill = status.backfill;
    const r = await fill(idb, model, start, end, { batch: cfg.batch, onDay: (b, rows, events) => Object.assign(backfill, { at: new Date(b * MINUTE).toISOString(), rows, events }) });
    Object.assign(backfill, r, { seconds: Math.round((Date.now() - t0) / 1000) });
    log(`backfill done: ${r.rows} rows, ${r.events} events in ${backfill.seconds} s`);
  } else {
    log('history is up to date');
  }
  status.lastMinute = new Date((Math.max(start, end) - 1) * MINUTE).toISOString();
  status.state = 'ready';

  if (cfg.live) {
    let next = Math.max(start, end);
    const tick = async (): Promise<void> => {
      const now = minuteOf(Date.now());
      if (now >= next) {
        try {
          const r = await fill(idb, model, next, now + 1, { source: 'live', batch: cfg.batch });
          status.liveRows += r.rows;
          next = now + 1;
          status.lastMinute = new Date(now * MINUTE).toISOString();
          status.error = null;
        } catch (e) { status.error = (e as Error).message; log('live write failed:', (e as Error).message); }
      }
      setTimeout(tick, (60 - new Date().getSeconds()) * 1000 + 1500);
    };
    void tick();
  }
  return { server, status };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  run().catch(e => { console.error(e); process.exit(1); });
  for (const s of ['SIGINT', 'SIGTERM']) { process.on(s, () => process.exit(0)); }
}
