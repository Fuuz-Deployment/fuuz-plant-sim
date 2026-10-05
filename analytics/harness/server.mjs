#!/usr/bin/env node
/*
 * server.mjs — the analytics harness, HTTP on PORT (4853), contracts/harness-api.md.
 *
 * Env: PORT=4853 · QDB_HTTP (http://localhost:9600) · QDB_PG (postgres://admin:quest@localhost:9601/qdb)
 *      PLANT_TYPE / PLANT_SIZE or SIM_URL (the sim's active plant and sim clock) · CLOCK=sim|data|wall
 *      SCHEDULE_SEC=300 (0 = no schedule) · MAX_CHUNK_MIN=60 · START_AT (ISO watermark for a stream
 *      that has none; default now − 1 h) · FAST_CATCHUP=1 (drain the backlog back-to-back) ·
 *      SINK_FILE (JSONL delivery log, default analytics/.sink/sink.jsonl) · NETCTL_URL (http://gateway:4860;
 *      empty = no WAN probe) · FACTS_FORWARD_RATE=50 rows/s · FACTS_EVERY_SEC=10 · QDB_VOLUME=/qdb (statfs) ·
 *      QDB_METRICS_URL (http://questdb:9003/metrics; QuestDB memory gauges)
 * Run with TZ=UTC (node-postgres parses TIMESTAMP in the process time zone).
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Qdb } from './qdb.mjs';
import { Sink } from './sink.mjs';
import { Harness, STREAMS } from './streams.mjs';
import { queryPayload } from './files.mjs';
import { activePlant, loadPlantConfig, makeClock } from './config.mjs';
import { scoreWindow } from '../score/service.mjs';
import { Link } from './link.mjs';
import { FactsForwarder } from './facts.mjs';
import { IngestMonitor } from './ingest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const log = (...a) => console.log(new Date().toISOString(), ...a);
const RANK = { Alarm: 3, Alert: 2, Watch: 1, Good: 0 };

export async function createHarnessServer({ env = process.env, port = Number(env.PORT || 4853) } = {}) {
  const qdb = new Qdb({ http: env.QDB_HTTP, pgUrl: env.QDB_PG });
  const sink = new Sink({ file: env.SINK_FILE || path.join(HERE, '..', '.sink', 'sink.jsonl') });
  const state = { harness: null, plant: null, error: null, latestScore: null, facts: null, monitor: null };
  /* the cloud link: sink offline OR netctl /wan down (NETCTL_URL; '' disables the probe) */
  const link = new Link({ sink, netctlUrl: env.NETCTL_URL ?? 'http://gateway:4860' });

  const setup = async () => {
    const plant = await activePlant(env);
    if (!plant) { state.error = 'no active plant (set PLANT_TYPE or SIM_URL)'; return; }
    if (state.harness && state.plant && plant.type === state.plant.type && plant.size === state.plant.size) { return; }
    const cfg = await loadPlantConfig(plant);
    const h = new Harness({
      qdb, sink, cfg, link, clock: makeClock({ qdb, env }), log,
      maxChunkMin: Number(env.MAX_CHUNK_MIN || 60), everySec: Number(env.SCHEDULE_SEC ?? 300),
      startAt: env.START_AT ? Date.parse(env.START_AT) : undefined, fastCatchUp: env.FAST_CATCHUP === '1'
    });
    await h.init();
    const facts = new FactsForwarder({ qdb, sink, link, clock: h.clock, log, rate: Number(env.FACTS_FORWARD_RATE || 50), everySec: Number(env.FACTS_EVERY_SEC ?? 10), startAt: env.START_AT ? Date.parse(env.START_AT) : null });
    await facts.init();
    if (state.harness) { state.harness.stopSchedule(); }
    if (state.facts) { state.facts.stop(); }
    if (state.monitor) { state.monitor.stopSampling(); }
    state.harness = h; state.plant = plant; state.error = null; state.facts = facts;
    state.monitor = new IngestMonitor({ qdb, harness: h, facts, link, volumePath: env.QDB_VOLUME || '/qdb', metricsUrl: env.QDB_METRICS_URL ?? 'http://questdb:9003/metrics' });
    state.monitor.startSampling(10000);
    if (h.everySec > 0) { h.schedule(); }
    if (facts.everySec > 0) { facts.schedule(); }
    log(`[harness] plant ${plant.type}/${plant.size}: ${cfg.monitors.length} monitors, ${cfg.usage.length} usage counters, ${cfg.push5m.length} push tags; every ${h.everySec} s, maxChunk ${h.maxChunkMin} min`);
  };
  const ensure = async () => {
    if (!state.harness) { await setup(); }
    if (!state.harness) { throw Object.assign(new Error(state.error || 'harness not ready'), { status: 503 }); }
    return state.harness;
  };

  const routes = {
    'GET /health': async () => {
      const q = await qdb.status();
      const h = state.harness;
      return { ok: q.up && !!h, plant: state.plant, qdb: q, schedule: { everySec: h ? h.everySec : null, nextRunAt: h ? h.nextRunAt : null, running: h ? h.running : false }, sink: sink.status(), link: await link.state(), error: state.error };
    },
    'GET /streams': async () => [...await (await ensure()).streams(), await state.facts.stream()],
    'POST /facts/tick': async body => { await ensure(); return state.facts.tick({ elapsedSec: body?.elapsedSec }); },
    'GET /ingest': async () => { await ensure(); return state.monitor.ingest(); },
    'GET /offline-budget': async (body, url) => {
      await ensure();
      const n = (k, d) => {
        const v = url.searchParams.get(k);
        if (v === null || v === '') { return d; }
        const x = Number(v);
        if (!Number.isFinite(x) || x < 0) { throw Object.assign(new Error(k + ' must be a non-negative number'), { status: 400 }); }
        return x;
      };
      return state.monitor.budget({ outageH: n('outageH', 24), writeRate: n('writeRate', Number(env.FACTS_FORWARD_RATE || 50)), reserveGb: n('reserveGb', 2) });
    },
    'POST /run': async body => {
      const h = await ensure();
      const streams = Array.isArray(body?.streams) && body.streams.length ? body.streams.filter(s => STREAMS.includes(s)) : STREAMS;
      return h.run(streams);
    },
    'GET /health-table': async (body, url) => {
      const h = await ensure();
      const now = await h.now();
      const rows = await qdb.query(queryPayload('health_table', { tEval: new Date(now + 86400000).toISOString() }));
      const wu = url.searchParams.get('workunit');
      return rows.filter(r => !wu || r.workunit === wu).map(r => {
        let d = {};
        try { d = r.detail ? JSON.parse(r.detail) : {}; } catch { d = {}; }
        return {
          workunit: r.workunit, module: r.module, indicator: r.indicator, value: r.value, score: r.score, status: r.status,
          rulH: r.rul_h, confidence: r.confidence, failureMode: r.failure_mode,
          since: d.state && Number.isFinite(d.state.since) ? new Date(d.state.since).toISOString() : null, detail: d, ts: r.ts
        };
      }).sort((a, b) => (RANK[b.status] ?? 0) - (RANK[a.status] ?? 0) || (a.score ?? 100) - (b.score ?? 100));
    },
    'GET /signals': async () => (await ensure()).signals(),
    'GET /sink': async (body, url) => {
      const lim = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit') || 100)));
      return sink.last(url.searchParams.get('stream') || null, lim).map(x => ({ stream: x.stream, at: x.at, id: x.record.id, payload: x.record }));
    },
    'POST /sink/offline': async body => {
      if (typeof body?.offline !== 'boolean') { throw Object.assign(new Error('body must be {offline: true|false}'), { status: 400 }); }
      return sink.setOffline(body.offline);
    },
    'GET /score/latest': async () => {
      if (!state.latestScore) { throw Object.assign(new Error('no score yet: POST /score {from, to}'), { status: 404 }); }
      return state.latestScore;
    },
    'POST /score': async body => {
      const h = await ensure();
      if (!body?.from || !body?.to) { throw Object.assign(new Error('body must be {from, to} (ISO, sim time)'), { status: 400 }); }
      state.latestScore = await scoreWindow({ qdb, cfg: h.cfg, from: body.from, to: body.to });
      return state.latestScore;
    }
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/^\/api\/harness/, '').replace(/\/$/, '') || '/health';
    const fn = routes[req.method + ' ' + p] || (p === '/' && req.method === 'GET' ? routes['GET /health'] : null);
    if (!fn) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'not found: ' + req.method + ' ' + p })); return; }
    let body = null;
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) { chunks.push(c); }
      const text = Buffer.concat(chunks).toString('utf8');
      try { body = text ? JSON.parse(text) : {}; } catch { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid JSON' })); return; }
    }
    try {
      const out = await fn(body, url);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(e.status || 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });

  try { await setup(); } catch (e) { state.error = e.message; log('[harness] setup: ' + e.message); }
  /* follow plant swaps on the sim */
  const follow = env.SIM_URL && !env.PLANT_TYPE ? setInterval(() => { setup().catch(e => { state.error = e.message; }); }, 60000) : null;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, resolve); });
  log('[harness] listening on :' + port);
  return {
    server, state, sink, qdb,
    stop: async () => { if (follow) { clearInterval(follow); } if (state.harness) { state.harness.stopSchedule(); } if (state.facts) { state.facts.stop(); } if (state.monitor) { state.monitor.stopSampling(); } await new Promise(r => server.close(() => r())); server.closeAllConnections?.(); await qdb.close(); }
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const srv = await createHarnessServer();
  for (const sig of ['SIGTERM', 'SIGINT']) { process.on(sig, async () => { await srv.stop(); process.exit(0); }); }
}
