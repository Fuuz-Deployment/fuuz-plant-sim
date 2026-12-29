/* the dashboard's simulator list: finding installed simulators, their start command and environment, and start / stop */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { findSims, startCommand, simEnv, brokerHelp, PAGE_READ_BY_FUUZ, SIM_NODE_OPTIONS, portClashes, listenHosts, SimManager, hubSettings, hubApi, suiteRoot, suiteState } from '../src/hub.mjs';
import { fuuzTools } from '../src/fuuz-tools.mjs';
import { GATEWAY, gatewayPage, COMMANDS, releasedGateway, dockerEnv, gatewayCheck, cachedCheck, simFuuzStatus } from '../src/setup.mjs';
import { packageFileName, installUrl, sourceRepo, dashboardUrl, packageManagementUrl, apiUrl, packageState, compareVersions, keyStore, tenantStatus, urlChecker } from '../src/fuuz.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fuuz-sim-hub-'));
function makeSim(dir, simJson, { pkg = { scripts: { start: 'node src/main.mjs' } }, modules = true, main = null } = {}) {
  fs.mkdirSync(path.join(dir, 'install'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'install', 'sim.json'), JSON.stringify(simJson));
  if (pkg) { fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg)); }
  if (modules) { fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true }); }
  if (main) { fs.mkdirSync(path.join(dir, 'src'), { recursive: true }); fs.writeFileSync(path.join(dir, 'src', 'main.mjs'), main); }
}
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('SimManager.list: a simulator whose sim.json is damaged is listed with its error, beside the others', async () => {
  const root = tmp(), home = tmp();
  try {
    makeSim(path.join(root, 'good'), { id: 'good', ui: await freePort() });
    makeSim(path.join(root, 'bad'), {});
    fs.writeFileSync(path.join(root, 'bad', 'install', 'sim.json'), '{ broken');
    const list = await new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] } }).list();
    assert.deepEqual(list.map(s => [s.id, s.state, s.needs, !!s.error]).sort(), [['bad', 'stopped', [], true], ['good', 'stopped', [], false]]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); }
});

test('startCommand: `node <file> args` from scripts.start, else main', () => {
  assert.deepEqual(startCommand({ scripts: { start: 'node src/main.mjs --x 1' } }), ['src/main.mjs', '--x', '1']);
  assert.deepEqual(startCommand({ scripts: { start: 'node "src/main.mjs"' } }), ['src/main.mjs']);
  assert.deepEqual(startCommand({ scripts: { start: 'vite' }, main: 'index.js' }), ['index.js']);
  assert.throws(() => startCommand({ scripts: { start: 'vite' } }));
});

test('simEnv: Node memory settings for every simulator, which the environment or sim.json can change', () => {
  assert.equal(simEnv({ ui: 1 }, '/d', {}).NODE_OPTIONS, SIM_NODE_OPTIONS);
  assert.equal(simEnv({ ui: 1 }, '/d', { NODE_OPTIONS: '--enable-source-maps' }).NODE_OPTIONS, '--enable-source-maps ' + SIM_NODE_OPTIONS, 'keeps NODE_OPTIONS already set');
  assert.equal(simEnv({ ui: 1 }, '/d', { NODE_OPTIONS: '--max-semi-space-size=8' }).NODE_OPTIONS, '--max-semi-space-size=8', 'its own semi-space size wins');
  assert.equal(simEnv({ ui: 1 }, '/d', { FUUZ_SIM_NODE_OPTIONS: '' }).NODE_OPTIONS, undefined, "FUUZ_SIM_NODE_OPTIONS='' means Node's defaults");
  assert.equal(simEnv({ ui: 1 }, '/d', { FUUZ_SIM_NODE_OPTIONS: '--max-old-space-size=512' }).NODE_OPTIONS, '--max-old-space-size=512');
  assert.equal(simEnv({ ui: 1, env: { NODE_OPTIONS: '--jitless' } }, '/d', {}).NODE_OPTIONS, '--jitless', 'sim.json env wins');
});

test('simEnv: sim.json env, UI_PORT, STATE_FILE and the FUUZ_* variables', () => {
  const env = simEnv({ ui: 7011, env: { PRESET: 'dairy-plant', PROTOCOL_PORT: '4841' }, fuuz: { package: 'Plant Sim OPC UA Food Plant', packageVersion: '1.3.4', dashboardRoute: '/simsFoodPlant/x', devices: ['a', 'b=host:1'] } }, '/data/opcua-food-plant');
  assert.equal(env.UI_PORT, '7011');
  assert.equal(env.STATE_FILE, path.join('/data/opcua-food-plant', 'config.json'));
  assert.equal(env.PRESET, 'dairy-plant');
  assert.equal(env.FUUZ_PACKAGE_NAME, 'Plant Sim OPC UA Food Plant');
  assert.equal(env.FUUZ_DASHBOARD_ROUTE, '/simsFoodPlant/x');
  assert.equal(env.FUUZ_DEVICES, 'a,b=host:1');
  assert.equal(simEnv({ ui: 1 }, '/d').FUUZ_ROLE, undefined);
  assert.equal(env.FUUZ_GATEWAY_NAME, 'sims-gateway', 'a simulator with a package gets the shared gateway, for its own guide and /api/fuuz/status');
  assert.equal(env.FUUZ_GATEWAY_PROBE, 'http://127.0.0.1:5990');
  assert.equal(simEnv({ ui: 1 }, '/d').FUUZ_GATEWAY_NAME, undefined);
  assert.equal(simEnv({ ui: 1, env: { FUUZ_GATEWAY_PROBE: 'http://gw:5990' }, fuuz: { package: 'P' } }, '/d').FUUZ_GATEWAY_PROBE, 'http://gw:5990', 'sim.json can say otherwise');
});

test('simEnv: a simulator\'s page answers this computer only, unless its Fuuz package reads that port from the gateway', () => {
  assert.equal(simEnv({ ui: 1 }, '/d', {}).UI_HOST, '127.0.0.1');
  assert.equal(simEnv({ id: 'weigh-scale', ui: 7141, env: { PRESET: 'platform-scale-60kg' } }, '/d', {}).UI_HOST, '0.0.0.0', 'one installed from an earlier release too');
  assert.equal(simEnv({ id: 'opcua-mes', ui: 7012 }, '/d', {}).UI_HOST, '0.0.0.0', 'Bootcamp 301 reads its REST API from the gateway');
  assert.equal(simEnv({ ui: 1, env: { UI_HOST: '0.0.0.0' } }, '/d', {}).UI_HOST, '0.0.0.0', 'sim.json can say otherwise');
  const docker = simEnv({ ui: 1, fuuz: { package: 'P' } }, '/d', {}, true);
  assert.deepEqual([docker.UI_HOST, docker.FUUZ_GATEWAY_PROBE, docker.FUUZ_GATEWAY_URL], ['0.0.0.0', 'http://sims-gateway:5990', 'http://localhost:5990'], 'in the Kōjō container');
  const mqtt = { ui: 1, env: { BROKER_URL: 'mqtt://localhost:1883' } };
  assert.deepEqual([simEnv(mqtt, '/d', {}).BROKER_URL, simEnv(mqtt, '/d', {}, true).BROKER_URL], ['mqtt://localhost:1883', 'mqtt://mqtt-broker:1883']);
  assert.match(brokerHelp(false).up, /broker\.compose\.yml/);
  assert.deepEqual(brokerHelp(true), { up: 'docker compose -p fuuz-kojo restart mqtt-broker', project: 'fuuz-kojo' }, 'never a second broker next to kojo.compose.yml\'s');
  assert.deepEqual([gatewayPage(true, { GATEWAY_PORT: '15990' }), gatewayPage(true, {}), gatewayPage(false, { GATEWAY_PORT: '15990' })], ['http://localhost:15990', 'http://localhost:5990', 'http://localhost:5990']);
  const apps = fileURLToPath(new URL('../../sims/apps/', import.meta.url)), reads = [];
  for (const id of fs.readdirSync(apps).filter(n => !n.startsWith('_') && fs.existsSync(path.join(apps, n, 'install', 'sim.json')))) {
    const sim = JSON.parse(fs.readFileSync(path.join(apps, id, 'install', 'sim.json'), 'utf8'));
    /* every page port: ui, and <ID>_UI_PORT of a simulator with more devices */
    const pages = [sim.ui, ...Object.entries(sim.env || {}).filter(([k]) => /_UI_PORT$/.test(k)).map(([, v]) => +v)];
    for (const f of fs.readdirSync(path.join(apps, id)).filter(n => n.endsWith('.fuuz'))) {
      const text = zlib.gunzipSync(fs.readFileSync(path.join(apps, id, f))).toString('utf8');
      if (pages.some(p => new RegExp('host\\.docker\\.internal:' + p + '\\b').test(text))) { reads.push(id); }
    }
  }
  assert.deepEqual(reads, [...PAGE_READ_BY_FUUZ], 'the packages that read a page port are the simulators whose page stays open');
});

test('findSims: <root>/<folder>/install/sim.json, a root that is a simulator itself, one per id', () => {
  const root = tmp(), other = tmp();
  try {
    makeSim(path.join(root, 'factory-sim-opc-ua-food-plant'), { id: 'opcua-food-plant', title: 'Food plant (OPC UA)', ui: 7011, ports: [7011, 4841], fuuz: { dashboardRoute: '/simsFoodPlant/d' } });
    makeSim(path.join(root, 'factory-sim-coil-line'), { id: 'coil-line', title: 'Coil line', ui: 7120, ports: [7120, 4850] }, { modules: false });
    makeSim(path.join(root, 'broken'), { title: 'no id' });
    fs.mkdirSync(path.join(root, 'not-a-sim'));
    makeSim(other, { id: 'distillery', title: 'Distillery (Modbus TCP)', ui: 7041, ports: [7041, 5020] });
    const linked = tmp();
    makeSim(path.join(linked, 'real'), { id: 'mqtt-factory', title: 'MQTT factory', ui: 7051, ports: [7051] });
    fs.symlinkSync(path.join(linked, 'real'), path.join(root, 'factory-sim-mqtt-factory'), 'junction');
    const sims = findSims([root, other, path.join(root, 'missing')]);
    fs.rmSync(linked, { recursive: true, force: true });
    assert.deepEqual(sims.map(s => s.id).sort(), ['broken', 'coil-line', 'distillery', 'mqtt-factory', 'opcua-food-plant'], 'a linked (junction) folder counts');
    const food = sims.find(s => s.id === 'opcua-food-plant');
    assert.deepEqual(food.cmd, ['src/main.mjs']);
    assert.equal(food.fuuz.dashboardRoute, '/simsFoodPlant/d');
    assert.equal(food.error, undefined);
    assert.match(sims.find(s => s.id === 'coil-line').error, /node_modules/);
    assert.match(sims.find(s => s.id === 'broken').error, /no id or ui/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});

test('portClashes: a simulator on the engine OPC UA port (4850) and two simulators on one port', () => {
  const c = portClashes([{ id: 'coil-line', ports: [7120, 4850] }, { id: 'a', ports: [9000] }, { id: 'b', ports: [9000, 9001] }], { 'OPC UA': 4850 });
  assert.deepEqual(c['coil-line'], [{ port: 4850, with: ['fuuz-sim OPC UA'] }]);
  assert.deepEqual(c.a, [{ port: 9000, with: ['b'] }]);
  assert.deepEqual(Object.keys(c).sort(), ['a', 'b', 'coil-line']);
});

test('listenHosts: 127.0.0.1 plus fixed bind addresses', () => {
  assert.deepEqual(listenHosts({ ENIP_BIND: '198.18.0.31', OTHER: '1.2.3.4', X_BIND: '0.0.0.0' }), ['127.0.0.1', '198.18.0.31']);
});

test('SimManager: start runs `node <start script>` with UI_PORT and STATE_FILE, lists it running, stop ends it', async t => {
  const root = tmp(), home = tmp();
  try {
    const ui = await freePort();
    const main = `import http from 'node:http'; import fs from 'node:fs';
fs.writeFileSync(process.env.STATE_FILE, JSON.stringify({ preset: process.env.PRESET, route: process.env.FUUZ_DASHBOARD_ROUTE, portal: process.env.SIM_PORTAL_URL }));
http.createServer((q, r) => r.end('ok')).listen(Number(process.env.UI_PORT), '127.0.0.1');`;
    makeSim(path.join(root, 'demo'), { id: 'demo', title: 'Demo (HTTP)', ui, ports: [ui], env: { PRESET: 'p1' }, fuuz: { dashboardRoute: '/demo/dash' } }, { main });
    const m = new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] }, enginePorts: { dashboard: 4999 } });
    let [s] = await m.list();
    assert.equal(s.state, 'stopped'); assert.equal(s.canStart, true); assert.equal(s.dashboardRoute, '/demo/dash');
    await m.start('demo');
    for (let i = 0; i < 50 && s.state !== 'running'; i++) { await new Promise(r => setTimeout(r, 100)); [s] = await m.list(); }
    assert.equal(s.state, 'running');
    assert.equal(s.managed, true);
    /* a connection that fails here (no free port for a moment) does not make it "not running" */
    const connect = t.mock.method(net, 'connect');
    connect.mock.mockImplementationOnce(() => { const c = new net.Socket(); setImmediate(() => c.emit('error', Object.assign(new Error('no port'), { code: 'EADDRNOTAVAIL' }))); return c; });
    assert.equal(await m.uiUp(m.sims()[0]), true);
    assert.equal(connect.mock.callCount(), 2);
    connect.mock.restore();
    assert.equal(s.uiUrl, 'http://localhost:' + ui);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'sim-data', 'demo', 'config.json'), 'utf8')), { preset: 'p1', route: '/demo/dash', portal: 'http://localhost:4999/' });
    await assert.rejects(new SimManager({ home: tmp(), roots: [root], runtime: { command: process.execPath, args: [] } }).start('demo'), /in use/, 'a second one refuses a busy port');
    const other = await new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] } }).list();
    assert.equal(other[0].state, 'running-elsewhere');
    assert.equal(other[0].canStart, false);
    await m.stop('demo');
    for (let i = 0; i < 50 && s.state !== 'stopped'; i++) { await new Promise(r => setTimeout(r, 100)); [s] = await m.list(); }
    assert.equal(s.state, 'stopped');
    await assert.rejects(m.start('nope'), /no simulator/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); }
});

test('SimManager: in Docker, the simulators that were on start again after a restart; one turned off stays off', async () => {
  const root = tmp(), home = tmp();
  const file = path.join(home, 'running.json');
  const on = () => JSON.parse(fs.readFileSync(file, 'utf8')).sims;
  const logs = [];
  const manager = (remember = true) => new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] }, remember, log: l => logs.push(l) });
  const live = m => [...m.procs].filter(([, r]) => !r.exit).map(([id]) => id).sort();
  let m;
  try {
    const main = "import http from 'node:http'; http.createServer((q, r) => r.end('ok')).listen(Number(process.env.UI_PORT), '127.0.0.1');";
    const ui = {};
    for (const id of ['a', 'b', 'c']) { ui[id] = await freePort(); makeSim(path.join(root, id), { id, title: id, ui: ui[id], ports: [ui[id]] }, { main }); }
    m = manager();
    await m.startRemembered();
    assert.deepEqual(live(m), [], 'the first time nothing starts');
    for (const id of ['a', 'b', 'c']) { await m.start(id); }
    await m.stop('b');
    assert.deepEqual(on(), ['a', 'c']);
    await m.stop('c', { forget: false });
    assert.deepEqual(on(), ['a', 'c'], 'stopped for an update: still on');
    await m.stopAll();
    assert.deepEqual(on(), ['a', 'c'], 'quitting forgets nothing');

    fs.writeFileSync(file, JSON.stringify({ sims: ['gone', 'a', 'c'] }));
    const busy = net.createServer().listen(ui.a, '127.0.0.1');
    await new Promise(r => busy.once('listening', r));
    m = manager();
    await m.startRemembered();
    assert.deepEqual(live(m), ['c'], 'one that cannot start, or was removed, does not hold up the others');
    assert.ok(logs.some(l => /a was on before the restart but did not start: port/.test(l)));
    assert.deepEqual(on(), ['gone', 'a', 'c'], 'and it is tried again the next time');
    await m.stopAll();
    await new Promise(r => busy.close(r));

    m = manager();
    await m.startRemembered();
    assert.deepEqual(live(m), ['a', 'c']);
    await m.stopAll();

    fs.rmSync(file);
    m = manager(false);
    await m.start('a');
    assert.equal(fs.existsSync(file), false, 'outside Docker nothing is remembered');
  } finally { await m?.stopAll(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); }
});

test('hubSettings: tenant profiles checked; the active one; a simulator\'s own tenant; the package URL base', () => {
  const home = tmp();
  try {
    const s = hubSettings(home);
    assert.deepEqual(s.get(), {});
    assert.equal(s.active(), null);
    const a = s.saveTenant({ host: ' https://Build.MFGX.fuuz.app/system ' });
    assert.deepEqual(a, { id: 'build-mfgx-fuuz-app', name: 'build.mfgx.fuuz.app', host: 'build.mfgx.fuuz.app', apiUrl: null, gateway: null });
    assert.equal(s.active().id, a.id, 'the first tenant is active');
    const b = s.saveTenant({ name: 'MES dev', host: 'mfgx.fuuz.app', gateway: 'DemoLabGateway1', apiUrl: 'https://api.mfgx.fuuz.app/' });
    assert.equal(b.apiUrl, 'https://api.mfgx.fuuz.app');
    assert.equal(s.saveTenant({ name: 'MES dev', host: 'x.fuuz.app' }).id, 'mes-dev-2', 'ids stay unique');
    assert.equal(s.active().id, a.id, 'adding does not switch');
    assert.throws(() => s.saveTenant({ host: 'a b' }), /tenant host/);
    assert.throws(() => s.saveTenant({ host: '' }), /needs its host/);
    assert.throws(() => s.saveTenant({ host: 'x.fuuz.app', apiUrl: 'http://api.x' }), /https/);
    assert.throws(() => s.saveTenant({ id: 'nope', host: 'x.fuuz.app' }), /no tenant/);
    assert.equal(s.saveTenant({ id: b.id, name: 'MES', host: 'mfgx.fuuz.app' }).name, 'MES', 'edit keeps the id');
    s.setActive(b.id);
    assert.equal(hubSettings(home).active().id, b.id, 'kept');
    assert.equal(s.tenantFor('coil-line').id, b.id, 'a simulator follows the active tenant');
    s.assignSim('coil-line', a.id);
    assert.equal(s.tenantFor('coil-line').id, a.id);
    assert.equal(s.assigned('coil-line'), a.id);
    s.removeTenant(a.id);
    assert.equal(s.assigned('coil-line'), null, 'its tenant removed: it follows the active one again');
    assert.throws(() => s.assignSim('coil-line', 'nope'), /no tenant/);
    s.removeTenant(b.id);
    assert.equal(s.active().id, 'mes-dev-2', 'the active one removed: another becomes active');
    assert.throws(() => s.set({ packageBase: 'javascript:alert(1)' }), /https/);
    assert.equal(s.set({ packageBase: 'https://raw.example/{repo}' }).packageBase, 'https://raw.example/{repo}');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('install URL: raw GitHub, the file name escaped (space ( ) + @), the base configurable', () => {
  assert.equal(packageFileName('Plant Sim (Food) A+B', '1.2.3'), 'Plant%20Sim%20%28Food%29%20A%2BB%401.2.3.fuuz');
  const src = sourceRepo({}, '/x/factory-sim-coil-line@abc123');
  assert.deepEqual(src, { owner: 'Fuuz-Deployment', repo: 'factory-sim-coil-line', ref: 'main' });
  assert.deepEqual(sourceRepo({ repository: { url: 'git+https://github.com/Fuuz-Marketplace/sim-x.git' } }, '/x/y'), { owner: 'Fuuz-Marketplace', repo: 'sim-x', ref: 'main' });
  assert.equal(sourceRepo({}, '/x/other'), null);
  const pkg = { package: 'Coil Line', packageVersion: '1.0.4' };
  assert.equal(installUrl(null, src, pkg), 'https://raw.githubusercontent.com/Fuuz-Deployment/factory-sim-coil-line/main/Coil%20Line%401.0.4.fuuz');
  assert.equal(installUrl('https://raw.githubusercontent.com/Fuuz-Marketplace/{repo}/release', src, pkg), 'https://raw.githubusercontent.com/Fuuz-Marketplace/factory-sim-coil-line/release/Coil%20Line%401.0.4.fuuz');
  assert.equal(installUrl(null, null, pkg), null, 'no source repository: no URL');
  assert.equal(dashboardUrl('build.mfgx.fuuz.app', 'coil/dashboard'), 'https://build.mfgx.fuuz.app/coil/dashboard');
  assert.equal(packageManagementUrl('build.mfgx.fuuz.app'), 'https://build.mfgx.fuuz.app/system/configuration/installedPackages?component=ManualInstallation');
  assert.equal(apiUrl({ host: 'build.mfgx.fuuz.app' }), 'https://api.build.mfgx.fuuz.app');
  assert.equal(apiUrl({ host: 'x', apiUrl: 'https://api.y/' }), 'https://api.y');
});

const inst = (version, stage, logs = []) => ({ version, createdAt: '2026-12-01', packageInstallationStageId: stage, logs: { edges: logs.map(message => ({ node: { message } })) } });
test('packageState: the latest installation decides; installed but last install errored is failed, with its message', () => {
  assert.equal(packageState(null, '1.0.0').state, 'not-installed');
  const ok = { name: 'P', version: '1.0.0', currentInstallation: { version: '1.2.0', packageInstallationStageId: 'completed' }, packageInstallations: { edges: [{ node: inst('1.2.0', 'completed') }] } };
  assert.deepEqual(packageState(ok, '1.2.0'), { state: 'installed', installed: '1.2.0', expected: '1.2.0', updateAvailable: false }, 'the current installation\'s version, not InstalledPackage.version');
  assert.equal(packageState(ok, '1.10.0').updateAvailable, true);
  const bad = { ...ok, packageInstallations: { edges: [{ node: inst('1.3.0', 'errored', ['Shared flow 1.58.0 conflicts with 1.60.0']) }] } };
  const f = packageState(bad, '1.3.0');
  assert.equal(f.state, 'failed');
  assert.equal(f.installed, '1.2.0');
  assert.equal(f.failedVersion, '1.3.0');
  assert.match(f.error, /Shared flow/);
  assert.equal(packageState({ ...ok, packageInstallations: { edges: [{ node: inst('1.3.0', 'deployingDataModels') }] } }, '1.3.0').state, 'installing');
  assert.equal(packageState({ ...ok, packageInstallations: { edges: [{ node: inst('1.2.0', 'uninstalled') }] } }, '1.2.0').state, 'not-installed');
  assert.equal(compareVersions('1.9.0', '1.10.0'), -1);
});

test('the API key: one user-only file per tenant, never returned; tenant errors never contain it', { skip: process.platform === 'win32' && 'POSIX file modes' }, async () => {
  const home = tmp();
  try {
    const keys = keyStore(home, 'build');
    assert.equal(keys.has(), false);
    keys.set('Bearer sekrit-123');
    assert.equal(keys.get(), 'sekrit-123');
    assert.equal(fs.statSync(path.join(home, 'fuuz-api-keys', 'build')).mode & 0o777, 0o600);
    assert.equal(keyStore(home, '../x').get(), null, 'ids cannot leave the folder');
    const tb = { id: 'build', host: 'build.mfgx.fuuz.app' };
    let seen = null;
    const t = tenantStatus({ home, fetch: async (url, init) => { seen = { url, auth: init.headers.authorization }; return new Response('{"errors":[{"message":"nope"}]}', { status: 401 }); } });
    const r = await t.get(tb, ['P']);
    assert.deepEqual(seen, { url: 'https://api.build.mfgx.fuuz.app/application', auth: 'Bearer sekrit-123' });
    assert.equal(r.connected, false);
    assert.ok(!JSON.stringify(r).includes('sekrit'));
    assert.equal((await t.get({ id: 'other', host: 'x.fuuz.app' }, ['P'])).reason, 'no API key', 'each tenant has its own key');
    const good = tenantStatus({ home, fetch: async () => new Response(JSON.stringify({ data: { installedPackage: { edges: [{ node: { name: 'P', version: '1.0.0' } }] } } })) });
    assert.deepEqual(Object.keys((await good.get(tb, ['P'])).packages), ['P']);
    keys.set('');
    assert.equal(keys.has(), false);
    assert.equal((await t.get(tb, ['P'], { refresh: true })).reason, 'no API key');
    assert.equal((await t.get(null, ['P'])).reason, 'no tenant');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('hubApi: tenants added, switched and given to simulators; keys stored but never sent back; only this computer\'s page may change things', async () => {
  const home = tmp(), root = tmp();
  try {
    const settings = hubSettings(home);
    const asked = [];
    const tenant = tenantStatus({ home, fetch: async url => { asked.push(url); throw new Error('offline'); } });
    makeSim(path.join(root, 'factory-sim-coil-line'), { id: 'coil-line', title: 'Coil line', ui: 1, ports: [1], fuuz: { package: 'Coil Line', packageVersion: '1.0.4', dashboardRoute: '/coil/d' } });
    makeSim(path.join(root, 'factory-sim-distillery'), { id: 'modbus-distillery', title: 'Distillery', ui: 2, ports: [2], fuuz: { package: 'Distillery', packageVersion: '1.0.0', dashboardRoute: '/dist/d' } });
    const manager = new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] } });
    const api = hubApi({ manager, settings, tenant, engine: () => ({ running: false }), quit: () => {}, version: 't', appName: 'Fuuz Kōjō', mcp: () => ({ command: 'x', args: ['mcp'] }) });
    const call = (method, p, { body, headers = {} } = {}) => new Promise(resolve => {
      const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { method, url: p, headers: { host: 'localhost:4880', ...headers } });
      const res = { status: 0, writeHead(s) { this.status = s; }, end(b) { resolve({ status: this.status, body: JSON.parse(b) }); } };
      api(req, res, p.split('?')[0]);
    });
    const local = { origin: 'http://localhost:4880' };
    const saved = await call('POST', '/api/hub/tenants', { body: { name: 'Build', host: 'build.mfgx.fuuz.app', apiKey: 'sekrit-456', gateway: 'GW1' }, headers: local });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.saved, 'build');
    assert.deepEqual(saved.body.tenants.map(t => [t.id, t.hasApiKey, t.active, t.gateway]), [['build', true, true, 'GW1']]);
    assert.ok(!JSON.stringify(saved.body).includes('sekrit'));
    await call('POST', '/api/hub/tenants', { body: { name: 'MES', host: 'mfgx.fuuz.app', apiKey: 'sekrit-789' }, headers: local });
    const edit = await call('POST', '/api/hub/tenants', { body: { id: 'build', name: 'Build', host: 'build.mfgx.fuuz.app', gateway: 'GW2' }, headers: local });
    assert.equal(edit.body.tenants[0].hasApiKey, true, 'an edit without a key keeps it');
    assert.equal(edit.body.tenants[0].gateway, 'GW2');
    const info = await call('GET', '/api/hub/info');
    assert.equal(info.body.name, 'Fuuz Kōjō');
    assert.ok(!JSON.stringify(info.body).includes('sekrit'));
    assert.equal(info.body.settings.activeTenant, 'build');
    assert.equal(info.body.settings.tenants[1].packageManagementUrl, 'https://mfgx.fuuz.app/system/configuration/installedPackages?component=ManualInstallation');
    for (const [p, h] of [['/api/hub/tenants', { origin: 'https://evil.example' }], ['/api/hub/tenants/mes/activate', { origin: 'https://evil.example' }], ['/api/hub/sims/coil-line/tenant', { origin: 'https://evil.example' }], ['/api/hub/quit', { host: 'evil.example:4880' }]]) {
      assert.equal((await call('POST', p, { body: {}, headers: h })).status, 403, p);
    }
    assert.equal(keyStore(home, 'build').get(), 'sekrit-456');
    assert.equal(keyStore(home, 'mes').get(), 'sekrit-789');
    assert.equal((await call('GET', '/api/hub/tenants', { headers: { host: 'evil.example:4880' } })).status, 403, 'nothing to read either');
    assert.equal((await call('POST', '/api/hub/tenants', { body: { name: 'x'.repeat(2e5) }, headers: local })).status, 413);
    for (const body of ['null', [], 5]) { assert.equal((await call('POST', '/api/hub/settings', { body: body === 'null' ? { toJSON: () => null } : body, headers: local })).status, 400, 'a body that is not an object'); }
    /* a saved key is not sent to another address */
    await call('POST', '/api/hub/tenants', { body: { name: 'Moved', host: 'moved.fuuz.app', apiKey: 'sekrit-000' }, headers: local });
    const same = await call('POST', '/api/hub/tenants', { body: { id: 'moved', name: 'Moved', host: 'moved.fuuz.app', apiUrl: 'https://api.moved.fuuz.app/' }, headers: local });
    assert.deepEqual([same.body.keyRemoved, keyStore(home, 'moved').get()], [false, 'sekrit-000'], 'the same server');
    const other = await call('POST', '/api/hub/tenants', { body: { id: 'moved', name: 'Moved', host: 'moved.fuuz.app', apiUrl: 'https://evil.example' }, headers: local });
    assert.deepEqual([other.status, other.body.keyRemoved, keyStore(home, 'moved').has()], [200, true, false]);
    await call('POST', '/api/hub/tenants', { body: { id: 'moved', name: 'Moved', host: 'moved.fuuz.app', apiKey: 'sekrit-001' }, headers: local });
    assert.equal(keyStore(home, 'moved').get(), 'sekrit-001', 'a key given with the new address is kept');
    await call('POST', '/api/hub/tenants/moved/delete', { body: {}, headers: local });
    /* the distillery's gateway is in the MES tenant */
    assert.equal((await call('POST', '/api/hub/sims/modbus-distillery/tenant', { body: { tenant: 'mes' }, headers: local })).body.tenant, 'mes');
    assert.equal((await call('POST', '/api/hub/sims/modbus-distillery/tenant', { body: { tenant: 'nope' }, headers: local })).status, 404);
    assert.equal((await call('POST', '/api/hub/sims/nope/tenant', { body: { tenant: 'mes' }, headers: local })).status, 404);
    let sims = (await call('GET', '/api/hub/sims')).body;
    const by = id => sims.sims.find(s => s.id === id);
    assert.equal(sims.activeTenant, 'build');
    assert.deepEqual(Object.keys(sims.tenants).sort(), ['build', 'mes'], 'both tenants in play were read');
    assert.match(sims.tenants.build.error, /could not reach/);
    assert.equal(by('coil-line').tenant.id, 'build');
    assert.equal(by('coil-line').tenantAssigned, null);
    assert.equal(by('coil-line').fuuz.dashboardUrl, 'https://build.mfgx.fuuz.app/coil/d');
    assert.equal(by('modbus-distillery').tenant.id, 'mes');
    assert.equal(by('modbus-distillery').fuuz.dashboardUrl, 'https://mfgx.fuuz.app/dist/d', 'links go to the simulator\'s own tenant');
    assert.equal(by('modbus-distillery').fuuzActive.dashboardUrl, 'https://build.mfgx.fuuz.app/dist/d', 'and the Packages page\'s view to the active one');
    assert.equal(by('coil-line').fuuz.installUrl, 'https://raw.githubusercontent.com/Fuuz-Deployment/factory-sim-coil-line/main/Coil%20Line%401.0.4.fuuz');
    assert.equal(by('coil-line').fuuz.status.state, 'unknown');
    assert.ok(asked.some(u => u.startsWith('https://api.mfgx.fuuz.app')) && asked.some(u => u.startsWith('https://api.build.mfgx.fuuz.app')));
    /* switch the active tenant: the coil line follows, the distillery stays */
    assert.equal((await call('POST', '/api/hub/tenants/mes/activate', { headers: local })).body.activeTenant, 'mes');
    sims = (await call('GET', '/api/hub/sims')).body;
    assert.equal(by('coil-line').tenant.id, 'mes');
    assert.equal(by('modbus-distillery').tenant.id, 'mes');
    assert.equal(by('coil-line').fuuz.tenant, 'mes');
    assert.equal((await call('GET', '/api/hub/sims?tenant=build')).body.sims[0].fuuz.tenant, 'build', 'one tenant\'s view, for the tools');
    assert.equal((await call('GET', '/api/hub/sims?tenant=nope')).status, 404);
    const ts = (await call('GET', '/api/hub/tenants')).body;
    assert.deepEqual(ts.tenants.map(t => [t.id, t.active, t.simulators.length]), [['build', false, 0], ['mes', true, 2]]);
    assert.ok(!JSON.stringify(ts).includes('sekrit'));
    await call('POST', '/api/hub/tenants', { body: { id: 'build', host: 'build.mfgx.fuuz.app', removeApiKey: true }, headers: local });
    assert.equal(keyStore(home, 'build').has(), false);
    await call('POST', '/api/hub/tenants/mes/delete', { headers: local });
    assert.equal(keyStore(home, 'mes').has(), false, 'removing a tenant removes its key');
    assert.equal((await call('GET', '/api/hub/info')).body.settings.activeTenant, 'build');
    assert.deepEqual((await call('GET', '/api/hub/mcp')).body, { command: 'x', args: ['mcp'] });
    assert.deepEqual((await call('GET', '/api/hub/log')).body, { lines: [] });
    assert.equal((await call('GET', '/api/hub/sims/coil-line/log')).body.text, '');
    assert.equal((await call('GET', '/api/hub/sims/nope/log')).status, 404);
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('hubApi over Tailscale: simulators open under the same name, start and stop; everything else stays on this computer', async () => {
  const home = tmp(), root = tmp();
  try {
    const settings = hubSettings(home);
    makeSim(path.join(root, 'factory-sim-coil-line'), { id: 'coil-line', title: 'Coil line', ui: 7001, ports: [7001] });
    const manager = new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] } });
    const did = [];
    manager.start = async id => { did.push('start ' + id); return {}; };
    manager.stop = async id => { did.push('stop ' + id); return {}; };
    const api = hubApi({ manager, settings, tenant: null, engine: () => ({ running: false }), quit: () => did.push('quit'), version: 't', appName: 'Fuuz Kōjō' });
    const name = 'my-mac.tail1234.ts.net';
    const call = (method, p, { body, headers = { host: name, origin: 'https://' + name } } = {}) => new Promise(resolve => {
      const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { method, url: p, headers });
      const res = { status: 0, writeHead(s) { this.status = s; }, end(b) { resolve({ status: this.status, body: JSON.parse(b) }); } };
      api(req, res, p.split('?')[0]);
    });
    const here = { host: 'localhost:4880', origin: 'http://localhost:4880' };
    assert.equal((await call('GET', '/api/hub/sims')).status, 403, 'off until a name is set');
    assert.equal((await call('POST', '/api/hub/settings', { body: { tailscaleName: 'evil.example' }, headers: here })).status, 400);
    assert.equal((await call('POST', '/api/hub/settings', { body: { tailscaleName: 'https://' + name + '/' }, headers: here })).body.tailscaleName, name);
    assert.equal((await call('GET', '/api/hub/sims')).body.sims[0].uiUrl, 'https://' + name + ':7001');
    assert.equal((await call('GET', '/api/hub/sims', { headers: here })).body.sims[0].uiUrl, 'http://localhost:7001');
    for (const what of ['start', 'stop']) { assert.equal((await call('POST', '/api/hub/sims/coil-line/' + what)).status, 200); }
    for (const p of ['settings', 'tenants', 'tenants/x/activate', 'cloud/keys', 'release/coil-line/install', 'sims/coil-line/remove', 'sims/coil-line/ports', 'sims/coil-line/tenant', 'scenarios', 'setup', 'quit']) {
      assert.equal((await call('POST', '/api/hub/' + p, { body: { tailscaleName: '' } })).status, 403, p);
    }
    assert.deepEqual(did, ['start coil-line', 'stop coil-line']);
    assert.equal(settings.get().tailscaleName, name);
    await call('POST', '/api/hub/settings', { body: { tailscaleName: '' }, headers: here });
    assert.equal((await call('GET', '/api/hub/sims')).status, 403, 'off again');
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('the Fuuz MCP tools ask the running hub: list_tenants, fuuz_packages (a tenant by name), set_simulator_tenant', async () => {
  const seen = [];
  const fetch = async (url, init = {}) => {
    seen.push([init.method || 'GET', url.replace('http://h/api/hub/', ''), init.body || null]);
    const p = url.replace('http://h/api/hub/', '');
    if (p === 'tenants') { return Response.json({ activeTenant: 'build', tenants: [{ id: 'build', name: 'Build', host: 'build.mfgx.fuuz.app', gateway: null, active: true, hasApiKey: true, status: { connected: true }, simulators: ['coil-line'] }, { id: 'mes', name: 'MES dev', host: 'mfgx.fuuz.app', gateway: 'GW', active: false, hasApiKey: false, status: { connected: false, reason: 'no API key' }, simulators: [] }] }); }
    if (p.startsWith('sims?')) { return Response.json({ activeTenant: 'build', tenants: { mes: { connected: false, reason: 'no API key' } }, sims: [{ id: 'coil-line', title: 'Coil line', state: 'stopped', fuuz: { package: 'Coil Line', packageVersion: '1.0.4', status: { state: 'unknown' }, dashboardUrl: 'https://mfgx.fuuz.app/c', installUrl: 'https://raw/x', installUrlState: 'missing' } }] }); }
    if (p === 'sims/coil-line/tenant') { return Response.json({ simulator: 'coil-line', tenant: 'mes', assigned: 'mes' }); }
    return Response.json({ error: 'no' }, { status: 404 });
  };
  const t = fuuzTools({ hub: 'http://h', fetch });
  const l = await t.list_tenants.run({});
  assert.deepEqual(l.tenants.map(x => [x.id, x.active, x.state]), [['build', true, 'connected'], ['mes', false, 'no API key']]);
  const p = await t.fuuz_packages.run({ tenant: 'mes dev' });
  assert.equal(p.tenant, 'mes');
  assert.equal(p.packages[0].installUrlFound, false);
  assert.ok(seen.some(([, u]) => u === 'sims?tenant=mes'));
  await assert.rejects(t.fuuz_packages.run({ tenant: 'nope' }), /no tenant nope/);
  assert.equal((await t.set_simulator_tenant.run({ simulator: 'coil-line', tenant: 'mfgx.fuuz.app' })).tenant, 'mes');
  assert.deepEqual(JSON.parse(seen.at(-1)[2]), { tenant: 'mes' });
  await assert.rejects(fuuzTools({ hub: 'http://h', fetch: async () => { throw new Error('refused'); } }).list_tenants.run({}), /not running/);
});

test('tenantStatus: a tenant that does not answer never holds up the page; the last answer shows while a new one is read', async () => {
  const home = tmp();
  try {
    keyStore(home, 'a').set('k1');
    const t = { id: 'a', host: 'a.fuuz.app' };
    let answer = null, asked = 0;
    const s = tenantStatus({ home, ttlMs: 0, waitMs: 40, fetch: () => { asked++; return new Promise(r => { answer = v => r(new Response(JSON.stringify({ data: { installedPackage: { edges: v.map(name => ({ node: { name, version: '1.0.0' } })) } } }))); }); } });
    const t0 = Date.now();
    assert.equal((await s.get(t, ['P'])).reason, 'reading…');
    assert.ok(Date.now() - t0 < 1000);
    await s.get(t, ['P']);
    assert.equal(asked, 1, 'one read at a time');
    answer(['P']);
    await new Promise(r => setTimeout(r, 20));
    assert.equal((await s.get(t, ['P'])).connected, true, 'the last answer, while it reads again');
    assert.equal(asked, 2);
    /* the key changes while a read is on its way: that answer is not kept */
    const old = answer;
    s.invalidate('a'); old(['P']);
    await new Promise(r => setTimeout(r, 20));
    assert.equal((await s.get(t, ['P'])).reason, 'reading…');
    answer([]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('urlChecker: a background HEAD, remembered; missing on 404, unknown when unreachable', async () => {
  const calls = [];
  const c = urlChecker({ fetch: async (u, init) => { calls.push(init.method); if (u.endsWith('gone')) { return new Response(null, { status: 404 }); } if (u.endsWith('down')) { throw new Error('x'); } return new Response(null, { status: 200 }); } });
  assert.equal(c.status(null), null);
  assert.equal(c.status('https://x/ok'), 'checking');
  assert.equal(c.status('https://x/gone'), 'checking');
  assert.equal(c.status('https://x/down'), 'checking');
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual([c.status('https://x/ok'), c.status('https://x/gone'), c.status('https://x/down')], ['ok', 'missing', 'unknown']);
  assert.deepEqual(calls, ['HEAD', 'HEAD', 'HEAD'], 'asked once each');
});

test('urlChecker: an unreachable address is asked again after retryMs, not ttlMs', async () => {
  let up = false, calls = 0;
  const c = urlChecker({ retryMs: 30, fetch: async () => { calls++; if (!up) { throw new Error('busy'); } return new Response(null, { status: 200 }); } });
  const wait = ms => new Promise(r => setTimeout(r, ms));
  c.status('https://x/a'); await wait(5);
  assert.equal(c.status('https://x/a'), 'unknown');
  up = true; await wait(40);
  c.status('https://x/a'); await wait(5);
  assert.equal(c.status('https://x/a'), 'ok');
  await wait(40); c.status('https://x/a');
  assert.equal(calls, 2, 'a good answer is kept for ttlMs');
});

test('setup: the gateway checks say what is missing; a simulator\'s Fuuz status says when the gateway polls it', async () => {
  const replies = { version: { ok: true, out: '27.3.1' }, network: { ok: false, out: '' }, ps: { ok: true, out: 'abc123def4567890' }, inspect: { ok: true, out: JSON.stringify({ Status: 'running', Running: true, StartedAt: '2026-12-20T10:00:00Z', Health: { Status: 'healthy' } }) } };
  const exec = async (cmd, args) => replies[args[0] === 'network' ? 'network' : args[0]];
  const up = async () => new Response('ok');
  const g = await gatewayCheck({ exec, fetch: up });
  assert.deepEqual(g.docker, { installed: true, running: true, version: '27.3.1' });
  assert.equal(g.network, false);
  assert.deepEqual(g.container, { id: 'abc123def456', status: 'running', running: true, startedAt: '2026-12-20T10:00:00Z', health: 'healthy' });
  assert.equal(g.ui.up, true);
  const none = await gatewayCheck({ exec: async () => ({ ok: false, code: 'ENOENT' }), fetch: async () => { throw Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } }); } });
  assert.deepEqual(none.docker, { installed: false, running: false });
  assert.equal(none.container, null);
  assert.deepEqual(none.ui, { up: false, error: 'ECONNREFUSED' });
  const stopped = await gatewayCheck({ exec: async () => ({ ok: false, code: 1, err: 'Cannot connect to the Docker daemon\nmore' }), fetch: up });
  assert.deepEqual(stopped.docker, { installed: true, running: false, error: 'Cannot connect to the Docker daemon' });
  const urls = [];
  const inDocker = await gatewayCheck({ inDocker: true, exec: async () => assert.fail('no docker command in the container'), fetch: async u => { urls.push(u); return new Response('ok'); } });
  assert.deepEqual([inDocker.container.running, inDocker.ui.up, urls], [true, true, ['http://sims-gateway:5990']]);
  let n = 0;
  const c = cachedCheck(async () => ++n);
  assert.deepEqual([await c(), await c(), await c({ refresh: true })], [1, 1, 2]);
  assert.match(COMMANDS.up, /docker compose -p fuuz-sims-gateway .*up -d/);
  assert.equal(GATEWAY.rawUrl, 'https://raw.githubusercontent.com/Fuuz-Deployment/fuuz-plant-sim/main/sims/gateway/install/docker-compose.yml');
  const sim = { ui: 7011 };
  assert.deepEqual(await simFuuzStatus(sim, { fetch: async u => { assert.equal(u, 'http://127.0.0.1:7011/api/fuuz/status'); return Response.json({ gateway: { checked: true, up: true }, clients: 1 }); } }), { answered: true, gateway: { checked: true, up: true }, clients: 1, publisher: false, streaming: true });
  assert.equal((await simFuuzStatus(sim, { fetch: async () => Response.json({ gateway: { up: true }, clients: 0, publisher: true }) })).publisher, true);
  assert.equal((await simFuuzStatus(sim, { fetch: async () => Response.json({ gateway: { up: true }, clients: 0 }) })).streaming, false);
  assert.deepEqual(await simFuuzStatus(sim, { fetch: async () => Response.json({ error: 'not installed with a Fuuz gateway' }, { status: 404 }) }), { answered: false, status: 404, error: 'not installed with a Fuuz gateway' });
});

test('dockerEnv: on a Mac, the docker command is also looked for where Docker puts it; elsewhere PATH is unchanged', () => {
  const env = { PATH: '/usr/bin:/bin:/usr/local/bin', A: '1' };
  const mac = dockerEnv(env, 'darwin', '/Users/a');
  assert.deepEqual(mac.PATH.split(':').slice(0, 4), ['/usr/bin', '/bin', '/usr/local/bin', '/Users/a/.docker/bin'], 'its own PATH first, nothing twice');
  assert.equal(mac.A, '1');
  assert.equal(dockerEnv(env, 'linux', '/home/a'), env);
  assert.equal(dockerEnv(env, 'win32', 'C:/a'), env);
});

test('the wizard\'s gateway file: a release names its own console image and links its own asset; a dev build keeps the checkout\'s', () => {
  const file = fs.readFileSync(new URL('../../sims/gateway/install/docker-compose.yml', import.meta.url), 'utf8');
  const image = s => s.match(/image: \$\{CONSOLE_IMAGE:-(.+)\}/)[1];
  const r = releasedGateway(file, '1.0.0-rc.4');
  assert.equal(image(r.compose), 'ghcr.io/fuuz-deployment/plant-sim-gateway-console:1.0.0-rc.4');
  assert.equal(r.compose.replace(image(r.compose), image(file)), file, 'nothing else changes');
  assert.equal(r.rawUrl, 'https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/download/v1.0.0-rc.4/gateway.compose.yml');
  assert.deepEqual(releasedGateway(file, '0.0.0-dev'), { compose: file, rawUrl: GATEWAY.rawUrl, rawFile: 'docker-compose.yml' });
  assert.throws(() => releasedGateway('name: x\n', '1.0.0'), /no plant-sim-gateway-console image/);
});

test('setup wizard API: progress kept, the compose file served, a simulator\'s status proxied', async () => {
  const home = tmp(), root = tmp();
  try {
    const settings = hubSettings(home);
    makeSim(path.join(root, 'factory-sim-opc-ua-food-plant'), { id: 'opcua-food-plant', title: 'Food plant', ui: 7011, ports: [7011], fuuz: { package: 'Food', packageVersion: '1.0.0' } });
    const manager = new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] } });
    const setup = { check: async () => ({ docker: { installed: true, running: true } }), simStatus: async s => ({ answered: true, clients: 2, streaming: true, ui: s.ui }), compose: 'name: fuuz-sims-gateway\n', info: { commands: { up: 'x' } } };
    const api = hubApi({ manager, settings, tenant: null, setup, engine: () => ({ running: false }), quit: () => {}, version: 't', appName: 'Fuuz Kōjō' });
    const call = (method, p, { body, headers = {} } = {}) => new Promise(resolve => {
      const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { method, url: p, headers: { host: 'localhost:4880', ...headers } });
      const res = { status: 0, headers: {}, writeHead(s, h) { this.status = s; this.headers = h; }, end(b) { resolve({ status: this.status, headers: this.headers, text: b, body: (() => { try { return JSON.parse(b); } catch { return null; } })() }); } };
      api(req, res, p.split('?')[0]);
    });
    const local = { origin: 'http://localhost:4880' };
    const s0 = (await call('GET', '/api/hub/setup')).body;
    assert.deepEqual(s0.state, { step: 0, sim: null, done: {} });
    assert.equal(s0.gateway.docker.running, true);
    assert.deepEqual(s0.commands, { up: 'x' });
    await call('POST', '/api/hub/setup', { body: { step: 3, sim: 'opcua-food-plant', done: { pair: true } }, headers: local });
    const s1 = hubSettings(home).setup();
    assert.equal(s1.step, 3);
    assert.equal(s1.sim, 'opcua-food-plant');
    assert.ok(Date.parse(s1.done.pair), 'when it was done');
    assert.equal((await call('GET', '/api/hub/info')).body.setup.step, 3, 'the home page knows where it stopped');
    assert.equal((await call('POST', '/api/hub/setup', { body: { done: { 'x y': true } }, headers: local })).status, 400);
    assert.equal((await call('POST', '/api/hub/setup', { body: { step: 1 }, headers: { origin: 'https://evil.example' } })).status, 403);
    assert.deepEqual((await call('POST', '/api/hub/setup', { body: { done: { pair: false } }, headers: local })).body.state.done, {});
    assert.equal((await call('POST', '/api/hub/setup', { body: { reset: true }, headers: local })).body.state.step, 0);
    const y = await call('GET', '/api/hub/gateway/docker-compose.yml');
    assert.equal(y.status, 200);
    assert.equal(y.text, 'name: fuuz-sims-gateway\n');
    assert.match(y.headers['content-disposition'], /attachment; filename="docker-compose.yml"/);
    assert.deepEqual((await call('GET', '/api/hub/sims/opcua-food-plant/fuuz-status')).body, { answered: true, clients: 2, streaming: true, ui: 7011 });
    assert.equal((await call('GET', '/api/hub/sims/nope/fuuz-status')).status, 404);
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('the suite checkout: sims/apps/<id> wins over the installed release; the first start runs npm ci and the UI build, then the start script', async () => {
  const home = tmp(), root = tmp(), repo = tmp();
  try {
    const sims = path.join(repo, 'sims');
    fs.mkdirSync(path.join(sims, 'core'), { recursive: true });
    fs.writeFileSync(path.join(sims, 'package.json'), JSON.stringify({ name: 'plant-sims', workspaces: ['core', 'apps/opcua-mes'] }));
    fs.writeFileSync(path.join(sims, 'package-lock.json'), '{}');
    const main = "import http from 'node:http'; const t: number = Number(process.env.UI_PORT); http.createServer((q, s) => s.end('ok')).listen(t, '127.0.0.1');";
    makeSim(path.join(sims, 'apps', 'opcua-mes'), { id: 'opcua-mes', title: 'MES', ui: 9, ports: [9] }, { pkg: { scripts: { start: 'node src/main.ts' } }, modules: false });
    fs.mkdirSync(path.join(sims, 'apps', 'opcua-mes', 'src'), { recursive: true });
    fs.writeFileSync(path.join(sims, 'apps', 'opcua-mes', 'src', 'main.ts'), main);
    makeSim(path.join(sims, 'apps', '_template'), { id: 'template', title: 'T', ui: 1, ports: [1] }, { modules: false });
    makeSim(path.join(root, 'factory-sim-opc-ua-mes'), { id: 'opcua-mes', title: 'MES', ui: 9, ports: [9] });
    makeSim(path.join(root, 'factory-sim-coil-line'), { id: 'coil-line', title: 'Coil', ui: 1, ports: [1] });
    assert.equal(suiteRoot(repo), sims, 'the checkout or its sims folder');
    assert.equal(suiteRoot(sims), sims);
    assert.equal(suiteRoot(root), null);
    assert.deepEqual(suiteState(sims).needs, ['npm ci', 'npm run build:ui']);
    const found = findSims([root], [repo]);
    assert.deepEqual(found.map(s => [s.id, s.from || 'release']), [['coil-line', 'release'], ['opcua-mes', 'suite']], '_template skipped; the checkout wins');
    const mes = found.find(s => s.id === 'opcua-mes');
    assert.equal(mes.release, path.join(root, 'factory-sim-opc-ua-mes'));
    assert.equal(mes.error, undefined, 'no node_modules in the app itself is fine in a suite');
    assert.deepEqual(mes.cmd, ['src/main.ts']);
    assert.deepEqual(findSims([root]).find(s => s.id === 'opcua-mes').from, undefined, 'without the checkout: the release');
    /* a fake npm: ci writes node_modules/.package-lock.json, build:ui writes ui/dist/index.html */
    const npmJs = path.join(home, 'npm.mjs');
    fs.writeFileSync(npmJs, "import fs from 'node:fs'; const a = process.argv.slice(2); console.log('npm', a.join(' ')); if (a[0] === 'ci') { fs.mkdirSync('node_modules', { recursive: true }); fs.writeFileSync('node_modules/.package-lock.json', '{}'); } else { fs.mkdirSync('ui/dist', { recursive: true }); fs.writeFileSync('ui/dist/index.html', 'x'); }");
    const port = await new Promise(res => { const srv = net.createServer().listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => res(p)); }); });
    const mesJson = path.join(sims, 'apps', 'opcua-mes', 'install', 'sim.json');
    fs.writeFileSync(mesJson, JSON.stringify({ id: 'opcua-mes', title: 'MES', ui: port, ports: [port] }));
    const m = new SimManager({ home, roots: [root], suites: () => [repo], runtime: { command: process.execPath, args: [] }, npm: { command: process.execPath, args: [npmJs] } });
    const r = await m.start('opcua-mes');
    assert.deepEqual(r, { started: false, preparing: true, needs: ['npm ci', 'npm run build:ui'] });
    let s = (await m.list()).find(x => x.id === 'opcua-mes');
    assert.equal(s.state, 'preparing');
    assert.equal(s.from, 'suite');
    for (let i = 0; i < 100 && s.state !== 'running'; i++) { await new Promise(res => setTimeout(res, 100)); s = (await m.list()).find(x => x.id === 'opcua-mes'); }
    assert.equal(s.state, 'running', m.tail('opcua-mes'));
    assert.deepEqual(suiteState(sims).needs, []);
    assert.match(m.tail('opcua-mes'), /npm ci --no-audit --no-fund[\s\S]*npm run build:ui[\s\S]*starts opcua-mes/);
    await m.stop('opcua-mes');
    /* npm missing: the start fails with what to do */
    fs.rmSync(path.join(sims, 'ui', 'dist'), { recursive: true });
    const m2 = new SimManager({ home, roots: [], suites: () => [repo], runtime: { command: process.execPath, args: [] }, npm: { command: path.join(home, 'no-such-npm') } });
    await m2.start('opcua-mes');
    for (let i = 0; i < 50 && (await m2.list())[0].state === 'preparing'; i++) { await new Promise(res => setTimeout(res, 50)); }
    assert.equal((await m2.list())[0].state, 'failed');
    assert.match(m2.tail('opcua-mes'), /needs Node.js and npm/);
  } finally { for (const d of [home, root, repo]) { fs.rmSync(d, { recursive: true, force: true }); } }
});

/* ── starting and stopping when things go wrong ── */
const POSIX = process.platform !== 'win32';
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) { return v; } await wait(50); } };
const gone = pid => { try { process.kill(pid, 0); return false; } catch { return true; } };
const SERVE = "import http from 'node:http'; http.createServer((q, r) => r.end('ok')).listen(Number(process.env.UI_PORT), '127.0.0.1');\n";
async function oneSim(t, main, { ports = [], ...opts } = {}) {
  const root = tmp(), home = tmp(), ui = await freePort();
  makeSim(path.join(root, 'demo'), { id: 'demo', title: 'Demo', ui, ports: [ui, ...ports] }, { main });
  const m = new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] }, ...opts });
  t.after(async () => { await m.stopAll().catch(() => {}); for (const d of [root, home]) { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } });
  return { m, home, ui, state: async () => (await m.list())[0] };
}

test('SimManager: a simulator that a signal ended (out of memory, a crash) stopped with an error; one stopped here did not', { skip: !POSIX && 'Windows has no signals: it ends with an exit code' }, async t => {
  const { m, state } = await oneSim(t, 'process.abort();');
  await m.start('demo');
  assert.ok(await until(() => m.procs.get('demo').exit));
  assert.deepEqual([(await state()).state, (await state()).lastExit.signal], ['failed', 'SIGABRT']);
  /* one taken back from an earlier Kōjō: how it ended is not known */
  m.procs.set('demo', { exit: { code: null, signal: 'ended' }, leftover: true });
  assert.equal((await state()).state, 'stopped');
});

test('SimManager: what a simulator started ends with it, so its ports are free for the next start', async t => {
  const port = await freePort();
  const { m, home, state } = await oneSim(t, `import { spawn } from 'node:child_process'; import fs from 'node:fs'; import net from 'node:net';
const c = spawn(process.execPath, ['-e', 'require("net").createServer().listen(${port}, "127.0.0.1"); setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
fs.writeFileSync(process.env.STATE_FILE, String(c.pid));
setInterval(() => net.connect(${port}, '127.0.0.1').on('connect', () => process.exit(3)).on('error', () => {}), 50);`, { ports: [port] });
  await m.start('demo');
  assert.ok(await until(() => m.procs.get('demo').exit));
  const child = Number(fs.readFileSync(path.join(home, 'sim-data', 'demo', 'config.json'), 'utf8'));
  t.after(() => { try { process.kill(child, 'SIGKILL'); } catch { /* gone, as it should */ } });
  assert.equal((await state()).state, 'failed');
  await m.stop('demo');
  assert.ok(gone(child), 'stop waits for it');
  assert.equal((await m.start('demo')).started, true);
});

test('SimManager: stop answers when the process is gone, also one that ignores SIGTERM: it can start again at once', { skip: !POSIX && 'Windows ends it at once' }, async t => {
  const { m, state } = await oneSim(t, SERVE + "process.on('SIGTERM', () => {});", { stopMs: 300 });
  const { pid } = await m.start('demo');
  assert.ok(await until(async () => (await state()).state === 'running'));
  assert.deepEqual(await m.stop('demo'), { stopped: true });
  assert.ok(gone(pid));
  assert.equal((await m.start('demo')).started, true);
});

test('SimManager: a simulator that does not stop is an error, and quitting still stops the others', async t => {
  const { m, state } = await oneSim(t, SERVE, { stopMs: 300 });
  const { pid } = await m.start('demo');
  assert.ok(await until(async () => (await state()).state === 'running'));
  const dead = spawn(process.execPath, ['-e', '0']); await new Promise(r => dead.on('exit', r));
  m.procs.set('stuck', { child: { pid: dead.pid, exitCode: null, signalCode: null }, exit: null });
  await assert.rejects(m.stop('stuck'), e => e.status === 500 && /stuck did not stop/.test(e.message));
  const logs = []; m.log = l => logs.push(l);
  await m.stopAll();
  assert.ok(gone(pid));
  assert.ok(logs.some(l => /stuck did not stop/.test(l)));
  m.procs.delete('stuck');
});

test('SimManager: a program that cannot be started is an error, with the reason in the simulator\'s log', async t => {
  const { m, state } = await oneSim(t, SERVE, { runtime: { command: path.join(os.tmpdir(), 'no-such-fuuz-sim'), args: [] }, remember: true });
  await assert.rejects(m.start('demo'), e => e.status === 500 && /Demo could not be started: .*ENOENT/.test(e.message));
  const s = await state();
  assert.equal(s.state, 'failed');
  assert.match(s.lastExit.error, /ENOENT/);
  assert.match(m.tail('demo'), /ENOENT/);
  assert.deepEqual(m.remembered(), []);
});

test('tenantStatus: with no package to ask about, the key is still tried', async t => {
  const home = tmp(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  keyStore(home, 'a').set('wrong');
  const tenantA = { id: 'a', host: 'a.fuuz.app' };
  const refused = await tenantStatus({ home, fetch: async () => new Response('', { status: 401 }) }).get(tenantA, []);
  assert.deepEqual([refused.connected, refused.error], [false, 'the tenant refused the API key (HTTP 401)']);
  let names;
  const ok = await tenantStatus({ home, fetch: async (u, init) => { names = JSON.parse(init.body).variables.names; return new Response('{"data":{"installedPackage":{"edges":[]}}}'); } }).get(tenantA, []);
  assert.deepEqual([ok.connected, ok.packages], [true, {}]);
  assert.equal(names.length, 1, 'the same request as always, for a name no package has');
});

test('hubApi: a tenant with a wrong key or address is not saved at all; a key never follows an address that could not be read', async t => {
  const home = tmp(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const settings = hubSettings(home);
  const api = hubApi({ manager: new SimManager({ home, roots: [], runtime: {} }), settings, tenant: tenantStatus({ home }), engine: () => ({}), quit: () => {}, version: 't', appName: 'Fuuz Kōjō' });
  const save = body => new Promise(resolve => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), { method: 'POST', url: '/api/hub/tenants', headers: { host: 'localhost:4880' } });
    api(req, { writeHead(s) { this.status = s; }, end(b) { resolve({ status: this.status, body: JSON.parse(b) }); } }, '/api/hub/tenants');
  });
  for (const wrong of [{ apiKey: 'two words' }, { host: 'acme.fuuz.app:99999' }, { apiUrl: 'https://api.acme.fuuz.app:99999' }]) {
    assert.equal((await save({ name: 'Acme', host: 'acme.fuuz.app', apiKey: 'k1', ...wrong })).status, 400, JSON.stringify(wrong));
    assert.deepEqual(settings.tenants(), [], JSON.stringify(wrong));
  }
  assert.equal((await save({ name: 'Acme', host: 'acme.fuuz.app', apiKey: 'k1' })).body.saved, 'acme');
  for (const wrong of [{ host: 'other.example:99999' }, { host: 'other.example', apiKey: 'two words' }]) {
    assert.equal((await save({ id: 'acme', name: 'Acme', ...wrong })).status, 400);
    assert.deepEqual([settings.tenant('acme').host, keyStore(home, 'acme').get()], ['acme.fuuz.app', 'k1'], 'nothing changed');
  }
  /* saved by an earlier version */
  fs.writeFileSync(path.join(home, 'hub.json'), JSON.stringify({ tenants: [{ id: 'acme', name: 'Acme', host: 'other.example:99999' }] }));
  const r = await save({ id: 'acme', name: 'Acme', host: 'other.example' });
  assert.deepEqual([r.status, r.body.keyRemoved, keyStore(home, 'acme').has()], [200, true, false]);
  /* a key file left when hub.json was lost: a new tenant that gets the same id does not get the key */
  keyStore(home, 'acme').set('k1');
  fs.rmSync(path.join(home, 'hub.json'));
  await save({ name: 'Acme', host: 'third.example' });
  assert.equal(keyStore(home, 'acme').has(), false);
});

test('the simulators page says when installed simulators have an update, a rebuilt one with the same version too', () => {
  const html = fs.readFileSync(new URL('../src/hub.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const code = /const updatable = [^\n]+\nfunction updateBanner\(\) \{\n[\s\S]*?\n\}\n/.exec(html)?.[0];
  assert.ok(code, 'updateBanner in hub.html');
  const banner = list => new Function('rel', 'icon', 'esc', 'APP_SHORT', code + 'return updateBanner();')(() => ({ sims: list }), () => '', String, 'Kōjō');
  const e = (update, more = {}) => ({ id: 'x', update, installed: { managed: true }, job: null, ...more });
  assert.equal(banner([e(null), e('version', { job: { active: true } }), e('version', { installed: { managed: false } })]), '');
  const two = banner([e('version'), e('build'), e(null)]);
  assert.match(two, /2 installed simulators have an update/);
  assert.match(two, /1 of them is a newer build with the same version number/);
  assert.match(two, /data-updateall>Update all \(2\)/);
  assert.match(html, /r\.tab === 'running'\) \{\n\s+body = updateBanner\(\)/);
  assert.match(html, /body = updateBanner\(\) \+ banner/);
});
