/* the simulator MCP tools (check_connection, list / start / stop / install, values, logs) and the historian MCP tools, against stand-ins for Kōjō's hub API, a simulator and InfluxDB */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simTools } from '../src/sim-tools.mjs';
import { historianTools, timeOf, autoInterval, readOnlySql } from '../src/historian-tools.mjs';

process.env.TZ = 'America/Detroit'; /* times without a zone are UTC, wherever this runs */
const PKG = { package: 'Plant Sim Food', packageVersion: '1.2.0', installUrl: 'https://raw/x.fuuz', packageManagementUrl: 'https://acme.fuuz.app/pm', status: { state: 'installed', installed: '1.2.0', expected: '1.2.0', updateAvailable: false } };
const SIM = { id: 'food', title: 'Food plant', state: 'running', ui: 7011, uiUrl: 'http://localhost:7011', ports: [7011, 4841], hosts: ['127.0.0.1'], instances: [], needs: [], setupNeeds: [], clashes: [], portsMoved: [], tenant: { id: 't', name: 'Acme' }, fuuz: PKG };
const TENANT = { id: 't', name: 'Acme', host: 'acme.fuuz.app', gateway: null, active: true, hasApiKey: true, status: { connected: true } };
const GATEWAY = { docker: { installed: true, running: true }, network: true, container: { status: 'running', running: true, health: 'healthy' }, ui: { up: true } };
const INFO = { name: 'sims-gateway', network: 'plant-floor', uiUrl: 'http://localhost:5990' };
const COMMANDS = { up: 'UP', logs: 'LOGS', network: 'NET', restart: 'RESTART' };

/* everything works unless a test changes it */
function world({ sim = {}, tenant = {}, gateway = {}, clients = 1, publisher = false, device = {}, faults = [], shut = [], protocol = 'OPC UA', cloud = null, engine = { running: true, plant: null }, release = [], log = '', tenants } = {}) {
  const w = { seen: [], sims: [{ ...SIM, ...sim }], release, onPost: () => ({}) };
  const routes = w.routes = {
    'http://h/api/hub/sims': () => ({ sims: w.sims }), 'http://h/api/hub/setup': () => ({ gateway: { ...GATEWAY, ...gateway }, gatewayInfo: INFO, commands: COMMANDS }),
    'http://h/api/hub/tenants': () => ({ tenants: tenants || [{ ...TENANT, ...tenant }] }), 'http://h/api/hub/info': () => ({ engine }), 'http://h/api/hub/cloud': () => cloud || { sims: [] },
    'http://h/api/hub/release': () => ({ suite: '1.0.7', source: { label: 'the suite' }, sims: w.release }), 'http://h/api/hub/log': () => ({ lines: ['a', 'b failed'] }), 'http://h/api/hub/sims/food/log': () => ({ text: log }),
    'http://e/opcua': () => ({ listening: true, sessions: 0 }),
    'http://127.0.0.1:7011/api/fuuz/status': () => ({ clients, publisher }), 'http://127.0.0.1:7011/api/device': () => ({ name: 'D', state: 'Run', running: true, link: { up: true }, ...device }),
    'http://127.0.0.1:7011/api/meta': () => ({ app: { protocol } }), 'http://127.0.0.1:7012/api/fuuz/status': () => ({ clients: 0, publisher: false }), 'http://127.0.0.1:7012/api/device': () => ({ running: true }), 'http://127.0.0.1:7012/api/faults': () => ({ active: [] }),
    'http://127.0.0.1:7011/api/faults': () => ({ active: faults }), 'http://127.0.0.1:7011/api/alarms': () => ({ active: [] }), 'http://127.0.0.1:7011/api/log': () => [{ at: 0, dir: 'rx', client: null, summary: 'Read' }],
    'http://127.0.0.1:7011/api/tags': () => [{ id: 'HoldTemp', name: 'HTST.HoldTemp', description: 'hold tube', value: 72.5, unit: 'degC', quality: 'good' }, { id: 'Run', name: 'Run', value: true, quality: 'bad', writable: true }]
  };
  const fetch = async (url, init = {}) => {
    const u = String(url).split('?')[0];
    w.seen.push((init.method || 'GET') + ' ' + u.replace('http://h/api/hub/', ''));
    if (init.method === 'POST') { return Response.json(w.onPost(u.replace('http://h/api/hub/', '')) || {}); }
    return routes[u] ? Response.json(routes[u]()) : Response.json({ error: 'not found' }, { status: 404 });
  };
  w.tools = simTools({ hub: 'http://h', fetch, connect: async (h, p) => { w.seen.push('connect ' + p); return !shut.includes(p); }, pollMs: 1, waitMs: 200 });
  w.check = (simulator = 'food') => w.tools.check_connection.run({ simulator });
  return w;
}
const status = (r, name) => r.steps.find(s => s.step === name)?.status;

test('check_connection: a simulator that is read works, and its ports are left alone', async () => {
  const w = world(), r = await w.check();
  assert.equal(r.works, true);
  assert.equal(r.stopsAt, null);
  assert.ok(r.steps.every(s => s.status === 'ok'), JSON.stringify(r.steps));
  assert.ok(!w.seen.some(s => s.startsWith('connect')), 'a device that takes one client is not disturbed');
  assert.ok(!w.seen.some(s => s.startsWith('POST')), 'it changes nothing');
});

test('check_connection: says where it stops', async () => {
  const at = async (opts, step, detail, fix) => {
    const r = await world(opts).check();
    assert.equal(r.works, false, step);
    assert.equal(r.stopsAt, step, JSON.stringify(r.steps));
    assert.match(r.summary, detail);
    assert.match(r.fix, fix);
    return r;
  };
  await at({ sim: { state: 'stopped' }, shut: [7011, 4841] }, 'simulator', /it is stopped/, /start_simulator food/);
  await at({ sim: { state: 'stopped', clashes: [{ port: 4841, with: ['mes'] }] }, shut: [7011] }, 'simulator', /another program uses its port 4841 \(possibly mes\)/, /stop that program/);
  const failed = await at({ sim: { state: 'failed' }, shut: [7011, 4841], log: 'old error\n--- start\nError: no disk\n    at main (x.js:1)\n' }, 'simulator', /Its log ends with: Error: no disk$/, /fix what the log says/);
  assert.doesNotMatch(failed.summary, /old error|at main/, 'only the last start, no stack trace');
  await at({ clients: 0, sim: { needs: ['broker'], setupNeeds: [{ kind: 'broker', ok: false, port: 1883, up: 'NET\nBROKER UP', file: 'broker.yml' }] } }, 'needs', /MQTT broker on port 1883/, /NET ; BROKER UP, in the folder with broker\.yml/);
  await at({ clients: 0, faults: [{ target: 'device', type: 'commLoss' }] }, 'simulation', /commLoss/, /clear it/);
  await at({ clients: 0, device: { running: false } }, 'simulation', /controller is stopped/, /set it to run/);
  await at({ clients: 0, shut: [4841] }, 'ports', /port 4841$/, /simulator_log food/);
  await at({ clients: 0, gateway: { docker: { installed: false, running: false }, network: null, container: null, ui: { up: false } } }, 'gateway', /Docker is not installed/, /install Docker/);
  await at({ clients: 0, gateway: { docker: { installed: true, running: false }, network: null, container: null, ui: { up: false } } }, 'gateway', /Docker is not running/, /start Docker/);
  await at({ clients: 0, gateway: { container: { status: 'missing', running: false }, ui: { up: false } } }, 'gateway', /not set up/, /UP/);
  await at({ clients: 0, gateway: { container: { status: 'exited', running: false }, ui: { up: false } } }, 'gateway', /is exited/, /LOGS/);
  await at({ clients: 0, sim: { fuuz: { ...PKG, status: { state: 'not-installed' } } } }, 'Fuuz package', /not installed in Acme/, /https:\/\/raw\/x\.fuuz/);
  await at({ clients: 0, sim: { fuuz: { ...PKG, status: { state: 'failed', error: 'flow clash' } } } }, 'Fuuz package', /flow clash/, /Package Management/);
  await at({ clients: 0, sim: { portsMoved: [{ from: 102, to: 4841 }] } }, 'reading', /moved port 102 to 4841/, /set the new port on its device/);
  await at({ device: { running: false }, faults: [{ target: 'device', type: 'latency' }] }, 'simulation', /controller is stopped/, /set it to run/);
  await at({ clients: 0 }, 'reading', /nothing reads it/, /RESTART/);
});

test('check_connection: what does not stop the data is no break', async () => {
  const refused = await world({ tenant: { status: { connected: false, error: 'the tenant refused the API key (HTTP 401)' } }, sim: { fuuz: { ...PKG, status: { state: 'unknown' } } } }).check();
  assert.equal(refused.works, true, 'a rejected key only hides the package');
  assert.equal(status(refused, 'Fuuz tenant'), 'warning');
  assert.match(refused.fix, /check the API key/);
  const off = { gateway: { container: { status: 'missing', running: false }, ui: { up: false } } };
  assert.equal(status(await world(off).check(), 'gateway'), 'unknown', 'something else reads it');
  const cloud = (provider, listener = { running: true }) => ({ sims: [{ id: 'food', exposed: true }], listener, provider, base: 'https://x', totals: { ok: 1, refused: 0 } });
  const cf = { public: true, state: 'running', connected: true, error: null };
  const tunnel = await world({ ...off, clients: 0, cloud: cloud(cf) }).check();
  assert.deepEqual([tunnel.stopsAt, tunnel.works, status(tunnel, 'cloud tunnel'), status(tunnel, 'gateway')], [null, null, 'ok', 'unknown']);
  const dead = await world({ clients: 0, cloud: cloud({ ...cf, state: 'failed', connected: false, error: 'bad token' }) }).check();
  assert.match(status(dead, 'cloud tunnel') + ' ' + dead.summary, /warning .*bad token/, 'the gateway may read it without the tunnel');
  assert.match((await world({ clients: 0, cloud: { ...cloud(cf), base: null } }).check()).summary, /no public address/);
  assert.match((await world({ clients: 0, cloud: cloud({ public: false, state: 'running', note: 'Local only' }) }).check()).summary, /Local only/);
  const both = await world({ cloud: cloud(cf, { running: false }) }).check();
  assert.deepEqual([both.works, status(both, 'cloud tunnel')], [true, 'warning'], 'the gateway reads it without the tunnel');
  const mqtt = await world({ clients: 0, publisher: true }).check();
  assert.deepEqual([mqtt.works, status(mqtt, 'reading')], [null, 'unknown'], 'a publisher cannot see its readers');
  assert.equal(status(await world({ tenants: [], sim: { tenant: null } }).check(), 'Fuuz tenant'), 'warning');
});

test('check_connection: polled protocols, faults that only disturb, instances, moved ports, Docker without rights', async () => {
  for (const protocol of ['MTConnect', 'CESMII i3X 1.0', 'ZPL (raw TCP 9100)', 'MT-SICS', null]) {
    const r = await world({ clients: 0, protocol }).check();
    assert.deepEqual([r.works, r.stopsAt, status(r, 'reading')], [null, null, 'unknown'], protocol);
  }
  const slow = await world({ faults: [{ target: 'device', type: 'latency' }] }).check();
  assert.deepEqual([slow.works, status(slow, 'simulation')], [true, 'warning']);
  assert.equal((await world({ faults: [{ target: 'device', type: 'refuse' }] }).check()).stopsAt, 'simulation', 'a client may still be counted');
  const instances = [{ id: 'A', ui: 7011 }, { id: 'B', ui: 7012 }];
  const two = (await world({ sim: { instances } }).check()).steps.find(s => s.step === 'reading');
  assert.match(two.status + ': ' + two.detail, /warning: nothing reads B now; A is read/);
  assert.equal((await world({ clients: 0, sim: { instances } }).check()).stopsAt, 'reading');
  assert.match((await world({ sim: { instances } }).check()).summary, /nothing reads B/, 'also in the short answer');
  const denied = { docker: { installed: true, running: false, error: 'permission denied while trying to connect' }, network: null, container: null };
  assert.equal(status(await world({ gateway: denied }).check(), 'gateway'), 'ok', 'the page answers, whoever may ask Docker');
  assert.match((await world({ clients: 0, gateway: { ...denied, ui: { up: false } } }).check()).fix, /docker group/);
  const starting = await world({ sim: { state: 'starting' } }).check();
  assert.deepEqual([starting.stopsAt, status(starting, 'simulator')], [null, 'warning']);
  const foreign = world({ sim: { state: 'running-elsewhere' } });
  for (const p of ['fuuz/status', 'device', 'faults', 'meta']) { delete foreign.routes['http://127.0.0.1:7011/api/' + p]; }
  assert.match((await foreign.check()).summary, /not like a simulator/);
  for (const p of ['fuuz/status', 'device', 'faults', 'meta']) { foreign.routes['http://127.0.0.1:7011/api/' + p] = () => ({}); }
  assert.match((await foreign.check()).summary, /not like a simulator/, 'a program that answers JSON to anything');
});

test('check_connection: the engine, everything at once, and an unknown simulator', async () => {
  assert.equal((await world().check('engine')).fix, 'start_plant');
  assert.equal((await world({ engine: { running: true, api: 'http://e', opcua: 'opc.tcp://x', plant: { type: 'dairy', size: 'S' } } }).check('engine')).stopsAt, 'reading');
  const mute = world({ engine: { running: true, api: 'http://gone', opcua: 'opc.tcp://x', plant: { type: 'dairy', size: 'S' } } });
  assert.equal((await mute.check('engine')).stopsAt, 'ports');
  const none = await world({ sim: { state: 'stopped' }, engine: { running: true, plant: null } }).tools.check_connection.run({});
  assert.deepEqual([none.checked, none.stopped, none.gateway.status], [[], 1, 'ok']);
  assert.equal((await world({ engine: { running: false, error: 'port 4850' } }).check('engine')).stopsAt, 'plant engine');
  const all = await world().tools.check_connection.run({});
  assert.deepEqual(all.checked.map(c => [c.simulator, c.works, c.steps]), [['food', true, undefined]]);
  await assert.rejects(world().check('nope'), /no simulator nope/);
  await assert.rejects(simTools({ hub: 'http://h', fetch: async () => { throw new Error('refused'); } }).check_connection.run({}), e => e.code === 'NOT_RUNNING' && /ask the user to open it/.test(e.message));
});

test('start_simulator waits until it runs, and says why it does not; stop_simulator', async () => {
  const w = world({ sim: { state: 'stopped' }, log: '--- start\nError: EADDRINUSE' });
  w.onPost = p => { w.sims[0].state = p.endsWith('/start') ? 'starting' : 'stopped'; setTimeout(() => { if (w.sims[0].state === 'starting') { w.sims[0].state = w.next; } }, 10); return { started: true, stopped: true }; };
  w.next = 'running';
  assert.equal((await w.tools.start_simulator.run({ simulator: 'food' })).state, 'running');
  assert.match((await w.tools.start_simulator.run({ simulator: 'food' })).note, /already/);
  assert.equal((await w.tools.stop_simulator.run({ simulator: 'food' })).state, 'stopped');
  w.next = 'failed';
  await assert.rejects(w.tools.start_simulator.run({ simulator: 'food' }), /did not start.*EADDRINUSE/);
  w.next = 'starting';
  w.sims[0].state = 'stopped';
  assert.match((await w.tools.start_simulator.run({ simulator: 'food' })).note, /still starting/);
  w.onPost = () => { w.sims[0].state = 'stopped'; setTimeout(() => { w.sims[0].state = 'running'; }, 10); return { preparing: true, needs: ['npm ci'] }; };
  w.sims[0].state = 'stopped';
  assert.equal((await w.tools.start_simulator.run({ simulator: 'food' })).state, 'running', 'stopped for a moment while it is prepared');
  w.sims[0].state = 'running-elsewhere';
  await assert.rejects(w.tools.stop_simulator.run({ simulator: 'food' }), /outside Fuuz Kōjō/);
});

test('install_simulator asks first, installs once the user agreed, and reports a failure', async () => {
  const entry = { id: 'coil', title: 'Coil line', version: '1.1.0', size: 5000000, needs: [], installed: null, update: null, job: null };
  const w = world({ release: [entry] });
  const ask = await w.tools.install_simulator.run({ simulator: 'coil' });
  assert.deepEqual([ask.installed, ask.would.downloadMB], [false, 5]);
  assert.match(ask.askTheUser, /Ask the user whether to install/);
  assert.ok(!w.seen.some(s => s.startsWith('POST')), 'nothing is installed without the yes');
  w.onPost = () => { entry.job = { active: true, stage: 'downloading' }; setTimeout(() => { entry.job = w.job; }, 10); };
  w.job = { active: false, stage: 'done' };
  assert.equal((await w.tools.install_simulator.run({ simulator: 'coil', confirmed: true })).installed, true);
  w.job = { active: false, stage: 'failed', error: 'sha256 does not match' };
  await assert.rejects(w.tools.install_simulator.run({ simulator: 'coil', confirmed: true }), /sha256/);
  entry.job = null; entry.installed = { version: '1.1.0', from: 'release' };
  assert.match((await w.tools.install_simulator.run({ simulator: 'coil', confirmed: true })).note, /installed already/);
  w.sims.push({ ...SIM, id: 'coil', error: 'a file is missing' });
  assert.match((await w.tools.install_simulator.run({ simulator: 'coil' })).askTheUser, /replace/, 'a damaged copy can be repaired');
  await assert.rejects(w.tools.install_simulator.run({ simulator: 'nope' }), /no simulator nope/);
  const l = await world({ release: [{ ...entry, installed: null }, { ...entry, id: 'b', installed: { version: '1.0.0' }, update: 'version' }] }).tools.list_simulators.run({ available: true });
  assert.deepEqual([l.available.map(x => x.id), l.updates.map(x => [x.from, x.to])], [['coil'], [['1.0.0', '1.1.0']]]);
});

test('simulator_values and simulator_log', async () => {
  const w = world({ log: 'one\n\ntwo\n' }), t = w.tools;
  const v = await t.simulator_values.run({ simulator: 'food' });
  assert.deepEqual(v.values, [{ id: 'HoldTemp', name: 'HTST.HoldTemp', value: 72.5, unit: 'degC' }, { id: 'Run', value: true, quality: 'bad', writable: true }]);
  assert.equal((await t.simulator_values.run({ simulator: 'food', search: 'HOLD tube' })).matching, 1);
  assert.match((await t.simulator_values.run({ simulator: 'food', limit: 1 })).note, /first 1/);
  await assert.rejects(t.simulator_values.run({ simulator: 'food', instance: 'x' }), /no instances/);
  await assert.rejects(world({ sim: { state: 'stopped' } }).tools.simulator_values.run({ simulator: 'food' }), /start_simulator/);
  assert.deepEqual((await t.simulator_log.run({ simulator: 'food', lines: 1 })).lines, ['two']);
  assert.deepEqual((await t.simulator_log.run({ simulator: 'food', protocol: true })).lines, ['1970-01-01T00:00:00.000Z rx Read']);
  assert.deepEqual((await t.simulator_log.run({ search: 'FAILED' })).lines, ['b failed']);
});

/* ── the historian ── */

function historian({ state = 'running', hfPort = 7127, answer = q => (q.includes('count(*)') ? [{ n: 0 }] : []) } = {}) {
  const sql = [];
  const fetch = async (url, init = {}) => {
    if (url === 'http://h/api/hub/sims') { return Response.json({ sims: state ? [{ id: 'historian', state, ui: 7124 }] : [] }); }
    if (url === 'http://127.0.0.1:7124/api/status') { return Response.json({ state: 'running', ok: true, influxdb: { url: 'http://localhost:9999', port: 9999 }, hfPort }); }
    if (url === 'http://127.0.0.1:7127/tags') { return Response.json([{ site: 'S', asset: 'CV', tag: 'CV/VibX', unit: 'mm/s', description: 'vibration' }]); }
    assert.equal(url, 'http://127.0.0.1:9999/api/v3/query_sql', 'the moved port, and only the route that cannot write');
    const { db, q } = JSON.parse(init.body);
    sql.push(db + ': ' + q);
    const a = answer(q, db);
    return typeof a === 'string' ? new Response(a, { status: 400 }) : Response.json(a);
  };
  return { sql, t: historianTools({ hub: 'http://h', fetch }) };
}

test('historian: times, intervals and the read-only guard', () => {
  const now = Date.parse('2026-12-29T12:00:00Z');
  assert.equal(timeOf('-8h', 'from', now), now - 8 * 3600000);
  assert.equal(timeOf('2026-12-29T10:00:00', 'from', now), now - 2 * 3600000, 'no zone is UTC');
  assert.equal(timeOf('2026-12-29 10:00', 'from', now), now - 2 * 3600000, 'also with a space');
  assert.equal(timeOf('2026-12-29T05:00:00-05:00', 'from', now), now - 2 * 3600000);
  assert.throws(() => timeOf('yesterday', 'from', now), /from must be/);
  assert.deepEqual([autoInterval(600000), autoInterval(86400000), autoInterval(4 * 3600000)], ['5s', '10m', '2m']);
  assert.equal(readOnlySql('SELECT 1;', 5), 'SELECT 1\nLIMIT 5');
  assert.equal(readOnlySql('select a from t limit 9', 5), 'SELECT * FROM (select a from t limit 9\n) AS q LIMIT 5');
  assert.equal(readOnlySql('SHOW TABLES', 5), 'SHOW TABLES');
  assert.equal(readOnlySql("EXPLAIN ANALYZE SELECT 'a;b'", 5), "EXPLAIN ANALYZE SELECT 'a;b'");
  assert.equal(readOnlySql('-- the newest\nSELECT 1 -- no limit', 5), 'SELECT 1\nLIMIT 5');
  assert.equal(readOnlySql('SELECT 1; -- done', 5), 'SELECT 1\nLIMIT 5');
  assert.match(readOnlySql("SELECT a FROM t WHERE a = 'x--y' LIMIT 3", 5), /'x--y' LIMIT 3\n\) AS q LIMIT 5$/);
  for (const q of ['DELETE FROM events', 'DROP TABLE events', ' insert into t values (1)', 'COPY (SELECT 1) TO x', 'select 1; drop table x', 'explain analyze insert into t select 1', 'WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a']) { assert.throws(() => readOnlySql(q, 5), /read-only/); }
});

test('historian_history: one tag with statistics, quotes escaped; the raw table when history has none; clear errors', async () => {
  const stats = { site: 'S', asset: 'CV', samples: 9000, avg: 1.23456789, min: 1, max: 2, stddev: 0.1, not_good: 3, unit: 'mm/s', first: '2026-12-29T08:00:00', last: '2026-12-29T12:00:00' };
  const h = historian({ answer: (q, db) => (db !== 'historian_raw' ? [] : q.includes('stddev') ? [stats] : [{ time: '2026-12-29T08:00:00', avg: 1.5, samples: 60 }]) });
  const r = await h.t.historian_history.run({ tag: "CV/O'x" });
  assert.deepEqual([r.data, r.interval, r.statistics.avg, r.held.from, r.points[0].time], ['raw', '2m', 1.23456789, '2026-12-29T08:00:00Z', '2026-12-29T08:00:00Z']);
  assert.ok(h.sql.every(q => q.includes("tag = 'CV/O''x'")), h.sql[0]);
  await assert.rejects(historian().t.historian_history.run({ tag: 'CV/VibY' }), /no tag CV\/VibY.*Similar: CV\/VibX/);
  await assert.rejects(historian({ answer: q => (q.includes('stddev') ? [stats, { ...stats, site: 'T' }] : []) }).t.historian_history.run({ tag: 'x' }), /give the site: S CV, T CV/);
  const old = historian({ hfPort: null, answer: q => (q.includes('count(*)') ? [{ n: 5, a: '2026-12-28T00:00:00', b: '2026-12-29T00:00:00' }] : []) });
  await assert.rejects(old.t.historian_history.run({ tag: 'x', from: '2026-12-01', to: '2026-12-02' }), e => e.code === 'NO_DATA' && /holds 2026-12-28T00:00:00Z to/.test(e.message));
  assert.ok(!old.sql.some(q => q.startsWith('historian_raw')), 'no raw table without the 10 Hz feeder');
  await assert.rejects(historian().t.historian_history.run({ tag: 'x', interval: '5 min' }), /interval must look like/);
  await assert.rejects(historian().t.historian_history.run({ tag: 'x', from: '-1h', to: '-2h' }), /from must be before/);
});

test('historian: not installed, stopped, a query InfluxDB refuses, rows cut at the limit', async () => {
  await assert.rejects(historian({ state: null }).t.historian_status.run({}), e => e.code === 'NOT_INSTALLED');
  await assert.rejects(historian({ state: 'stopped' }).t.historian_status.run({}), /start_simulator/);
  await assert.rejects(historian({ answer: () => 'Schema error: No field named x' }).t.historian_query.run({ sql: 'SELECT x' }), /No field named x/);
  const r = await historian({ answer: () => [{ n: 1, all: 'x'.repeat(5000) }, { n: 2 }, { n: 3 }] }).t.historian_query.run({ sql: 'SELECT n', limit: 2 });
  assert.deepEqual([r.count, r.rows.length, r.rows[0].all.length], [2, 2, 201]);
  assert.match(r.note, /first 2/);
  assert.deepEqual((await historian().t.historian_tags.run({ search: 'cv vibration' })).tags.map(t => t.tag), ['CV/VibX']);
});

test('historian_status, historian_latest and historian_events', async () => {
  const cover = [{ n: 7, a: '2026-12-29T08:00:00', b: '2026-12-29T12:00:00' }];
  const s = await historian({ answer: (q, db) => (db === 'historian_raw' ? 'table not found' : cover) }).t.historian_status.run({});
  assert.deepEqual([s.healthy, s.history.rows, s.history.from, s.raw.error], [true, 7, '2026-12-29T08:00:00Z', 'table not found']);
  const h = historian({ answer: (q, db) => (db === 'historian' ? [{ time: '2026-12-29T12:00:00', site: 'S', asset: 'CV', tag: 'A', value: 1.5, quality: 'GOOD' }] : []) });
  const l = await h.t.historian_latest.run({ tags: 'A, B' });
  assert.deepEqual([l.values.map(v => [v.tag, v.value, v.time, v.data]), l.noValue], [[['A', 1.5, '2026-12-29T12:00:00Z', 'history']], ['B']]);
  assert.ok(h.sql.some(q => /^historian_raw: .*time >= /.test(q)), 'the 10 Hz table only for the last minutes');
  const e = historian({ answer: () => [{ time: '2026-12-29T12:00:00', kind: 'alarm', state: 'active' }] });
  assert.equal((await e.t.historian_events.run({ kind: 'alarm', from: '-1h' })).events[0].time, '2026-12-29T12:00:00Z');
  assert.ok(e.sql.every(q => q.includes("kind = 'alarm'")));
});
