/* test helpers: a fresh simulator in-process on a free port, and an OData client the way an integration uses it */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { start as startServer, SEED_FILE } from '../src/server.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const basic = (u, p = 'Fuuz-Sim-1') => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
export const FULL = basic('RFC_FUUZ'), READ = basic('RFC_READ');
export const ROOT = '/sap/opu/odata/sap/';

export async function start(opts = {}) {
  if (!fs.existsSync(SEED_FILE)) { execFileSync(process.execPath, [path.join(HERE, '..', 'tools', 'make-seed.mjs')], { stdio: 'inherit' }); }
  const s = await startServer({ port: 0, host: '127.0.0.1', ...opts });
  const host = `http://127.0.0.1:${s.port}`;
  const url = (srv, p) => `${host}${ROOT}${srv}${p.startsWith('/') ? p : '/' + p}`;
  const cookies = new Map();   /* auth -> the session cookie its CSRF token belongs to */
  const raw = (method, srv, p, { body, auth = FULL, headers = {} } = {}) => fetch(url(srv, p), {
    method, headers: { ...(auth ? { authorization: auth } : {}), ...(cookies.has(auth) ? { cookie: cookies.get(auth) } : {}), accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  });
  const tokens = new Map();
  const token = async (srv, auth = FULL) => {
    const k = srv + auth;
    if (!tokens.has(k)) { const r = await raw('GET', srv, '/', { auth, headers: { 'x-csrf-token': 'Fetch' } }); await r.text(); tokens.set(k, r.headers.get('x-csrf-token')); const c = r.headers.get('set-cookie'); if (c) { cookies.set(auth, c.split(';')[0]); } }
    return tokens.get(k);
  };
  /* GET -> d (asserts 200 unless allowed) */
  const get = async (srv, p, auth = FULL) => {
    const r = await raw('GET', srv, p, { auth });
    const text = await r.text();
    if (r.status !== 200) { const e = new Error(`GET ${p}: ${r.status} ${text.slice(0, 400)}`); e.status = r.status; e.body = safe(text); throw e; }
    return JSON.parse(text).d;
  };
  /* a change with the CSRF token: { status, body, headers } */
  const send = async (method, srv, p, body, { auth = FULL, headers = {} } = {}) => {
    const r = await raw(method, srv, p, { body, auth, headers: { 'x-csrf-token': await token(srv, auth), ...headers } });
    const text = await r.text();
    return { status: r.status, body: safe(text), headers: r.headers, text };
  };
  const post = (srv, p, body, o) => send('POST', srv, p, body, o);
  const fn = (srv, name, params, o) => send('POST', srv, `/${name}?${Object.entries(params).map(([k, v]) => `${k}=${typeof v === 'number' ? v : `'${encodeURIComponent(v)}'`}`).join('&')}`, undefined, o);
  return { ...s, host, url, raw, token, get, send, post, fn };
}
const safe = t => { try { return JSON.parse(t); } catch { return t; } };

export const S = {
  PO: 'API_PRODUCTION_ORDER_2_SRV', CONF: 'API_PROD_ORDER_CONFIRMATION_2_SRV', PROD: 'API_PRODUCT_SRV', STOCK: 'API_MATERIAL_STOCK_SRV',
  MD: 'API_MATERIAL_DOCUMENT_SRV', WC: 'API_WORK_CENTERS', WH: 'API_WAREHOUSE', BIN: 'API_WAREHOUSE_STORAGE_BIN', WT: 'API_WAREHOUSE_ORDER_TASK',
  PI: 'API_WHSE_PHYSINVENTORYITEM', DLV: 'API_OUTBOUND_DELIVERY_SRV'
};

/*
 * $executeDeviceFunction for the Fuuz package's transforms, served the way the HTTP Client driver would: a real HTTP
 * request to the simulator with the device's headers (baseUrl replaced by the test server) and the request's own
 * headers on top. calls collects "METHOD /path" per request; unreachable answers every call with a driver error.
 */
export function httpClientDevice(t, dev, { calls = [], unreachable = false } = {}) {
  return async ({ deviceId, functionId, request }) => {
    if (deviceId !== dev.id || functionId !== 'HTTPRequest') { return { error: { message: `unexpected device call ${deviceId}/${functionId}` } }; }
    calls.push(`${request.type} ${request.path.split('?')[0]}`);
    if (unreachable) { return { error: { message: `connect ECONNREFUSED ${new URL(dev.configuration.baseUrl).host}` } }; }
    const r = await fetch(t.host + request.path, { method: request.type, headers: { ...dev.configuration.headers, ...request.headers }, body: request.data });
    const headers = {};
    r.headers.forEach((v, k) => { headers[k] = v; });
    const sc = r.headers.getSetCookie();
    if (sc.length) { headers['set-cookie'] = sc; }
    return { response: { statusCode: r.status, headers, body: await r.text() } };
  };
}

/* stock helpers */
export const imStock = async (t, material, sloc) => {
  const d = await t.get(S.STOCK, `/A_MatlStkInAcctMod?$filter=Material eq '${material}' and StorageLocation eq '${sloc}'`);
  return d.results.reduce((n, r) => n + Number(r.MatlWrhsStkQtyInMatlBaseUnit), 0);
};
export const binStock = async (t, product, bin) => {
  const r = await fetch(`${t.host}/sim/ewm/stock?product=${product}&bin=${encodeURIComponent(bin)}`, { headers: { authorization: FULL } });
  const j = await r.json();
  return j.stock.reduce((n, q) => n + q.Quantity, 0);
};
export const ewmTotal = async (t, product) => {
  const r = await fetch(`${t.host}/sim/ewm/stock?product=${product}`, { headers: { authorization: FULL } });
  return (await r.json()).stock.reduce((n, q) => n + q.Quantity, 0);
};
