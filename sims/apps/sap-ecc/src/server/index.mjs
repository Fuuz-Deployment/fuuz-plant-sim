/*
 * The RFC endpoint: JSON over HTTP, shaped exactly like the gateway's sapRfc driver (node-rfc):
 *
 *   POST /rfc/v1/call     { connection?, functionName, parameters, options }   -> the node-rfc result object
 *   POST /rfc/v1/status   { connection? }                                      -> { ok, message, info }   (the driver's status())
 *   POST /rfc/v1/batch    { connection?, calls: [{ functionName, parameters, options }], stopOnError? }
 *                         -> { results: [{ result } | { error }], rolledBackRows }   (one connection for all calls)
 *   POST /rfc/v1/sessions { connection? } -> { sessionId, idleTimeoutS }   then X-Rfc-Session: <id> on /call
 *   DELETE /rfc/v1/sessions/:id                                            -> { closed, rolledBackRows }
 *   GET  /rfc/v1/functions · /rfc/v1/functions/:name                        -> the function interfaces
 *   GET  /sap/public/ping                                                  -> 'Server reached.'
 *   GET  /  · /rfc/v1                                                      -> system banner (SID, client)
 *   POST /sap/bc/soap/rfc?sap-client=100                                  RFC over SOAP, as an ECC ICF service answers it (soap.mjs)
 *   GET  /sap/bc/soap/wsdl11?services=<FM>                                 its WSDL
 *
 * connection = the driver's configuration { user, passwd, client, lang } (ashost / sysnr are this
 * address). Or HTTP Basic auth plus a sap-client header or ?sap-client= query, sap-language optional.
 *
 * A /call without a session is what the driver does: open a connection, call, close. Anything the
 * call changed and did not commit is rolled back when the connection closes, so BAPI_PRODORD_CREATE
 * and BAPI_TRANSACTION_COMMIT must share a /batch or a session (see README, "LUWs").
 *
 * Errors: HTTP 4xx/5xx with { error: { name, group, code, codeString, key, message, abapMsg… } }.
 */
import http from 'node:http';
import { RfcError, RFC_RC, commFailure } from '../ecc/abap.mjs';
import { soapRfc, wsdl } from './soap.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization, x-rfc-session, sap-client, sap-language', 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS' };
let sessionSeq = 0;

const summary = (fname, params) => {
  const s = JSON.stringify(params || {});
  return `${fname} ${s.length > 180 ? s.slice(0, 177) + '…' : s}`;
};

export async function startServer(sim, sys, { port = 8000, host = '0.0.0.0', idleS = () => 600 } = {}) {
  let server = null;
  const sockets = new Set();
  const sessions = new Map();                /* id -> { conn, client, lastAt } */
  const remotes = new Map();                 /* remote -> { client, lastAt } for connection-per-call callers */

  const send = (res, status, body, type = 'application/json') => {
    if (res.headersSent) { return; }
    res.writeHead(status, { 'content-type': type, ...CORS });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  const readBody = req => new Promise((resolve, reject) => {
    let b = '';
    req.setEncoding('utf8');
    req.on('data', d => { b += d; if (b.length > 8e6) { reject(Object.assign(new Error('request too large'), { status: 413 })); req.destroy(); } });
    req.on('end', () => { if (!b) { return resolve({}); } try { resolve(JSON.parse(b)); } catch { reject(Object.assign(new Error('body is not JSON'), { status: 400 })); } });
    req.on('error', reject);
  });

  const readText = req => new Promise((resolve, reject) => {
    let b = '';
    req.setEncoding('utf8');
    req.on('data', d => { b += d; if (b.length > 8e6) { reject(Object.assign(new Error('request too large'), { status: 413 })); req.destroy(); } });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });

  const logonData = (req, url, body) => {
    const c = body.connection || {};
    const out = { user: c.user, passwd: c.passwd, client: c.client, lang: c.lang || 'EN' };
    const auth = req.headers.authorization || '';
    if (!out.user && auth.startsWith('Basic ')) {
      const [u, ...p] = Buffer.from(auth.slice(6), 'base64').toString('utf8').split(':');
      out.user = u; out.passwd = p.join(':');
    }
    out.client = out.client || req.headers['sap-client'] || url.searchParams.get('sap-client') || '';
    out.lang = c.lang || req.headers['sap-language'] || url.searchParams.get('sap-language') || out.lang;
    return out;
  };
  const remoteOf = req => `${req.socket.remoteAddress}:${req.socket.remotePort}`;
  const touchRemote = req => {
    const ip = req.socket.remoteAddress;
    let r = remotes.get(ip);
    if (!r) { r = { client: sim.clients.add({ protocol: 'rfc-http', remote: ip, kick: () => { for (const s of sockets) { if (s.remoteAddress === ip) { s.destroy(); } } } }) }; remotes.set(ip, r); }
    r.lastAt = Date.now();
    r.client.request();
    return r.client;
  };

  /* every RFC request passes the device's link state first */
  const gate = async () => {
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    const a = sim.cfg.settings || {};
    if (!sim.link().up) { return 'drop'; }
    if (!l.running) { throw commFailure(`partner '${a.host || 'sap-ecc'}:sapgw${a.sysnr || '00'}' not reached (application server stopped)`); }
    if (l.error) { throw commFailure('connection to partner broken (simulated protocol error)', 'RFC_COMMUNICATION_FAILURE'); }
    return 'ok';
  };

  const doCall = (conn, client, b) => {
    const fname = String(b.functionName || '').toUpperCase();
    if (sim.log.on) { sim.log.add({ dir: 'in', client: client.id, summary: summary(fname, b.parameters) }); }
    try {
      const result = sys.call(conn, fname, b.parameters || {}, b.options || {});
      if (sim.log.on) { sim.log.add({ dir: 'out', client: client.id, summary: `${fname} ok ${returnSummary(result)}` }); }
      return result;
    } catch (e) {
      client.error?.(e.message);
      if (sim.log.on) { sim.log.add({ dir: 'error', client: client.id, summary: `${fname} ${e.rfc?.key || ''} ${e.message}` }); }
      throw e;
    }
  };

  const routes = async (req, res, url) => {
    const p = url.pathname.replace(/\/+$/, '');
    if (req.method === 'GET' && p === '/sap/public/ping') { return send(res, 200, 'Server reached.', 'text/plain'); }
    /* the base URL answers 200, so an HTTP Client device's status() shows the system as reachable */
    if (req.method === 'GET' && (p === '' || p === '/rfc/v1')) { const c = sys.cfg(); return send(res, 200, { system: 'SAP ECC 6.0 (simulated)', sid: c.sid, client: c.client, sysnr: c.sysnr, rfc: '/rfc/v1', functions: Object.keys(sys.functions).length }); }
    if (req.method === 'GET' && p === '/rfc/v1/functions') { return send(res, 200, Object.keys(sys.functions).sort().map(n => ({ name: n, text: sys.functions[n].text, write: !!sys.functions[n].write }))); }
    if (req.method === 'GET' && p.startsWith('/rfc/v1/functions/')) {
      const d = sys.describe(decodeURIComponent(p.split('/').pop()));
      return d ? send(res, 200, d) : send(res, 404, { error: { key: 'FU_NOT_FOUND', message: 'function module not found' } });
    }
    if (req.method === 'DELETE' && p.startsWith('/rfc/v1/sessions/')) {
      const s = sessions.get(p.split('/').pop());
      if (!s) { return send(res, 404, { error: { key: 'RFC_INVALID_HANDLE', message: 'no such session (closed or timed out)' } }); }
      const lost = s.conn.luw.dirty;
      closeSession(p.split('/').pop());
      return send(res, 200, { closed: true, rolledBackRows: lost });
    }
    /* RFC over SOAP (ICF /sap/bc/soap/rfc) and its WSDL */
    if (req.method === 'GET' && (p === '/sap/bc/soap/wsdl11' || p === '/sap/bc/soap/wsdl')) {
      const names = String(url.searchParams.get('services') || '').split(',').map(x => x.trim()).filter(Boolean);
      if (!names.length || names.some(n => !sys.functions[n.toUpperCase()])) { return send(res, 404, 'unknown or missing ?services=<function module>', 'text/plain'); }
      return send(res, 200, wsdl(sys, names, `http://${req.headers.host || 'sap-ecc:8000'}/sap/bc/soap/rfc?sap-client=${sys.cfg().client}`), 'text/xml; charset=utf-8');
    }
    if (p === '/sap/bc/soap/rfc') {
      if (req.method !== 'POST') { return send(res, 405, 'POST a SOAP envelope', 'text/plain'); }
      const text = await readText(req);
      try { if ((await gate()) === 'drop') { req.socket.destroy(); return null; } } catch (e) {
        if (e instanceof RfcError) { return send(res, 503, `<html><body><h1>503 Service Unavailable</h1>${e.message}</body></html>`, 'text/html; charset=utf-8'); }
        throw e;
      }
      const out = soapRfc({
        sys, sessions,
        newClient: (r, user) => sim.clients.add({ protocol: 'soap-rfc', remote: `${r.socket.remoteAddress} ${user}`, kick: () => r.socket.destroy() }),
        close: id => closeSession(id),
        log: (dir, client, line) => { if (sim.log.on) { sim.log.add({ dir, client, summary: line }); } }
      }, req, url, text);
      res.writeHead(out.status, { ...out.headers, ...CORS });
      res.end(out.body);
      return null;
    }
    if (req.method !== 'POST' || !p.startsWith('/rfc/v1/')) { return send(res, 404, { error: { message: `no route ${req.method} ${url.pathname}` } }); }

    const body = await readBody(req);
    if ((await gate()) === 'drop') { req.socket.destroy(); return null; }
    const what = p.slice('/rfc/v1/'.length);

    if (what === 'call') {
      const sid = req.headers['x-rfc-session'] || body.sessionId;
      if (sid) {
        const s = sessions.get(String(sid));
        if (!s) { throw new RfcError({ group: 4, code: 13, key: 'RFC_INVALID_HANDLE', message: 'An invalid handle was passed to the API call (session closed or timed out)', http: 410 }); }
        s.lastAt = Date.now();
        s.client.request();
        try { return send(res, 200, doCall(s.conn, s.client, body)); } catch (e) {
          /* an ABAP message ends the session on the SAP side; the handle is gone */
          if (e instanceof RfcError && e.rfc.code === RFC_RC.RFC_ABAP_MESSAGE) { closeSession(String(sid)); e.rfc.sessionClosed = true; }
          throw e;
        }
      }
      const client = touchRemote(req);
      const conn = sys.open({ ...logonData(req, url, body), remote: remoteOf(req) });
      try { return send(res, 200, doCall(conn, client, body)); } finally { sys.close(conn); }
    }
    if (what === 'status') {
      try {
        const client = touchRemote(req);
        const conn = sys.open({ ...logonData(req, url, body), remote: remoteOf(req) });
        sys.call(conn, 'RFC_PING', {});
        const info = { sid: sys.cfg().sid, client: conn.client, user: conn.user, sysnr: sys.cfg().sysnr };
        sys.close(conn);
        if (sim.log.on) { sim.log.add({ dir: 'info', client: client.id, summary: 'status: ping ok' }); }
        return send(res, 200, { ok: true, message: 'Connected to SAP.', info });
      } catch (e) {
        if (!(e instanceof RfcError)) { throw e; }
        return send(res, 200, { ok: false, message: e.message, info: e.rfc });
      }
    }
    if (what === 'batch') {
      const calls = Array.isArray(body.calls) ? body.calls : null;
      if (!calls) { return send(res, 400, { error: { key: 'RFC_INVALID_PARAMETER', message: 'calls must be an array' } }); }
      const client = touchRemote(req);
      const conn = sys.open({ ...logonData(req, url, body), remote: remoteOf(req) });
      const results = [];
      try {
        for (const c of calls) {
          try { results.push({ functionName: String(c.functionName || '').toUpperCase(), result: doCall(conn, client, c) }); } catch (e) {
            if (!(e instanceof RfcError)) { throw e; }
            results.push({ functionName: String(c.functionName || '').toUpperCase(), error: e.rfc });
            /* an ABAP message ends the session, so nothing after it can run on this connection */
            if (body.stopOnError !== false || e.rfc.code === RFC_RC.RFC_ABAP_MESSAGE) { break; }
          }
        }
      } finally {
        const lost = conn.luw.dirty;
        sys.close(conn);
        send(res, 200, { results, rolledBackRows: lost });
      }
      return null;
    }
    if (what === 'sessions') {
      const conn = sys.open({ ...logonData(req, url, body), remote: remoteOf(req) });
      const id = `S${Date.now().toString(36)}${(++sessionSeq).toString(36)}`.toUpperCase();
      const client = sim.clients.add({ protocol: 'rfc-session', remote: `${req.socket.remoteAddress} ${conn.user}`, kick: () => closeSession(id) });
      sessions.set(id, { conn, client, lastAt: Date.now() });
      if (sim.log.on) { sim.log.add({ dir: 'info', client: client.id, summary: `session ${id} opened for ${conn.user}` }); }
      return send(res, 201, { sessionId: id, idleTimeoutS: idleS() });
    }
    return send(res, 404, { error: { message: `no route POST ${url.pathname}` } });
  };

  const closeSession = id => {
    const s = sessions.get(id);
    if (!s) { return; }
    sessions.delete(id);
    sys.close(s.conn);
    s.client.close();
    if (sim.log.on) { sim.log.add({ dir: 'info', summary: `session ${id} closed` }); }
  };

  const onRequest = (req, res) => {
    let url;   /* a malformed request line answers 400 and must not end the process */
    try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    if (req.method === 'OPTIONS') { return send(res, 204, ''); }
    Promise.resolve().then(() => routes(req, res, url)).catch(e => {
      if (e instanceof RfcError) { return send(res, e.http || 500, { error: e.rfc }); }
      if (e.status) { return send(res, e.status, { error: { message: e.message } }); }
      console.error('[sap-ecc] ' + e.stack);
      return send(res, 500, { error: { message: e.message } });
    });
  };

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) { if (now - s.lastAt > idleS() * 1000) { if (sim.log.on) { sim.log.add({ dir: 'info', summary: `session ${id} timed out; ${s.conn.luw.dirty} uncommitted rows rolled back` }); } closeSession(id); } }
    for (const [ip, r] of remotes) { if (now - r.lastAt > 60000) { r.client.close(); remotes.delete(ip); } }
  }, 2000);
  sweep.unref?.();

  const listen = () => new Promise((resolve, reject) => {
    server = http.createServer(onRequest);
    server.keepAliveTimeout = 5000;
    server.on('connection', s => { if (!sim.link().accept) { s.destroy(); return; } sockets.add(s); s.on('close', () => sockets.delete(s)); });
    server.once('error', reject);
    server.listen(port, host, () => { port = server.address().port; resolve(); });
  });
  const close = () => new Promise(resolve => {
    for (const s of sockets) { s.destroy(); }
    for (const id of [...sessions.keys()]) { closeSession(id); }
    for (const r of remotes.values()) { r.client.close(); }
    remotes.clear();
    if (!server) { return resolve(); }
    const s = server; server = null;
    s.close(() => resolve());
  });

  const onLink = async l => {
    if (!l.powered) { await close(); sim.log.add({ dir: 'info', summary: 'power off: RFC endpoint closed, sessions rolled back' }); return; }
    if (!server) { await listen(); sim.log.add({ dir: 'info', summary: 'power on: RFC endpoint listening on ' + port }); }
    if (!l.up) { for (const s of sockets) { s.destroy(); } }
  };
  sim.on('link', onLink);

  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] RFC endpoint on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/rfc/v1`);
  return {
    get port() { return port; },
    sessions,
    close: async () => { clearInterval(sweep); sim.off('link', onLink); await close(); }
  };
}

/* a short text for the log: the RETURN message, if any */
function returnSummary(r) {
  const ret = r.RETURN;
  const rows = Array.isArray(ret) ? ret : ret ? [ret] : [];
  const m = rows.find(x => x.TYPE) || (Array.isArray(r.DETAIL_RETURN) ? r.DETAIL_RETURN.find(x => x.TYPE) : null);
  return m ? `${m.TYPE} ${m.MESSAGE}` : '';
}
