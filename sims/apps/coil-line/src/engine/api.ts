/*
 * api.ts — the plant-sim control API (contracts/control-api.md). Plain node:http, JSON, CORS per opts.access (open without it),
 * no auth (a simulator on a private compose network). Errors are {error} with 400/404/409.
 *
 * Ported from plant-sim (sim/src/api.mjs). The route table is exported (controlRoutes) so the app
 * serves it twice: on CONTROL_PORT (4861, unchanged paths, plus the SSE /stream) and under the core's
 * API on the UI port as /api/plant-sim/<path>. `afterWrite` runs after every POST (the bridge pushes
 * the engine's new values to the core tags at once, also while the device is stopped).
 */
import http from 'node:http';
import fs from 'node:fs';
import { plantTypes, loadPlant, previewOf, tagsCsv } from './plant.ts';
import { hostInfo } from './host.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccessResult } from '@fuuz-sims/sdk';
import type { LiveSim } from './live.ts';
import type { ResolvedTag } from './types.ts';
import { decodeBody } from '../schemas.ts';
import { messageOf, statusOf } from './types.ts';

/* a route's input; body is the parsed JSON (decoded per route with schemas.ts decodeBody) */
export interface ControlContext { params: Record<string, string>; q: URLSearchParams; body: unknown; req: IncomingMessage }
export type ControlHandler = (c: ControlContext) => unknown;
export interface ControlRoute { method: string; pattern: string; fn: ControlHandler }
export interface ControlOptions { afterWrite?: (() => void) | null; access?: (req: IncomingMessage) => AccessResult }
type Res = ServerResponse & { cors?: Record<string, string> };

const STARTED_AT = Date.now();
const VERSION: string | null = (() => { try { return (JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version; } catch { return null; } })();

const CORS_BASE = { 'access-control-allow-headers': 'content-type, x-sim-token, authorization', 'access-control-allow-methods': 'GET,POST,OPTIONS', vary: 'origin' };
/* without an access check (the engine used on its own, tests) the API stays open to any origin, as plant-sim's was */
const OPEN = { 'access-control-allow-origin': '*', ...CORS_BASE };
const corsOf = (res: Res): Record<string, string> => res.cors || OPEN;

function send(res: Res, code: number, obj: unknown, type = 'application/json'): void {
  if (res.headersSent) { return; }
  const body = type === 'application/json' ? JSON.stringify(obj) : obj as string;
  res.writeHead(code, { 'content-type': type + (type.startsWith('text/') ? '; charset=utf-8' : ''), ...corsOf(res) });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req as AsyncIterable<Buffer>) { n += c.length; if (n > 1e6) { throw Object.assign(new Error('body too large'), { status: 400 }); } chunks.push(c); }
  if (!n) { return {}; }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('bad JSON'), { status: 400 }); }
}

export function controlRoutes(sim: LiveSim, { afterWrite = null }: ControlOptions = {}): ControlRoute[] {
  const list: ControlRoute[] = [];
  const route = (method: string, pattern: string, fn: ControlHandler): void => {
    const wrapped: ControlHandler = method === 'POST' && afterWrite ? async ctx => { try { return await fn(ctx); } finally { afterWrite(); } } : fn;
    list.push({ method, pattern, fn: wrapped });
  };

  /* ── health & plant selection ── */
  route('GET', '/', () => sim.health());
  route('GET', '/health', () => sim.health());
  /* host identity for the console banner (contracts/control-api.md § Host) */
  route('GET', '/host', () => hostInfo({ startedAt: STARTED_AT, version: VERSION, plant: sim.health().plant }));
  route('GET', '/plant-types', () => plantTypes(sim.root).types);
  route('GET', '/plant-types/:id/preview', ({ params, q }) => {
    const { plant } = loadPlant(sim.root, params['id']!, q.get('size') || 'M');
    return previewOf(plant, { tags: q.get('tags') === '1' || q.get('tags') === 'true' });
  });
  route('GET', '/plant', () => sim.plantView());
  route('POST', '/plant', async ({ body }) => [202, await sim.apply(decodeBody('plant', body))]);

  /* ── live state ── */
  route('GET', '/state', () => sim.state());
  route('GET', '/machines/:code', ({ params }) => sim.machine(params['code']!));
  route('GET', '/tree', ({ q }) => sim.tree(q.get('tags') !== '0'));
  const tagList = (tags: ResolvedTag[], q: URLSearchParams): unknown => {
    const sub = q.get('subscription'), wu = q.get('workunit');
    if (sub) { tags = tags.filter(t => t.subscription === sub); }
    if (wu) { tags = tags.filter(t => t.workunit === wu); }
    if ((q.get('format') || 'json') === 'csv') { return [200, tagsCsv(tags), 'text/csv']; }
    return tags;
  };
  route('GET', '/tags', ({ q }) => tagList(sim.requireEngine().plant.tags, q));
  /* the tag list of a plant that has not been applied (prepare subscriptions before a swap) */
  route('GET', '/plant-types/:id/tags', ({ params, q }) => tagList(loadPlant(sim.root, params['id']!, q.get('size') || 'M').plant.tags, q));
  route('GET', '/events', ({ q }) => sim.records('events', { machine: q.get('machine'), sinceSeq: q.get('sinceSeq') ?? undefined, limit: q.get('limit') }));
  route('GET', '/facts', ({ q }) => sim.records('facts', { machine: q.get('machine'), sinceSeq: q.get('sinceSeq') ?? undefined, limit: q.get('limit') }));
  route('GET', '/commands', ({ q }) => sim.records('commands', { machine: q.get('machine'), limit: q.get('limit') }));

  /* ── control ── */
  route('GET', '/params', () => sim.params());
  route('POST', '/params', ({ body }) => sim.setParams(decodeBody('params', body)));
  route('GET', '/scenarios', () => sim.requireEngine().scenarios());
  route('POST', '/scenarios/inject', ({ body: raw }) => {
    /* machine and failureMode are required (schemas.ts) */
    const body = decodeBody('inject', raw);
    return { truthId: sim.requireEngine().inject({ machine: body.machine, failureMode: body.failureMode, startP: body.startP ?? 0, pfHours: body.pfHours ?? null, hold: !!body.hold }) };
  });
  route('POST', '/scenarios/clear', ({ body: raw }) => {
    /* machine is required (schemas.ts) */
    const body = decodeBody('clear', raw);
    return { cleared: sim.requireEngine().clearFailures({ machine: body.machine, failureMode: body.failureMode }) };
  });
  route('POST', '/sensor-fault', ({ body }) => ({ paths: sim.requireEngine().injectSensorFault(decodeBody('sensorFault', body)) }));
  route('POST', '/machines/:code/mode', ({ params, body }) => { const mode = sim.requireEngine().setMode(params['code']!, decodeBody('mode', body).mode); sim.persist(); return { code: params['code'], mode }; });
  route('POST', '/machines/:code/command', ({ params, body: raw }) => {
    /* type is required (schemas.ts) */
    const body = decodeBody('command', raw);
    return sim.requireEngine().command(params['code']!, { type: body.type, payload: body.payload || {}, code: body.code });
  });
  /* roofing lines: the machine side (start / stop / estop / reset / rollset / coilTag / printer / manual / maintenance /
     autostart / bundleReset), contracts/roll-former-hmi.md § Control API */
  route('POST', '/machines/:code/roof', ({ params, body }) => {
    /* action is required (schemas.ts) */
    return sim.requireEngine().roofAction(params['code']!, decodeBody('roof', body));
  });

  /* ── backfill ── */
  route('POST', '/backfill', ({ body }) => [202, sim.startBackfill(decodeBody('backfill', body))]);
  route('GET', '/backfill/:jobId', ({ params }) => sim.job(params['jobId']!));
  return list;
}

export function createApi(sim: LiveSim, opts: ControlOptions = {}): http.Server {
  const routes = controlRoutes(sim, opts).map(({ method, pattern, fn }) => {
    const keys: string[] = [];
    const rx = new RegExp('^' + pattern.replace(/:([a-zA-Z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
    return { method, rx, keys, fn };
  });

  const handler = async (req: IncomingMessage, res: Res): Promise<void> => {
    let url: URL;   /* a malformed request line answers 400 and must not end the process */
    try { url = new URL(req.url as string, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); res.end('bad request'); return; }
    /* opts.access(req) → { origin, allowed, deny } (the core's accessCheck): browsers only from this machine's own name or
       SIM_ALLOWED_ORIGINS, and writes need SIM_API_TOKEN when one is set. Scripts and the collector send no Origin. */
    if (opts.access) {
      const a = opts.access(req);
      res.cors = a.origin && a.allowed ? { 'access-control-allow-origin': a.origin, ...CORS_BASE } : {};
      if (req.method === 'OPTIONS') { res.writeHead(a.allowed ? 204 : 403, res.cors); res.end(); return; }
      if (a.deny) { return send(res, a.deny[0], a.deny[1]); }
      /* a JSON body only: a page on another site can post text/plain without a preflight */
      if (req.method === 'POST' && a.origin && !/^application\/json\b/i.test(req.headers['content-type'] || '')) { return send(res, 415, { error: 'send application/json' }); }
    }
    if (req.method === 'OPTIONS') { res.writeHead(204, corsOf(res)); res.end(); return; }
    if (req.method === 'GET' && url.pathname === '/stream') { return stream(sim, req, res); }
    const r = routes.find(x => x.method === req.method && x.rx.test(url.pathname));
    if (!r) {
      const any = routes.some(x => x.rx.test(url.pathname));
      return send(res, any ? 405 : 404, { error: (any ? 'method not allowed: ' : 'no route: ') + req.method + ' ' + url.pathname });
    }
    try {
      const m = url.pathname.match(r.rx)!;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)]));
      const body = req.method === 'POST' ? await readBody(req) : {};
      const out = await r.fn({ params, q: url.searchParams, body, req });
      if (Array.isArray(out) && typeof out[0] === 'number' && out.length >= 2 && out.length <= 3 && (out.length === 3 || typeof out[1] === 'object')) { return send(res, out[0], out[1], (out[2] as string | undefined) || 'application/json'); }
      return send(res, 200, out === undefined ? null : out);
    } catch (e) {
      const status = statusOf(e) || 500;
      if (status >= 500) { console.error('[api] ' + req.method + ' ' + url.pathname + ': ' + ((e as Error).stack || messageOf(e))); }
      return send(res, status, { error: messageOf(e) });
    }
  };
  return http.createServer((req, res) => { void handler(req, res); });
}

/* SSE: state every wall second, plus event / fact / command / plant as they happen */
function stream(sim: LiveSim, req: IncomingMessage, res: Res): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', ...corsOf(res) });
  res.write('retry: 2000\n\n');
  const write = (type: string, data: unknown): void => {
    if (res.writableLength > 4e6) { return; }   /* slow client: drop rather than buffer without bound */
    res.write('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n');
  };
  /* the state event is exactly the GET /state body */
  write('state', sim.state());
  const timer = setInterval(() => write('state', sim.state()), 1000);
  const off = sim.subscribe((type, data) => write(type, data));
  req.on('close', () => { clearInterval(timer); off(); });
}
