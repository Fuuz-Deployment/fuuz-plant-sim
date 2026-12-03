/*
 * Test helpers: the catalog and model, a historian backend filled with a known stretch of history, and the HTTP
 * Client device's $executeDeviceFunction for the Fuuz package's transforms.
 *
 * Backends:
 *   stub      test/stub.mjs, in-process (always)
 *   questdb   a real QuestDB: HISTORIAN_TEST_URL=http://host:9000 (with HISTORIAN_TEST_USER / _PASSWORD, default
 *             admin / quest), or HISTORIAN_E2E=1 to start questdb/questdb:10.0.1 in Docker for the run and remove it
 */
import { execFileSync } from 'node:child_process';
import { createModel, minuteOf } from '../src/model.mjs';
import { loadCatalog, fill } from '../src/feeder.mjs';
import { questdb } from '../src/questdb.mjs';
import { ensureSchema, walApplied, tagRows } from '../src/schema.mjs';
import { startStub, writeIlp } from './stub.mjs';

export const catalog = loadCatalog();
export const SEED = '20261203';
export const model = createModel({ catalog, seed: SEED });
/* the history the backends hold: Tuesday 2026-11-24 to Friday 2026-11-27 (UTC): FV2's cooling failure on the 24th, the rickhouse sensors' communication loss on the 27th */
export const FROM = '2026-11-24T00:00:00.000Z', TO = '2026-11-28T00:00:00.000Z';
export const M0 = minuteOf(Date.parse(FROM)), M1 = minuteOf(Date.parse(TO));
export const IMAGE = 'questdb/questdb:10.0.1';

export async function stubBackend() {
  const s = await startStub();
  const sink = { write: async lines => { writeIlp(s.db, lines.join('\n')); } };
  await fill(sink, model, M0, M1);
  s.db.tags = tagRows(catalog);
  return { name: 'stub', url: s.url, user: 'admin', password: 'quest', settle: async () => {}, stop: s.close, raw: s };
}

const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function questdbWanted() {
  if (process.env.HISTORIAN_TEST_URL) { return 'url'; }
  if (process.env.HISTORIAN_E2E === '1') {
    try { docker('version', '--format', '{{.Server.Version}}'); return 'docker'; } catch { return null; }
  }
  return null;
}

export async function questdbBackend() {
  const how = questdbWanted();
  let url = process.env.HISTORIAN_TEST_URL, name = null;
  const user = process.env.HISTORIAN_TEST_USER ?? 'admin', password = process.env.HISTORIAN_TEST_PASSWORD ?? 'quest';
  if (how === 'docker') {
    name = `historian-test-${process.pid}`;
    docker('run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::9000', '-e', `QDB_HTTP_USER=${user}`, '-e', `QDB_HTTP_PASSWORD=${password}`,
      '-e', 'QDB_TELEMETRY_ENABLED=false', '-e', 'QDB_CAIRO_WAL_ENABLED_DEFAULT=true', IMAGE);
    url = 'http://' + docker('port', name, '9000/tcp').split('\n')[0].replace('0.0.0.0', '127.0.0.1');
  }
  const qdb = questdb({ url, user, password });
  /* while Docker's port proxy holds the first connections, nothing else keeps node's event loop alive */
  const alive = setInterval(() => {}, 1000);
  try { return await fillBackend(qdb, url, user, password, name); } finally { clearInterval(alive); }
}

async function fillBackend(qdb, url, user, password, name) {
  const until = Date.now() + 60000;
  while (!(await qdb.ping())) {
    if (Date.now() > until) { if (name) { docker('rm', '-f', name); } throw new Error(`QuestDB at ${url} did not answer`); }
    await new Promise(r => setTimeout(r, 500));
  }
  await ensureSchema(qdb, catalog, { reset: true });
  await fill(qdb, model, M0, M1);
  await walApplied(qdb);
  return {
    name: 'questdb', url, user, password, qdb, settle: () => walApplied(qdb),
    stop: async () => { if (name) { try { docker('rm', '-f', name); } catch { /* gone */ } } }
  };
}

/*
 * $executeDeviceFunction for the package's transforms, served the way the HTTP Client driver does it: a real HTTP
 * request to the backend with the device's headers (baseUrl replaced by the backend's address) and the request's
 * own headers on top; a string body is sent as-is. calls collects "METHOD /path"; unreachable answers every call
 * with a driver error.
 */
export function httpClientDevice(base, dev, { calls = [], unreachable = false } = {}) {
  return async ({ deviceId, functionId, request }) => {
    if (deviceId !== dev.id || functionId !== 'HTTPRequest') { return { error: { message: `unexpected device call ${deviceId}/${functionId}` } }; }
    calls.push(`${request.type} ${request.path.split('?')[0]}`);
    if (unreachable) { return { error: { message: `connect ECONNREFUSED ${new URL(dev.configuration.baseUrl).host}` } }; }
    const url = new URL(request.path, base).href;
    const r = await fetch(url, { method: request.type, headers: { ...dev.configuration.headers, ...request.headers }, body: request.data });
    const headers = {};
    r.headers.forEach((v, k) => { headers[k] = v; });
    return { response: { statusCode: r.status, statusText: r.statusText, headers, body: await r.text() } };
  };
}
