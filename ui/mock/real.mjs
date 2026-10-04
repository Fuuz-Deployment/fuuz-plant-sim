#!/usr/bin/env node
/*
 * Run the console against the REAL simulator (and, when given, the real collector and QuestDB),
 * with the services that do not exist locally yet mocked beside it:
 *
 *   /api/sim/*        → SIM_URL        (required, e.g. http://localhost:4971)
 *   /api/collector/*  → COLLECTOR_URL  (real when set, otherwise mocked)
 *   /api/qdb/exec     → QDB_URL        (real when set, otherwise mocked)
 *   /api/harness/*    → mocked, driven by the real sim's state (agent F's harness is not built yet)
 *   /api/netctl/*     → mocked when MOCK_NETCTL=1, otherwise 502 (no gateway locally, the honest default)
 *
 *   SIM_URL=http://localhost:4971 node mock/real.mjs --static dist --port 4990
 *
 * Every mocked answer carries `mock: true`, and the console shows a "mock" badge for it.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServices } from './services.mjs';

/* The shape services.mjs reads from a MockPlant, filled from the real control API. */
export class RealSimAdapter {
  constructor(simUrl) {
    this.url = simUrl.replace(/\/$/, '');
    this.type = null; this.size = null; this.seed = null; this.simMs = Date.now(); this.paused = false; this.appliedAt = null;
    this.machines = []; this.plant = { counts: { push5m: 0, estSamplesPerSec: 0, subscriptionA: 0, subscriptionB: 0 }, tags: [] };
    this.globalEvents = [];
    this.defs = new Map();
    this.key = null;
  }
  async get(p) { const r = await fetch(this.url + p); if (!r.ok) { throw new Error(p + ' ' + r.status); } return r.json(); }
  async refresh() {
    const st = await this.get('/state');
    const key = st.plant ? st.plant.type + '|' + st.plant.size + '|' + st.plant.seed : null;
    if (key !== this.key) {
      const pl = await this.get('/plant');
      const tags = await this.get('/tags?format=json');
      this.plant = { counts: pl.counts, tags };
      this.defs = new Map(pl.machines.map(m => [m.code, { ...m, alarms: [], modules: m.modules, failureModes: m.failureModes }]));
      this.appliedAt = pl.appliedAt;
      this.key = key;
    }
    Object.assign(this, { type: st.plant?.type, size: st.plant?.size, seed: st.plant?.seed, simMs: Date.parse(st.simTime), paused: st.paused });
    this.machines = st.machines.map(m => ({
      code: m.code, def: this.defs.get(m.code) || { failureModes: [], modules: [], alarms: [] },
      activeFailures: (m.activeFailures || []).map(f => ({ ...f, p: f.p })), sensorFaults: m.sensorFaults || [],
      factsSeq: m.factsSeq, eventsSeq: m.eventsSeq, facts: [], events: []
    }));
  }
}

export async function startRealConsole({ staticDir, port = 4990, host = '127.0.0.1',
  simUrl = process.env.SIM_URL, collectorUrl = process.env.COLLECTOR_URL, qdbUrl = process.env.QDB_URL, netctl = process.env.MOCK_NETCTL === '1' } = {}) {
  if (!simUrl) { throw new Error('SIM_URL is required'); }
  const adapter = new RealSimAdapter(simUrl);
  await adapter.refresh();
  const poll = setInterval(() => adapter.refresh().catch(() => { /* keep the last state */ }), 2000);
  const services = createServices(() => adapter, { netctl });
  const targets = { sim: simUrl, ...(collectorUrl ? { collector: collectorUrl } : {}), ...(qdbUrl ? { qdb: qdbUrl } : {}) };
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml' };

  const proxy = (req, res, target, rest) => {
    const u = new URL(target.replace(/\/$/, '') + rest);
    const up = http.request(u, { method: req.method, headers: { ...req.headers, host: u.host } }, r => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on('error', e => { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); } res.end(JSON.stringify({ error: e.message })); });
    req.pipe(up);
    res.on('close', () => up.destroy());   /* not req 'close': on Node 22 that fires once the request body is read */
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/api\/(sim|collector|harness|netctl|qdb)(\/.*)?$/);
    try {
      if (m) {
        const rest = (m[2] || '/') + url.search;
        if (targets[m[1]]) { return proxy(req, res, targets[m[1]], rest); }
        return await services.handle(m[1], req, res, m[2] || '/', url.searchParams);
      }
      const root = path.resolve(staticDir);
      let file = path.join(root, decodeURIComponent(url.pathname));
      if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { file = path.join(root, 'index.html'); }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); }
      res.end(JSON.stringify({ error: e.message }));
    }
  });
  await new Promise(r => server.listen(port, host, r));
  return {
    url: 'http://' + host + ':' + server.address().port, services,
    close: () => { clearInterval(poll); services.close(); return new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }); }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
  const c = await startRealConsole({ staticDir: arg('--static') || 'dist', port: Number(arg('--port') || 4990) });
  console.log('[real] console on ' + c.url + ' → sim ' + process.env.SIM_URL + (process.env.COLLECTOR_URL ? ', collector ' + process.env.COLLECTOR_URL : ', collector mocked')
    + (process.env.QDB_URL ? ', QuestDB ' + process.env.QDB_URL : ', QuestDB mocked') + ', harness mocked, netctl ' + (process.env.MOCK_NETCTL === '1' ? 'mocked' : 'absent'));
}
