/*
 * coil-line end to end: the app (core + plant-sim engine + OPC UA server + control API) on random
 * ports, steel-processing S (the plant the Fuuz MES is wired to), driven by node-opcua's CLIENT the way
 * the Fuuz gateway drives it.
 *
 *   - the roofing interface of RF01 (ported from plant-sim's test/opcua.roofing.test.mjs): watchdog,
 *     DownloadJob through PLC/Cmd/Request, checksum, NACK, a machine-side action through the control API
 *   - values come from the core: a core tag fault shows on OPC UA, a UI write to the mailbox reaches
 *     the engine, run / stop freezes the plant, sessions are core clients, requests are logged
 *   - device faults: power off closes the endpoint, protocol errors, comm loss
 *   - the control API on its own port and under /api/plant-sim
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import * as opcua from 'node-opcua';
import { main } from '../src/main.ts';
import { cutListChecksum, hex8 } from '../src/engine/roofing.ts';

const { OPCUAClient, AttributeIds, DataType, StatusCodes } = opcua;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coil-e2e-'));
const PORT = 44000 + Math.floor(Math.random() * 1000);
const ENDPOINT = `opc.tcp://localhost:${PORT}/UA/PlantSim`;
const WU = 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01';
const id = p => 'ns=1;s=' + WU + '/' + p;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 10000, step = 100) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { return v; } await sleep(step); } };
const portOpen = () => new Promise(r => { const c = net.connect(PORT, '127.0.0.1'); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });

let app, sim, API, UI;
let client, session;

async function open() {
  const c = OPCUAClient.create({ applicationName: 'coil-line-test', endpointMustExist: false, connectionStrategy: { maxRetry: 0, initialDelay: 100, maxDelay: 200 }, requestedSessionTimeout: 30000 });
  await c.connect(ENDPOINT);
  const s = await c.createSession();
  return { client: c, session: s, close: async () => { try { await s.close(); } catch { /* gone */ } try { await c.disconnect(); } catch { /* gone */ } } };
}
const read = async (p, s = session) => (await s.read({ nodeId: id(p), attributeId: AttributeIds.Value }));
const writeStr = async (p, value) => session.write({ nodeId: id(p), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.String, value } } });
const writeU32 = async (p, value) => session.write({ nodeId: id(p), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.UInt32, value } } });
const post = async (base, p, body) => (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
const get = async (base, p) => (await fetch(base + p)).json();

before(async () => {
  app = await main({ env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, protocolPort: PORT, controlPort: 0, log: () => {} });
  sim = app.sim;
  API = `http://127.0.0.1:${app.controlPort}`;
  UI = `http://127.0.0.1:${app.port}`;
  await post(API, '/params', { faultRate: 0 });            /* no random sensor faults */
  await post(API, '/machines/RF01/mode', { mode: 'mesDriven' });
  ({ client, session } = await open());
});
after(async () => {
  try { await session?.close(); await client?.disconnect(); } catch { /* ignore */ }
  await app.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('identity: namespace 1 urn:plant-sim, endpoint /UA/PlantSim, security None', async () => {
  assert.equal((await session.read({ nodeId: 'i=2255', attributeId: AttributeIds.Value })).value.value[1], 'urn:plant-sim');
  const eps = await client.getEndpoints();
  assert.ok(eps.length && eps.every(e => e.endpointUrl.endsWith(':' + PORT + '/UA/PlantSim') && e.securityPolicyUri.endsWith('#None')));
});

test('PLC/Cmd/MesWatchdog is writable as UInt32 and reads back; a String write is refused', async () => {
  assert.equal((await writeU32('PLC/Cmd/MesWatchdog', 41)).value, StatusCodes.Good.value);
  assert.equal((await read('PLC/Cmd/MesWatchdog')).value.value, 41);
  assert.equal(sim.get('RF01_PLC_Cmd_MesWatchdog').value, 41, 'the core tag holds the write');
  assert.equal((await writeStr('PLC/Cmd/MesWatchdog', 'x')).value, StatusCodes.BadTypeMismatch.value);
  assert.equal(app.bridge.clientWrite('RF01_PLC_Cmd_MesWatchdog', NaN, 'UInt32').status, 'BadInvalidArgument');
  assert.equal((await read('PLC/Cmd/MesWatchdog')).value.value, 41);
  sim.updateTag('RF01_PLC_Cmd_MesWatchdog', { writable: false });
  assert.equal((await writeU32('PLC/Cmd/MesWatchdog', 50)).value, StatusCodes.BadNotWritable.value);
  sim.updateTag('RF01_PLC_Cmd_MesWatchdog', { writable: true });
  assert.equal((await read('PLC/Cmd/MesWatchdog')).value.value, 41, 'the engine did not take the refused write');
});

test('start on an OPC UA or control port in use fails; shutdown does not wait for an idle control connection', async () => {
  const again = o => main({ env: { STATE_FILE: path.join(tmp, 'second', 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, protocolPort: 0, controlPort: 0, log: () => {}, ...o });
  await assert.rejects(again({ protocolPort: PORT }), /EADDRINUSE|in use|listen/i);
  await assert.rejects(again({ controlPort: app.controlPort }), /EADDRINUSE/);
  const x = await again({});
  const idle = net.connect(x.controlPort, '127.0.0.1');
  await new Promise(r => idle.once('connect', r));
  idle.on('error', () => {});
  const t0 = Date.now();
  await x.shutdown();
  assert.ok(Date.now() - t0 < 4000, `${Date.now() - t0} ms`);
});

test('node data types; heartbeat moves; values are the core tag values', async () => {
  assert.equal((await read('Status/PackState')).value.dataType, DataType.Int32);
  assert.equal((await read('Status/PackMode')).value.value, 1, 'MES-driven = Production');
  assert.equal((await read('Bundle/Full')).value.dataType, DataType.Boolean);
  assert.equal((await read('Job/Checksum')).value.dataType, DataType.UInt32);
  assert.equal((await read('Coil/GaugeMm')).value.dataType, DataType.Double);
  const h0 = (await read('PLC/Heartbeat')).value.value;
  await sleep(2200);
  const h1 = (await read('PLC/Heartbeat')).value.value;
  assert.ok(h1 >= h0 + 1, 'heartbeat on the wall clock');
  assert.ok(Math.abs(sim.get('RF01_PLC_Heartbeat').value - h1) <= 1);
  assert.equal((await read('Status/StateName')).value.value, sim.get('RF01_Status_StateName').value);
});

test('DownloadJob through PLC/Cmd/Request: ACK in LastResult, Job/Id and the UInt32 Job/Checksum read back; NACK', async () => {
  await writeU32('PLC/Cmd/MesWatchdog', 42);
  const lines = [{ sequence: 1, lengthMm: 6000, quantity: 20 }, { sequence: 2, lengthMm: 4500, quantity: 12 }];
  const sum = cutListChecksum('TEST-WO-RF-0001', 'CORR-042-ZN', lines);
  const seq = (await read('PLC/Cmd/LastSeq')).value.value + 1;
  const w = await writeStr('PLC/Cmd/Request', JSON.stringify({ seq, code: 'CMD-RF-T1', type: 'DownloadJob', payload: { workOrderNumber: 'TEST-WO-RF-0001', profileCode: 'CORR-042-ZN', checksum: hex8(sum), lines } }));
  assert.equal(w.value, StatusCodes.Good.value);
  const lr = JSON.parse((await read('PLC/Cmd/LastResult')).value.value);
  assert.equal(lr.seq, seq);
  assert.equal(lr.status, 'Acknowledged', lr.message);
  assert.equal((await read('PLC/Cmd/LastSeq')).value.value, seq);
  await sleep(1200);
  assert.equal((await read('Job/Id')).value.value, 'TEST-WO-RF-0001');
  assert.equal((await read('Job/Checksum')).value.value, sum);
  await writeStr('PLC/Cmd/Request', JSON.stringify({ seq: seq + 1, code: 'CMD-RF-T2', type: 'PermissiveGrant', payload: { workOrderNumber: 'TEST-WO-RF-0001', checksum: 1, limitPieces: 1 } }));
  const nack = JSON.parse((await read('PLC/Cmd/LastResult')).value.value);
  assert.deepEqual([nack.status, nack.reasonCode], ['Failed', 'JOB_MISMATCH']);
  /* malformed JSON is refused at the write, a non-String write is a type mismatch */
  assert.equal((await writeStr('PLC/Cmd/Request', '{not json')).value, StatusCodes.BadInvalidArgument.value);
  assert.equal((await writeU32('PLC/Cmd/Request', 5)).value, StatusCodes.BadTypeMismatch.value);
  /* a seq LastSeq (UInt32) cannot hold is refused and does not lock the mailbox; a repeat is accepted, ignored and logged */
  for (const bad of [0, 1.5, 4294967296, 1e300]) { assert.equal((await writeStr('PLC/Cmd/Request', JSON.stringify({ seq: bad, type: 'Pause' }))).value, StatusCodes.BadInvalidArgument.value, String(bad)); }
  assert.equal((await read('PLC/Cmd/LastSeq')).value.value, seq + 1);
  assert.equal(JSON.parse((await read('PLC/Cmd/Request')).value.value).seq, seq + 1, 'a refused write leaves the mailbox');
  assert.equal((await writeStr('PLC/Cmd/Request', JSON.stringify({ seq, type: 'Pause' }))).value, StatusCodes.Good.value);
  assert.ok(sim.log.since(0).some(e => /PLC\/Cmd\/Request: ignored, repeat/.test(e.summary)));
  /* the write is in the core's protocol log and the commands history */
  assert.ok(sim.log.since(0).some(e => /Write .*RF01\/PLC\/Cmd\/Request: Good/.test(e.summary)));
  assert.ok((await get(API, '/commands?machine=RF01')).some(c => c.code === 'CMD-RF-T1'));
});

test('a read-only node refuses writes', async () => {
  const w = await session.write({ nodeId: id('PLC/Heartbeat'), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.UInt32, value: 1 } } });
  assert.notEqual(w.value, StatusCodes.Good.value);
});

test('a UI write to the command mailbox reaches the engine', async () => {
  const seq = (await read('PLC/Cmd/LastSeq')).value.value + 1;
  const r = await fetch(`${UI}/api/tags/RF01_PLC_Cmd_Request/write`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: JSON.stringify({ seq, code: 'CMD-UI-1', type: 'PermissiveGrant', payload: { workOrderNumber: 'NOPE', checksum: 1, limitPieces: 1 } }) }) });
  assert.equal(r.status, 200);
  assert.equal((await read('PLC/Cmd/LastSeq')).value.value, seq);
  assert.equal(JSON.parse((await read('PLC/Cmd/LastResult')).value.value).seq, seq);
});

test('control API machine side: printer out of labels shows on RF01-TAGPRN/PrinterStatus', async () => {
  const r = await post(API, '/machines/RF01/roof', { action: 'printer', value: 'OutOfLabels' });
  assert.equal(r.ok, true, JSON.stringify(r));
  await sleep(2200);   /* a module signal: published at its sample interval */
  assert.equal((await read('RF01-TAGPRN/PrinterStatus')).value.value, 2);
  const bad = await post(API, '/machines/RF01/roof', { action: 'nope' });
  assert.equal(bad.ok, false);
});

test('control API: same routes on :4863-style port and under /api/plant-sim on the UI port', async () => {
  const h = await get(API, '/health');
  assert.equal(h.ok, true);
  assert.deepEqual(h.plant, { type: 'steel-processing', size: 'S', seed: '20261004' });
  assert.ok(h.opcuaEndpoint.endsWith('/UA/PlantSim'));
  const st = await get(UI, '/api/plant-sim/state');
  assert.deepEqual(st.machines.map(m => m.code).sort(), ['CTL01', 'RF01', 'RF02', 'SL01']);
  assert.equal(st.machines.find(m => m.code === 'RF01').mode, 'mesDriven');
  const tags = await get(API, '/tags?subscription=A');
  assert.ok(tags.length > 150 && tags.every(t => t.nodeId.startsWith('ns=1;s=ENT-ACME/SITE-DETROIT/')));
  const plant = await get(UI, '/api/plant-sim/plant');
  assert.equal(plant.type, 'steel-processing');
  const health = await get(UI, '/api/health');
  assert.equal(health.app, 'coil-line');
});

test('sessions are core clients; requests are logged', async () => {
  assert.ok(sim.clients.list().some(c => c.protocol === 'OPC UA'));
  assert.ok(sim.log.since(0).some(e => /^Read /.test(e.summary)));
});

test('core tag faults reach OPC UA: bad quality, stuck value', async () => {
  const f = sim.injectFault({ target: 'RF01_PLC_Heartbeat', type: 'quality', params: { quality: 'bad' } });
  await sleep(150);
  assert.equal((await read('PLC/Heartbeat')).statusCode.value, StatusCodes.Bad.value);
  sim.clearFault(f.id);
  const s = sim.injectFault({ target: 'RF01_PLC_Heartbeat', type: 'stuck' });
  await sleep(150);
  const v0 = (await read('PLC/Heartbeat')).value.value;
  await sleep(2200);
  assert.equal((await read('PLC/Heartbeat')).value.value, v0, 'stuck');
  sim.clearFault(s.id);
  assert.ok(await until(async () => (await read('PLC/Heartbeat')).value.value > v0, 3000), 'moves again');
});

test('run / stop: a stopped device freezes the plant; writes are still taken', async () => {
  sim.setDevice({ run: 'stop' });
  assert.equal((await get(API, '/params')).paused, true);
  await sleep(200);
  const t0 = (await get(API, '/health')).simTime;
  await sleep(1500);
  assert.equal((await get(API, '/health')).simTime, t0, 'sim clock frozen');
  assert.equal((await writeU32('PLC/Cmd/MesWatchdog', 77)).value, StatusCodes.Good.value);
  await post(API, '/params', { paused: false });
  assert.equal(sim.cfg.device.run, 'run');
  assert.ok(await until(async () => (await get(API, '/health')).simTime !== t0, 3000));
});

test('device fault protocolError answers reads with BadCommunicationError', async () => {
  const f = sim.injectFault({ target: 'device', type: 'protocolError', params: { rate: 1 } });
  assert.equal((await read('PLC/Heartbeat')).statusCode.value, StatusCodes.BadCommunicationError.value);
  sim.clearFault(f.id);
  assert.equal((await read('PLC/Heartbeat')).statusCode.value, StatusCodes.Good.value);
});

test('device fault powerOff closes the OPC UA endpoint; power on opens it again', async () => {
  assert.equal(await portOpen(), true);
  const f = sim.injectFault({ target: 'device', type: 'powerOff' });
  assert.ok(await until(async () => !(await portOpen()), 8000), 'port closed');
  assert.equal(sim.link().running, false, 'plant not running while powered off');
  sim.clearFault(f.id);
  assert.ok(await until(() => portOpen(), 10000), 'port open again');
  const c = await open();
  try { assert.equal((await read('Status/PackMode', c.session)).value.value, 1); } finally { await c.close(); }
  try { await session.close(); await client.disconnect(); } catch { /* the old session died with the server */ }
  ({ client, session } = await open());
});

test('device fault commLoss drops the client connection', async () => {
  const c = await open();
  let closed = false;
  c.client.on('close', () => { closed = true; });
  c.client.on('connection_lost', () => { closed = true; });
  const f = sim.injectFault({ target: 'device', type: 'commLoss' });
  assert.ok(await until(() => closed, 8000), 'connection dropped');
  sim.clearFault(f.id);
  await c.close();
});

test('control port: a page on another site cannot change the plant; scripts and same-host pages still can', async () => {
  const call = headers => fetch(API + '/params', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
  const foreign = await call({ origin: 'https://example.com' });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  assert.equal((await fetch(API + '/params', { method: 'OPTIONS', headers: { origin: 'https://example.com' } })).status, 403);
  assert.notEqual((await call({})).status, 403, 'no Origin: a script, the collector');
  const own = await call({ origin: new URL(API).origin.replace(/:\d+$/, ':8099') });
  assert.notEqual(own.status, 403, 'the same machine name on another port (the portal)');
  assert.equal((await fetch(API + '/health', { headers: { origin: 'https://example.com' } })).headers.get('access-control-allow-origin'), null);
});

test('OPC UA port taken while the power is off: tried again until it is free', async () => {
  const server = app.server, port = PORT, squatter = net.createServer();
  const f = sim.injectFault({ target: 'device', type: 'powerOff' });
  try {
    assert.ok(await until(() => !server.running));
    assert.ok(await until(() => new Promise(r => { squatter.once('error', () => r(false)); squatter.listen(port, () => r(true)); })));
    sim.clearFault(f.id);
    assert.ok(await until(() => sim.log.since(0).some(e => /OPC UA server:.*EADDRINUSE/.test(e.summary))), 'logged');
    assert.equal(server.running, false);
    await new Promise(r => squatter.close(r));
    assert.ok(await until(() => server.running), 'listening again');
  } finally { squatter.close(); }
});
