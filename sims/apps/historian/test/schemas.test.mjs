/* The Effect Schemas at the edge: env (main, both feeders, the InfluxDB server; the shipped install/sim.json env), the
   files the historian reads (catalog, pinned release) and the InfluxDB answers it parses. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  decodeMainEnv, decodeFeederEnv, decodeHfEnv, decodeServerEnv, decodeCatalog, decodeRelease,
  decodeRows, decodePing, decodeDatabases, decodeErrorBody
} from '../src/schemas.ts';
import { loadCatalog, CATALOG_FILE } from '../src/feeder.ts';
import { RELEASE } from '../src/influxdb-server.ts';
import { page } from '../src/main.ts';

const sim = JSON.parse(fs.readFileSync(new URL('../install/sim.json', import.meta.url), 'utf8'));

test('the shipped settings (install/sim.json env, as the fuuz-sim app passes it) pass every decoder', () => {
  const env = { ...sim.env, UI_PORT: String(sim.ui), STATE_FILE: '/data/historian/config.json' };
  assert.deepEqual(decodeMainEnv(env), { uiPort: 7124, dbPort: 9124, bind: '0.0.0.0', uiHost: '0.0.0.0', hfPort: 7127, stateFile: '/data/historian/config.json', url: '', token: '' });
  /* what main.ts hands the feeders: its own InfluxDB's loopback URL, no status port for the 1-minute one */
  const common = { ...env, HISTORIAN_URL: 'http://127.0.0.1:50123', STATUS_PORT: '' };
  assert.deepEqual(decodeFeederEnv(common), {
    url: 'http://127.0.0.1:50123', token: '', days: 28, end: '', seed: '20261203', ttlHours: 24, reset: false, port: null, batch: 25000, live: true
  });
  assert.deepEqual(decodeHfEnv({ ...common, STATUS_PORT: '7127' }), {
    url: 'http://127.0.0.1:50123', token: '', assets: 8, rateHz: 10, ttlHours: 4, backfillMinutes: 15, seed: '20261203', end: '', reset: false, port: 7127, host: '0.0.0.0'
  });
  assert.deepEqual(decodeServerEnv(env), { exe: '', queryFileLimit: 20000, logFilter: 'warn', memoryCaps: true });
});

test('main env: defaults, an empty HF_STATUS_PORT turns the 10 Hz status off, bad ports and URLs refused at start', () => {
  assert.deepEqual(decodeMainEnv({}), { uiPort: 7124, dbPort: 9124, bind: '0.0.0.0', uiHost: '0.0.0.0', hfPort: 7127, stateFile: '', url: '', token: '' });
  assert.deepEqual(decodeMainEnv({ UI_PORT: '', HISTORIAN_DB_PORT: '', HF_STATUS_PORT: '' }), { uiPort: 7124, dbPort: 9124, bind: '0.0.0.0', uiHost: '0.0.0.0', hfPort: null, stateFile: '', url: '', token: '' });
  assert.deepEqual(decodeMainEnv({ UI_PORT: '8124', HISTORIAN_DB_PORT: '9200', HISTORIAN_BIND: '127.0.0.1', HISTORIAN_URL: 'http://influx:8181', HISTORIAN_TOKEN: 't' }),
    { uiPort: 8124, dbPort: 9200, bind: '127.0.0.1', uiHost: '127.0.0.1', hfPort: 7127, stateFile: '', url: 'http://influx:8181', token: 't' });
  assert.equal(decodeMainEnv({ UI_PORT: '0' }).uiPort, 0);
  const local = decodeMainEnv({ UI_HOST: '127.0.0.1' });
  assert.deepEqual([local.uiHost, local.bind], ['127.0.0.1', '0.0.0.0'], 'the page on this computer only, InfluxDB still reachable for the gateway');
  assert.throws(() => decodeMainEnv({ UI_PORT: 'abc' }), /^Error: UI_PORT must be a TCP port 0-65535$/);
  assert.throws(() => decodeMainEnv({ HISTORIAN_DB_PORT: '70000', HF_STATUS_PORT: '1.5' }), /^Error: HISTORIAN_DB_PORT must be a TCP port 0-65535; HF_STATUS_PORT must be a TCP port 0-65535$/);
  assert.throws(() => decodeMainEnv({ HISTORIAN_URL: 'influx:8181' }), /HISTORIAN_URL must be an http:\/\/ or https:\/\/ URL/);
  assert.throws(() => decodeMainEnv({ HISTORIAN_URL: 'not a url' }), /HISTORIAN_URL/);
});

test('1-minute feeder env: the old arithmetic (an empty TTL keeps everything), LIVE off with HISTORY_END, bad values named', () => {
  const d = decodeFeederEnv({});
  assert.deepEqual(d, { url: 'http://127.0.0.1:9124', token: '', days: 28, end: '', seed: '20261203', ttlHours: 24, reset: false, port: null, batch: 25000, live: true });
  assert.equal(decodeFeederEnv({ HISTORY_TTL_HOURS: '' }).ttlHours, 0);
  assert.equal(decodeFeederEnv({ HISTORY_TTL_HOURS: '0' }).ttlHours, 0);
  assert.equal(decodeFeederEnv({ HISTORY_TTL_HOURS: '-3' }).ttlHours, 0);
  assert.equal(decodeFeederEnv({ HISTORY_TTL_HOURS: '12.7' }).ttlHours, 12);
  assert.equal(decodeFeederEnv({ HISTORY_END: '2026-12-01T06:00:00Z' }).live, false);
  assert.equal(decodeFeederEnv({ HISTORY_END: '2026-12-01T06:00:00Z', LIVE: '1' }).live, true);
  assert.equal(decodeFeederEnv({ LIVE: '0' }).live, false);
  assert.deepEqual(decodeFeederEnv({ HISTORY_DAYS: '1', RESET: '1', SEED: 'x', STATUS_PORT: '7125', BATCH_LINES: '500' }),
    { ...d, days: 1, reset: true, seed: 'x', port: 7125, batch: 500 });
  assert.throws(() => decodeFeederEnv({ HISTORY_DAYS: 'a week' }), /^Error: HISTORY_DAYS must be a number of days$/);
  assert.throws(() => decodeFeederEnv({ HISTORY_END: 'yesterday' }), /^Error: HISTORY_END must be an ISO time, e\.g\. 2026-12-01T06:00:00Z$/);
  assert.throws(() => decodeFeederEnv({ STATUS_PORT: 'x', HISTORIAN_URL: 'ftp://h' }), /^Error: HISTORIAN_URL must be an http:\/\/ or https:\/\/ URL; STATUS_PORT must be a TCP port 0-65535$/);
});

test('10 Hz feeder env: defaults, an empty HF_BACKFILL_MINUTES fills nothing, the model clamps the rest, bad values named', () => {
  assert.deepEqual(decodeHfEnv({}), { url: 'http://127.0.0.1:9124', token: '', assets: 8, rateHz: 10, ttlHours: 4, backfillMinutes: 15, seed: '20261203', end: '', reset: false, port: null, host: '0.0.0.0' });
  assert.equal(decodeHfEnv({ HF_BACKFILL_MINUTES: '' }).backfillMinutes, 0);
  assert.equal(decodeHfEnv({ HF_TTL_HOURS: '' }).ttlHours, 4);
  assert.equal(decodeHfEnv({ HF_TTL_HOURS: '0' }).ttlHours, 1);
  assert.equal(decodeHfEnv({ HF_TTL_HOURS: '0.5' }).ttlHours, 1);
  assert.deepEqual([decodeHfEnv({ HF_ASSETS: 'lots' }).assets, decodeHfEnv({ HF_ASSETS: '16', HF_RATE_HZ: '20' }).rateHz], [NaN, 20]);
  assert.equal(decodeHfEnv({ HF_END: '2026-12-01T06:00:00Z', HF_RESET: '1' }).reset, true);
  assert.throws(() => decodeHfEnv({ HF_TTL_HOURS: 'four' }), /^Error: HF_TTL_HOURS must be a number of hours$/);
  assert.throws(() => decodeHfEnv({ HF_BACKFILL_MINUTES: 'x', HF_END: 'soon' }), /^Error: HF_BACKFILL_MINUTES must be a number of minutes; HF_END must be an ISO time/);
});

test('InfluxDB server env: the program, the query file limit and the log filter', () => {
  assert.deepEqual(decodeServerEnv({ HISTORIAN_INFLUXDB: '/opt/influxdb3', HISTORIAN_QUERY_FILE_LIMIT: '5000', HISTORIAN_INFLUXDB_LOG: 'info' }), { exe: '/opt/influxdb3', queryFileLimit: 5000, logFilter: 'info', memoryCaps: true });
  assert.deepEqual(decodeServerEnv({ HISTORIAN_QUERY_FILE_LIMIT: 'many' }), { exe: '', queryFileLimit: 20000, logFilter: 'warn', memoryCaps: true });
  assert.equal(decodeServerEnv({ HISTORIAN_INFLUXDB_MEMORY: 'Default' }).memoryCaps, false, "'default' keeps InfluxDB's own memory settings");
});

test('files: catalog/tags.json and the pinned release pass, served as they are; a broken one names the field', () => {
  const raw = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8'));
  assert.deepEqual(loadCatalog(), raw);
  assert.equal(decodeCatalog(raw), raw);
  assert.equal(raw.tags.length, 41);
  const bad = structuredClone(raw);
  bad.tags[0].unit = 5;
  assert.throws(() => decodeCatalog(bad), /^Error: catalog\/tags\.json: tags\.0\.unit: /);
  assert.throws(() => decodeCatalog({ sites: [] }), /tags/);
  assert.equal(RELEASE.product, 'InfluxDB 3 Core');
  assert.ok(Object.keys(RELEASE.builds).includes('win32-x64'));
  assert.throws(() => decodeRelease({ ...RELEASE, builds: { 'linux-x64': { url: 'https://x', sha256: 'abc' } } }), /builds\.linux-x64\.sha256: sha256 must be 64 hex digits/);
});

test('InfluxDB answers: query rows, /ping, the database list and a refused request body', () => {
  const rows = [{ n: 5 }, { last: '2026-11-24T00:00:00' }];
  assert.equal(decodeRows(rows), rows);
  assert.deepEqual(decodeRows([]), []);
  assert.throws(() => decodeRows({ n: 1 }), /not a list of rows/);
  assert.throws(() => decodeRows([1]), /not a list of rows/);
  const ping = { version: '3.12.4', revision: 'x', product_name: 'InfluxDB 3 Core' };
  assert.equal(decodePing(ping), ping);
  assert.equal(decodePing('3.12.4'), null);
  assert.equal(decodePing(null), null);
  assert.deepEqual(decodeDatabases([{ 'iox::database': '_internal' }, { 'iox::database': 'historian' }, { 'iox::database': 'historian_raw' }, {}]), ['historian', 'historian_raw']);
  assert.throws(() => decodeDatabases({}), /not a list/);
  assert.deepEqual(decodeErrorBody({ error: 'parse error', data: { line: 1 }, other: 1 }), { error: 'parse error', data: { line: 1 } });
  assert.deepEqual(decodeErrorBody({}), {});
  assert.equal(decodeErrorBody(null), null);
  assert.equal(decodeErrorBody([1]), null);
});

test('the page links to itself only, so it also works over Tailscale', () => {
  const html = page({ state: 'ready', ok: true, error: null, influxdb: { url: 'http://localhost:9124', port: 9124 }, counts: null, feeder: null, hf: { state: 'live' }, hfPort: 7127 });
  const links = [...html.matchAll(/href="([^"]*)"/g)].map(m => m[1]);
  assert.ok(links.includes('/api/status'));
  assert.deepEqual(links.filter(l => !l.startsWith('/')), []);
});
