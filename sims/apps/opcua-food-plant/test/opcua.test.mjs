/*
 * opcua-food-plant end to end: the app (core + PackML runtime + OPC UA server) on a random port,
 * driven by node-opcua's CLIENT the way a gateway would drive it.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import * as opcua from 'node-opcua';
import { main } from '../src/main.ts';

const { OPCUAClient, AttributeIds, StatusCodes, DataType, constructEventFilter, TimestampsToReturn } = opcua;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'food-'));
const PORT = await new Promise((res, rej) => { const s = net.createServer().once('error', rej).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });   /* a free port, so parallel test files never collide */
const URL_ = `opc.tcp://localhost:${PORT}/UA/FoodPlant`;
const ROOT = 'ns=1;s=ENT-ACME/SITE-DETROIT';
const N = rel => `${ROOT}/${rel}`;
const HOLD = N('AREA-PROCESS/LINE-HTST/HTST01/HoldTubeTemp');
const FILLER = N('AREA-PACKAGING/LINE-FILL1/FILLER01/Mirror');
let ctx, sim;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 10000, step = 100) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { return v; } await sleep(step); } };

async function open() {
  const client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 0, initialDelay: 100, maxDelay: 200 }, requestedSessionTimeout: 30000 });
  await client.connect(URL_);
  const session = await client.createSession();
  return { client, session, close: async () => { try { await session.close(); } catch { /* gone */ } try { await client.disconnect(); } catch { /* gone */ } } };
}
const read = (s, nodeId, attributeId = AttributeIds.Value) => s.read({ nodeId, attributeId });
const portOpen = () => new Promise(r => { const c = net.connect(PORT, '127.0.0.1'); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', OPCUA_ADVERTISED_ENDPOINTS: `opc.tcp://localhost:${PORT + 1}/UA/FoodPlant` }, handleSignals: false, protocolPort: PORT });
  sim = ctx.sim;
  /* fast PackML acting states so the filler reaches Execute quickly */
  sim.setSettings({ packml: { ...sim.cfg.settings.packml, actingS: 0.3 } });
});
after(async () => { await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('identity: namespaces, BuildInfo, application name', async () => {
  const c = await open();
  try {
    const nsArr = (await read(c.session, 'i=2255')).value.value;
    assert.equal(nsArr[1], 'urn:plant-sims:opcua-food-plant');
    assert.equal(nsArr[2], 'http://opcfoundation.org/UA/PackML/');
    assert.equal((await read(c.session, 'i=2261')).value.value, 'DAIRY-01', 'BuildInfo.ProductName');
    assert.equal((await read(c.session, 'i=2263')).value.value, 'Acme Dairy Automation', 'ManufacturerName');
    const eps = await c.client.getEndpoints();
    assert.equal(eps[0].server.applicationName.text, 'DAIRY-01');
    assert.ok(eps.every(e => e.securityPolicyUri.endsWith('#None')), 'security None by default');
    /* a client that reached the server through a mapped port asks with that URL and gets it back */
    const mapped = `opc.tcp://localhost:${PORT + 1}/UA/FoodPlant`;
    const eps2 = await c.client.getEndpoints({ endpointUrl: mapped });
    assert.ok(eps2.some(e => e.endpointUrl === mapped), 'advertised endpoint returned: ' + eps2.map(e => e.endpointUrl).join(' '));
  } finally { await c.close(); }
});

test('browse the plant tree and read a process value with quality and source timestamp', async () => {
  const c = await open();
  try {
    const objs = await c.session.browse('i=85');
    assert.ok(objs.references.some(r => r.browseName.name === 'ENT-ACME'));
    const site = await c.session.browse('ns=1;s=ENT-ACME/SITE-DETROIT');
    const names = site.references.map(r => r.browseName.name);
    for (const a of ['AREA-PROCESS', 'AREA-PACKAGING', 'AREA-RECEIVING', 'AREA-UTILITIES', 'Alarms']) { assert.ok(names.includes(a), 'has ' + a); }
    const dv = await c.session.read({ nodeId: HOLD, attributeId: AttributeIds.Value }, 0);
    assert.equal(dv.statusCode, StatusCodes.Good);
    assert.equal(dv.value.dataType, DataType.Float);
    assert.ok(dv.value.value > 72 && dv.value.value < 76, 'hold tube ~73.6 °C: ' + dv.value.value);
    assert.ok(dv.sourceTimestamp instanceof Date && Date.now() - dv.sourceTimestamp.getTime() < 10000);
    const eu = await c.session.browse(HOLD);
    assert.ok(eu.references.some(r => r.browseName.name === 'EURange'), 'AnalogItem with EURange');
  } finally { await c.close(); }
});

test('subscription delivers changes', async () => {
  const c = await open();
  try {
    const sub = await c.session.createSubscription2({ requestedPublishingInterval: 200, publishingEnabled: true, requestedLifetimeCount: 100, requestedMaxKeepAliveCount: 10 });
    const mi = await sub.monitor({ nodeId: HOLD, attributeId: AttributeIds.Value }, { samplingInterval: 200, queueSize: 10, discardOldest: true }, TimestampsToReturn.Both);
    const seen = [];
    mi.on('changed', dv => seen.push(dv.value.value));
    await until(() => seen.length >= 3, 6000);
    assert.ok(seen.length >= 3, 'got ' + seen.length + ' notifications');
    assert.ok(new Set(seen).size >= 2, 'values change');
    await sub.terminate();
  } finally { await c.close(); }
});

test('writes: writable tag goes to the core, read-only is BadNotWritable', async () => {
  const c = await open();
  try {
    const ok = await c.session.write({ nodeId: FILLER + '/MachSpeed', attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Float, value: 250 } } });
    assert.equal(ok, StatusCodes.Good);
    assert.equal(sim.get('Filler_MachSpeed').value, 250);
    const ro = await c.session.write({ nodeId: HOLD, attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Float, value: 1 } } });
    assert.equal(ro, StatusCodes.BadNotWritable);
    assert.ok(sim.clients.list().some(x => x.protocol === 'OPC UA' && x.requests > 0), 'session registered as a core client');
  } finally { await c.close(); }
});

test('MES interface: order download handshake, andon light and heartbeat on the capper', async () => {
  const MES = N('AREA-PACKAGING/LINE-FILL1/CAPPER01/Mes');
  const w = (s, id, dataType, value) => s.write({ nodeId: MES + '/' + id, attributeId: AttributeIds.Value, value: { value: { dataType, value } } });
  const c = await open();
  try {
    assert.equal((await read(c.session, MES + '/OrderAck')).value.value, false);
    assert.equal(await w(c.session, 'OrderNumber', DataType.String, 'WO-1001'), StatusCodes.Good);
    assert.equal(await w(c.session, 'OrderProduct', DataType.String, 'MILK-1L'), StatusCodes.Good);
    assert.equal(await w(c.session, 'OrderIdealCycleTime', DataType.Float, 0.25), StatusCodes.Good);
    assert.equal(await w(c.session, 'OrderReq', DataType.Boolean, true), StatusCodes.Good);
    assert.ok(await until(async () => (await read(c.session, MES + '/OrderAck')).value.value === true, 3000), 'OrderAck follows OrderReq');
    assert.equal(await w(c.session, 'OrderReq', DataType.Boolean, false), StatusCodes.Good);
    assert.ok(await until(async () => (await read(c.session, MES + '/OrderAck')).value.value === false, 3000), 'OrderAck drops with OrderReq');
    assert.equal(sim.get('Capper_Mes_OrderNumber').value, 'WO-1001');
    assert.equal(await w(c.session, 'AndonLight', DataType.String, 'RED_FLASH'), StatusCodes.Good);
    assert.equal(sim.get('Capper_Mes_AndonLight').value, 'RED_FLASH');
    assert.equal(await w(c.session, 'OrderAck', DataType.Boolean, true), StatusCodes.BadNotWritable);
    // GoodCount is an expr tag sampled on its own interval while the PackML model moves the counters every 250 ms,
    // so compare at the moment the engine publishes GoodCount, when the counters it was computed from are current
    const good = await new Promise((resolve) => {
      const t = setTimeout(() => { sim.off('values', on); resolve(null); }, 5000);
      function on(batch) {
        const g = batch.find(x => x.id === 'Capper_Mes_GoodCount');
        if (!g) { return; }
        clearTimeout(t); sim.off('values', on);
        resolve({ good: g.value, expected: sim.get('Capper_ProdProcessedCount').value - sim.get('Capper_ProdDefectiveCount').value });
      }
      sim.on('values', on);
    });
    assert.ok(good, 'GoodCount is published');
    assert.equal(good.good, good.expected, 'GoodCount = processed - defective');
    const hb0 = (await read(c.session, MES + '/Heartbeat')).value.value;
    assert.ok(await until(async () => (await read(c.session, MES + '/Heartbeat')).value.value > hb0, 4000), 'heartbeat counts');
  } finally { await c.close(); }
});

test('PackML: methods on the nested state machines, the flat mirror and CommandRequest', async () => {
  const c = await open();
  const pk = 'ns=1;s=PackML/FILLER01-BaseStateMachine-MachineState-ExecuteState';
  const state = async () => (await read(c.session, FILLER + '/StateCurrent')).value.value;
  try {
    assert.equal(await until(async () => (await state()) === 6, 15000), true, 'filler reaches Execute (6)');
    assert.equal((await read(c.session, pk + '-CurrentState')).value.value.text, 'Execute');
    /* Start takes Parameter (PackMLDescriptorDataType[]); the others take no arguments */
    const call = name => c.session.call({ objectId: pk, methodId: pk + '-' + name, inputArguments: name === 'Start' ? [{ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: [] }] : [] });
    assert.equal((await call('Start')).statusCode, StatusCodes.BadInvalidState, 'Start is not allowed in Execute');
    assert.equal((await call('Hold')).statusCode, StatusCodes.Good);
    assert.equal(await until(async () => (await state()) === 11, 5000), true, 'Held (11)');
    assert.equal((await read(c.session, pk + '-CurrentState')).value.value.text, 'Held');
    assert.equal((await read(c.session, FILLER + '/StateCurrentText')).value.value, 'Held');
    /* a variable-only client drives it through CommandRequest: 5 = Unhold */
    const w = await c.session.write({ nodeId: FILLER + '/CommandRequest', attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Int32, value: 5 } } });
    assert.equal(w, StatusCodes.Good);
    assert.equal(await until(async () => (await state()) === 6, 5000), true, 'back in Execute');
    assert.equal(await until(async () => (await read(c.session, FILLER + '/CommandRequest')).value.value === 0, 3000), true, 'CommandRequest resets to 0');
    /* counts as PackMLCountDataType[] and as a scalar mirror */
    const counts = (await read(c.session, 'ns=1;s=PackML/FILLER01-Admin-ProdProcessedCount')).value.value;
    assert.equal(counts[0].name, 'Bottles');
    assert.ok((await read(c.session, FILLER + '/ProdProcessedCount')).value.value >= 0);
    /* a hold alarm puts it in Held with a stop reason */
    sim.raiseAlarm('FILLER_JAM');
    assert.equal(await until(async () => (await state()) === 11, 5000), true, 'jam holds the filler');
    assert.match((await read(c.session, FILLER + '/StopReasonMessage')).value.value, /jam/);
    assert.equal((await call('Unhold')).statusCode, StatusCodes.BadInvalidState, 'Unhold refused while the jam alarm is active');
    assert.equal(await state(), 11);
    sim.clearAlarm('FILLER_JAM'); sim.ackAlarm('FILLER_JAM');
    assert.equal((await call('Unhold')).statusCode, StatusCodes.Good);
    assert.equal(await until(async () => (await state()) === 6, 5000), true);
  } finally { await c.close(); }
});

test('alarms: limit alarm on the mirror and as an A&C event; acknowledge from the client', async () => {
  const c = await open();
  try {
    const sub = await c.session.createSubscription2({ requestedPublishingInterval: 100, publishingEnabled: true, requestedLifetimeCount: 100, requestedMaxKeepAliveCount: 10 });
    const ef = constructEventFilter(['EventId', 'SourceName', 'Message', 'Severity', 'ConditionName', 'ActiveState']);
    const ev = await sub.monitor({ nodeId: 'i=2253', attributeId: AttributeIds.EventNotifier }, { queueSize: 100, filter: ef, discardOldest: true }, 0);
    const events = [];
    ev.on('changed', fields => events.push(fields.map(f => f.value)));
    await sleep(300);
    const f = sim.injectFault({ target: 'HTST_HoldTubeTemp', type: 'offset', params: { value: -3 } });
    const A = N('Alarms/HTST_HoldTubeTemp_lo');
    assert.equal(await until(async () => (await read(c.session, A + '/Active')).value.value === true, 5000), true, 'mirror Active');
    assert.equal((await read(c.session, A + '/Severity')).value.value, 900);
    assert.match((await read(c.session, A + '/Message')).value.value, /72\.0/);
    assert.equal((await read(c.session, N('Alarms/HTST_Divert_discrete') + '/Active')).value.value, true, 'divert (CCP) alarm too');
    assert.equal(await until(() => events.some(e => e[4] === 'HTST_HoldTubeTemp_lo'), 5000), true, 'A&C event for the low limit');
    const e = events.find(x => x[4] === 'HTST_HoldTubeTemp_lo');
    assert.equal(e[1], 'AREA-PROCESS', 'SourceName is the area');
    assert.equal(e[3], 900);
    /* acknowledge from a variable-only client */
    assert.equal(await c.session.write({ nodeId: A + '/Acknowledge', attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Boolean, value: true } } }), StatusCodes.Good);
    assert.equal(sim.alarms.list().find(a => a.key === 'lim:HTST_HoldTubeTemp:lo0').acked, true, 'acked in the core');
    assert.equal((await read(c.session, A + '/Acked')).value.value, true);
    sim.clearFault(f.id);
    assert.equal(await until(async () => (await read(c.session, A + '/Active')).value.value === false, 5000), true, 'clears');
    await sub.terminate();
  } finally { await c.close(); }
});

test('device faults: protocol errors, latency, comm loss', async () => {
  let c = await open();
  try {
    let f = sim.injectFault({ target: 'device', type: 'protocolError', params: { rate: 1 } });
    assert.equal((await read(c.session, HOLD)).statusCode, StatusCodes.BadCommunicationError);
    sim.clearFault(f.id);
    assert.equal((await read(c.session, HOLD)).statusCode, StatusCodes.Good);

    f = sim.injectFault({ target: 'device', type: 'latency', params: { ms: 400 } });
    const t0 = Date.now();
    await read(c.session, HOLD);
    assert.ok(Date.now() - t0 >= 380, 'read delayed ' + (Date.now() - t0) + ' ms');
    sim.clearFault(f.id);

    f = sim.injectFault({ target: 'device', type: 'refuse' });
    await sleep(300);
    assert.equal(await portOpen(), false, 'refuse: new connections refused');
    assert.equal((await read(c.session, HOLD)).statusCode, StatusCodes.Good, 'refuse: the existing session keeps working');
    sim.clearFault(f.id);
    assert.equal(await until(() => portOpen(), 5000), true, 'accepting again (node-opcua releases the listener within ~1 s)');

    f = sim.injectFault({ target: 'device', type: 'commLoss' });
    await sleep(300);
    assert.equal(await portOpen(), false, 'listener closed during comm loss');
    await assert.rejects(() => read(c.session, HOLD).then(dv => { if (dv.statusCode !== StatusCodes.Good) { throw new Error('bad'); } return dv; }), 'existing session cut');
    sim.clearFault(f.id);
    await sleep(300);
    await c.close();
    c = await open();
    assert.equal((await read(c.session, HOLD)).statusCode, StatusCodes.Good, 'reconnects after the link is back');
  } finally { await c.close(); }
});

test('live tag add / remove, then rename restarts the server with the new name', async () => {
  let c = await open();
  try {
    sim.addTag({ id: 'HTST_TestFlow', dataType: 'float64', unit: 'L/h', generator: { type: 'constant', value: 123.5 }, address: { path: 'AREA-PROCESS/LINE-HTST/HTST01/TestFlow' } });
    const id = N('AREA-PROCESS/LINE-HTST/HTST01/TestFlow');
    assert.equal(await until(async () => (await read(c.session, id)).value.value === 123.5, 3000), true, 'new tag readable');
    sim.removeTag('HTST_TestFlow');
    await sleep(100);
    assert.equal((await read(c.session, id)).statusCode, StatusCodes.BadNodeIdUnknown, 'removed tag gone');
  } finally { await c.close(); }

  sim.setDevice({ name: 'DAIRY-02' });
  await sleep(400);
  c = await until(async () => { try { return await open(); } catch { return null; } }, 15000, 300);
  assert.ok(c, 'server back after the rename restart');
  try {
    assert.equal((await read(c.session, 'i=2261')).value.value, 'DAIRY-02');
    assert.equal((await c.client.getEndpoints())[0].server.applicationName.text, 'DAIRY-02');
  } finally { await c.close(); }
});

test('power off closes the endpoint, power on restores it', async () => {
  const f = sim.injectFault({ target: 'device', type: 'powerOff' });
  assert.equal(await until(async () => !(await portOpen()), 5000), true, 'port closed');
  sim.clearFault(f.id);
  assert.equal(await until(() => portOpen(), 10000), true, 'port open again');
  const c = await open();
  try { assert.equal((await read(c.session, HOLD)).statusCode, StatusCodes.Good); } finally { await c.close(); }
});

test('PackML: SetProduct and SetParameter are BadNotSupported; AccTimeSinceReset starts over at Reset; an alarm holds a suspending machine', async () => {
  const m = [...ctx.runtime.machines.values()].find(x => x.def.name === 'FILLER01');
  assert.equal(await until(() => m.state === 'Execute', 15000), true);
  const c = await open();
  try {
    const obj = 'ns=1;s=PackML/FILLER01';
    for (const name of ['SetProduct', 'SetParameter']) {
      const r = await c.session.call({ objectId: obj, methodId: `${obj}-${name}`, inputArguments: [{ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: [] }] });
      assert.equal(r.statusCode, StatusCodes.BadNotSupported, name);
    }
    for (const via of ['Suspending', 'Unsuspending']) {
      m.enter(via);
      sim.raiseAlarm('FILLER_JAM');
      assert.equal(m.state, 'Holding', 'jam while ' + via);
      sim.clearAlarm('FILLER_JAM'); sim.ackAlarm('FILLER_JAM');
    }
    const acc = async () => (await read(c.session, obj + '-Admin-AccTimeSinceReset')).value.value;
    m.enter('Resetting');
    assert.ok(await acc() <= 1, 'since the Reset');
  } finally { await c.close(); }
});

test('port already in use: the first start fails; after power on it is tried again until it is free', async () => {
  const second = new ctx.server.constructor(sim, ctx.runtime, { port: PORT, pkiDir: ctx.server.pkiDir });
  await assert.rejects(second.start(), /EADDRINUSE/);
  await second.close();
  const f = sim.injectFault({ target: 'device', type: 'powerOff' });
  const squatter = net.createServer();
  try {
    assert.ok(await until(() => !ctx.server.running));
    assert.ok(await until(() => new Promise(r => { squatter.once('error', () => r(false)); squatter.listen(PORT, () => r(true)); })));
    sim.clearFault(f.id);
    assert.ok(await until(() => sim.log.entries.some(e => /OPC UA server:.*EADDRINUSE/.test(e.summary))), 'logged');
    assert.equal(ctx.server.running, false);
    await new Promise(r => squatter.close(r));
    assert.ok(await until(() => ctx.server.running), 'listening again');
  } finally { squatter.close(); }
});
