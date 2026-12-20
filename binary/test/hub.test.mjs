/* the dashboard's simulator list: finding installed simulators, their start command and environment, and start / stop */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { findSims, startCommand, simEnv, portClashes, listenHosts, SimManager, hubSettings, hubApi } from '../src/hub.mjs';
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

test('startCommand: `node <file> args` from scripts.start, else main', () => {
  assert.deepEqual(startCommand({ scripts: { start: 'node src/main.mjs --x 1' } }), ['src/main.mjs', '--x', '1']);
  assert.deepEqual(startCommand({ scripts: { start: 'node "src/main.mjs"' } }), ['src/main.mjs']);
  assert.deepEqual(startCommand({ scripts: { start: 'vite' }, main: 'index.js' }), ['index.js']);
  assert.throws(() => startCommand({ scripts: { start: 'vite' } }));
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

test('SimManager: start runs `node <start script>` with UI_PORT and STATE_FILE, lists it running, stop ends it', async () => {
  const root = tmp(), home = tmp();
  try {
    const ui = await freePort();
    const main = `import http from 'node:http'; import fs from 'node:fs';
fs.writeFileSync(process.env.STATE_FILE, JSON.stringify({ preset: process.env.PRESET, route: process.env.FUUZ_DASHBOARD_ROUTE }));
http.createServer((q, r) => r.end('ok')).listen(Number(process.env.UI_PORT), '127.0.0.1');`;
    makeSim(path.join(root, 'demo'), { id: 'demo', title: 'Demo (HTTP)', ui, ports: [ui], env: { PRESET: 'p1' }, fuuz: { dashboardRoute: '/demo/dash' } }, { main });
    const m = new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] } });
    let [s] = await m.list();
    assert.equal(s.state, 'stopped'); assert.equal(s.canStart, true); assert.equal(s.dashboardRoute, '/demo/dash');
    await m.start('demo');
    for (let i = 0; i < 50 && s.state !== 'running'; i++) { await new Promise(r => setTimeout(r, 100)); [s] = await m.list(); }
    assert.equal(s.state, 'running');
    assert.equal(s.managed, true);
    assert.equal(s.uiUrl, 'http://localhost:' + ui);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'sim-data', 'demo', 'config.json'), 'utf8')), { preset: 'p1', route: '/demo/dash' });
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

test('hubSettings: the tenant host, API URL and package URL base, checked', () => {
  const home = tmp();
  try {
    const s = hubSettings(home);
    assert.deepEqual(s.get(), {});
    assert.equal(s.set({ tenantHost: ' https://Build.MFGX.fuuz.app/system ' }).tenantHost, 'build.mfgx.fuuz.app');
    assert.equal(hubSettings(home).get().tenantHost, 'build.mfgx.fuuz.app');
    assert.throws(() => s.set({ tenantHost: 'a b' }), /tenant host/);
    assert.throws(() => s.set({ apiUrl: 'http://api.x' }), /https/);
    assert.throws(() => s.set({ packageBase: 'javascript:alert(1)' }), /https/);
    assert.equal(s.set({ apiUrl: 'https://api.x.fuuz.app/' }).apiUrl, 'https://api.x.fuuz.app');
    assert.equal(s.set({ apiUrl: '' }).apiUrl, null);
    assert.equal(s.set({ fuuzUrl: 'https://old' }).fuuzUrl, undefined, 'the old setting goes');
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
  assert.equal(apiUrl({ tenantHost: 'build.mfgx.fuuz.app' }), 'https://api.build.mfgx.fuuz.app');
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

test('the API key: a user-only file, never returned; tenant errors never contain it', { skip: process.platform === 'win32' && 'POSIX file modes' }, async () => {
  const home = tmp();
  try {
    const keys = keyStore(home);
    assert.equal(keys.has(), false);
    keys.set('Bearer sekrit-123');
    assert.equal(keys.get(), 'sekrit-123');
    assert.equal(fs.statSync(path.join(home, 'fuuz-api-key')).mode & 0o777, 0o600);
    const settings = hubSettings(home);
    settings.set({ tenantHost: 'build.mfgx.fuuz.app' });
    let seen = null;
    const t = tenantStatus({ home, settings, fetch: async (url, init) => { seen = { url, auth: init.headers.authorization }; return new Response('{"errors":[{"message":"nope"}]}', { status: 401 }); } });
    const r = await t.get(['P']);
    assert.deepEqual(seen, { url: 'https://api.build.mfgx.fuuz.app/application', auth: 'Bearer sekrit-123' });
    assert.equal(r.connected, false);
    assert.ok(!JSON.stringify(r).includes('sekrit'));
    const good = tenantStatus({ home, settings, fetch: async () => new Response(JSON.stringify({ data: { installedPackage: { edges: [{ node: { name: 'P', version: '1.0.0' } }] } } })) });
    assert.deepEqual(Object.keys((await good.get(['P'])).packages), ['P']);
    keys.set('');
    assert.equal(keys.has(), false);
    assert.equal((await t.get(['P'])).reason, 'no API key');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('hubApi: the key is stored but never sent back, and only this computer\'s page may change things', async () => {
  const home = tmp(), root = tmp();
  try {
    const settings = hubSettings(home);
    const tenant = tenantStatus({ home, settings, fetch: async () => { throw new Error('offline'); } });
    makeSim(path.join(root, 'factory-sim-coil-line'), { id: 'coil-line', title: 'Coil line', ui: 1, ports: [1], fuuz: { package: 'Coil Line', packageVersion: '1.0.4', dashboardRoute: '/coil/d' } });
    const manager = new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] } });
    const api = hubApi({ manager, settings, tenant, engine: () => ({ running: false }), quit: () => {}, version: 't', appName: 'Fuuz Kojo', mcp: () => ({ command: 'x', args: ['mcp'] }) });
    const call = (method, p, { body, headers = {} } = {}) => new Promise(resolve => {
      const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { method, url: p, headers: { host: 'localhost:4880', ...headers } });
      const res = { status: 0, writeHead(s) { this.status = s; }, end(b) { resolve({ status: this.status, body: JSON.parse(b) }); } };
      api(req, res, p.split('?')[0]);
    });
    const saved = await call('POST', '/api/hub/settings', { body: { tenantHost: 'build.mfgx.fuuz.app', apiKey: 'sekrit-456' }, headers: { origin: 'http://localhost:4880' } });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.hasApiKey, true);
    assert.ok(!JSON.stringify(saved.body).includes('sekrit'));
    const info = await call('GET', '/api/hub/info');
    assert.equal(info.body.name, 'Fuuz Kojo');
    assert.ok(!JSON.stringify(info.body).includes('sekrit'));
    assert.equal(info.body.settings.packageManagementUrl, 'https://build.mfgx.fuuz.app/system/configuration/installedPackages?component=ManualInstallation');
    assert.equal((await call('POST', '/api/hub/settings', { body: { apiKey: '' }, headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await call('POST', '/api/hub/quit', { headers: { host: 'evil.example:4880' } })).status, 403);
    assert.equal(keyStore(home).get(), 'sekrit-456');
    assert.deepEqual((await call('GET', '/api/hub/mcp')).body, { command: 'x', args: ['mcp'] });
    assert.deepEqual((await call('GET', '/api/hub/log')).body, { lines: [] });
    assert.equal((await call('GET', '/api/hub/sims/coil-line/log')).body.text, '');
    assert.equal((await call('GET', '/api/hub/sims/nope/log')).status, 404);
    const sims = await call('GET', '/api/hub/sims');
    assert.equal(sims.body.tenant.connected, false);
    assert.match(sims.body.tenant.error, /could not reach/);
    const f = sims.body.sims[0].fuuz;
    assert.equal(f.dashboardUrl, 'https://build.mfgx.fuuz.app/coil/d');
    assert.equal(f.installUrl, 'https://raw.githubusercontent.com/Fuuz-Deployment/factory-sim-coil-line/main/Coil%20Line%401.0.4.fuuz');
    assert.equal(f.status.state, 'unknown');
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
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
