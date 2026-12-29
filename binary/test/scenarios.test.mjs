/* the Scenarios page: scenario JSON checked, what each needs, runs against a simulator's control API with restore, the hub API and MCP tools; and ports below 1024 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { BUILTIN, validateScenario, scenarioNeeds, readiness, instancePort, durationOf, scenarioStore, ScenarioRunner, scenarioApi } from '../src/scenarios.mjs';
import { scenarioTools } from '../src/scenario-tools.mjs';
import { SimManager, hubSettings, hubApi, applyPortMap, privilegedFix, bindCheck } from '../src/hub.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fuuz-sim-scn-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
function makeSim(dir, simJson, { main = null } = {}) {
  fs.mkdirSync(path.join(dir, 'install'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'install', 'sim.json'), JSON.stringify(simJson));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'node src/main.mjs' } }));
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  if (main) { fs.mkdirSync(path.join(dir, 'src'), { recursive: true }); fs.writeFileSync(path.join(dir, 'src', 'main.mjs'), main); }
}

/* a simulator's control API (sims/core/API.md), the part scenarios use, recording every call */
async function fakeSim() {
  const st = { calls: [], faults: new Map(), tags: { SpeedSP: 120, Mode: 'auto' }, device: { run: 'run', state: 'Running', stateHeld: false }, alarms: new Set(), scenarios: new Set(), n: 0 };
  const srv = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) { b += c; }
    const body = b ? JSON.parse(b) : {};
    const u = new URL(req.url, 'http://x'), p = u.pathname, m = req.method;
    st.calls.push(m + ' ' + p + (b ? ' ' + b : ''));
    const send = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    let x;
    if (m === 'POST' && p === '/api/faults') { const f = { id: 'f' + (++st.n), target: body.target, type: body.type, params: body.params || {} }; st.faults.set(f.id, f); return send(201, f); }
    if (m === 'DELETE' && (x = /^\/api\/faults\/(.+)$/.exec(p))) { return st.faults.delete(x[1]) ? send(200, { id: x[1] }) : send(404, { error: 'no fault ' + x[1] }); }
    if (m === 'GET' && (x = /^\/api\/tags\/(.+)$/.exec(p))) { return x[1] in st.tags ? send(200, { id: x[1], value: st.tags[x[1]] }) : send(404, { error: 'no tag ' + x[1] }); }
    if (m === 'POST' && (x = /^\/api\/tags\/(.+)\/write$/.exec(p))) { if (!(x[1] in st.tags)) { return send(404, { error: 'no tag ' + x[1] }); } st.tags[x[1]] = body.value; return send(200, { id: x[1], value: body.value }); }
    if (m === 'GET' && p === '/api/device') { return send(200, st.device); }
    if (m === 'PUT' && p === '/api/device') { Object.assign(st.device, body); return send(200, st.device); }
    if (m === 'POST' && p === '/api/device/state') { if (body.release) { st.device.stateHeld = false; st.device.state = 'Running'; } else { st.device.state = body.state; st.device.stateHeld = body.hold !== false; } return send(200, st.device); }
    if (m === 'POST' && (x = /^\/api\/alarms\/(.+)\/(raise|clear)$/.exec(p))) { if (x[2] === 'raise') { st.alarms.add(x[1]); } else { st.alarms.delete(x[1]); } return send(200, [...st.alarms]); }
    if (m === 'POST' && (x = /^\/api\/scenarios\/(.+)\/(run|stop)$/.exec(p))) { if (x[2] === 'run') { st.scenarios.add(x[1]); } else { st.scenarios.delete(x[1]); } return send(200, {}); }
    return send(404, { error: 'no route ' + m + ' ' + p });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { st, port: srv.address().port, close: () => new Promise(r => { srv.closeAllConnections?.(); srv.close(r); }) };
}
/* the plant engine's control API: scenarios, inject, clear */
async function fakeEngine() {
  const st = { calls: [], active: new Set() };
  const srv = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) { b += c; }
    st.calls.push(req.method + ' ' + req.url + (b ? ' ' + b : ''));
    const body = b ? JSON.parse(b) : {};
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/scenarios') { return res.end(JSON.stringify([{ machine: 'FIL-01', failureMode: 'bearing', active: true }, { machine: 'CAP-01', failureMode: 'jam', active: st.active.has('CAP-01/jam') }])); }
    if (req.url === '/scenarios/inject') { st.active.add(body.machine + '/' + body.failureMode); return res.end(JSON.stringify({ truthId: 't1' })); }
    if (req.url === '/scenarios/clear') { st.active.delete(body.machine + '/' + body.failureMode); return res.end(JSON.stringify({ cleared: 1 })); }
    return res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { st, base: 'http://127.0.0.1:' + srv.address().port, close: () => new Promise(r => { srv.closeAllConnections?.(); srv.close(r); }) };
}
/* SimManager's part the runner uses */
const fakeManager = sims => ({
  sims: () => sims, list: async () => sims.map(({ env: _e, ...s }) => ({ ...s, title: s.title || s.id, state: s.state || 'running' })), /* as SimManager.list: no env */
  uiUp: async s => (s.state || 'running') === 'running', start: async id => ({ started: true, id }), stop: async () => ({ stopped: true }), procs: new Map()
});
const until = async (fn, ms = 5000) => { for (let i = 0; i < ms / 20 && !fn(); i++) { await sleep(20); } assert.ok(fn(), 'timed out'); };

test('validateScenario: the built-in scenarios pass; mistakes say where; steps come out in time order', () => {
  for (const b of BUILTIN) { assert.deepEqual(validateScenario(b).errors, [], b.id); }
  assert.deepEqual(BUILTIN.map(b => b.id), ['line-stop-recovery', 'quality-drift', 'shift-change', 'power-outage', 'pasteurizer-divert', 'engine-failure']);
  const bad = validateScenario({ id: 'Bad Id', name: '', steps: [
    { at: -1, sim: 's7-siemens', action: 'fault', fault: { target: 'device', type: 'melt' } },
    { at: 1, action: 'explode' },
    { at: 2, action: 'write', tag: 'X' },
    { at: 3, sim: 'x', action: 'inject' },
    { at: 4, sim: 's7', action: 'fault', fault: { target: 'Temp', type: 'commLoss' } },
    { at: 5, sim: 's7', action: 'ramp', tag: 'SP', to: 'high', overS: 0 }
  ] });
  const has = re => assert.ok(bad.errors.some(e => re.test(e)), re + ' in ' + bad.errors.join(' | '));
  has(/^id:/); has(/^name:/); has(/steps\[0\]\.at/); has(/steps\[0\]\.fault\.type: a device fault/); has(/steps\[1\]\.action: one of/); has(/steps\[2\]\.sim/); has(/steps\[2\]\.value/);
  has(/steps\[3\]\.sim: leave it out/); has(/steps\[4\]\.fault\.type: a tag fault/); has(/steps\[5\]\.to/); has(/steps\[5\]\.overS/);
  assert.equal(bad.scenario, null);
  const ok = validateScenario({ id: 'x', name: 'X', steps: [{ at: 5, action: 'note', message: 'b' }, { at: 0, action: 'clear' }, { at: 5, action: 'note', message: 'c' }] });
  assert.deepEqual(ok.scenario.steps.map(s => s.i), [1, 0, 2], 'by time, ties in file order');
  assert.equal(ok.scenario.steps[0].sim, 'engine');
  assert.equal(ok.scenario.restore, true);
  assert.equal(durationOf(validateScenario(BUILTIN[2]).scenario), 420, 'shift change: the last ramp ends at 240 + 180');
});

test('what a scenario needs, and whether it can run: installed, running, its instances, the engine', () => {
  const power = validateScenario(BUILTIN[3]).scenario;
  assert.deepEqual(scenarioNeeds(power).map(n => [n.sim, n.instances.join(',')]), [['opcua-food-plant', ''], ['s7-siemens', 's7-1516,s7-1215c'], ['modbus-energy', 'msb1,drive']]);
  const s7 = { id: 's7-siemens', title: 'Siemens S7', ui: 7041, env: { INSTANCES: 's7-1516,s7-1215c', S7_1215C_UI_PORT: '7042' }, state: 'running' };
  const food = { id: 'opcua-food-plant', title: 'Food plant', ui: 7011, env: {}, state: 'stopped' };
  let r = readiness(power, [s7, food], false);
  assert.equal(r.ready, false);
  assert.deepEqual(r.needs.map(n => [n.sim, n.ok, n.why]), [['opcua-food-plant', false, 'Food plant is not running'], ['s7-siemens', true, null], ['modbus-energy', false, 'modbus-energy is not installed']]);
  r = readiness(power, [s7, { ...food, state: 'running-elsewhere' }, { id: 'modbus-energy', title: 'Energy', ui: 7065, env: { INSTANCES: 'msb1' }, state: 'running' }], false);
  assert.equal(r.needs[2].why, 'Energy has no instance drive');
  assert.equal(readiness(validateScenario(BUILTIN[5]).scenario, [], false).needs[0].why, 'the plant engine is not running');
  assert.equal(readiness(validateScenario(BUILTIN[5]).scenario, [], true).ready, true);
  const startsIt = validateScenario({ id: 's', name: 'S', steps: [{ at: 0, sim: 'opcua-food-plant', action: 'startSim' }, { at: 1, sim: 'opcua-food-plant', action: 'run' }] }).scenario;
  assert.equal(readiness(startsIt, [food], false).ready, true, 'a scenario that starts the simulator needs it installed, not running');
  assert.equal(instancePort(s7), 7041); assert.equal(instancePort(s7, 's7-1516'), 7041); assert.equal(instancePort(s7, 's7-1215c'), 7042);
  assert.throws(() => instancePort(s7, 's7-315'), /no instance s7-315/);
});

test('scenarioStore: remove takes only a listed scenario, never a file elsewhere', () => {
  const home = tmp();
  try {
    const st = scenarioStore({ home }), hub = path.join(home, 'hub.json');
    fs.mkdirSync(st.dir);
    fs.writeFileSync(hub, '{}');
    assert.throws(() => st.remove('../hub'), e => e.status === 404);
    assert.ok(fs.existsSync(hub));
    assert.throws(() => st.remove('power-outage'), /built in/);
    fs.writeFileSync(path.join(st.dir, 'My file.json'), '{ nope');
    assert.deepEqual(st.remove('My file'), { removed: 'My file' }, 'a broken one with any name can go');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('scenarioStore: built in plus the user\'s own files; import checked, built-in ids kept, replace, export, remove; a broken file is listed with its errors', () => {
  const home = tmp();
  try {
    const st = scenarioStore({ home });
    assert.equal(st.list().length, BUILTIN.length);
    const mine = { id: 'my-drift', name: 'My drift', steps: [{ at: 0, sim: 'opcua-food-plant', action: 'fault', fault: { target: 'TANK1_Temp', type: 'drift', params: { ratePerS: 0.01 } } }, { at: 30, sim: 'opcua-food-plant', action: 'clearFaults' }] };
    assert.equal(st.save(mine).id, 'my-drift');
    assert.ok(fs.existsSync(path.join(home, 'scenarios', 'my-drift.json')));
    assert.throws(() => st.save(mine), /exists/);
    assert.equal(st.save({ ...mine, name: 'Mine 2' }, { replace: true }).name, 'Mine 2');
    assert.throws(() => st.save({ ...mine, id: 'power-outage' }), /built-in/);
    assert.throws(() => st.save({ id: 'x', name: 'x', steps: [] }), e => e.status === 400 && e.details.some(d => /steps/.test(d)));
    assert.equal(st.get('my-drift').builtin, false);
    const exported = JSON.parse(st.source('engine-failure'));
    assert.equal(exported.steps[0].sim, undefined, 'export is the file as written: no sim on engine steps, no index');
    assert.equal(exported.steps[0].i, undefined);
    assert.deepEqual(validateScenario(exported).errors, [], 'an export imports again');
    fs.writeFileSync(path.join(home, 'scenarios', 'broken.json'), '{ nope');
    assert.match(st.get('broken').errors[0], /JSON/);
    assert.throws(() => st.remove('quality-drift'), /built in/);
    st.remove('my-drift');
    assert.throws(() => st.get('my-drift'), e => e.status === 404);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('ScenarioRunner: steps run on time against the simulator\'s API, a clear step undoes only its own faults, the end restores tags, states and alarms', async () => {
  const sim = await fakeSim(), home = tmp();
  try {
    sim.st.faults.set('other', { id: 'other', target: 'device', type: 'latency' });
    const store = scenarioStore({ home, builtin: [] });
    store.save({ id: 't', name: 'Test', steps: [
      { at: 0, sim: 'fake', action: 'fault', fault: { target: 'device', type: 'commLoss' } },
      { at: 0, sim: 'fake', action: 'write', tag: 'Mode', value: 'manual' },
      { at: 0.05, sim: 'fake', action: 'ramp', tag: 'SpeedSP', to: 40, overS: 0.2, everyS: 0.05 },
      { at: 0.1, sim: 'fake', action: 'state', state: 'Fault' },
      { at: 0.1, sim: 'fake', action: 'alarm', id: 'A1' },
      { at: 0.1, sim: 'fake', action: 'stop' },
      { at: 0.35, sim: 'fake', action: 'clearFaults' },
      { at: 0.4, sim: 'fake', action: 'write', tag: 'Missing', value: 1 }
    ] });
    const runner = new ScenarioRunner({ store, manager: fakeManager([{ id: 'fake', ui: sim.port, env: {} }]) });
    const run = await runner.start('t');
    assert.equal(run.state, 'running');
    await assert.rejects(runner.start('t'), /running already/);
    await sleep(250);
    assert.equal(sim.st.tags.Mode, 'manual');
    assert.equal(sim.st.device.state, 'Fault');
    assert.ok(sim.st.alarms.has('A1'));
    assert.equal(sim.st.device.run, 'stop');
    await until(() => runner.run(run.runId).state !== 'running');
    const done = runner.run(run.runId);
    assert.equal(done.state, 'done-with-errors', 'the write to a missing tag failed; the rest ran');
    assert.equal(done.steps.find(s => s.action === 'write' && s.status === 'failed').error.includes('no tag Missing'), true);
    assert.equal(sim.st.calls.filter(c => c.startsWith('POST /api/tags/SpeedSP/write')).length, 4 + 1, 'four steps of 0.05 s, then the restore');
    assert.deepEqual([...sim.st.faults.keys()], ['other'], 'its own fault cleared, the one it did not start left');
    assert.equal(sim.st.tags.SpeedSP, 120, 'the ramped setpoint written back');
    assert.equal(sim.st.tags.Mode, 'auto');
    assert.equal(sim.st.device.stateHeld, false, 'state back to automatic');
    assert.equal(sim.st.alarms.size, 0);
    assert.equal(sim.st.device.run, 'run');
    assert.ok(done.log.some(l => /restored: fake SpeedSP back to 120/.test(l)));
    assert.ok(done.steps.every(s => s.status === 'done' || s.status === 'failed'));
  } finally { await sim.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('ScenarioRunner: stop restores what is still in effect and skips the rest; instances, a simulator\'s own scenario, the plant engine', async () => {
  const a = await fakeSim(), b = await fakeSim(), eng = await fakeEngine(), home = tmp();
  try {
    const store = scenarioStore({ home, builtin: [] });
    store.save({ id: 'outage', name: 'Outage', steps: [
      { at: 0, sim: 'plc', instance: 'one', action: 'fault', fault: { target: 'device', type: 'powerOff' } },
      { at: 0, sim: 'plc', instance: 'two', action: 'fault', fault: { target: 'device', type: 'powerOff' } },
      { at: 0, sim: 'plc', instance: 'two', action: 'simScenario', id: 'jam' },
      { at: 0, action: 'inject', hold: true },
      { at: 30, sim: 'plc', instance: 'one', action: 'clearFaults' }
    ] });
    const runner = new ScenarioRunner({ store, manager: fakeManager([{ id: 'plc', ui: a.port, env: { INSTANCES: 'one,two', TWO_UI_PORT: String(b.port) } }]), engine: { base: eng.base, up: () => true } });
    const run = await runner.start('outage');
    await until(() => runner.run(run.runId).steps.filter(s => s.status === 'done').length === 4);
    assert.equal(a.st.faults.size, 1); assert.equal(b.st.faults.size, 1, 'instance two on its own port');
    assert.ok(b.st.scenarios.has('jam'));
    assert.ok(eng.st.active.has('CAP-01/jam'), 'the first failure mode not already active');
    const stopped = await runner.stop('outage');
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.steps.at(-1).status, 'skipped');
    assert.equal(a.st.faults.size + b.st.faults.size, 0);
    assert.equal(b.st.scenarios.size, 0);
    assert.equal(eng.st.active.size, 0);
    assert.equal(stopped.restored.length, 4);
    await assert.rejects(runner.stop('outage'), e => e.status === 404);
    /* not ready: refused, unless forced */
    const r2 = new ScenarioRunner({ store, manager: fakeManager([{ id: 'plc', ui: a.port, env: { INSTANCES: 'one,two', TWO_UI_PORT: String(b.port) }, state: 'stopped' }]), engine: { base: eng.base, up: () => false } });
    await assert.rejects(r2.start('outage'), e => e.status === 409 && /plc is not running/.test(e.message) && e.needs.length === 2);
    const forced = await r2.start('outage', { force: true });
    await until(() => r2.run(forced.runId).steps.filter(s => s.status === 'done' || s.status === 'failed').length === 4);
    await r2.stop('outage');
    assert.ok(r2.run(forced.runId).steps.some(s => s.status === 'failed' && /plant engine is not running/.test(s.error)));
  } finally { await a.close(); await b.close(); await eng.close(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('hub API: scenarios listed with what they need, imported, exported, run, stopped and removed; changes only from this computer', async () => {
  const home = tmp(), root = tmp(), sim = await fakeSim();
  try {
    makeSim(path.join(root, 'fake'), { id: 'opcua-food-plant', title: 'Food plant', ui: sim.port, ports: [sim.port] });
    const manager = new SimManager({ home, roots: [root], runtime: { command: process.execPath, args: [] } });
    const store = scenarioStore({ home });
    const runner = new ScenarioRunner({ store, manager });
    const api = hubApi({ manager, settings: hubSettings(home), scenarios: scenarioApi({ store, runner }), engine: () => ({ running: false }), quit: () => {}, version: 't', appName: 'Fuuz Kōjō' });
    const call = (method, p, { body, headers = { origin: 'http://localhost:4880' } } = {}) => new Promise(resolve => {
      const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { method, url: p, headers: { host: 'localhost:4880', ...headers } });
      const res = { status: 0, h: {}, writableEnded: false, writeHead(s, h) { this.status = s; this.h = h || {}; }, end(b) { this.writableEnded = true; let j; try { j = JSON.parse(b); } catch { j = b; } resolve({ status: this.status, headers: this.h, body: j }); } };
      api(req, res, p.split('?')[0]);
    });
    const list = await call('GET', '/api/hub/scenarios');
    assert.equal(list.status, 200);
    const qd = list.body.scenarios.find(s => s.id === 'quality-drift');
    assert.equal(qd.ready, true, 'the food plant answers on its port');
    assert.equal(list.body.scenarios.find(s => s.id === 'line-stop-recovery').needs[0].why, 's7-siemens is not installed');
    assert.ok(list.body.actions.ramp);
    const ex = await call('GET', '/api/hub/scenarios/quality-drift?download=1');
    assert.match(ex.headers['content-disposition'], /quality-drift\.json/);
    const mine = { ...ex.body, id: 'short-drift', name: 'Short drift', steps: [{ at: 0, sim: 'opcua-food-plant', action: 'fault', fault: { target: 'HTST_HoldTubeTemp', type: 'drift', params: { ratePerS: -0.5 } } }, { at: 60, sim: 'opcua-food-plant', action: 'clearFaults' }] };
    assert.equal((await call('POST', '/api/hub/scenarios', { body: mine, headers: { origin: 'http://evil.example' } })).status, 403);
    const bad = await call('POST', '/api/hub/scenarios', { body: { id: 'x', name: 'x', steps: [{ at: 0, action: 'nope' }] } });
    assert.equal(bad.status, 400); assert.ok(bad.body.details[0].includes('steps[0].action'));
    assert.equal((await call('POST', '/api/hub/scenarios', { body: { scenario: mine } })).body.saved.id, 'short-drift');
    const started = await call('POST', '/api/hub/scenarios/short-drift/run');
    assert.equal(started.status, 202);
    await until(() => sim.st.faults.size === 1);
    assert.equal((await call('POST', '/api/hub/scenarios/short-drift/delete')).status, 409, 'not while it runs');
    const runs = await call('GET', '/api/hub/scenario-runs');
    assert.equal(runs.body.runs[0].state, 'running');
    assert.equal((await call('GET', '/api/hub/scenarios')).body.scenarios.find(s => s.id === 'short-drift').activeRun, started.body.runId);
    const stopped = await call('POST', '/api/hub/scenarios/short-drift/stop');
    assert.equal(stopped.body.state, 'stopped');
    assert.equal(sim.st.faults.size, 0);
    assert.equal((await call('GET', '/api/hub/scenario-runs/' + started.body.runId)).body.restored.length, 1);
    const notReady = await call('POST', '/api/hub/scenarios/line-stop-recovery/run');
    assert.equal(notReady.status, 409); assert.equal(notReady.body.needs[0].installed, false);
    assert.equal((await call('POST', '/api/hub/scenarios/short-drift/delete')).body.removed, 'short-drift');
    assert.equal((await call('GET', '/api/hub/scenarios/nope')).status, 404);
  } finally { await sim.close(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('the scenario MCP tools ask the running hub: list, run, runs, stop, save', async () => {
  const seen = [];
  const run = { runId: 'r1', scenario: 'power-outage', name: 'Power outage', state: 'running', startedAt: 'x', endedAt: null, elapsedS: 1, durationS: 120, errors: 0, restored: [], log: ['a'], steps: [{ at: 0, sim: 'opcua-food-plant', action: 'fault', label: 'x', status: 'done' }] };
  const fetch = async (url, init = {}) => {
    const p = url.replace('http://h/api/hub/', '');
    seen.push([init.method || 'GET', p, init.body || null]);
    if (p === 'scenarios' && !init.method) { return Response.json({ actions: { fault: '...' }, deviceFaults: ['commLoss'], tagFaults: ['stuck'], scenarios: [{ id: 'power-outage', name: 'Power outage', description: 'd', builtin: true, durationS: 120, ready: false, activeRun: null, needs: [{ sim: 's7-siemens', title: 'S7', instances: [], installed: true, up: false, ok: false, why: 'S7 is not running' }], steps: [] }, { id: 'broken', file: 'f', errors: ['JSON: x'] }] }); }
    if (p === 'scenarios/power-outage/run' || p === 'scenarios/power-outage/stop') { return Response.json(run); }
    if (p === 'scenario-runs') { return Response.json({ runs: [run, { ...run, runId: 'r0', scenario: 'other' }] }); }
    if (p === 'scenarios') { return Response.json({ error: 'the scenario is not valid', details: ['steps: a list'] }, { status: 400 }); }
    return Response.json({ error: 'no' }, { status: 404 });
  };
  const t = scenarioTools({ hub: 'http://h', fetch });
  const l = await t.list_scenarios.run({});
  assert.deepEqual(l.scenarios[0].needs[0], { simulator: 's7-siemens', title: 'S7', instances: [], installed: true, running: false, ok: false, why: 'S7 is not running' });
  assert.deepEqual(l.scenarios[1].invalid, ['JSON: x']);
  assert.deepEqual([l.deviceFaults, l.tagFaults], [['commLoss'], ['stuck']]);
  assert.equal(t.save_scenario.annotations.destructiveHint, true, 'it can replace one');
  assert.equal((await t.run_scenario.run({ id: 'power-outage', force: true })).runId, 'r1');
  assert.deepEqual(JSON.parse(seen.at(-1)[2]), { force: true });
  assert.equal((await t.scenario_runs.run({ id: 'power-outage' })).runs.length, 1);
  assert.equal((await t.stop_scenario.run({ id: 'power-outage' })).state, 'running');
  await assert.rejects(t.save_scenario.run({ scenario: {} }), /not valid: steps: a list/);
  await assert.rejects(scenarioTools({ hub: 'http://h', fetch: async () => Response.json({ error: 'not valid: a; b', details: ['a', 'b'] }, { status: 400 }) }).save_scenario.run({ scenario: {} }), e => e.message === 'not valid: a; b');
  await assert.rejects(scenarioTools({ hub: 'http://h', fetch: async () => { throw new Error('refused'); } }).list_scenarios.run({}), /not running/);
});

test('ports below 1024: moved per simulator (env and ports), refused binds say how to fix it, a start is refused with the fix', async () => {
  const sim = { id: 's7-siemens', title: 'Siemens S7', ui: 7041, ports: [7041, 102, 4941, 7042, 10242], env: { INSTANCES: 's7-1516,s7-1215c', S7_1516_PROTOCOL_PORT: '102', S7_1516_OPCUA_PORT: '4941', ADVERTISE_PORT: '102', NOTE: '102' } };
  const moved = applyPortMap(sim, { 102: 10102 });
  assert.deepEqual(moved.ports, [7041, 10102, 4941, 7042, 10242]);
  assert.equal(moved.env.S7_1516_PROTOCOL_PORT, '10102'); assert.equal(moved.env.ADVERTISE_PORT, '10102');
  assert.equal(moved.env.NOTE, '102', 'only *_PORT variables');
  assert.deepEqual(moved.portsMoved, [{ from: 102, to: 10102 }]);
  assert.equal(applyPortMap(sim, { 103: 10103 }), sim, 'a port it does not use: unchanged');
  const fx = privilegedFix({ port: 102, exe: '/opt/kojo/fuuz-sim', platform: 'linux' });
  assert.equal(fx.setcap, "sudo setcap 'cap_net_bind_service=+ep' \"/opt/kojo/fuuz-sim\"");
  assert.equal(fx.sysctl, 'sudo sysctl -w net.ipv4.ip_unprivileged_port_start=102');
  assert.equal(fx.alternate, 10102);
  assert.equal(privilegedFix({ port: 102, exe: 'x', platform: 'darwin' }).setcap, undefined);

  const home = tmp(), root = tmp();
  try {
    const ui = await freePort();
    makeSim(path.join(root, 's7'), { id: 's7-siemens', title: 'Siemens S7', ui, ports: [ui, 102], env: { PROTOCOL_PORT: '102' } }, { main: 'process.exit(0)' });
    const settings = hubSettings(home);
    const m = new SimManager({ home, roots: [root], runtime: { command: '/opt/kojo/fuuz-sim', args: [] }, platform: 'linux', bind: async p => (p < 1024 ? 'eacces' : 'ok'), portMap: id => settings.simPorts(id) });
    let [s] = await m.list();
    assert.deepEqual(s.lowPorts, [{ port: 102, bind: 'eacces' }]);
    assert.match(s.privileged.message, /below 1024/);
    assert.match(s.privileged.setcap, /\/opt\/kojo\/fuuz-sim/);
    /* the in-use check comes first: when something really listens on 102 here (an S7 simulator running), that is the refusal */
    const busy = await new Promise(r => { const c = net.connect({ port: 102, host: '127.0.0.1' }); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });
    await assert.rejects(m.start('s7-siemens'), e => e.status === 409 && (busy ? /port 102 on 127\.0\.0\.1 is in use/.test(e.message) : e.code === 'EACCES' && e.fix.sysctl.includes('=102')));
    const api = hubApi({ manager: m, settings, engine: () => ({ running: false }), quit: () => {}, version: 't', appName: 'Fuuz Kōjō' });
    const call = (p, body) => new Promise(resolve => {
      const req = Object.assign(Readable.from([JSON.stringify(body)]), { method: 'POST', url: p, headers: { host: 'localhost:4880' } });
      api(req, { writeHead(st) { this.status = st; }, end(b) { resolve({ status: this.status, body: JSON.parse(b) }); } }, p);
    });
    const r = await call('/api/hub/sims/s7-siemens/ports', { map: { 102: 10102 } });
    assert.equal(r.status, 200); assert.deepEqual(r.body.env, { PROTOCOL_PORT: '10102' });
    assert.equal((await call('/api/hub/sims/s7-siemens/ports', { map: { 103: 1 } })).status, 400);
    assert.deepEqual(settings.get().simPorts, { 's7-siemens': { 102: 10102 } });
    [s] = await m.list();
    assert.deepEqual(s.lowPorts, []); assert.equal(s.privileged, null); assert.deepEqual(s.portsMoved, [{ from: 102, to: 10102 }]);
    assert.equal(m.sims()[0].env.PROTOCOL_PORT, '10102', 'it starts with the moved port');
    await call('/api/hub/sims/s7-siemens/ports', { map: null });
    assert.deepEqual(settings.get().simPorts, {});
    /* Windows: no check, any port goes */
    const w = new SimManager({ home, roots: [root], runtime: { command: 'x', args: [] }, platform: 'win32', bind: async () => { throw new Error('not on Windows'); } });
    assert.deepEqual((await w.list())[0].lowPorts, [{ port: 102, bind: null }]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

/* the real thing: Linux as a user without the right, and the computer's limit above 102 */
const unprivLimit = () => { try { return Number(fs.readFileSync('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8')); } catch { return 0; } };
test('bindCheck on Linux without rights: port 102 is eacces, a high port is ok', { skip: !(process.platform === 'linux' && process.getuid?.() !== 0 && unprivLimit() > 102) && 'needs Linux, not root, ip_unprivileged_port_start above 102' }, async () => {
  assert.equal(await bindCheck(102), 'eacces');
  assert.equal(await bindCheck(await freePort()), 'ok');
});

/* one built-in scenario against a simulator's API; over: SimManager's part, changed */
const runnerFor = (t, steps, sim, over = {}) => {
  const home = tmp(); t.after(async () => { await sim?.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return new ScenarioRunner({ store: scenarioStore({ home, builtin: [{ id: 's', name: 'S', steps }] }), manager: { ...fakeManager([{ id: 'fake', ui: sim?.port, env: {} }]), ...over } });
};

test('ScenarioRunner: a clear step that fails part way keeps what it could not undo for the end of the run', async t => {
  const sim = await fakeSim(), once = new Set();
  const runner = runnerFor(t, [
    { at: 0, sim: 'fake', action: 'fault', fault: { type: 'powerOff' } }, { at: 0, sim: 'fake', action: 'fault', fault: { type: 'latency' } },
    { at: 0.05, sim: 'fake', action: 'clearFaults' }, { at: 0.3, action: 'note', message: 'end' }], sim);
  /* the first try to clear the second fault (the first one undone) does not get through */
  runner.fetch = (u, init) => (init.method === 'DELETE' && u.endsWith('/f2') && !once.has(u) ? (once.add(u), Promise.reject(new Error('busy'))) : fetch(u, init));
  const run = await runner.start('s');
  await until(() => runner.run(run.runId).steps[2].status === 'failed');
  assert.deepEqual([...sim.st.faults.keys()], ['f2'], 'the other one is cleared all the same');
  await until(() => runner.run(run.runId).endedAt);
  assert.equal(sim.st.faults.size, 0);
  assert.equal(runner.run(run.runId).state, 'done-with-errors');
});

test('ScenarioRunner: a call whose connection fails is sent once more; one that may have arrived is not', async t => {
  const sim = await fakeSim(), tries = [];
  const runner = runnerFor(t, [
    { at: 0, sim: 'fake', action: 'fault', fault: { type: 'powerOff' } }, { at: 0, sim: 'fake', action: 'fault', fault: { type: 'latency' } }, { at: 0.1, sim: 'fake', action: 'clearFaults' }], sim);
  const fail = cause => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), cause) }));
  runner.fetch = (u, init) => {
    if (init.method !== 'POST') { return fetch(u, init); }
    tries.push(JSON.parse(init.body).type);
    return tries.length === 1 ? fail({ code: 'EADDRNOTAVAIL', syscall: 'connect' }) : tries.length === 3 ? fail({ code: 'ECONNRESET', syscall: 'read' }) : fetch(u, init);
  };
  const run = await runner.start('s');
  await until(() => runner.run(run.runId).endedAt);
  assert.deepEqual(tries, ['powerOff', 'powerOff', 'latency']);
  assert.deepEqual(runner.run(run.runId).steps.map(s => s.status), ['done', 'failed', 'done']);
});

test('ScenarioRunner: the engine\'s clear step that fails can be tried again', async t => {
  const eng = await fakeEngine(); t.after(() => eng.close());
  const runner = runnerFor(t, [{ at: 0, action: 'inject' }, { at: 0, action: 'clear' }, { at: 0, action: 'clear' }], null);
  runner.engine = { base: eng.base, up: () => true };
  let failed = false;
  runner.fetch = (u, init) => (u.endsWith('/clear') && !failed ? (failed = true, Promise.reject(new Error('busy'))) : fetch(u, init));
  const run = await runner.start('s');
  await until(() => runner.run(run.runId).endedAt);
  assert.deepEqual(runner.run(run.runId).steps.map(s => s.status), ['done', 'failed', 'done']);
  assert.match(runner.run(run.runId).steps[2].result, /cleared jam on CAP-01/);
});

test('ScenarioRunner: two starts at once make one run', async t => {
  const sim = await fakeSim();
  const runner = runnerFor(t, [{ at: 0, sim: 'fake', action: 'write', tag: 'SpeedSP', value: 40 }, { at: 0.2, action: 'note', message: 'end' }], sim);
  const both = await Promise.allSettled([runner.start('s'), runner.start('s')]);
  assert.deepEqual(both.map(x => x.status).sort(), ['fulfilled', 'rejected']);
  assert.match(both.find(x => x.reason).reason.message, /running already/);
  await until(() => runner.runs().every(r => r.endedAt));
  assert.equal(sim.st.tags.SpeedSP, 120);
});

test('ScenarioRunner: startSim stops at the end only what it started, not a simulator that was still coming up', async t => {
  for (const [answer, stopped] of [[{ started: true }, ['fake']], [{ started: false, preparing: true }, ['fake']], [{ started: false, already: true }, []]]) {
    const stops = []; let asked = 0;
    const runner = runnerFor(t, [{ at: 0, sim: 'fake', action: 'startSim' }], null, { uiUp: async () => ++asked > 1, start: async () => answer, stop: async id => { stops.push(id); return { stopped: true }; } });
    const run = await runner.start('s');
    await until(() => runner.run(run.runId).endedAt);
    assert.equal(runner.run(run.runId).state, 'done');
    assert.deepEqual(stops, stopped, JSON.stringify(answer));
  }
});
