/* the dashboard's simulator list: finding installed simulators, their start command and environment, and start / stop */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { findSims, startCommand, simEnv, portClashes, listenHosts, SimManager, hubSettings } from '../src/hub.mjs';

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

test('hubSettings: the Fuuz app URL, checked and trimmed', () => {
  const home = tmp();
  try {
    const s = hubSettings(home);
    assert.deepEqual(s.get(), {});
    assert.equal(s.set({ fuuzUrl: ' https://acme.fuuz.app/ ' }).fuuzUrl, 'https://acme.fuuz.app');
    assert.equal(hubSettings(home).get().fuuzUrl, 'https://acme.fuuz.app');
    assert.throws(() => s.set({ fuuzUrl: 'javascript:alert(1)' }), /https/);
    assert.equal(s.set({ fuuzUrl: '' }).fuuzUrl, null);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
