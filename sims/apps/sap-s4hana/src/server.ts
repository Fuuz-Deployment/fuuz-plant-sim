#!/usr/bin/env node
/*
 * server.ts: the simulated S/4HANA system's ICM HTTP port. In front of every OData service, what SAP Gateway on an
 * on-premise S/4HANA does (adapted from apps/sap-odata-mock):
 *
 *   /sap/opu/odata/sap/<SERVICE>/…   the services (src/odata.ts, src/services.ts)
 *   Basic auth                       users from S4_USERS; 401 with SAP's realm otherwise
 *   APIKey header (optional)         S4_APIKEY set: a request with "APIKey: <key>" is let in as user APIKEY, role
 *                                    S4_APIKEY_ROLE (read), like the SAP Business Accelerator Hub sandbox
 *   ?sap-client=                     only the configured client (100)
 *   CSRF                             x-csrf-token: Fetch on a GET/HEAD returns a token (and a session cookie); every
 *                                    POST / PUT / PATCH / MERGE / DELETE without it gets 403 "CSRF token validation failed"
 *   read-only user                   403 on every change (inside $batch too)
 *   /                                JSON: system, client, the service URLs
 *   /health                          for the fuuz-sim app
 *   /sim/reset (POST), /sim/ewm/stock (GET)    simulator-only: back to the seed; bin stock (full / any user)
 *
 * Environment: PORT (8000), SAP_CLIENT (100), SAP_SID (S4H), S4_USERS ("USER:password:full|read,…"),
 *              S4_PASSWORD (overrides every user's password), S4_APIKEY, S4_APIKEY_ROLE, LOG_REQUESTS=1
 *              (checked by schemas.ts decodeEnv).
 * State: in memory, from data/ecc-plant-1000.json (tools/make-seed.mjs); gone on restart. The seed's dates are aged
 *        to the clock first (src/aging.ts), on start and on reset, so its open orders and deliveries stay current.
 *
 * src/main.ts runs this inside the simulator framework (config UI on 8080) and passes three hooks:
 *   users     a function, so the users come from the Protocol settings
 *   gate      (req) -> null (go on) | 'drop' (destroy the socket) | { status, body, headers }: power, comm loss, faults
 *   onRequest ({ user, method, service, path, status, ms, remote, error }) after each answered request
 */
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, ODATA_ROOT } from './odata.ts';
import type { User } from './odata.ts';
import { HANDLERS } from './services.ts';
import { buildWorld, WAREHOUSE } from './world.ts';
import { ageDays, ageSeed } from './aging.ts';
import type { World } from './world.ts';
import { errorBody, errorMessageOf, ODataError } from './edm.ts';
import { decodeEnv, decodeSeed, decodeServiceSchema, parseUsers } from './schemas.ts';

export { parseUsers };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
export const SEED_FILE = path.join(ROOT, 'data', 'ecc-plant-1000.json');
const MODIFY = new Set(['POST', 'PUT', 'PATCH', 'MERGE', 'DELETE']);
const MAX_SESSIONS = 1000;

/* what the gate hook answers instead of the request: a status, a text or JSON body, headers */
export interface GateAnswer { status: number; body: unknown; headers?: Record<string, string> }
/* one answered request, for the onRequest hook */
export interface RequestNote { user: string; method: string; service: string; path: string; status: number; ms: number; remote: string | undefined; error: string | null | undefined }
export interface StartOptions {
  port?: number; host?: string; client?: string; sid?: string;
  users?: Map<string, User> | (() => Map<string, User>);
  apiKey?: string; apiKeyRole?: string; seedFile?: string; logRequests?: boolean; clock?: () => number;
  /* false: the seed's dates as committed, not aged to the clock */
  age?: boolean;
  gate?: ((req: IncomingMessage) => Promise<'drop' | GateAnswer | null> | 'drop' | GateAnswer | null) | null;
  onRequest?: ((r: RequestNote) => void) | null;
  accept?: () => boolean;
}
export interface S4Server {
  server: http.Server; port: number; world: { S: World }; engine: Engine; reset(): void; stop(): Promise<void>;
}

export async function start(opts: StartOptions = {}): Promise<S4Server> {
  const env = decodeEnv(process.env);
  const {
    port = +(env.PORT || 8000), host = env.HOST || '0.0.0.0',
    client = env.SAP_CLIENT || '100', sid = env.SAP_SID || 'S4H',
    users = parseUsers(env.S4_USERS || 'RFC_FUUZ:Fuuz-Sim-1:full,RFC_READ:Fuuz-Sim-1:read', env.S4_PASSWORD),
    apiKey = env.S4_APIKEY || '', apiKeyRole = env.S4_APIKEY_ROLE || 'read',
    seedFile = SEED_FILE, logRequests = env.LOG_REQUESTS === '1', clock = () => Date.now(),
    gate = null, onRequest = null, accept = () => true, age = true
  } = opts;
  const userMap = () => (typeof users === 'function' ? users() : users);
  if (!fs.existsSync(seedFile)) { throw new Error(`${seedFile} is missing: run node tools/make-seed.mjs (from the app folder, inside the sims checkout)`); }
  const seed = decodeSeed(JSON.parse(fs.readFileSync(seedFile, 'utf8')), seedFile);
  const schemaFile = path.join(ROOT, 'service', 'schema.json');
  const schema = decodeServiceSchema(JSON.parse(fs.readFileSync(schemaFile, 'utf8')), schemaFile);
  /* the seed as of now (src/aging.ts), then the world built from it */
  const fresh = (): World => { const now = clock(); return buildWorld(age ? ageSeed(seed, now) : seed, { now }); };
  const world = { S: fresh() };
  const engine = new Engine({ schema, handlers: HANDLERS, world, metadataDir: path.join(ROOT, 'service'), clock });
  const realm = `SAP NetWeaver Application Server [${sid}/${client}]`;
  /* security sessions, as SAP Gateway keeps them: the SAP_SESSIONID cookie -> who logged on and the CSRF token, which is
     good only with that cookie. The oldest go when a client that never sends its cookie back piles them up */
  const sessions = new Map<string, { user: string; token: string }>();
  const cookieName = `SAP_SESSIONID_${sid}_${client}`;
  const sessionOf = (req: IncomingMessage, user: string) => {
    const id = String(req.headers.cookie || '').split(';').map(c => c.trim()).find(c => c.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const s = id ? sessions.get(id) : undefined;
    return s?.user === user ? s : undefined;
  };
  const reset = () => { world.S = fresh(); sessions.clear(); };

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(res.req.method === 'HEAD' ? undefined : text);
  };
  const challenge = (res: ServerResponse, text: string) => send(res, 401, text, { 'www-authenticate': `Basic realm="${realm}"`, 'content-type': 'text/plain' });

  /* who is calling: Basic user, or the API key; null after answering 401 */
  const logon = (req: IncomingMessage, res: ServerResponse, url: URL): User | null => {
    const c = url.searchParams.get('sap-client') || req.headers['sap-client'];
    if (c && c !== client) { challenge(res, `Logon failed: client ${String(c)} is not available in this system`); return null; }
    const m = /^Basic (.+)$/i.exec(req.headers.authorization || '');
    if (m) {
      const [name = '', ...pw] = Buffer.from(m[1] as string, 'base64').toString('utf8').split(':');
      const u = name && userMap().get(name.toUpperCase());
      if (!u || u.password !== pw.join(':')) { challenge(res, 'Logon failed'); return null; }
      return u;
    }
    const key = req.headers['apikey'];
    if (key !== undefined && apiKey) {
      if (key !== apiKey) { send(res, 401, { fault: { faultstring: 'Invalid ApiKey', detail: { errorcode: 'oauth.v2.InvalidApiKey' } } }); return null; }
      return { user: 'APIKEY', role: apiKeyRole };
    }
    challenge(res, 'Logon failed');
    return null;
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;   /* read before logon, so capped: an endless POST must not fill the process's memory */
    try {
      for await (const c of req as AsyncIterable<Buffer>) { size += c.length; if (size > 8e6) { res.writeHead(413, { 'content-type': 'text/plain', connection: 'close' }); res.end('request entity too large'); req.destroy(); return; } chunks.push(c); }
    } catch { return; }   /* the client went away mid-request: nobody to answer */
    const body = Buffer.concat(chunks).toString('utf8');
    let url: URL;   /* a malformed request line answers 400 and must not end the process */
    try { url = new URL(req.url as string, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); res.end('bad request'); return; }
    const method = req.method as string;
    const t0 = clock();
    const note = (u: User | null, status: number, service = '', p = url.pathname, error: string | null | undefined = null) => {
      if (onRequest) { try { onRequest({ user: u?.user || '', method, service, path: p + url.search, status, ms: clock() - t0, remote: req.socket.remoteAddress, error }); } catch { /* the hook must not break a request */ } }
    };
    if (gate && url.pathname !== '/health') {
      const g = await gate(req);
      if (g === 'drop') { req.socket.destroy(); return; }
      if (g) { send(res, g.status, g.body, g.headers || {}); note(null, g.status, '', url.pathname, typeof g.body === 'string' ? g.body : errorMessageOf(g.body) || ''); return; }
    }
    const origin = `http://${req.headers.host || 'localhost'}`;
    try {
      if (url.pathname === '/health') { send(res, 200, { ok: true }); return; }
      if (url.pathname === '/') {
        send(res, 200, {
          system: sid, client, release: 'S/4HANA (simulated, on-premise style)', plant: '1000', ewmWarehouse: WAREHOUSE,
          services: Object.fromEntries(engine.services().map(s => [s, { url: `${origin}${ODATA_ROOT}${s}/`, metadata: `${origin}${ODATA_ROOT}${s}/$metadata` }])),
          auth: { basic: [...userMap().values()].map(u => ({ user: u.user, role: u.role })), apiKey: apiKey ? `header APIKey (role ${apiKeyRole})` : 'off' },
          seededAt: seed.seededAt, agedDays: age ? ageDays(seed.seededAt, clock()) : 0, simulator: { reset: 'POST /sim/reset', binStock: 'GET /sim/ewm/stock' }
        });
        return;
      }
      if (url.pathname.startsWith('/sim/')) {
        const u = logon(req, res, url);
        if (!u) { return; }
        if (url.pathname === '/sim/reset' && method === 'POST') {
          if (u.role !== 'full') { send(res, 403, { error: 'reset needs a full user' }); return; }
          reset();
          send(res, 200, { ok: true, reset: true });
          return;
        }
        if (url.pathname === '/sim/ewm/stock' && method === 'GET') {
          const S = world.S;
          const product = url.searchParams.get('product'), bin = url.searchParams.get('bin');
          send(res, 200, { warehouse: WAREHOUSE, stock: S.binStock.filter(q => (!product || q.Product === product) && (!bin || q.StorageBin === bin)).map(q => ({ ...q })) });
          return;
        }
        send(res, 404, { error: 'not found' });
        return;
      }
      if (!url.pathname.startsWith(ODATA_ROOT)) { send(res, 404, 'Not found', { 'content-type': 'text/plain' }); return; }
      const rest = url.pathname.slice(ODATA_ROOT.length);
      const service = (rest.split('/')[0] as string).split(';')[0]!.toUpperCase();
      if (!engine.services().includes(service)) {
        send(res, 404, errorBody(new ODataError(404, '/IWFND/MED/170', `No service found for namespace '/SAP/', name '${service}', version '0001'`), service));
        return;
      }
      if (!rest.includes('/')) { res.writeHead(301, { location: url.pathname + '/' + url.search }); res.end(); return; }
      const u = logon(req, res, url);
      if (!u) { note(null, res.statusCode, service, rest.slice(service.length), 'Logon failed'); return; }

      /* CSRF, as SAP Gateway does it */
      const asked = String(req.headers['x-csrf-token'] || '');
      const headers: Record<string, string> = { dataserviceversion: '2.0' };
      if (!MODIFY.has(method) && asked.toLowerCase() === 'fetch') {
        let s = sessionOf(req, u.user);
        if (!s) {
          const id = crypto.randomBytes(16).toString('hex');
          s = { user: u.user, token: crypto.randomBytes(18).toString('base64') };
          sessions.set(id, s);
          if (sessions.size > MAX_SESSIONS) { sessions.delete(sessions.keys().next().value as string); }
          headers['set-cookie'] = `${cookieName}=${id}; path=/; HttpOnly`;
        }
        headers['x-csrf-token'] = s.token;
      }
      if (MODIFY.has(method) && (!asked || sessionOf(req, u.user)?.token !== asked)) {
        res.writeHead(403, { 'x-csrf-token': 'Required', 'content-type': 'text/plain' });
        res.end('CSRF token validation failed');
        note(u, 403, service, rest.slice(service.length), 'CSRF token validation failed');
        return;
      }
      if (logRequests) { console.log(`${new Date().toISOString()} ${u.user} ${method} ${req.url}`); }
      let p = rest.slice(service.length);
      try { p = decodeURIComponent(p); } catch { /* keep it as sent */ }
      const r = await engine.handle({ method, service, path: p, query: url.searchParams, headers: req.headers, body, user: u, origin });
      note(u, r.status, service, p, r.status >= 400 ? (typeof r.body === 'object' ? errorMessageOf(r.body) : String(r.body).slice(0, 200)) : null);
      const out = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
      res.writeHead(r.status, { ...headers, ...r.headers });
      res.end(method === 'HEAD' || r.status === 204 ? undefined : out);
    } catch (e) {
      send(res, 500, errorBody(new ODataError(500, '/IWFND/CM_BEC/026', `Internal error: ${(e as Error).message}`)));
    }
  });
  server.on('connection', s => { if (!accept()) { s.destroy(); } });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const actual = (server.address() as AddressInfo).port;
  return { server, port: actual, world, engine, reset, stop: () => new Promise<void>(r => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = await start();
  console.log(`[sap-s4hana] ${s.engine.services().length} OData V2 services under ${ODATA_ROOT} on :${s.port}`);
  for (const sig of ['SIGINT', 'SIGTERM']) { process.on(sig, async () => { await s.stop(); process.exit(0); }); }
}
