/*
 * api.mjs: the control API on CONTROL_PORT (contracts/control-api.md). Plain node:http, JSON, no login. A web page may
 * use it only from this computer's own name (allowedOrigin). Errors are {error} with 400/403/404/409.
 */
import http from 'node:http';
import fs from 'node:fs';
import { plantTypes, plantProblems, loadPlant, previewOf, tagsCsv } from './plant.mjs';
import { hostInfo } from './host.mjs';

const STARTED_AT = Date.now();
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return null; } })();

/*
 * May the page that sent this request use the API? Yes when it is on the computer name the API was called by, on any port
 * (the console), and that name cannot be a public site: localhost, an address, a name without dots or a private suffix.
 * As sims/core/src/api.ts originAllowed. A request without Origin is not from another site's page.
 */
function allowedOrigin(req) {
  const name = h => h.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  const own = name(req.headers.host || '');
  if (!(/^[\d.]+$/.test(own) || own.includes(':') || !own.includes('.') || /\.(local|lan|internal|home\.arpa|ts\.net|localhost)$/.test(own))) { return false; }
  try { return name(new URL(req.headers.origin).host) === own; } catch { return false; }
}

function send(res, code, obj, type = 'application/json') {
  if (res.headersSent) { return; }
  const body = type === 'application/json' ? JSON.stringify(obj) : obj;
  res.writeHead(code, { 'content-type': type + (type.startsWith('text/') ? '; charset=utf-8' : '') });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > 1e6) { throw Object.assign(new Error('body too large'), { status: 400 }); } chunks.push(c); }
  if (!n) { return {}; }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('bad JSON'), { status: 400 }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) { throw Object.assign(new Error('the body must be a JSON object'), { status: 400 }); }
  return body;
}

export function createApi(sim) {
  const routes = [];
  const route = (method, pattern, fn) => {
    const keys = [];
    const rx = new RegExp('^' + pattern.replace(/:([a-zA-Z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
    routes.push({ method, rx, keys, fn });
  };

  /* ── health & plant selection ── */
  route('GET', '/', () => sim.health());
  route('GET', '/health', () => sim.health());
  /* host identity for the console banner (contracts/control-api.md § Host) */
  route('GET', '/host', () => hostInfo({ startedAt: STARTED_AT, version: VERSION, plant: sim.health().plant }));
  /* OPC UA server: sessions, subscriptions, monitored items, nodes, last address-space sync, rejected writes */
  route('GET', '/opcua', () => sim.opcuaStatus());
  route('GET', '/plant-types', () => plantTypes(sim.root).types);
  route('GET', '/plant-problems', () => plantProblems(sim.root));
  route('GET', '/plant-types/:id/preview', ({ params, q }) => {
    const { plant } = loadPlant(sim.root, params.id, q.get('size') || 'M');
    return previewOf(plant, { tags: q.get('tags') === '1' || q.get('tags') === 'true' });
  });
  route('GET', '/plant', () => sim.plantView());
  route('POST', '/plant', async ({ body }) => [202, await sim.apply(body)]);

  /* ── live state ── */
  route('GET', '/state', () => sim.state());
  route('GET', '/machines/:code', ({ params }) => sim.machine(params.code));
  route('GET', '/tree', ({ q }) => sim.tree(q.get('tags') !== '0'));
  const tagList = (tags, q) => {
    const sub = q.get('subscription'), wu = q.get('workunit');
    if (sub) { tags = tags.filter(t => t.subscription === sub); }
    if (wu) { tags = tags.filter(t => t.workunit === wu); }
    if ((q.get('format') || 'json') === 'csv') { return [200, tagsCsv(tags), 'text/csv']; }
    return tags;
  };
  route('GET', '/tags', ({ q }) => tagList(sim.requireEngine().plant.tags, q));
  /* the tag list of a plant that has not been applied (prepare subscriptions before a swap) */
  route('GET', '/plant-types/:id/tags', ({ params, q }) => tagList(loadPlant(sim.root, params.id, q.get('size') || 'M').plant.tags, q));
  route('GET', '/events', ({ q }) => sim.records('events', { machine: q.get('machine'), sinceSeq: q.get('sinceSeq') ?? undefined, limit: q.get('limit') }));
  route('GET', '/facts', ({ q }) => sim.records('facts', { machine: q.get('machine'), sinceSeq: q.get('sinceSeq') ?? undefined, limit: q.get('limit') }));
  route('GET', '/commands', ({ q }) => sim.records('commands', { machine: q.get('machine'), limit: q.get('limit') }));

  /* ── control ── */
  route('GET', '/params', () => sim.params());
  route('POST', '/params', ({ body }) => sim.setParams(body));
  route('GET', '/scenarios', () => sim.requireEngine().scenarios());
  route('POST', '/scenarios/inject', ({ body }) => {
    if (!body.machine || !body.failureMode) { throw Object.assign(new Error('machine and failureMode are required'), { status: 400 }); }
    return { truthId: sim.requireEngine().inject({ machine: body.machine, failureMode: body.failureMode, startP: body.startP ?? 0, pfHours: body.pfHours ?? null, hold: !!body.hold }) };
  });
  route('POST', '/scenarios/clear', ({ body }) => {
    if (!body.machine) { throw Object.assign(new Error('machine is required'), { status: 400 }); }
    return { cleared: sim.requireEngine().clearFailures({ machine: body.machine, failureMode: body.failureMode }) };
  });
  route('POST', '/sensor-fault', ({ body }) => ({ paths: sim.requireEngine().injectSensorFault(body) }));
  route('POST', '/machines/:code/mode', ({ params, body }) => { const mode = sim.requireEngine().setMode(params.code, body.mode); sim.persist(); return { code: params.code, mode }; });
  route('POST', '/machines/:code/command', ({ params, body }) => {
    if (!body.type) { throw Object.assign(new Error('type is required'), { status: 400 }); }
    return sim.requireEngine().command(params.code, { type: body.type, payload: body.payload || {}, code: body.code });
  });
  /* roofing lines: the machine side (start / stop / estop / reset / rollset / coilTag / printer / manual / maintenance /
     autostart / bundleReset), contracts/roll-former-hmi.md § Control API */
  route('POST', '/machines/:code/roof', ({ params, body }) => {
    if (!body.action) { throw Object.assign(new Error('action is required'), { status: 400 }); }
    return sim.requireEngine().roofAction(params.code, body);
  });

  /* ── backfill ── */
  route('POST', '/backfill', ({ body }) => [202, sim.startBackfill(body)]);
  route('GET', '/backfill/:jobId', ({ params }) => sim.job(params.jobId));

  const handler = async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://x'); decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'bad path' }); }
    if (req.headers.origin) {
      res.setHeader('vary', 'Origin');
      if (allowedOrigin(req)) {
        res.setHeader('access-control-allow-origin', req.headers.origin);
        res.setHeader('access-control-allow-headers', 'content-type'); res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
      } else if (req.method !== 'GET') { return send(res, 403, { error: 'a page on ' + req.headers.origin + ' may not change this simulator' }); }
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && url.pathname === '/stream') { return stream(sim, req, res); }
    const r = routes.find(x => x.method === req.method && x.rx.test(url.pathname));
    if (!r) {
      const any = routes.some(x => x.rx.test(url.pathname));
      return send(res, any ? 405 : 404, { error: (any ? 'method not allowed: ' : 'no route: ') + req.method + ' ' + url.pathname });
    }
    try {
      const m = url.pathname.match(r.rx);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const body = req.method === 'POST' ? await readBody(req) : {};
      const out = await r.fn({ params, q: url.searchParams, body, req });
      if (Array.isArray(out) && typeof out[0] === 'number' && out.length >= 2 && out.length <= 3 && (out.length === 3 || typeof out[1] === 'object')) { return send(res, out[0], out[1], out[2] || 'application/json'); }
      return send(res, 200, out === undefined ? null : out);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) { console.error('[api] ' + req.method + ' ' + url.pathname + ': ' + (e.stack || e.message)); }
      return send(res, status, { error: e.message });
    }
  };
  return http.createServer(handler);
}

/* SSE: state every wall second, plus event / fact / command / plant as they happen */
function stream(sim, req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.write('retry: 2000\n\n');
  const write = (type, data) => {
    if (res.writableLength > 4e6) { return; }   /* slow client: drop rather than buffer without bound */
    res.write('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n');
  };
  /* the state event is exactly the GET /state body */
  write('state', sim.state());
  const timer = setInterval(() => write('state', sim.state()), 1000);
  const off = sim.subscribe((type, data) => write(type, data));
  req.on('close', () => { clearInterval(timer); off(); });
}
