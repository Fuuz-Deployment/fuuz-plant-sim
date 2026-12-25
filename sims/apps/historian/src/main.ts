#!/usr/bin/env node
/*
 * The plant historian, as the fuuz-sim app runs it: InfluxDB 3 Core as a child process, the two feeders, and a small
 * page of its own.
 *
 *   1. InfluxDB: src/influxdb-server.ts finds or downloads the pinned influxdb3 program for this computer into the
 *      data folder (the folder of STATE_FILE), checks its SHA-256 and starts it on HISTORIAN_DB_PORT. With
 *      HISTORIAN_URL set it starts nothing and uses that InfluxDB 3 instead.
 *   2. The 1-minute feeder (src/feeder.ts) and the 10 Hz feeder (src/hf-feeder.ts, status on HF_STATUS_PORT).
 *   3. The page on UI_PORT: GET / (what runs where, a few counts), GET /api/health (200 while InfluxDB answers, the
 *      history is filled and both feeders write, else 503 with the error), GET /api/status (the same as JSON), GET /api/catalog.
 * It stops InfluxDB when it ends.
 *
 * Environment (the feeders' own settings are in their files):
 *   UI_PORT             7124        the page (the fuuz-sim app sets it)
 *   STATE_FILE          .data/config.json   its folder is the data folder (the app sets it)
 *   HISTORIAN_DB_PORT   9124        InfluxDB's HTTP API (SQL, InfluxQL, line protocol)
 *   UI_HOST             HISTORIAN_BIND  the address the page and the 10 Hz status listen on (the app sets 127.0.0.1)
 *   HISTORIAN_BIND      0.0.0.0     the address InfluxDB's API listens on (the Fuuz gateway reaches it as
 *                                   host.docker.internal); InfluxDB itself listens on loopback and this process
 *                                   forwards HISTORIAN_DB_PORT to it
 *   HISTORIAN_URL       (none)      use this InfluxDB 3 instead of starting one
 *   HISTORIAN_INFLUXDB  (none)      the influxdb3 program to run instead of the downloaded one
 *   HF_STATUS_PORT      7127        the 10 Hz feeder's status (GET /status, /health, /tags); empty: none
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runFeeder, loadCatalog, type FeederStatus } from './feeder.ts';
import { runHf, type HfStatus } from './hf-feeder.ts';
import { influxdb } from './influxdb.ts';
import { startInfluxdb, RELEASE, type InfluxdbServer } from './influxdb-server.ts';
import { DB, CATALOG_DB, RAW_DB } from './schema.ts';
import { decodeMainEnv, type Env } from './schemas.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const log = (...a: unknown[]): void => console.log(new Date().toISOString(), ...a);
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')) as { version?: string };

export interface MainStatus {
  state: string; ok: boolean; error: string | null;
  /* url, port, pid, and what InfluxDB's GET /ping answers (version, product_name, …) */
  influxdb: { url: string; port: number; pid: number | null | undefined; [k: string]: unknown };
  counts: Record<string, number | null> | null;
}
type Snapshot = MainStatus & { feeder: FeederStatus | null; hf: HfStatus | null; hfPort: number | null };

/* is the port free on loopback and on the bind address? (on Windows a program on 127.0.0.1:port does not stop another
   from listening on 0.0.0.0:port, and local clients would then reach the first one) */
export async function portInUse(port: number, bind = '0.0.0.0'): Promise<boolean> {
  for (const host of [...new Set(['127.0.0.1', bind])]) {
    const err = await new Promise<NodeJS.ErrnoException | null>(resolve => {
      const s = net.createServer().once('error', e => resolve(e)).listen({ port, host, exclusive: true }, () => s.close(() => resolve(null)));
    });
    if (err && err.code === 'EADDRINUSE') { return true; }
  }
  return false;
}

const ENTITIES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"]/g, c => ENTITIES[c] ?? c);

export function page(s: Snapshot): string {
  const row = (k: string, v: unknown) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`;
  const counts = s.counts ? Object.entries(s.counts).map(([k, v]) => row(k, v === null ? '–' : Number(v).toLocaleString('en-US'))).join('') : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Plant historian (InfluxDB)</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="15">
<meta name="color-scheme" content="dark light">
<style>
/* the Kōjō style (binary/src/hub.html): the shared kit's variant P "amber + charcoal", Roboto, the Fuuz violet bar */
:root{--page:#101010;--card:#222222;--head:#3A3A3A;--line:#4A4A4A;--text:#F5F5F5;--text2:#D2D2D2;--muted:#ABABAB;--link:#7CB8FF;--focus:#8CC8FF;--ok:#5ED67C;--err:#FF9890;--code:#303030;--bar:#4E25E2;--bar-ink:#FFFFFF;--bar-accent:#FF9804;
--font:Roboto,'Helvetica Neue',Helvetica,Arial,-apple-system,'Segoe UI',system-ui,sans-serif;--mono:'Roboto Mono',ui-monospace,Menlo,Consolas,monospace}
@media (prefers-color-scheme: light){:root{--page:#E4E4E4;--card:#FFFFFF;--head:#EDEDED;--line:#D0D0D0;--text:#141414;--text2:#3D3D3D;--muted:#5C5C5C;--link:#084789;--focus:#0B3D91;--ok:#096C2A;--err:#BC1610;--code:#F5F5F5}}
*{box-sizing:border-box}body{margin:0;font:400 14px/20px var(--font);background:var(--page);color:var(--text);font-variant-numeric:tabular-nums lining-nums}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.top{display:flex;align-items:center;gap:12px;height:48px;padding:0 20px;background:var(--bar);color:var(--bar-ink);box-shadow:0 1px 3px rgba(0,0,0,.35);font-size:18px;font-weight:500}.top b{color:var(--bar-accent);font-weight:500}
main{margin:24px auto;max-width:56rem;padding:16px 20px;background:var(--card);border:1px solid var(--line);border-radius:6px}
h1{font-size:22px;font-weight:400;line-height:28px;margin:0 0 4px}p.sub{color:var(--muted);margin:0 0 20px;font-size:13px}h2{font-size:16px;font-weight:500;margin:24px 0 8px}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{width:16rem;font-weight:500;color:var(--text2);background:var(--head)}code{font-family:var(--mono);font-size:12.5px;background:var(--code);padding:1px 5px;border-radius:4px}
.ok{color:var(--ok);font-weight:600}.bad{color:var(--err);font-weight:600}</style></head><body>
<header class="top">Plant <b>historian</b></header><main>
<h1>Plant historian</h1><p class="sub">${esc(RELEASE.product)} with a day of 1-minute history from three simulated plants and 10 Hz edge data · historian ${esc(PKG.version)}</p>
<table>${row('State', `<span class="${s.ok ? 'ok' : 'bad'}">${esc(s.state)}</span>${s.error ? ` · ${esc(s.error)}` : ''}`)}
${row('InfluxDB HTTP API', `<code>${esc(s.influxdb.url)}</code>${s.influxdb.version ? ` (${esc(s.influxdb.product_name)} ${esc(s.influxdb.version)})` : ''}`)}
${row('From the Fuuz gateway', `<code>http://host.docker.internal:${esc(s.influxdb.port)}</code>`)}
${row('Databases', `<code>${DB}</code> (tag_history, events), <code>${CATALOG_DB}</code> (tags), <code>${RAW_DB}</code> (tag_raw)`)}
${row('SQL', `<code>POST /api/v3/query_sql {"db":"${DB}","q":"SELECT …","format":"json"}</code>`)}
${row('Line protocol', `<code>POST /api/v3/write_lp?db=${DB}&amp;precision=nanosecond</code>`)}</table>
<h2>Rows</h2><table>${counts}</table>
<h2>Feeders</h2><table>${row('1-minute history', `${esc(s.feeder?.state)}${s.feeder?.lastMinute ? ` · last minute ${esc(s.feeder.lastMinute)}` : ''}${s.feeder?.error ? ` · ${esc(s.feeder.error)}` : ''}`)}
${row('10 Hz edge data', `${esc(s.hf?.state)}${s.hf?.lastTs ? ` · last sample ${esc(s.hf.lastTs)}` : ''}${s.hf?.error ? ` · ${esc(s.hf.error)}` : ''}${s.hf ? ' · <a href="/api/status">status</a>' : ''}`)}</table>
<p class="sub" style="margin-top:1.5rem"><a href="/api/status">/api/status</a> · <a href="/api/catalog">/api/catalog</a> · For development, demos and training, not for production use.</p>
</main></body></html>`;
}

/* ok only while the data really arrives: a feeder whose writes fail goes on trying, and says so here */
export function healthOf(status: Pick<MainStatus, 'state' | 'ok' | 'error'>, feeder: { error: string | null } | null, hf: { error: string | null } | null): { ok: boolean; state: string; error?: string } {
  const error = status.error || (feeder?.error && '1-minute history: ' + feeder.error) || (hf?.error && '10 Hz edge data: ' + hf.error);
  return { ok: status.ok && !error, state: status.state, ...(error ? { error } : {}) };
}

export async function main(env: Env = process.env) {
  const { uiPort, dbPort, bind, uiHost, hfPort, stateFile, url: givenUrl, token } = decodeMainEnv(env);
  const dataDir = path.resolve(path.dirname(stateFile || path.join('.data', 'config.json')));
  const status: MainStatus = { state: 'starting', ok: false, error: null, influxdb: { url: givenUrl || `http://localhost:${dbPort}`, port: dbPort, pid: null }, counts: null };
  let srv: InfluxdbServer | null = null, feeder: { status: FeederStatus } | null = null, hf: { status: HfStatus } | null = null;

  const wanted = [uiPort, ...(givenUrl ? [] : [dbPort]), ...(hfPort === null ? [] : [hfPort])];
  const busy = [];
  for (const p of wanted) { if (await portInUse(p, bind)) { busy.push(p); } }
  if (busy.length) { throw new Error(`port ${busy.join(', ')} ${busy.length > 1 ? 'are' : 'is'} in use by another program`); }

  const catalog = loadCatalog();
  const snapshot = (): Snapshot => ({ ...status, feeder: feeder?.status ?? null, hf: hf?.status ?? null, hfPort });
  const server = http.createServer((req, res) => {
    let u;
    try { u = new URL(String(req.url), 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body, null, 1)); };
    if (u.pathname === '/api/health' || u.pathname === '/health') { const h = healthOf(status, feeder?.status ?? null, hf?.status ?? null); return json(h.ok ? 200 : 503, h); }
    if (u.pathname === '/api/status' || u.pathname === '/status') { return json(200, snapshot()); }
    if (u.pathname === '/api/catalog' || u.pathname === '/catalog') { return json(200, catalog); }
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page(snapshot())); }
    json(404, { error: 'not found' });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(uiPort, uiHost, resolve); });
  log(`page on http://localhost:${uiPort}/`);

  const stop = () => { if (srv) { srv.stop(); srv = null; } };
  process.on('exit', stop);
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) { process.on(s, () => process.exit(0)); }

  try {
    let url = givenUrl;
    if (!url) {
      status.state = 'getting InfluxDB';
      const started = await startInfluxdb({ dataDir, port: dbPort, bind, env, log });
      srv = started;
      status.influxdb.pid = started.pid;
      started.child.once('exit', (code, signal) => {
        status.ok = false; status.state = 'InfluxDB stopped'; status.error = `influxdb3 exited (${signal || code}): ${srv?.tail.slice(-3).join(' | ') || ''}`;
        log(status.error);
        process.exit(1);
      });
      url = started.url;
      log(`InfluxDB ${started.version} pid ${started.pid} on ${bind}:${dbPort}`);
    }
    const idb = influxdb({ url, token });
    status.state = 'waiting for InfluxDB';
    const until = Date.now() + 120000;
    while (!(await idb.ping())) {
      if (Date.now() > until) { throw new Error(`InfluxDB at ${url} did not answer in 2 minutes`); }
      await new Promise(r => setTimeout(r, 500));
    }
    Object.assign(status.influxdb, { ...(await idb.version()) });
    status.state = 'filling history';
    const common = { ...env, HISTORIAN_URL: url, STATUS_PORT: '' };
    feeder = await runFeeder(common);
    hf = await runHf({ ...common, STATUS_PORT: hfPort === null ? '' : String(hfPort), STATUS_HOST: uiHost });
    const count = async (db: string, t: string): Promise<number | null> => { try { return Number((await idb.query(db, `SELECT count(*) AS n FROM ${t}`))[0]?.['n'] ?? 0); } catch { return null; } };
    const refresh = async () => {
      status.counts = { tag_history: await count(DB, 'tag_history'), events: await count(DB, 'events'), tags: await count(CATALOG_DB, 'tags'), tag_raw: await count(RAW_DB, 'tag_raw') };
    };
    await refresh();
    status.state = 'running'; status.ok = true;
    setInterval(() => refresh().catch(() => {}), 15000).unref();
    log(`ready: ${JSON.stringify(status.counts)}`);
  } catch (e) {
    status.state = 'failed'; status.error = (e as Error).message;
    stop(); server.close();
    throw e;   /* the process ends with code 1, so the app shows it as failed */
  }
  return { server, status, stop };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(e => { console.error(e); process.exit(1); });
}
