#!/usr/bin/env node
/*
 * server.mjs: SAP's open-source OData mock server (@sap-ux/fe-mockserver-core, Apache-2.0, the engine behind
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
 *   /health                                for Docker
 *
 * Environment: PORT (8000), SAP_CLIENT (100), SAP_SID (EC1), ODATA_USERS ("USER:password:full|read,…"),
 *              ODATA_PASSWORD (overrides every user's password), LOG_REQUESTS=1.
 * Data: data/*.json, made from the sap-ecc simulator's seed by tools/make-mockdata.mjs. Changes live in memory
 * until the container restarts.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import feMockserver from '@sap-ux/fe-mockserver-core';

const FEMockserver = feMockserver.default || feMockserver;   /* CommonJS package: default export arrives as .default */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
export const SERVICE = 'ZPP_PRODORD_SRV';
export const SERVICE_PATH = `/sap/opu/odata/sap/${SERVICE}`;
const MODIFY = new Set(['POST', 'PUT', 'PATCH', 'MERGE', 'DELETE']);

export function parseUsers(spec, passwordOverride) {
  return new Map(String(spec || '').split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const [user, password, role = 'full'] = s.split(':');
    return [user.toUpperCase(), { user: user.toUpperCase(), password: passwordOverride || password, role }];
  }));
}

export async function start({
  port = +(process.env.PORT || 8000), host = process.env.HOST || '0.0.0.0',
  client = process.env.SAP_CLIENT || '100', sid = process.env.SAP_SID || 'EC1',
  users = parseUsers(process.env.ODATA_USERS || 'RFC_FUUZ:Fuuz-Sim-1:full,RFC_READ:Fuuz-Sim-1:read', process.env.ODATA_PASSWORD),
  dataPath = path.join(ROOT, 'data'), logRequests = process.env.LOG_REQUESTS === '1'
} = {}) {
  const mock = new FEMockserver({
    services: [{
      urlPath: SERVICE_PATH,
      metadataPath: path.join(ROOT, 'service', 'metadata.xml'),
      mockdataPath: dataPath,
      generateMockData: false, watch: false, noETag: false, validateETag: true, logRequests
    }]
  });
  await mock.isReady;
  const router = mock.getRouter();
  const realm = `SAP NetWeaver Application Server [${sid}/${client}]`;
  const tokens = new Map();   /* token -> user */

  const sapError = (res, status, code, message, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify({ error: { code, message: { lang: 'en', value: message }, innererror: { application: { component_id: 'PP', service_namespace: '/SAP/', service_id: SERVICE, service_version: '0001' }, transactionid: crypto.randomBytes(16).toString('hex').toUpperCase(), errordetails: [] } } }));
  };

  const server = http.createServer((req, res) => {
    let url;   /* a malformed request line answers 400 and must not end the process */
    try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
    if (url.pathname === '/' ) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ system: sid, client, service: SERVICE_PATH + '/', metadata: SERVICE_PATH + '/$metadata', engine: '@sap-ux/fe-mockserver-core' }));
      return;
    }
    if (!url.pathname.startsWith('/sap/opu/odata/')) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); return; }
    if (!url.pathname.startsWith(SERVICE_PATH)) { sapError(res, 404, '/IWFND/MED/170', `No service found for namespace '', name '${url.pathname.split('/')[5] || ''}', version '0001'`); return; }

    /* logon: client, then Basic auth */
    const c = url.searchParams.get('sap-client');
    if (c && c !== client) { res.writeHead(401, { 'www-authenticate': `Basic realm="${realm}"`, 'content-type': 'text/plain' }); res.end(`Logon failed: client ${c} is not available in this system`); return; }
    const m = /^Basic (.+)$/i.exec(req.headers.authorization || '');
    const [name, ...pw] = m ? Buffer.from(m[1], 'base64').toString('utf8').split(':') : [];
    const u = name && users.get(name.toUpperCase());
    if (!u || u.password !== pw.join(':')) { res.writeHead(401, { 'www-authenticate': `Basic realm="${realm}"`, 'content-type': 'text/plain' }); res.end('Logon failed'); return; }

    /* CSRF, as SAP Gateway does it */
    const asked = String(req.headers['x-csrf-token'] || '');
    if (!MODIFY.has(req.method) && asked.toLowerCase() === 'fetch') {
      const token = crypto.randomBytes(18).toString('base64');
      tokens.set(token, u.user);
      res.setHeader('x-csrf-token', token);
      res.setHeader('set-cookie', `SAP_SESSIONID_${sid}_${client}=${crypto.randomBytes(16).toString('hex')}; path=/; HttpOnly`);
      /* the mock server answers a fetch with its own token, which replaces ours: accept that one for this user too */
      const set = res.setHeader.bind(res);
      res.setHeader = (k, v) => { if (String(k).toLowerCase() === 'x-csrf-token' && v && v !== 'Required') { tokens.set(String(v), u.user); } return set(k, v); };
    }
    if (MODIFY.has(req.method)) {
      if (!asked || tokens.get(asked) !== u.user) { res.writeHead(403, { 'x-csrf-token': 'Required', 'content-type': 'text/plain' }); res.end('CSRF token validation failed'); return; }
      /* $batch is a POST; a read-only user may still send one that only reads */
      if (u.role !== 'full' && !url.pathname.endsWith('/$batch')) { sapError(res, 403, 'ZPP/001', `User ${u.user} is not authorized to change ${SERVICE} data`); return; }
    }
    res.setHeader('dataserviceversion', '2.0');
    /* SAP Gateway answers a $batch with 202 Accepted; the mock server says 200 */
    if (req.method === 'POST' && url.pathname.endsWith('/$batch')) {
      const wh = res.writeHead.bind(res);
      res.writeHead = (code, ...rest) => wh(code === 200 ? 202 : code, ...rest);
      if (res.statusCode === 200) { res.statusCode = 202; }
    }
    if (logRequests) { console.log(`${new Date().toISOString()} ${u.user} ${req.method} ${req.url}`); }
    router(req, res, err => {
      if (err) { sapError(res, 500, 'ZPP/500', String(err.message || err)); return; }
      sapError(res, 404, '/IWFND/CM_MGW/020', `Resource not found for segment '${url.pathname.slice(SERVICE_PATH.length)}'`);
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const actual = server.address().port;
  return { server, port: actual, stop: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = await start();
  console.log(`[sap-odata-mock] ${SERVICE_PATH}/ on :${s.port} (SAP's fe-mockserver-core)`);
  for (const sig of ['SIGINT', 'SIGTERM']) { process.on(sig, async () => { await s.stop(); process.exit(0); }); }
}
