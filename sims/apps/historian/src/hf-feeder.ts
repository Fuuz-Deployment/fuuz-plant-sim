#!/usr/bin/env node
/*
 * The high-rate feeder: writes the condition-monitoring model of src/hf-model.ts into InfluxDB (database
 * historian_raw, table tag_raw), every sample at 10 Hz by default, in one line-protocol POST a second. This is the raw
 * edge data of the edge data reduction scenario: it stays on-prem, the database keeps HF_TTL_HOURS (InfluxDB
 * retention), and an edge flow on the gateway sends only per-window aggregates to Fuuz.
 *
 * On start it fills the last HF_BACKFILL_MINUTES (so the first edge run has a full window), or, after a restart, the
 * time it was down (at most HF_TTL_HOURS). InfluxDB keeps one row per (time, site, asset, tag), so an overlap does no harm.
 *
 * Environment:
 *   HISTORIAN_URL / HISTORIAN_TOKEN   http://127.0.0.1:9124, no token
 *   HF_ASSETS            8      assets, 12 tags each (1..16: 12..192 tags)
 *   HF_RATE_HZ           10     samples per second per tag
 *   HF_TTL_HOURS         4      raw retention: InfluxDB drops rows older than this
 *   HF_BACKFILL_MINUTES  15     how much to fill on first start
 *   HF_SEED              20261203
 *   HF_END               (none) ISO time: fill the backfill up to this instant and stop (tests); no live writing
 *   HF_RESET             0      1: empty tag_raw first
 *   STATUS_PORT          (none) GET /health, GET /status, GET /tags (src/main.ts passes HF_STATUS_PORT)
 *   STATUS_HOST          0.0.0.0  the address STATUS_PORT listens on (src/main.ts passes the page's)
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHfModel, HF_TABLE, type HfModel } from './hf-model.ts';
import { line } from './ilp.ts';
import { influxdb, ms, type Influx } from './influxdb.ts';
import type { Row } from './model.ts';
import { RAW_DB } from './schema.ts';
import { decodeHfEnv, type Env } from './schemas.ts';

const log = (...a: unknown[]): void => console.log(new Date().toISOString(), '[hf]', ...a);

export interface HfStatus {
  state: string; influxdb: string; database: string; table: string; seed: string; assets: number; tags: number;
  rateHz: number; rowsPerSecond: number; ttlHours: number; rowsPerDay: number;
  backfill: { from: string; to: string; rows: number; seconds: number } | null; written: number; lastTs: string | null; error: string | null;
}

export const rawLine = (r: Row): string => line(HF_TABLE, { site: r.site, asset: r.asset, tag: r.tag }, { value: r.value, unit: r.unit, quality: r.quality }, r.ts);

export async function ensureHfSchema(idb: Pick<Influx, 'dropDatabase' | 'ensureDatabase'>, { ttlHours = 4, reset = false }: { ttlHours?: number; reset?: boolean } = {}): Promise<void> {
  if (reset) { await idb.dropDatabase(RAW_DB); }
  await idb.ensureDatabase(RAW_DB, ttlHours);
}

/* write samples in [from, to), oldest first, at most `batch` lines a request: InfluxDB refuses one over 10 MB (about 85,000 lines) */
export async function fillRaw(idb: Pick<Influx, 'write'>, model: Pick<HfModel, 'generate'>, from: number, to: number, { chunkMs = 10000, batch = 25000 }: { chunkMs?: number; batch?: number } = {}): Promise<number> {
  let rows = 0;
  for (let a = from; a < to; a += chunkMs) {
    const g = model.generate(a, Math.min(to, a + chunkMs));
    for (let i = 0; i < g.length; i += batch) { await idb.write(RAW_DB, g.slice(i, i + batch).map(rawLine)); }
    rows += g.length;
  }
  return rows;
}

export async function lastRaw(idb: Pick<Influx, 'query'>): Promise<number | null> {
  let r;
  try { r = await idb.query(RAW_DB, `SELECT max(time) AS last FROM ${HF_TABLE}`); } catch (e) {
    if (/not found/i.test((e as Error).message)) { return null; }
    throw e;
  }
  const last = r[0]?.['last'];
  return last ? ms(String(last)) : null;
}

export async function runHf(env: Env = process.env) {
  const cfg = decodeHfEnv(env);
  const model = createHfModel({ seed: cfg.seed, assets: cfg.assets, rateHz: cfg.rateHz });
  const idb = influxdb(cfg);
  const status: HfStatus = {
    state: 'starting', influxdb: cfg.url, database: RAW_DB, table: HF_TABLE, seed: cfg.seed, assets: model.assets.length, tags: model.tags.length,
    rateHz: model.rateHz, rowsPerSecond: model.tags.length * 1000 / model.periodMs, ttlHours: cfg.ttlHours,
    rowsPerDay: Math.round(model.tags.length * 86400000 / model.periodMs), backfill: null, written: 0, lastTs: null, error: null
  };
  const server = cfg.port === null ? null : http.createServer((req, res) => {
    let u;   /* a malformed request line answers 400 and must not end the process */
    try { u = new URL(String(req.url), 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body, null, 1)); };
    if (u.pathname === '/health') { return send(status.state === 'ready' || status.state === 'live' ? 200 : 503, { state: status.state }); }
    if (u.pathname === '/status' || u.pathname === '/') { return send(200, status); }
    if (u.pathname === '/tags') { return send(200, model.tags); }
    send(404, { error: 'not found' });
  });
  if (server) { await new Promise<void>(r => server.listen(cfg.port as number, cfg.host, r)); }
  log(`${server ? `status on :${(server.address() as AddressInfo).port}; ` : ''}${model.tags.length} tags at ${model.rateHz} Hz = ${status.rowsPerSecond} rows/s`);

  while (!(await idb.ping())) { status.state = 'waiting for InfluxDB'; await new Promise(r => setTimeout(r, 1000)); }
  await ensureHfSchema(idb, cfg);
  const end = cfg.end ? Date.parse(cfg.end) : Date.now();
  const last = await lastRaw(idb);
  const earliest = end - (last === null ? cfg.backfillMinutes * 60000 : cfg.ttlHours * 3600000);
  let next = Math.floor(Math.max(earliest, last ?? earliest) / model.periodMs) * model.periodMs;
  if (next < end) {
    status.state = 'backfilling';
    const t0 = Date.now();
    const rows = await fillRaw(idb, model, next, end, { chunkMs: 60000 });
    status.backfill = { from: new Date(next).toISOString(), to: new Date(end).toISOString(), rows, seconds: Math.round((Date.now() - t0) / 1000) };
    status.written += rows;
    log(`backfill ${status.backfill.from} .. ${status.backfill.to}: ${rows} rows in ${status.backfill.seconds} s`);
    next = Math.ceil(end / model.periodMs) * model.periodMs;
  }
  status.lastTs = new Date(next - model.periodMs).toISOString();
  status.state = 'ready';
  if (cfg.end) { return { server, status, model, idb }; }

  status.state = 'live';
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (stopped) { return; }
    const now = Date.now();
    try {
      if (now > next) {
        const rows = await fillRaw(idb, model, next, now);
        next = Math.ceil(now / model.periodMs) * model.periodMs;
        status.written += rows;
        status.lastTs = new Date(next - model.periodMs).toISOString();
        status.error = null;
      }
    } catch (e) { status.error = (e as Error).message; log('write failed:', (e as Error).message); }
    setTimeout(tick, 1000);
  };
  void tick();
  return { server, status, model, idb, stop: () => { stopped = true; server?.close(); } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runHf().catch(e => { console.error(e); process.exit(1); });
  for (const s of ['SIGINT', 'SIGTERM']) { process.on(s, () => process.exit(0)); }
}
