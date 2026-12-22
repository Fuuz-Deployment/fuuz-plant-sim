#!/usr/bin/env node
/*
 * server.ts: SAP's open-source OData mock server (@sap-ux/fe-mockserver-core, Apache-2.0, the engine behind
 * SAP Fiori tools' mock server) behind the front door an SAP Gateway on ECC puts in front of every OData service:
 *
 *   /sap/opu/odata/sap/ZPP_PRODORD_SRV/…   the service ($metadata, entity sets, $filter/$select/$top/$skip/
 *                                          $orderby/$expand/$inlinecount/$count, create/update/delete, $batch)
 *   Basic auth                             users from ODATA_USERS; 401 with SAP's realm otherwise
 *   ?sap-client=                           only the configured client (default 100) is accepted
 *   CSRF                                   GET/HEAD with "x-csrf-token: Fetch" returns a token (and a session
 *                                          cookie); POST/PUT/PATCH/MERGE/DELETE without the token are refused
 *                                          403 "CSRF token validation failed", as on a real Gateway
 *   read-only user                         a "read" user gets 403 on every change
 *   /health                                for the fuuz-sim app
 *
 * Environment (decoded in schemas.ts): PORT (8000), HOST (0.0.0.0), SAP_CLIENT (100), SAP_SID (EC1),
 *              ODATA_USERS ("USER:password:full|read,…"), ODATA_PASSWORD (overrides every user's password), LOG_REQUESTS=1.
 * Data: data/*.json, made from the sap-ecc simulator's seed by tools/make-mockdata.mjs on the day in
 * service/mockdata.json. On start its dates are aged to today (src/aging.ts: a temporary copy with every /Date(ms)/
 * moved by the days since then), so its orders stay due this week. Changes live in memory until it restarts.
 */
import http from 'node:http';
import type { IncomingMessage, OutgoingHttpHeader, OutgoingHttpHeaders, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import feMockserver from '@sap-ux/fe-mockserver-core';
import { decodeBasicAuth, decodeEnv, parseUsers } from './schemas.ts';
import { ageDays, agedCopy, madeOn, sweepStaleCopies } from './aging.ts';
import type { User } from './schemas.ts';

export { parseUsers };
export type { User };

/* CommonJS package: its default export arrives as .default */
const FEMockserver = feMockserver.default;
/* the connect-style router the mock server hands out (its types point at an untyped package) */
type Router = (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
export const SERVICE = 'ZPP_PRODORD_SRV';
export const SERVICE_PATH = `/sap/opu/odata/sap/${SERVICE}`;
const MODIFY = new Set(['POST', 'PUT', 'PATCH', 'MERGE', 'DELETE']);

export interface StartOptions {
  port?: number; host?: string; client?: string; sid?: string; users?: Map<string, User>; dataPath?: string; logRequests?: boolean;
  /* the day dataPath's data was made (YYYY-MM-DD; default: service/mockdata.json), now (ms), false: no aging */
  madeOn?: string; clock?: () => number; age?: boolean;
}
export interface ODataMock { server: Server; port: number; agedDays: number; stop: () => Promise<void> }

export async function start(opts: StartOptions = {}): Promise<ODataMock> {
  const env = decodeEnv(process.env);
  const {
    port = env.port, host = env.host, client = env.client, sid = env.sid, users = env.users,
    dataPath = path.join(ROOT, 'data'), logRequests = env.logRequests,
    madeOn: made = madeOn(path.join(ROOT, 'service', 'mockdata.json')), clock = () => Date.now(), age = true
  } = opts;
  /* the data as of today: a temporary aged copy, removed on stop (and when the process exits) */
  const agedDays = age ? ageDays(made, clock()) : 0;
  if (agedDays) { sweepStaleCopies(); }                          /* copies of runs that were killed (src/aging.ts) */
  const copy = agedDays ? agedCopy(dataPath, agedDays) : null;
  const cleanup = (): void => copy?.remove();
  if (copy) { process.once('exit', cleanup); }
  const mock = new FEMockserver({
    services: [{
      urlPath: SERVICE_PATH,
      metadataPath: path.join(ROOT, 'service', 'metadata.xml'),
      mockdataPath: copy ? copy.dir : dataPath,
      generateMockData: false, watch: false, noETag: false, validateETag: true, logRequests
    }]
  });
  try { await mock.isReady; } catch (e) { cleanup(); throw e; }
  const router = mock.getRouter() as unknown as Router;
  const realm = `SAP NetWeaver Application Server [${sid}/${client}]`;
  const tokens = new Map<string, string>();   /* token -> user */

  const sapError = (res: ServerResponse, status: number, code: string, message: string, headers: OutgoingHttpHeaders = {}): void => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify({ error: { code, message: { lang: 'en', value: message }, innererror: { application: { component_id: 'PP', service_namespace: '/SAP/', service_id: SERVICE, service_version: '0001' }, transactionid: crypto.randomBytes(16).toString('hex').toUpperCase(), errordetails: [] } } }));
  };

  const server = http.createServer((req, res) => {
    let url: URL;   /* a malformed request line answers 400 and must not end the process */
    try { url = new URL(req.url ?? '', 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); res.end('bad request'); return; }
    if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
    if (url.pathname === '/' ) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ system: sid, client, service: SERVICE_PATH + '/', metadata: SERVICE_PATH + '/$metadata', engine: '@sap-ux/fe-mockserver-core', dataMadeOn: made, agedDays }));
      return;
    }
    if (!url.pathname.startsWith('/sap/opu/odata/')) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); return; }
    if (!url.pathname.startsWith(SERVICE_PATH)) { sapError(res, 404, '/IWFND/MED/170', `No service found for namespace '', name '${url.pathname.split('/')[5] || ''}', version '0001'`); return; }

    /* logon: client, then Basic auth */
    const c = url.searchParams.get('sap-client');
    if (c && c !== client) { res.writeHead(401, { 'www-authenticate': `Basic realm="${realm}"`, 'content-type': 'text/plain' }); res.end(`Logon failed: client ${c} is not available in this system`); return; }
    const cred = decodeBasicAuth(req.headers.authorization || '');
    const u = cred && cred.name ? users.get(cred.name.toUpperCase()) : undefined;
    if (!u || !cred || u.password !== cred.password) { res.writeHead(401, { 'www-authenticate': `Basic realm="${realm}"`, 'content-type': 'text/plain' }); res.end('Logon failed'); return; }

    /* CSRF, as SAP Gateway does it */
    const method = req.method ?? '';
    const asked = String(req.headers['x-csrf-token'] || '');
    if (!MODIFY.has(method) && asked.toLowerCase() === 'fetch') {
      const token = crypto.randomBytes(18).toString('base64');
      tokens.set(token, u.user);
      res.setHeader('x-csrf-token', token);
      res.setHeader('set-cookie', `SAP_SESSIONID_${sid}_${client}=${crypto.randomBytes(16).toString('hex')}; path=/; HttpOnly`);
      /* the mock server answers a fetch with its own token, which replaces ours: accept that one for this user too */
      const set = res.setHeader.bind(res);
      res.setHeader = (k: string, v: number | string | readonly string[]) => { if (String(k).toLowerCase() === 'x-csrf-token' && v && v !== 'Required') { tokens.set(String(v), u.user); } return set(k, v); };
    }
    if (MODIFY.has(method)) {
      if (!asked || tokens.get(asked) !== u.user) { res.writeHead(403, { 'x-csrf-token': 'Required', 'content-type': 'text/plain' }); res.end('CSRF token validation failed'); return; }
      /* $batch is a POST; a read-only user may still send one that only reads */
      if (u.role !== 'full' && !url.pathname.endsWith('/$batch')) { sapError(res, 403, 'ZPP/001', `User ${u.user} is not authorized to change ${SERVICE} data`); return; }
    }
    res.setHeader('dataserviceversion', '2.0');
    /* SAP Gateway answers a $batch with 202 Accepted; the mock server says 200 */
    if (method === 'POST' && url.pathname.endsWith('/$batch')) {
      const wh = res.writeHead.bind(res) as (code: number, ...rest: (string | OutgoingHttpHeaders | OutgoingHttpHeader[] | undefined)[]) => ServerResponse;
      res.writeHead = ((code: number, ...rest: (string | OutgoingHttpHeaders | OutgoingHttpHeader[] | undefined)[]) => wh(code === 200 ? 202 : code, ...rest)) as typeof res.writeHead;
      if (res.statusCode === 200) { res.statusCode = 202; }
    }
    if (logRequests) { console.log(`${new Date().toISOString()} ${u.user} ${method} ${req.url}`); }
    router(req, res, err => {
      if (err) { sapError(res, 500, 'ZPP/500', String((err as { message?: unknown }).message || err)); return; }
      sapError(res, 404, '/IWFND/CM_MGW/020', `Resource not found for segment '${url.pathname.slice(SERVICE_PATH.length)}'`);
    });
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  } catch (e) { cleanup(); throw e; }
  const actual = (server.address() as AddressInfo).port;
  const stop = (): Promise<void> => new Promise<void>(r => { server.closeAllConnections?.(); server.close(() => { cleanup(); process.off('exit', cleanup); r(); }); });
  return { server, port: actual, agedDays, stop };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = await start();
  console.log(`[sap-odata-mock] ${SERVICE_PATH}/ on :${s.port} (SAP's fe-mockserver-core)`);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) { process.on(sig, async () => { await s.stop(); process.exit(0); }); }
}
