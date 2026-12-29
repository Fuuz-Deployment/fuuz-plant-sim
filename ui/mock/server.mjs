#!/usr/bin/env node
/*
 * Mock control API: every route in contracts/control-api.md, backed by mock/catalog.mjs (resolved
 * through contracts/lib/resolve.mjs) and mock/engine.mjs (a small moving plant).
 *
 *   node mock/server.mjs                     # API on :4951 (paths exactly as the sim serves them)
 *   node mock/server.mjs --port 4999
 *   node mock/server.mjs --static dist       # also serve the built console, with /api/sim/* → API
 *
 * Env: MOCK_PLANT (default steel-processing), MOCK_SIZE (M), MOCK_SEED (20261004), MOCK_TF (10),
 *      MOCK_CATALOG=1 to add the real profiles/ when they exist.
 *
 * /api/harness, /api/collector, /api/netctl and /api/qdb/exec are mocked in services.mjs.
 * MOCK_NETCTL=0 makes netctl answer 502, as it does locally with no gateway running.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalog } from './catalog.mjs';
import { MockPlant } from './engine.mjs';
import { createServices } from './services.mjs';
/* the real sim's host identity builder (pure, Node built-ins only), so the mock /host has the exact shape */
import { hostInfo as simHostInfo } from '../../sim/src/host.mjs';
const MOCK_STARTED = Date.now();

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json', '.ico': 'image/x-icon' };

const csvCell = v => {
  if (v === undefined || v === null) { return ''; }
  const s = Array.isArray(v) ? v.join('|') : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
export const TAG_CSV_COLUMNS = ['nodeId', 'path', 'site', 'area', 'line', 'workunit', 'module', 'signal', 'dataType', 'unit', 'class', 'lo', 'hi', 'sampleMs', 'deadband', 'push', 'subscription', 'writable', 'standard'];

export function createMock({ plantType = process.env.MOCK_PLANT || 'steel-processing', size = process.env.MOCK_SIZE || 'M',
  seed = Number(process.env.MOCK_SEED || 20261004), timeFactor = Number(process.env.MOCK_TF || 10), staticDir = null, applyDelayMs = 800, prerollMin = Number(process.env.MOCK_PREROLL_MIN ?? 120), serviceOpts = {}, hostInfo } = {}) {
  const catalog = buildCatalog();
  let sim = null;
  const sse = new Set();

  /* prerollMin of sim time is run headless first, ending at "now", so the event ring and the Floor
     history chart have something in them when the console opens */
  const mount = (type, sz, sd, tf) => {
    const plant = catalog.resolve(type, sz);
    const t = catalog.types.get(type);
    const next = new MockPlant({ plant, type, size: sz, seed: sd, timeFactor: tf, startSimTime: Date.now() - prerollMin * 60_000, unitOfWork: t.profile.unitOfWork, materials: t.profile.materials || [] });
    next.advance(prerollMin * 60_000);
    next.startSimTime = next.iso();
    next.on((kind, rec) => broadcast(kind, rec));
    sim = next;
  };
  mount(plantType, size, seed, timeFactor);
  const services = createServices(() => sim, serviceOpts);

  let last = Date.now();
  const ticker = setInterval(() => { const now = Date.now(); sim.tick(now - last); last = now; }, 250);
  const stateBody = () => ({ plant: { type: sim.type, size: sim.size, seed: sim.seed }, ...sim.state() });
  const stateTicker = setInterval(() => broadcast('state', stateBody()), 1000);

  function broadcast(kind, rec) {
    const frame = 'event: ' + kind + '\ndata: ' + JSON.stringify(rec) + '\n\n';
    for (const res of sse) { res.write(frame); }
  }

  const previewShape = (p, withTags) => ({
    plantType: p.plantType, size: p.size, enterprise: p.enterprise, site: p.site, counts: p.counts,
    nodes: p.nodes.map(({ key, code, status, level, name, path: np, parentCode }) => ({ key, code, status, level, name, path: np, parentCode })),
    machines: p.machines.map(m => ({
      code: m.code, name: m.name, archetype: m.archetype, archetypeName: m.archetypeName, mode: m.mode, process: { type: m.process?.type },
      modules: m.modules.map(x => ({ code: x.code, name: x.name, archetype: x.archetype })),
      failureModes: m.failureModes.map(f => ({ id: f.id, name: f.name, category: f.category || '', moduleCode: f.moduleCode || '' }))
    })),
    ...(withTags ? { tags: p.tags } : {})
  });

  const health = () => ({
    ok: true, service: 'plant-sim', mock: true, opcuaEndpoint: 'opc.tcp://plant-sim:4850/UA/PlantSim',
    plant: sim ? { type: sim.type, size: sim.size, seed: sim.seed } : null,
    simTime: sim.iso(), timeFactor: sim.timeFactor, paused: sim.paused,
    lagMs: 0, engineCpuPct: 0.3, questdb: { url: 'mock', queued: 0, written: 0, dropped: 0, failures: 0, lastError: null }
  });

  const filterRecs = (list, q, workUnitOf) => {
    let out = list;
    if (q.get('machine')) { out = out.filter(r => workUnitOf(r) === q.get('machine')); }
    if (q.get('sinceSeq')) { const s = Number(q.get('sinceSeq')); out = out.filter(r => r.seq > s); }
    const limit = Math.max(1, Math.min(2000, Number(q.get('limit') || 200)));
    return out.slice(-limit);
  };

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) { chunks.push(c); }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) { return {}; }
    try { return JSON.parse(text); } catch { const e = new Error('body is not JSON'); e.status = 400; throw e; }
  }

  async function api(req, res, pathname, q) {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const fail = (status, error) => send(status, { error });
    const m = req.method;
    const seg = pathname.split('/').filter(Boolean);

    if (m === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' });
      return res.end();
    }
    if (m === 'GET' && (pathname === '/' || pathname === '/health')) { return send(200, health()); }
    if (m === 'GET' && pathname === '/host') {
      /* injected hostInfo (tests) wins; null means "not available"; by default the real sim's builder, so the shape is exact */
      if (hostInfo === null) { return send(404, { error: 'Host metadata not available' }); }
      if (hostInfo !== undefined) { return send(200, typeof hostInfo === 'function' ? hostInfo() : hostInfo); }
      return send(200, simHostInfo({
        env: { SIM_HOST_LABEL: process.env.MOCK_HOST_LABEL || 'Mock host (console dev)', SIM_HOST_DESCRIPTION: process.env.MOCK_HOST_DESCRIPTION || 'ui/mock: no real hardware behind this', SIM_DOCKER_HOST: null, SIM_DOCKER_VERSION: null },
        startedAt: MOCK_STARTED, version: 'mock', plant: health().plant
      }));
    }

    if (m === 'GET' && seg[0] === 'plant-problems') { return send(200, [{ kind: 'profile', id: 'my-bakery', file: '/plants/profiles/my-bakery/profile.json', message: 'not valid JSON (Unexpected end of JSON input)' }]); }
    if (seg[0] === 'plant-types') {
      if (m === 'GET' && seg.length === 1) {
        return send(200, [...catalog.types.values()].map(t => {
          const sizes = {};
          for (const s of Object.keys(t.profile.sizes)) { sizes[s] = catalog.resolve(t.profile.id, s).counts; }
          return { id: t.profile.id, name: t.profile.name, description: t.profile.description || '', card: t.profile.card || {},
            unitOfWork: { kind: t.profile.unitOfWork.kind, label: t.profile.unitOfWork.label }, bound: !!t.binding, sizes };
        }));
      }
      if (m === 'GET' && seg.length === 3 && seg[2] === 'preview') {
        const sz = q.get('size') || 'M';
        const p = catalog.resolve(seg[1], sz);
        if (p === null) { return fail(404, 'unknown plant type ' + seg[1]); }
        if (p === undefined) { return fail(400, 'plant type ' + seg[1] + ' has no size ' + sz); }
        return send(200, previewShape(p, q.get('tags') === '1'));
      }
    }

    if (pathname === '/plant') {
      if (m === 'GET') {
        return send(200, sim ? { type: sim.type, size: sim.size, seed: sim.seed, appliedAt: sim.appliedAt, startSimTime: sim.startSimTime, counts: sim.plant.counts,
          ...(({ enterprise, site, nodes, machines }) => ({ enterprise, site, nodes, machines }))(previewShape(sim.plant, false)) } : null);
      }
      if (m === 'POST') {
        const b = await readBody(req);
        if (!b.type || !catalog.types.has(b.type)) { return fail(404, 'unknown plant type ' + b.type); }
        const sz = b.size || 'M';
        if (!catalog.types.get(b.type).profile.sizes[sz]) { return fail(400, 'plant type ' + b.type + ' has no size ' + sz); }
        const sd = Number.isFinite(Number(b.seed)) && b.seed !== '' && b.seed !== undefined ? Number(b.seed) : Math.floor(Math.random() * 1e8);
        const tf = b.timeFactor !== undefined ? Math.max(0.1, Math.min(600, Number(b.timeFactor))) : sim.timeFactor;
        const counts = catalog.resolve(b.type, sz).counts;
        /* the real sim stops the engine and rebuilds the address space; the mock takes a moment too */
        setTimeout(() => {
          mount(b.type, sz, sd, tf);
          if (b.modes) { for (const [code, mode] of Object.entries(b.modes)) { const x = sim.machines.find(y => y.code === code); if (x) { x.mode = mode; } } }
          if (b.faultRate !== undefined) { sim.faultRate = Math.max(0, Math.min(5, Number(b.faultRate))); }
          if (b.noise !== undefined) { sim.noise = Math.max(0, Math.min(5, Number(b.noise))); }
          if (b.irregularity !== undefined) { sim.irregularity = Math.max(0, Math.min(2, Number(b.irregularity))); }
          broadcast('plant', { type: b.type, size: sz, seed: sd });
        }, applyDelayMs);
        return send(202, { type: b.type, size: sz, seed: sd, counts });
      }
    }

    if (m === 'GET' && pathname === '/state') { return send(200, stateBody()); }
    if (m === 'GET' && pathname === '/tree') { return send(200, sim.tree()); }

    if (seg[0] === 'machines' && seg[1]) {
      const code = decodeURIComponent(seg[1]);
      if (m === 'GET' && seg.length === 2) { const d = sim.machineDetail(code); return d ? send(200, d) : fail(404, 'unknown machine ' + code); }
      if (m === 'POST' && seg[2] === 'mode') {
        const b = await readBody(req);
        if (!['autonomous', 'mesDriven'].includes(b.mode)) { return fail(400, 'mode must be autonomous or mesDriven'); }
        const x = sim.machines.find(y => y.code === code);
        if (!x) { return fail(404, 'unknown machine ' + code); }
        x.mode = b.mode;
        return send(200, { code, mode: b.mode });
      }
      if (m === 'POST' && seg[2] === 'command') {
        const b = await readBody(req);
        if (!b.type) { return fail(400, 'type is required'); }
        const r = sim.command(code, b);
        return r ? send(200, r) : fail(404, 'unknown machine ' + code);
      }
    }

    const tagsRoute = (m === 'GET' && pathname === '/tags') || (m === 'GET' && seg[0] === 'plant-types' && seg[2] === 'tags');
    if (tagsRoute) {
      let tags = sim.plant.tags;
      let label = sim.type + '-' + sim.size;
      if (seg[0] === 'plant-types') {
        const sz = q.get('size') || 'M';
        const pl = catalog.resolve(seg[1], sz);
        if (pl === null) { return fail(404, 'unknown plant type ' + seg[1]); }
        if (pl === undefined) { return fail(400, 'plant type ' + seg[1] + ' has no size ' + sz); }
        tags = pl.tags; label = seg[1] + '-' + sz;
      }
      const sub = q.get('subscription');
      if (sub) { if (!['A', 'B', 'none'].includes(sub)) { return fail(400, 'subscription must be A, B or none'); } tags = tags.filter(t => t.subscription === sub); }
      if (q.get('workunit')) { tags = tags.filter(t => t.workunit === q.get('workunit')); }
      if ((q.get('format') || 'json') === 'csv') {
        const body = [TAG_CSV_COLUMNS.join(','), ...tags.map(t => TAG_CSV_COLUMNS.map(c => csvCell(t[c])).join(','))].join('\n') + '\n';
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'access-control-allow-origin': '*',
          'content-disposition': 'attachment; filename="' + label + '-tags' + (sub ? '-sub' + sub : '') + '.csv"' });
        return res.end(body);
      }
      return send(200, tags);
    }
    if (m === 'GET' && pathname === '/events') { return send(200, filterRecs(sim.globalEvents, q, r => r.workUnit)); }
    if (m === 'GET' && pathname === '/facts') { return send(200, filterRecs(sim.globalFacts, q, r => r.workUnit)); }
    if (m === 'GET' && pathname === '/commands') {
      if (!q.get('limit')) { q.set('limit', '50'); }
      return send(200, filterRecs(sim.globalCommands, q, r => r.workUnit));
    }

    if (m === 'GET' && pathname === '/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'access-control-allow-origin': '*', 'x-accel-buffering': 'no' });
      res.write('retry: 2000\n\n');
      res.write('event: state\ndata: ' + JSON.stringify(stateBody()) + '\n\n');
      sse.add(res);
      req.on('close', () => sse.delete(res));
      return undefined;
    }

    if (pathname === '/params') {
      if (m === 'POST') {
        const b = await readBody(req);
        const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v)));
        if (b.timeFactor !== undefined) { sim.timeFactor = clamp(b.timeFactor, 0.1, 600); }
        if (b.paused !== undefined) { sim.paused = !!b.paused; }
        if (b.faultRate !== undefined) { sim.faultRate = clamp(b.faultRate, 0, 5); }
        if (b.noise !== undefined) { sim.noise = clamp(b.noise, 0, 5); }
        if (b.irregularity !== undefined) { sim.irregularity = clamp(b.irregularity, 0, 2); }
      }
      if (m === 'GET' || m === 'POST') { return send(200, { timeFactor: sim.timeFactor, paused: sim.paused, faultRate: sim.faultRate, noise: sim.noise, irregularity: sim.irregularity }); }
    }

    if (m === 'GET' && pathname === '/scenarios') { return send(200, sim.scenarios()); }
    if (m === 'POST' && pathname === '/scenarios/inject') {
      const b = await readBody(req);
      if (!b.machine || !b.failureMode) { return fail(400, 'machine and failureMode are required'); }
      const r = sim.inject(b);
      return r ? send(200, r) : fail(404, 'unknown machine or failure mode');
    }
    if (m === 'POST' && pathname === '/scenarios/clear') {
      const b = await readBody(req);
      if (!b.machine) { return fail(400, 'machine is required'); }
      const r = sim.clear(b);
      return r ? send(200, r) : fail(404, 'unknown machine ' + b.machine);
    }
    if (m === 'POST' && pathname === '/sensor-fault') {
      const b = await readBody(req);
      const FAULTS = ['COMMS', 'STALE', 'FLATLINE', 'DRIFT', 'SPIKE', 'COUNTER_RESET', 'NONE'];
      if (!FAULTS.includes(b.fault)) { return fail(400, 'fault must be one of ' + FAULTS.join(', ')); }
      if (!b.path && !b.machine) { return fail(400, 'path or machine is required'); }
      const r = sim.sensorFault(b);
      return r ? send(200, r) : fail(404, 'unknown path or machine');
    }

    if (pathname === '/backfill' && m === 'POST') { const b = await readBody(req); return send(202, sim.backfill(b)); }
    if (seg[0] === 'backfill' && seg[1] && m === 'GET') {
      const j = sim.backfills.get(seg[1]);
      if (!j) { return fail(404, 'unknown backfill job ' + seg[1]); }
      const { wallMs, totalRows, truth, ...pub } = j;
      return send(200, pub);
    }

    return fail(404, 'no route ' + m + ' ' + pathname);
  }

  function serveStatic(req, res, pathname) {
    const root = path.resolve(staticDir);
    let file = path.join(root, decodeURIComponent(pathname));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { file = path.join(root, 'index.html'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let p = url.pathname;
    try {
      if (p.startsWith('/api/sim/') || p === '/api/sim') { p = p.slice('/api/sim'.length) || '/'; return await api(req, res, p, url.searchParams); }
      const svc = p.match(/^\/api\/(harness|collector|netctl|qdb)(\/.*)?$/);
      if (svc) { return await services.handle(svc[1], req, res, svc[2] || '/', url.searchParams); }
      if (p.startsWith('/api/')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'no such service' }));
      }
      if (staticDir && req.method === 'GET') { return serveStatic(req, res, p); }
      return await api(req, res, p, url.searchParams);
    } catch (e) {
      if (!res.headersSent) { res.writeHead(e.status || 500, { 'content-type': 'application/json' }); }
      res.end(JSON.stringify({ error: e.message }));
    }
  });

  return {
    server,
    get sim() { return sim; },
    services: () => services,
    listen(port = 4951, host = '127.0.0.1') {
      return new Promise(resolve => server.listen(port, host, () => resolve('http://' + host + ':' + server.address().port)));
    },
    close() {
      clearInterval(ticker); clearInterval(stateTicker); services.close();
      for (const r of sse) { r.end(); }
      return new Promise(resolve => server.close(() => resolve()));
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
  const mock = createMock({ staticDir: arg('--static') });
  const port = Number(arg('--port') || process.env.MOCK_PORT || 4951);
  mock.listen(port, arg('--host') || '127.0.0.1').then(url => {
    console.log('[mock] plant-sim control API mock on ' + url + (arg('--static') ? ' (console from ' + arg('--static') + ', API at /api/sim/*)' : ''));
  });
}
