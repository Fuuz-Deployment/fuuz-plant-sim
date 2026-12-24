/*
 * The CPU's built-in OPC UA server, driven by node-opcua's client (what the Fuuz gateway's OPC UA
 * driver uses), cross-checked against nodeS7 on the S7comm side of the same memory image.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import * as opcua from 'node-opcua';
import { start, wait } from './lib.mjs';

const { OPCUAClient, AttributeIds, StatusCodes, DataType, TimestampsToReturn } = opcua;
const NodeS7 = createRequire(import.meta.url)('nodes7');
const NODES = JSON.parse(fs.readFileSync(new URL('../fuuz/opcua-nodes.json', import.meta.url), 'utf8'));
let p1500, p1200, p300;

before(async () => { [p1500, p1200, p300] = await Promise.all([start('siemens-1516-3pn'), start('siemens-1215c'), start('siemens-315-2dp')]); });
after(async () => { await Promise.all([p1500, p1200, p300].map(p => p?.stop())); });

const until = async (fn, ms = 8000, step = 100) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t0 > ms) { return v; } await wait(step); } };
const portOpen = port => new Promise(r => { const c = net.connect(port, '127.0.0.1'); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });

async function ua(p) {
  const client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 0, initialDelay: 100, maxDelay: 200 }, requestedSessionTimeout: 30000 });
  await client.connect(`opc.tcp://127.0.0.1:${p.opcua.port}`);
  const session = await client.createSession();
  return {
    client, session,
    read: nodeId => session.read({ nodeId, attributeId: AttributeIds.Value }),
    value: async nodeId => { const dv = await session.read({ nodeId, attributeId: AttributeIds.Value }); assert.equal(dv.statusCode, StatusCodes.Good, nodeId + ': ' + dv.statusCode.name); return dv.value.value; },
    write: (nodeId, dataType, value) => session.write({ nodeId, attributeId: AttributeIds.Value, value: { value: { dataType, value } } }),
    close: async () => { try { await session.close(); } catch { /* gone */ } try { await client.disconnect(); } catch { /* gone */ } }
  };
}

function s7(port) {
  const conn = new NodeS7({ silent: true });
  return new Promise((resolve, reject) => {
    conn.initiateConnection({ port, host: '127.0.0.1', rack: 0, slot: 1, timeout: 3000 }, err => {
      if (err) { reject(new Error('connect: ' + JSON.stringify(err))); return; }
      resolve({
        read: items => { conn.removeItems(); conn.setTranslationCB(t => t); conn.addItems(items); return new Promise((res, rej) => conn.readAllItems((bad, v) => (bad ? rej(new Error('bad quality')) : res(v)))); },
        write: (items, values) => new Promise((res, rej) => conn.writeItems(items, values, bad => (bad ? rej(new Error('write failed')) : res()))),
        close: () => new Promise(r => conn.dropConnection(() => r()))
      });
    });
  });
}

const N = s => `ns=3;s=${s}`;
const off = (p, id) => p.sim.tag(id).address.offset;

test('1516: namespaces, application URI and the TIA folder tree (PLC > DataBlocksGlobal > DB)', async () => {
  const c = await ua(p1500);
  try {
    const nsArr = await c.value('i=2255');
    assert.equal(nsArr[1], 'urn:SIMATIC.S7-1500.OPC-UA.Application:LINE1_PLC');
    assert.equal(nsArr[3], 'http://www.siemens.com/simatic-s7-opcua', 'ns=3 is the SIMATIC namespace');
    const objs = await c.session.browse('i=85');
    const plc = objs.references.find(r => r.browseName.name === 'LINE1_PLC');
    assert.ok(plc, 'Objects > LINE1_PLC');
    assert.equal(plc.nodeId.toString(), 'ns=3;s=PLC');
    const under = (await c.session.browse('ns=3;s=PLC')).references.map(r => r.browseName.name);
    for (const f of ['DataBlocksGlobal', 'Inputs', 'Outputs', 'Memory']) { assert.ok(under.includes(f), 'has ' + f); }
    const dbs = (await c.session.browse('ns=3;s=DataBlocksGlobal')).references.map(r => r.nodeId.toString());
    for (const db of ['Line', 'Motors', 'Analog', 'Recipe', 'Alarms']) { assert.ok(dbs.includes(N(`"${db}"`)), 'DB ' + db); }
    const m3 = (await c.session.browse(N('"Motors"."Motor"[3]'))).references.map(r => r.nodeId.toString());
    assert.ok(m3.includes(N('"Motors"."Motor"[3]."Speed"')));
    assert.equal((await c.session.browse(N('"Alarms"."Words"'))).references.filter(r => /\[\d\]$/.test(r.browseName.name)).length, 4, 'array elements');
    /* the endpoint line on the Device page */
    const meta = await p1500.api('GET', '/api/meta');
    const eps = JSON.stringify(meta);
    assert.match(eps, /opc\.tcp:\/\//);
  } finally { await c.close(); }
});

test('1516: DB1 / DB20 / M / I values and UA data types match the S7comm side', async () => {
  const c = await ua(p1500);
  const s = await s7(p1500.port);
  try {
    const items = { state: 'DB1,INT2', sp: 'DB1,REAL4', product: `DB1,S${off(p1500, 'ProductCode')}.20`, energy: `DB1,LREAL${off(p1500, 'EnergyTotal')}`, tank: 'DB20,REAL0', raw: 'DB20,INT40.8', recipe: `DB30,S${off(p1500, 'RecipeName')}.24`, estop: 'I0.0' };
    const v = await s.read(Object.values(items));
    const g = k => v[items[k]];
    const dv = await c.read(N('"Line"."State"'));
    assert.equal(dv.value.dataType, DataType.Int16);
    assert.equal(dv.value.value, g('state'));
    const sp = await c.read(N('"Line"."SpeedSetpoint"'));
    assert.equal(sp.value.dataType, DataType.Float);
    assert.equal(sp.value.value, g('sp'));
    assert.equal(await c.value(N('"Line"."ProductCode"')), g('product'));
    const e = await c.read(N('"Line"."EnergyTotal"'));
    assert.equal(e.value.dataType, DataType.Double);
    assert.ok(Math.abs(e.value.value - g('energy')) < 0.1);
    assert.ok(Math.abs(await c.value(N('"Analog"."TankLevel"')) - g('tank')) < 1);
    const raw = await c.read(N('"Analog"."RawInputs"'));
    assert.equal(raw.value.dataType, DataType.Int16);
    assert.equal(raw.value.value.length, 8);
    assert.ok(Math.abs(raw.value.value[0] - g('raw')[0]) < 500);
    assert.equal(await c.value(N('"Recipe"."Name"')), g('recipe'));
    assert.equal(await c.value(N('"EStop_OK"')), g('estop'));
    assert.equal((await c.read(N('"Line"."GoodCount"'))).value.dataType, DataType.Int32);
    assert.equal((await c.read(N('"Line"."Running"'))).value.dataType, DataType.Boolean);
    assert.equal((await c.read(N('"Alarms"."Words"[0]'))).value.dataType, DataType.UInt16);
    assert.equal((await c.read(N('"Line"."ShiftStart"'))).value.dataType, DataType.DateTime);
  } finally { await s.close(); await c.close(); }
});

test('1516: a REAL that changes over time changes over OPC UA (read and subscription)', async () => {
  const c = await ua(p1500);
  try {
    const id = N('"Analog"."Pressure"');
    const first = await c.value(id);
    assert.equal(await until(async () => (await c.value(id)) !== first, 5000), true, 'Pressure changes');
    const sub = await c.session.createSubscription2({ requestedPublishingInterval: 200, requestedMaxKeepAliveCount: 10, publishingEnabled: true });
    const mi = await sub.monitor({ nodeId: id, attributeId: AttributeIds.Value }, { samplingInterval: 200, queueSize: 10, discardOldest: true }, TimestampsToReturn.Both);
    const seen = new Set();
    mi.on('changed', dv => seen.add(dv.value.value));
    assert.equal(await until(() => seen.size >= 2, 6000), true, 'subscription delivers changes');
    await sub.terminate();
  } finally { await c.close(); }
});

test('1516: Recipe written over OPC UA is read over S7comm, and the other way round; read-only refused', async () => {
  const c = await ua(p1500);
  const s = await s7(p1500.port);
  try {
    assert.equal(await c.write(N('"Recipe"."FillTarget"'), DataType.Float, 487.25), StatusCodes.Good);
    assert.equal(await c.write(N('"Recipe"."Number"'), DataType.Int16, 12), StatusCodes.Good);
    assert.equal(await c.write(N('"Recipe"."Name"'), DataType.String, 'SALSA-750G'), StatusCodes.Good);
    await wait(50);
    const items = [`DB30,REAL${off(p1500, 'FillTarget')}`, `DB30,INT${off(p1500, 'RecipeNo')}`, `DB30,S${off(p1500, 'RecipeName')}.24`];
    const v = await s.read(items);
    assert.equal(v[items[0]], 487.25);
    assert.equal(v[items[1]], 12);
    assert.equal(v[items[2]], 'SALSA-750G');
    await s.write([`DB30,DINT${off(p1500, 'MixTime')}`], [61000]);
    await wait(50);
    assert.equal(await c.value(N('"Recipe"."MixTime"')), 61000, 'TIME as Int32 ms');
    assert.equal(await c.write(N('"Line"."Speed"'), DataType.Float, 999), StatusCodes.BadNotWritable);
    assert.notEqual(p1500.sim.get('Speed').value, 999);
  } finally { await s.close(); await c.close(); }
});

test('1516: every node in fuuz/opcua-nodes.json exists with the declared type', async () => {
  const c = await ua(p1500);
  try {
    assert.ok(NODES.length >= 25 && NODES.length <= 70, NODES.length + ' entries');
    assert.equal(new Set(NODES.map(n => n.key)).size, NODES.length, 'keys unique');
    for (const n of NODES) {
      const dv = await c.read(n.nodeId);
      assert.equal(dv.statusCode, StatusCodes.Good, n.nodeId);
      assert.equal(DataType[dv.value.dataType], n.type, `${n.key} ${n.nodeId}`);
    }
  } finally { await c.close(); }
});

test('1516: protocol-error fault reads Bad; settings opcua:false closes the endpoint, true reopens it', async () => {
  const port = p1500.opcua.port;
  const c = await ua(p1500);
  try {
    const f = p1500.sim.injectFault({ target: 'device', type: 'protocolError', params: { rate: 1 } });
    assert.equal((await c.read(N('"Line"."Speed"'))).statusCode, StatusCodes.BadCommunicationError);
    p1500.sim.clearFault(f.id);
    assert.equal((await c.read(N('"Line"."Speed"'))).statusCode, StatusCodes.Good);
  } finally { await c.close(); }
  p1500.sim.setSettings({ opcua: false });
  assert.equal(await until(async () => !(await portOpen(port))), true, 'closed');
  assert.ok(!JSON.stringify(await p1500.api('GET', '/api/meta')).includes('opc.tcp'), 'no OPC UA endpoint line');
  p1500.sim.setSettings({ opcua: true });
  assert.equal(await until(() => portOpen(port)), true, 'open again on the same port');
});

test('1516: power off closes the OPC UA endpoint with port 102, power on restores it', async () => {
  const port = p1500.opcua.port;
  const f = p1500.sim.injectFault({ target: 'device', type: 'powerOff' });
  assert.equal(await until(async () => !(await portOpen(port))), true, 'port closed');
  p1500.sim.clearFault(f.id);
  assert.equal(await until(() => portOpen(port), 10000), true, 'port open again');
  const c = await ua(p1500);
  try { assert.equal((await c.read(N('"Line"."Speed"'))).statusCode, StatusCodes.Good); } finally { await c.close(); }
});

test('1215C: OPC UA on by default (FW 4.4+), S7-1200 application URI, same node ids', async () => {
  assert.equal(p1200.opcua.running, true);
  const c = await ua(p1200);
  try {
    assert.equal((await c.value('i=2255'))[1], 'urn:SIMATIC.S7-1200.OPC-UA.Application:CELL2_PLC');
    assert.equal(await c.value(N('"Line"."SpeedSetpoint"')), p1200.sim.get('SpeedSP').value);
    assert.equal(typeof await c.value(N('"Motors"."Motor"[8]."Temperature"')), 'number');
    for (const n of NODES) { assert.equal(DataType[(await c.read(n.nodeId)).value.dataType], n.type, '1215C ' + n.nodeId); }
  } finally { await c.close(); }
});

test('315-2 PN/DP: no OPC UA server (a real 315 has none)', async () => {
  assert.equal(p300.opcua.running, false);
  assert.equal(p300.opcua.port, 0, 'never bound');
  assert.ok(!JSON.stringify(await p300.api('GET', '/api/meta')).includes('opc.tcp'), 'no OPC UA endpoint line');
});

test('1516: write refusals map to their reasons: BadNotWritable, BadOutOfRange (writeRangeCheck), BadTypeMismatch', async () => {
  const c = await ua(p1500);
  try {
    assert.equal(await c.write(N('"Line"."Speed"'), DataType.Float, 1), StatusCodes.BadNotWritable);
    assert.equal(await c.write(N('"Line"."SpeedSetpoint"'), DataType.Float, 500), StatusCodes.Good, 'no range check by default (as a CPU)');
    p1500.sim.setSettings({ writeRangeCheck: true });
    assert.equal(await c.write(N('"Line"."SpeedSetpoint"'), DataType.Float, 150), StatusCodes.Good);
    assert.equal(await c.write(N('"Line"."SpeedSetpoint"'), DataType.Float, 500), StatusCodes.BadOutOfRange, 'range 0..200');
    assert.equal(p1500.sim.get('SpeedSP').value, 150);
    assert.equal(await c.write(N('"Line"."SpeedSetpoint"'), DataType.String, 'fast'), StatusCodes.BadTypeMismatch);
    const st = await p1500.api('GET', '/api/s7/status');
    p1500.sim.setSettings({ writeRangeCheck: false });
    assert.equal(await c.write(N('"Line"."SpeedSetpoint"'), DataType.Float, NaN), StatusCodes.BadTypeMismatch);
    assert.equal(p1500.sim.get('SpeedSP').value, 150);
    const e = st.rejectedWrites.addresses.find(x => x.protocol === 'OPC UA' && x.address === N('"Line"."SpeedSetpoint"'));
    assert.ok(e && /BadOutOfRange/.test(e.lastReason), JSON.stringify(st.rejectedWrites));
    assert.equal(st.opcua.running, true);
  } finally { p1500.sim.setSettings({ writeRangeCheck: false }); await c.close(); }
});

test('1516: a tag table change updates the address space in place; sessions and subscriptions on unchanged nodes carry on', async () => {
  const c = await ua(p1500);
  try {
    const sub = await c.session.createSubscription2({ requestedPublishingInterval: 100, requestedMaxKeepAliveCount: 10, publishingEnabled: true });
    const mi = await sub.monitor({ nodeId: N('"Analog"."Pressure"'), attributeId: AttributeIds.Value }, { samplingInterval: 100, queueSize: 10, discardOldest: true }, TimestampsToReturn.Both);
    let changes = 0, bad = 0;
    mi.on('changed', dv => { if (dv.statusCode === StatusCodes.Good) { changes++; } else { bad++; } });
    assert.equal(await until(() => changes >= 2, 6000), true, 'subscription running');
    let closed = false;
    c.session.on('session_closed', () => { closed = true; });
    const seq0 = p1500.sim.log.seq;
    const restarts = () => p1500.sim.log.since(seq0).filter(x => /OPC UA server restarting/.test(x.summary)).length;
    p1500.sim.addTag({ id: 'HardeningProbe', name: 'HardeningProbe', dataType: 'int16', writable: true, address: { area: 'M', offset: 600, type: 'INT' } });
    assert.equal(await until(async () => (await c.read(N('"HardeningProbe"'))).statusCode === StatusCodes.Good, 3000), true, 'new node appears on the same session');
    assert.equal(await c.write(N('"HardeningProbe"'), DataType.Int16, 42), StatusCodes.Good);
    assert.equal(p1500.sim.get('HardeningProbe').value, 42);
    const n0 = changes;
    assert.equal(await until(() => changes >= n0 + 2, 6000), true, 'subscription on an unchanged node still delivers');
    p1500.sim.removeTag('HardeningProbe');
    assert.equal(await until(async () => (await c.read(N('"HardeningProbe"'))).statusCode === StatusCodes.BadNodeIdUnknown, 3000), true, 'removed node gone');
    assert.equal(closed, false, 'session not closed');
    assert.equal(bad, 0, 'no Bad notifications on the unchanged node');
    assert.equal(restarts(), 0, 'no server restart');
    assert.ok(p1500.sim.log.since(seq0).some(x => /OPC UA address space updated/.test(x.summary)), 'in-place update logged');
    assert.equal(await c.value(N('"Line"."State"')), p1500.sim.get('State').value);
    await sub.terminate();
  } finally { await c.close(); }
});

test('OPC UA port taken while the power is off: tried again until it is free', async () => {
  const sim = p1500.sim, server = p1500.opcua, port = p1500.opcua.port, squatter = net.createServer();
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
