/*
 * api.ts — the control API, the live WebSocket and the config UI, on one HTTP port.
 *
 * REST under /api (sdk/core/API.md), WebSocket at /ws, and the built UI (sdk/ui/dist) for every
 * other path. Plain node:http, JSON.
 *
 * Access (apiSecurity below): browsers may call the API only from the simulator's own host name (its UI, the sims
 * portal on the same machine or tailnet name) or from origins in SIM_ALLOWED_ORIGINS. A page anywhere else can no
 * longer change a simulator: a write that carries a foreign Origin is refused, and CORS is not granted to it.
 * Clients that send no Origin (the Fuuz gateway, flows, curl, scripts) are not affected, unless SIM_API_TOKEN is set:
 * then every write needs the token (x-sim-token header, or Authorization: Bearer). Reads stay open, but only under a
 * host name that cannot be a public site pointed at this machine (hostAllowed: DNS rebinding).
 * Errors are { error, details? } with 400 / 403 / 404 / 409.
 *
 * Request bodies: schemas.ts checks the top-level shape where a route reads fields or a list (bodyFields,
 * bodyList); the Simulator's own validation (config.ts) checks the rest, with the messages it has always had.
 */
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { jsonValue, DATA_TYPES, QUALITIES } from './types.ts';
import { GENERATOR_TYPES } from './generators.ts';
import { TAG_FAULTS, DEVICE_FAULTS } from './faults.ts';
import type { FaultSpec } from './faults.ts';
import { LIMIT_TYPES } from './alarms.ts';
import type { AlarmChange, CatalogAlarm } from './alarms.ts';
import { STEP_ACTIONS } from './scenarios.ts';
import type { Scenario } from './scenarios.ts';
import { tagsToCsv, csvToTags } from './config.ts';
import type { AlarmAck, DeviceConfig, Group, TagInput } from './config.ts';
import type { PostingDef, PostingEvent } from './postings.ts';
import type { ClientEvent, LogEntry } from './clients.ts';
import type { DeviceEvent, FaultEvent, ScenarioEvent, SettingsEvent, Simulator, StructureEvent, ValueChange } from './engine.ts';
import { bodyFields, bodyList, decodeEnv } from './schemas.ts';
import type { EnvInput } from './schemas.ts';

const CORS_BASE = { 'access-control-allow-headers': 'content-type, x-sim-token, authorization', 'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS', vary: 'Origin' };

export interface ApiSecurity { origins: string[]; token: string | null }

/*
 * apiSecurity(env): { origins: [allowed origins, or '*'], token: string | null }
 *   SIM_ALLOWED_ORIGINS  comma list of extra origins allowed to call the API from a browser, e.g.
 *                        https://acme.fuuz.app,http://pc-name:8099 . '*' allows any origin (the old, open behaviour).
 *   SIM_API_TOKEN        when set, writes (POST, PUT, DELETE) need it in x-sim-token or Authorization: Bearer <token>.
 */
export function apiSecurity(env: EnvInput = process.env): ApiSecurity {
  const e = decodeEnv(env);
  const origins = (e.SIM_ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
  return { origins, token: e.SIM_API_TOKEN || null };
}

/* a Host header without its port */
const hostName = (host: string | null | undefined): string => String(host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();

/* is a browser page at `origin` allowed to call this API, reached under the Host header `host`? */
export function originAllowed(origin: string | null | undefined, host: string | null | undefined, origins: readonly string[] = []): boolean {
  if (!origin) { return true; }                          // not a browser cross-origin call
  if (origins.includes('*') || origins.includes(origin)) { return true; }
  let o: URL;
  try { o = new URL(origin); } catch { return false; }   // includes Origin: null (sandboxed frames, file://)
  const h = hostName(host);
  /* the same machine name, any port (the UI itself, the sims portal). Only for names that cannot be a public site
     pointed at this machine (DNS rebinding): localhost, IP literals, single-label and private-suffix names. */
  return o.hostname.replace(/^\[|\]$/g, '').toLowerCase() === h && privateHost(h);
}
export const privateHost = (h: string): boolean => h === 'localhost' || /^[\d.]+$/.test(h) || h.includes(':') || !h.includes('.') || /\.(local|lan|internal|home\.arpa|ts\.net|localhost)$/.test(h);

/* May this API be read under the Host header `host`? A public name could be another site's, resolving to this machine (DNS
   rebinding): the browser then sends no Origin, so only the Host tells. Names in SIM_ALLOWED_ORIGINS count as this machine's. */
export function hostAllowed(host: string | null | undefined, origins: readonly string[] = []): boolean {
  const h = hostName(host);
  return privateHost(h) || origins.some(o => o === '*' || (URL.canParse(o) && hostName(new URL(o).host) === h));
}

export interface ApiError { error: string; code?: string; details?: unknown }
export interface AccessResult { origin: string | undefined; allowed: boolean; deny: [number, ApiError] | null }

const hostError = (req: IncomingMessage): ApiError => ({ error: `this simulator does not answer as ${req.headers.host} (add http://<name> to SIM_ALLOWED_ORIGINS)`, code: 'host' });

/*
 * accessCheck(req, security): the same rules as this API, for an app's own HTTP listener (coil-line's control port).
 * → { origin, allowed, deny }: deny is null, or [status, body] for a foreign host name, and for a write from a foreign origin or without the token.
 */
export function accessCheck(req: IncomingMessage, security: ApiSecurity = apiSecurity()): AccessResult {
  const origin = req.headers.origin;
  const allowed = originAllowed(origin, req.headers.host, security.origins);
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method as string);
  let deny: [number, ApiError] | null = null;
  if (!hostAllowed(req.headers.host, security.origins)) { deny = [403, hostError(req)]; }
  else if (write && !allowed) { deny = [403, { error: `origin ${origin} may not change this simulator (SIM_ALLOWED_ORIGINS)`, code: 'origin' }]; }
  else if (write && security.token && !sameSecret(tokenOf(req), security.token)) { deny = [401, { error: 'this simulator needs its API token for changes (SIM_API_TOKEN)', code: 'token' }]; }
  return { origin, allowed, deny };
}

const tokenOf = (req: IncomingMessage): unknown => req.headers['x-sim-token'] || (/^Bearer\s+(.+)$/i.exec(req.headers.authorization || '') || [])[1] || null;
/* constant-time compare of two secrets. Hashing first gives timingSafeEqual equal-length inputs whatever the caller
   sent: comparing the raw strings threw on a header of the right character count but another byte length. */
const digest = (v: string) => crypto.createHash('sha256').update(String(v)).digest();
export const sameSecret = (a: unknown, b: unknown): boolean => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(digest(a), digest(b));
const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.map': 'application/json' };

type Headers = Record<string, string>;
/* the response, with the CORS headers handle() grants it */
type Res = ServerResponse & { cors?: Headers };

function send(res: Res, code: number, obj: unknown, type = 'application/json', extra: Headers = {}): void {
  if (res.headersSent) { return; }
  const body = type === 'application/json' && typeof obj !== 'string' ? JSON.stringify(obj) : obj;
  res.writeHead(code, { 'content-type': type + (type.startsWith('text/') || type === 'application/json' ? '; charset=utf-8' : ''), 'cache-control': 'no-store', ...(res.cors || {}), ...extra });
  res.end(body);
}

async function readBody(req: IncomingMessage, limit = 8e6): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) { n += (c as Buffer).length; if (n > limit) { throw Object.assign(new Error('body too large'), { status: 413 }); } chunks.push(c as Buffer); }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) { return {}; }
  if ((req.headers['content-type'] || '').startsWith('text/csv')) { return { csv: text }; }
  try { return JSON.parse(text) as unknown; } catch { throw Object.assign(new Error('bad JSON'), { status: 400 }); }
}

const DEFAULT_UI = fileURLToPath(new URL('../../ui/dist/', import.meta.url));

export interface FuuzDevice { id: string | undefined; address: string }
export interface FuuzSetup {
  gatewayName: string;
  gatewayUrl: string | null;
  gatewayProbe: string | null;
  packageName: string | null;
  packageVersion: string | null;
  packageUrl: string | null;
  dashboardRoute: string | null;
  role: string;
  devices: FuuzDevice[];
}

/*
 * fuuzSetup(env): the "Connect to Fuuz" guide, from the install compose (one simulator, one gateway).
 * Null unless FUUZ_GATEWAY_NAME is set, so a sim run from the repo shows no guide.
 *   FUUZ_GATEWAY_NAME     the name to pair the gateway as (the package's devices expect it)
 *   FUUZ_GATEWAY_URL      the gateway UI as the browser reaches it (http://localhost:<port>)
 *   FUUZ_GATEWAY_PROBE    the same UI as this container reaches it (http://gateway:<port>), for the status check
 *   FUUZ_PACKAGE_NAME / FUUZ_PACKAGE_VERSION / FUUZ_PACKAGE_URL   the .fuuz package to install
 *   FUUZ_DASHBOARD_ROUTE  the dashboard's path in the Fuuz app, e.g. /simsLogix/plantSimControlLogixNative
 *   FUUZ_ROLE             the role that grants the dashboard
 *   FUUZ_DEVICES          "id=address,…": the Fuuz devices the package creates and where each reaches this sim
 */
export function fuuzSetup(env: EnvInput = process.env): FuuzSetup | null {
  const e = decodeEnv(env);
  if (!e.FUUZ_GATEWAY_NAME) { return null; }
  const devices = (e.FUUZ_DEVICES || '').split(',').map(x => x.trim()).filter(Boolean).map(x => { const [id, address = ''] = x.split('='); return { id, address }; });
  return {
    gatewayName: e.FUUZ_GATEWAY_NAME,
    gatewayUrl: e.FUUZ_GATEWAY_URL || null,
    gatewayProbe: e.FUUZ_GATEWAY_PROBE || null,
    packageName: e.FUUZ_PACKAGE_NAME || null,
    packageVersion: e.FUUZ_PACKAGE_VERSION || null,
    packageUrl: e.FUUZ_PACKAGE_URL || null,
    dashboardRoute: e.FUUZ_DASHBOARD_ROUTE || null,
    role: e.FUUZ_ROLE || 'Plant Simulators',
    devices
  };
}

export interface HostInfo { hostname: string; addresses: Array<{ iface: string; address: string; cidr: string | null }>; container: boolean; platform: string; node: string }

/* where this simulator runs: host name, its IPv4 addresses (in Docker, the container's address on each
   network), and whether it is a container. Clients on the same network reach it at these addresses. */
export function hostInfo(): HostInfo {
  const addresses = Object.entries(os.networkInterfaces()).flatMap(([iface, list]) => (list || [])
    .filter(x => !x.internal && x.family === 'IPv4').map(x => ({ iface, address: x.address, cidr: x.cidr })));
  let container = false;
  try { container = fs.existsSync('/.dockerenv'); } catch { /* unknown */ }
  return { hostname: os.hostname(), addresses, container, platform: os.platform(), node: process.version };
}

type Probe = { checked: false } | { checked: true; up: true; status: number } | { checked: true; up: false; error: string };
/* is the gateway's UI answering? any HTTP response counts; a refused or timed-out connection does not */
async function probeGateway(url: string | null, ms = 2500): Promise<Probe> {
  if (!url) { return { checked: false }; }
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms), redirect: 'manual' });
    return { checked: true, up: true, status: r.status };
  } catch (e) {
    const err = e as { cause?: { code?: string }; name?: string };
    return { checked: true, up: false, error: err.cause?.code || err.name || 'unreachable' };
  }
}

/* what an app's meta (startSim opts.meta) tells the UI */
export interface MetaField { key: string; label?: string; type?: string; [k: string]: unknown }
export interface Endpoint { label: string; url: string; [k: string]: unknown }
export interface ApiMeta {
  addressFields?: MetaField[];
  identityFields?: MetaField[];
  settingsFields?: MetaField[];
  endpoints?: ((sim: Simulator) => Endpoint[]) | Endpoint[];
  notes?: string | null;
  postingTopic?: ((sim: Simulator) => string | null) | string | null;
  [k: string]: unknown;
}
/* presets as the API lists and loads them (index.ts presetStore) */
export interface PresetSource { list(): unknown[]; load(id: string): unknown }

/* an app route handler gets this; it returns a value (200 JSON), [status, body] or [status, body, contentType, headers] */
export interface RouteContext { params: Record<string, string>; q: URLSearchParams; body: unknown; req: IncomingMessage }
export type RouteHandler = (c: RouteContext) => unknown;
export type Route = (method: string, pattern: string, fn: RouteHandler) => void;

export interface ApiOptions {
  meta?: ApiMeta | undefined;
  presets?: PresetSource | null | undefined;
  uiDir?: string | undefined;
  fuuz?: FuuzSetup | null | undefined;
  routes?: ((route: Route, sim: Simulator) => void) | null | undefined;
  security?: ApiSecurity | undefined;
}
export interface Api { server: Server; wss: WebSocketServer; close(): Promise<void> }

const isList = (x: unknown): x is readonly unknown[] => Array.isArray(x);
type ThrownError = { message: string; status?: number; details?: unknown };

/*
 * createApi(sim, { meta, presets, uiDir, fuuz, security })
 *   security: apiSecurity() by default (SIM_ALLOWED_ORIGINS, SIM_API_TOKEN)
 *   meta:    { addressFields, identityFields, endpoints: (sim) => [{ label, url }], notes }
 *   presets: { list(): [{ id, title, description }], load(id): config }
 *   routes:  optional (route, sim) => void, to add the app's own /api/... routes
 */
export function createApi(sim: Simulator, { meta = {}, presets = null, uiDir = DEFAULT_UI, fuuz = null, routes: appRoutes = null, security = apiSecurity() }: ApiOptions = {}): Api {
  const routes: Array<{ method: string; rx: RegExp; keys: string[]; fn: RouteHandler }> = [];
  const route: Route = (method, pattern, fn) => {
    const keys: string[] = [];
    const rx = new RegExp('^' + pattern.replace(/:([a-zA-Z]+)/g, (_, k: string) => { keys.push(k); return '([^/]+)'; }) + '/?$');
    routes.push({ method, rx, keys, fn });
  };

  const metaView = () => ({
    app: sim.app,
    addressFields: meta.addressFields || [],
    identityFields: meta.identityFields || [],
    settingsFields: meta.settingsFields || [],
    endpoints: typeof meta.endpoints === 'function' ? meta.endpoints(sim) : (meta.endpoints || []),
    notes: meta.notes || null,
    postingTopic: typeof meta.postingTopic === 'function' ? meta.postingTopic(sim) : (meta.postingTopic || null),
    dataTypes: Object.keys(DATA_TYPES), qualities: QUALITIES,
    generatorTypes: GENERATOR_TYPES, tagFaults: TAG_FAULTS, deviceFaults: DEVICE_FAULTS,
    limitTypes: LIMIT_TYPES, stepActions: STEP_ACTIONS,
    presets: presets ? presets.list() : [],
    fuuz: fuuz ? { ...fuuz, gatewayProbe: undefined } : null,
    /* the "All simulators" page (the fuuz-sim app's dashboard sets it); empty = its usual address */
    portalUrl: process.env['SIM_PORTAL_URL'] || null,
    host: hostInfo(),
    /* the UI asks for the token when a write is refused; it never learns it from here */
    tokenRequired: !!security.token,
    logging: sim.log.on
  });

  /* 503 while the simulation fails at every tick: the API still answers, but the values stand still */
  route('GET', '/api/health', () => {
    const error = sim._tickError, view = { ok: !error, app: sim.app.id, device: sim.cfg.device.name, uptimeS: (Date.now() - sim.startedAt) / 1000 };
    return error ? [503, { ...view, error: 'tick failed: ' + error }] : view;
  });
  route('GET', '/api/meta', metaView);
  /* clients: connections that read this simulator. A simulator that publishes to a broker lists its own broker sessions
     as clients; those say nothing about Fuuz, which subscribes at the broker, so they are left out: publisher is true */
  route('GET', '/api/fuuz/status', async () => {
    if (!fuuz) { return [404, { error: 'not installed with a Fuuz gateway' }]; }
    const all = sim.clients.list(), readers = all.filter(c => !/^mqtts?:\/\//.test(c.remote || ''));
    return { gateway: await probeGateway(fuuz.gatewayProbe), clients: readers.length, publisher: all.length > readers.length };
  });
  route('GET', '/api/snapshot', () => sim.snapshot());

  /* device */
  route('GET', '/api/device', () => sim.deviceView());
  route('PUT', '/api/device', ({ body }) => sim.setDevice(bodyFields(body) as Partial<DeviceConfig>));
  route('POST', '/api/device/state', ({ body }) => { const b = bodyFields(body); return b['release'] ? sim.releaseState() : sim.setState(b['state'] as string, b['hold'] !== false); });
  route('GET', '/api/model', () => sim.cfg.model);
  route('PUT', '/api/model', ({ body }) => sim.setModel(bodyFields(body)));
  route('GET', '/api/settings', () => sim.cfg.settings);
  route('PUT', '/api/settings', ({ body, q }) => sim.setSettings(bodyFields(body), q.get('replace') === '1'));
  route('GET', '/api/groups', () => sim.cfg.groups);
  route('PUT', '/api/groups', ({ body }) => sim.setGroups(bodyList(body, 'groups') as Group[]));

  /* tags */
  route('GET', '/api/tags', ({ q }) => {
    if (q.get('format') === 'csv') { return [200, tagsToCsv(sim.cfg.tags), 'text/csv', { 'content-disposition': `attachment; filename="${sim.app.id}-tags.csv"` }]; }
    return sim.tagsView();
  });
  route('POST', '/api/tags', ({ body }) => [201, sim.addTag(bodyFields(body) as TagInput)]);
  route('POST', '/api/tags/import', ({ body, q }) => {
    const b = isList(body) ? {} : bodyFields(body);
    const list = typeof b['csv'] === 'string' ? csvToTags(b['csv']) : bodyList(body, 'tags');
    return sim.importTags(list as TagInput[], q.get('mode') || b['mode'] || 'merge');
  });
  route('GET', '/api/tags/:id', ({ params }) => sim.tagView(params['id']!) ?? [404, { error: 'no tag ' + params['id'] }]);
  route('PUT', '/api/tags/:id', ({ params, body }) => sim.updateTag(params['id']!, bodyFields(body)));
  route('DELETE', '/api/tags/:id', ({ params }) => sim.removeTag(params['id']!));
  route('POST', '/api/tags/:id/write', ({ params, body }) => sim.write(params['id']!, bodyFields(body)['value'], 'ui'));

  /* faults */
  route('GET', '/api/faults', () => ({ active: sim.faults.list(), random: sim.cfg.randomFaults }));
  route('POST', '/api/faults', ({ body }) => [201, sim.injectFault(bodyFields(body) as FaultSpec)]);
  route('DELETE', '/api/faults', ({ q }) => sim.clearFaults(q.get('target')));
  route('DELETE', '/api/faults/:id', ({ params }) => sim.clearFault(params['id']!));
  route('PUT', '/api/faults/random', ({ body }) => sim.setRandomFaults(bodyList(body, 'random') as FaultSpec[]));

  /* alarms */
  route('GET', '/api/alarms', () => ({ active: sim.alarms.list(), catalog: sim.cfg.alarms, ackTags: sim.cfg.alarmAck || {} }));
  route('PUT', '/api/alarms/ack-tags', ({ body }) => sim.setAlarmAck(bodyFields(body) as AlarmAck));
  route('GET', '/api/alarms/history', () => sim.alarms.history);
  route('PUT', '/api/alarms/catalog', ({ body }) => sim.setAlarmCatalog(bodyList(body, 'catalog') as CatalogAlarm[]));
  route('POST', '/api/alarms/ack-all', () => sim.ackAllAlarms());
  route('POST', '/api/alarms/:id/raise', ({ params, body }) => sim.raiseAlarm(params['id']!, bodyFields(body)));
  route('POST', '/api/alarms/:id/clear', ({ params }) => sim.clearAlarm(params['id']!));
  route('POST', '/api/alarms/:id/ack', ({ params }) => sim.ackAlarm(params['id']!));

  /* production postings */
  route('GET', '/api/postings', () => sim.postingsView());
  route('PUT', '/api/postings', ({ body }) => sim.setPostings(bodyList(body, 'postings') as PostingDef[]));
  route('POST', '/api/postings/:id/post', ({ params }) => [201, sim.postNow(params['id']!)]);
  route('POST', '/api/postings/:id/ack', ({ params }) => sim.ackPosting(params['id']!));

  /* scenarios */
  route('GET', '/api/scenarios', () => ({ defined: sim.cfg.scenarios, running: sim.scenarios.list(sim.simT) }));
  route('PUT', '/api/scenarios', ({ body }) => sim.setScenarios(bodyList(body, 'scenarios') as Scenario[]));
  route('POST', '/api/scenarios/:id/run', ({ params }) => sim.runScenario(params['id']!));
  route('POST', '/api/scenarios/:id/stop', ({ params }) => sim.stopScenario(params['id']!));

  /* clients and log */
  route('GET', '/api/clients', () => sim.clients.list());
  route('POST', '/api/clients/:id/kick', ({ params }) => (sim.clients.kick(params['id']!) ? { kicked: params['id'] } : [404, { error: 'no client ' + params['id'] }]));
  route('GET', '/api/log', ({ q }) => sim.log.since(+(q.get('since') || 0)));
  route('DELETE', '/api/log', () => { sim.log.clear(); return { cleared: true }; });
  route('PUT', '/api/log', ({ body }) => { sim.log.on = bodyFields(body)['on'] !== false; return { on: sim.log.on }; });

  /* config */
  route('GET', '/api/config/export', () => [200, JSON.stringify(sim.exportConfig(), null, 2), 'application/json', { 'content-disposition': `attachment; filename="${sim.app.id}-${sim.cfg.device.name.replace(/[^\w .-]+/g, '_')}.json"` }]);
  route('POST', '/api/config/import', ({ body }) => {
    const b = bodyFields(body);
    if (!b['device'] || typeof b['device'] !== 'object' || !isList(b['tags'])) { return [400, { error: 'not a simulator config: it needs device and tags' }]; }
    return sim.importConfig(b);
  });
  route('GET', '/api/presets', () => (presets ? presets.list() : []));
  route('POST', '/api/config/reset', ({ body }) => {
    if (!presets) { return [404, { error: 'no presets' }]; }
    const id = bodyFields(body)['preset'] || sim.cfg.preset;
    const cfg = presets.load(id as string);
    if (!cfg) { return [404, { error: 'no preset ' + id }]; }
    return sim.importConfig(cfg);
  });

  /* app-specific routes (an app's own object browser etc.): appRoutes(route, sim), paths under /api/ */
  if (typeof appRoutes === 'function') { appRoutes(route, sim); }

  /* ── static UI ── */
  const uiRoot = path.resolve(uiDir) + path.sep;
  const serveStatic = (_req: IncomingMessage, res: Res, url: URL): void => {
    let rel: string;
    try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'bad path' }); }
    if (rel === '/' || !path.extname(rel)) { rel = '/index.html'; }
    const file = path.join(uiRoot, rel);
    if (!file.startsWith(uiRoot)) { return send(res, 403, { error: 'forbidden' }); }
    fs.readFile(file, (err, buf) => {
      if (err) {
        if (rel === '/index.html') { return send(res, 200, uiMissingPage(sim.app.title), 'text/html'); }
        return send(res, 404, { error: 'not found' });
      }
      const type = MIME[path.extname(file)] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'cache-control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' });
      res.end(buf);
    });
  };

  const handle = async (req: IncomingMessage, res: Res): Promise<void> => {
    let url: URL;
    try { url = new URL(req.url as string, 'http://x'); } catch { return send(res, 400, { error: 'bad request' }); }
    const origin = req.headers.origin;
    const allowed = originAllowed(origin, req.headers.host, security.origins);
    if (origin && allowed) { res.cors = { ...CORS_BASE, 'access-control-allow-origin': origin }; }
    if (req.method === 'OPTIONS') { return allowed ? send(res, 204, '') : send(res, 403, { error: 'origin not allowed', code: 'origin' }); }
    const write = !['GET', 'HEAD'].includes(req.method as string);
    if (write && !allowed) { return send(res, 403, { error: `origin ${origin} may not change this simulator (SIM_ALLOWED_ORIGINS)`, code: 'origin' }); }
    if (write && security.token && url.pathname.startsWith('/api/') && !sameSecret(tokenOf(req), security.token)) {
      return send(res, 401, { error: 'this simulator needs its API token for changes (SIM_API_TOKEN)', code: 'token' });
    }
    if (url.pathname.startsWith('/api/') && !hostAllowed(req.headers.host, security.origins)) { return send(res, 403, hostError(req)); }
    if (!url.pathname.startsWith('/api/')) {
      if (req.method === 'GET' || req.method === 'HEAD') { return serveStatic(req, res, url); }
      return send(res, 404, { error: 'not found' });
    }
    for (const r of routes) {
      if (r.method !== req.method) { continue; }
      const m = r.rx.exec(url.pathname);
      if (!m) { continue; }
      try {
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)]));
        const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
        const out = await r.fn({ params, q: url.searchParams, body, req });
        if (isList(out)) {
          const [status, obj, type, headers] = out;
          if (Number.isInteger(status) && (status as number) >= 100 && (status as number) < 600 && out.length >= 2 && out.length <= 4 && (out.length > 2 || (obj && typeof obj === 'object'))) { return send(res, status as number, obj, type as string | undefined, headers as Headers | undefined); }
        }
        return send(res, 200, out);
      } catch (e) {
        /* a route throws Errors ({ status, details } from the Simulator) */
        const err = e as ThrownError;
        return send(res, err.status || (e instanceof URIError ? 400 : 500), { error: err.message, details: err.details });
      }
    }
    return send(res, 404, { error: 'no route ' + req.method + ' ' + url.pathname });
  };
  /* nothing a request does may end the process: an error outside a route's own try answers 500 */
  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => { try { send(res, 500, { error: (e as ThrownError | null | undefined)?.message || 'internal error' }); } catch { res.destroy(); } });
  });

  /* ── live WebSocket ── */
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536 });   /* clients send nothing we read */
  server.on('upgrade', (req: IncomingMessage, sock: Duplex, head: Buffer) => {
    let p: string | null = null;
    try { p = new URL(req.url as string, 'http://x').pathname; } catch { /* bad url */ }
    /* a page on another site could otherwise read the live feed through a visitor's browser */
    if (p !== '/ws' || !hostAllowed(req.headers.host, security.origins) || !originAllowed(req.headers.origin, req.headers.host, security.origins)) { sock.destroy(); return; }
    wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws, req));
  });
  const broadcast = (msg: unknown) => { if (!wss.clients.size) { return; } const s = JSON.stringify(msg); for (const c of wss.clients) { if (c.readyState === 1 && c.bufferedAmount < 4e6) { c.send(s); } } };
  wss.on('connection', (ws: WebSocket) => {
    ws.on('error', () => ws.terminate());   /* a malformed frame */
    ws.send(JSON.stringify({ type: 'hello', meta: metaView(), snapshot: sim.snapshot() }));
  });

  /* values are coalesced: the last value per tag, flushed every 100 ms */
  let pending = new Map<string, ValueChange>();
  const onValues = (batch: ValueChange[]) => { if (wss.clients.size) { for (const v of batch) { pending.set(v.id, v); } } };
  const flush = setInterval(() => {
    if (!pending.size) { return; }
    const out: Array<{ id: string; value: unknown; quality: string; ts: number }> = [];
    const batch = pending;
    pending = new Map();
    for (const v of batch.values()) { const t = sim.tag(v.id); if (t) { out.push({ id: v.id, value: jsonValue(t, v.value), quality: v.quality, ts: v.ts }); } }
    broadcast({ type: 'values', data: out });
  }, 100);
  const deviceTick = setInterval(() => { if (wss.clients.size) { broadcast({ type: 'device', data: sim.deviceView() }); } }, 1000);

  const forward = {
    values: onValues,
    structure: (e: StructureEvent) => broadcast({ type: 'structure', data: { op: e.op, tag: e.tag ? sim.tagView(e.tag.id) ?? e.tag : null }, snapshot: e.op === 'reload' ? sim.snapshot() : undefined }),
    device: (e: DeviceEvent) => broadcast({ type: 'device', data: e.device, changed: e.changed }),
    settings: (e: SettingsEvent) => broadcast({ type: 'settings', data: e.settings }),
    alarm: (e: AlarmChange) => broadcast({ type: 'alarm', data: e, active: sim.alarms.list() }),
    fault: (e: FaultEvent) => broadcast({ type: 'fault', data: e, active: sim.faults.list() }),
    scenario: (e: ScenarioEvent) => broadcast({ type: 'scenario', data: e, running: sim.scenarios.list(sim.simT) }),
    posting: (e: PostingEvent) => broadcast({ type: 'posting', data: e, postings: sim.postingsView() }),
    client: (e: ClientEvent) => broadcast({ type: 'client', data: e, clients: sim.clients.list() }),
    log: (e: LogEntry) => broadcast({ type: 'log', data: e }),
    config: () => broadcast({ type: 'config' })
  };
  for (const [ev, fn] of Object.entries(forward)) { sim.on(ev, fn); }

  const close = () => new Promise<void>(r => {
    clearInterval(flush); clearInterval(deviceTick);
    for (const [ev, fn] of Object.entries(forward)) { sim.off(ev, fn); }
    for (const c of wss.clients) { c.terminate(); }
    wss.close();
    server.close(() => r());
    server.closeAllConnections?.();
  });

  return { server, wss, close };
}

/* the "config UI is not built" page, in the Kōjō style (binary/src/hub.html tokens, both themes) */
export function uiMissingPage(title: string): string {
  const t = String(title).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c] ?? c);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><title>${t}</title>
<style>:root{--page:#101010;--card:#222222;--line:#4A4A4A;--text:#F5F5F5;--muted:#ABABAB;--link:#7CB8FF;--code:#303030}
@media (prefers-color-scheme: light){:root{--page:#E4E4E4;--card:#FFFFFF;--line:#D0D0D0;--text:#141414;--muted:#5C5C5C;--link:#084789;--code:#F5F5F5}}
body{margin:0;font:400 14px/20px Roboto,'Helvetica Neue',Helvetica,Arial,system-ui,sans-serif;background:var(--page);color:var(--text)}
.top{height:48px;display:flex;align-items:center;padding:0 20px;background:#4E25E2;color:#fff;font-size:18px;font-weight:500}
main{margin:24px;max-width:40rem;padding:16px 20px;background:var(--card);border:1px solid var(--line);border-radius:6px}
a{color:var(--link)}code{font-family:'Roboto Mono',ui-monospace,Menlo,Consolas,monospace;background:var(--code);padding:1px 5px;border-radius:4px}</style></head>
<body><header class="top">${t}</header><main><p>The config UI is not built. Run <code>npm run build</code> in the SDK. The API is at <a href="/api/snapshot">/api/snapshot</a>.</p></main></body></html>`;
}
