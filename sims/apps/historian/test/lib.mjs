/*
 * Test helpers: the catalog and model, a real InfluxDB 3 filled with a known stretch of history, and the HTTP Client
 * device's $executeDeviceFunction for the Fuuz package's transforms.
 *
 * The InfluxDB (opt-in, test/influxdb.e2e.test.mjs; `npm run test:e2e`):
 *   HISTORIAN_E2E=1        start InfluxDB 3 Core the way the historian does (src/influxdb-server.mjs: the pinned release,
 *                          downloaded once into HISTORIAN_TEST_CACHE, default <tmp>/factory-sim-historian-influxdb3,
 *                          and checked), on a free port with an empty data folder, and stop it afterwards
 *   HISTORIAN_TEST_URL     use a running InfluxDB 3 instead (no token); ITS historian databases are deleted and refilled
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createModel, minuteOf } from '../src/model.mjs';
import { loadCatalog, fill } from '../src/feeder.mjs';
import { influxdb } from '../src/influxdb.mjs';
import { startInfluxdb } from '../src/influxdb-server.mjs';
import { ensureSchema } from '../src/schema.mjs';

export const catalog = loadCatalog();
export const SEED = '20261203';
export const model = createModel({ catalog, seed: SEED });
/* the history the backend holds: Tuesday 2026-11-24 to Friday 2026-11-27 (UTC): FV2's cooling failure on the 24th, the rickhouse sensors' communication loss on the 27th */
export const FROM = '2026-11-24T00:00:00.000Z', TO = '2026-11-28T00:00:00.000Z';
export const M0 = minuteOf(Date.parse(FROM)), M1 = minuteOf(Date.parse(TO));

export const influxWanted = () => (process.env.HISTORIAN_TEST_URL ? 'url' : process.env.HISTORIAN_E2E === '1' ? 'start' : null);

export const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/* an InfluxDB to test against: { url, idb, dataDir, stop } (history not filled) */
export async function influxServer() {
  if (process.env.HISTORIAN_TEST_URL) {
    const idb = influxdb({ url: process.env.HISTORIAN_TEST_URL });
    return { url: idb.url, idb, stop: async () => {} };
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'historian-test-'));
  const binDir = process.env.HISTORIAN_TEST_CACHE || path.join(os.tmpdir(), 'factory-sim-historian-influxdb3');
  const srv = await startInfluxdb({ dataDir, binDir, port: await freePort(), bind: '127.0.0.1', log: m => console.log(`# ${m}`) });
  const idb = influxdb({ url: srv.url });
  const until = Date.now() + 60000;
  while (!(await idb.ping())) {
    if (Date.now() > until || srv.exited()) { srv.stop(); throw new Error(`InfluxDB at ${srv.url} did not answer: ${srv.tail.slice(-5).join(' | ')}`); }
    await new Promise(r => setTimeout(r, 300));
  }
  return {
    url: srv.url, idb, dataDir, srv,
    stop: async () => { srv.stop(); await new Promise(r => setTimeout(r, 500)); try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* still held */ } }
  };
}

/* ... filled with FROM..TO, kept forever (no retention) */
export async function influxBackend() {
  const s = await influxServer();
  await ensureSchema(s.idb, catalog, { reset: true, ttlHours: 0 });
  await fill(s.idb, model, M0, M1);
  return { name: 'influxdb', ...s, settle: async () => {} };
}

/*
 * $executeDeviceFunction for the package's transforms, served the way the HTTP Client driver does it: a real HTTP
 * request to the backend with the device's headers (baseUrl replaced by the backend's address) and the request's
 * own headers on top; a string body is sent as-is. calls collects "METHOD /path"; unreachable answers every call
 * with a driver error; status answers every call with that HTTP status (e.g. 401).
 */
export function httpClientDevice(base, dev, { calls = [], unreachable = false, status = null } = {}) {
  return async ({ deviceId, functionId, request }) => {
    if (deviceId !== dev.id || functionId !== 'HTTPRequest') { return { error: { message: `unexpected device call ${deviceId}/${functionId}` } }; }
    calls.push(`${request.type} ${request.path.split('?')[0]}`);
    if (unreachable) { return { error: { message: `connect ECONNREFUSED ${new URL(dev.configuration.baseUrl).host}` } }; }
    if (status) { return { response: { statusCode: status, statusText: '', headers: {}, body: '{"error":"unauthorized"}' } }; }
    const url = new URL(request.path, base).href;
    const r = await fetch(url, { method: request.type, headers: { ...dev.configuration.headers, ...request.headers }, body: request.data });
    const headers = {};
    r.headers.forEach((v, k) => { headers[k] = v; });
    return { response: { statusCode: r.status, statusText: r.statusText, headers, body: await r.text() } };
  };
}
