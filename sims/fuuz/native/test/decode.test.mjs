/*
 * The native-tab decoder (decode.js) against message shapes captured from the platform (mesIsa95, 2026-12-01), run the
 * way Fuuz runs it: as an ES5 script body in a bare context (no Date), then the JSONata stamp step.
 *   node --test sims/fuuz/native/test/decode.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { DEVICES } from '../../dashboards/devices.mjs';
import { DECODE_JS, nativeCfg, liveFlow, nativeTab } from '../generic.mjs';

const jsonata = createRequire(import.meta.url)('jsonata');
const dev = id => DEVICES.find(d => d.device === id);
/* the Decode node's script, run as the browser's flow sandbox does (Fuuz main.js sandboxFn): a function body over $state
   whose only globals are String, Number, Array, Symbol, Math, RegExp, Object, JSON and Error; every other name is
   undefined ("TypeError: isFinite is not a function"), so those are shadowed here */
const GLOBALS = ['Date', 'isNaN', 'isFinite', 'parseFloat', 'parseInt', 'Infinity', 'NaN', 'Boolean', 'Buffer', 'console'];
function decodeNode(d, payload) {
  const body = liveFlow(d).nodes.find(n => n.id === 'decode').data.transform;
  const ctx = vm.createContext({ $state: { context: { msg: payload } } });
  return JSON.parse(JSON.stringify(vm.runInContext('(function(' + GLOBALS.join(',') + '){' + body + '\n})()', ctx)));
}
const H = { headers: { tenantId: 't' } };

test('decode.js is ES5: no arrows, let/const, template literals or Date calls', () => {
  assert.ok(!/=>|`|\blet\b|\bconst\b|new Date|Date\./.test(DECODE_JS));
});

test('OPC UA: { value, nodeId } -> key from the topic, number value, labeled', () => {
  const r = decodeNode(dev('simsFoodPlantOpcua'), { ...H, topic: 'mfgx.tenant.x.deviceSubscription.opcua.opcuaClient.simsFoodPlantOpcua.sims-gateway.nodeValues.sims.simsFoodPlantOpcua.CIP_ReturnConductivity', value: { value: 0.349999994039536, nodeId: 'ns=1;s=X' } });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].id, 'CIP_ReturnConductivity');
  assert.equal(r.rows[0].num, 0.349999994039536);
  assert.equal(r.rows[0].value, '0.35 mS/cm');
  assert.equal(r.rows[0].tag, 'CIP return conductivity');
  assert.equal(r.hist.length, 1);   /* in a trend */
});

test('Logix: value as a string -> number; state maps to its label', () => {
  const d = dev('simsLogixL83e');
  const a = decodeNode(d, { topic: 'mfgx.tenant.x.deviceSubscription.plc.ethernetIpPlc.simsLogixL83e.sims-logix-gateway.tagValues.sims.logix.Line_Speed', value: '212.5' });
  assert.equal(a.rows[0].num, 212.5);
  const b = decodeNode(d, { topic: 'mfgx.tenant.x.deviceSubscription.plc.ethernetIpPlc.simsLogixL83e.sims-logix-gateway.tagValues.sims.logix.Line_StateText', value: 'Running' });
  assert.equal(b.rows[0].state, 'Running');
});

test('i3X HTTP endpoint: every value, quality per asset and the snapshot summary', () => {
  const r = decodeNode(dev('simsI3xLine3'), { topic: 'mfgx.tenant.x.deviceSubscription.server.HTTPServer.simsI3xIngestServer.sims-gateway.httpEndpoint.sims.simsI3xIngestServer.line3',
    value: { body: { status: 'ok', values: { 'line.oee': 92.7, 'filler.state': 'Execute' }, quality: { line: 'Good', filler: 'Good' } }, query: {}, parameters: {} } });
  const by = Object.fromEntries(r.rows.map(x => [x.id, x]));
  assert.equal(by['line.oee'].num, 92.7);
  assert.equal(by['q:line'].state, 'Good');
  assert.equal(by.line3.state, '2 values · all Good');
});

test('AI data center: GPU summary from the HTTP stream', () => {
  const r = decodeNode(dev('simsAidcModbus'), { topic: 'mfgx.tenant.x.deviceSubscription.server.HTTPServer.simsAidcIngestServer.sims-gateway.httpEndpoint.sims.simsAidcIngestServer.gpu',
    value: { body: { status: 'success', gpus: { temp: [70] }, summary: { gpusReporting: 288, powerKw: 271.7, tempMax: 77 } } } });
  const by = Object.fromEntries(r.rows.map(x => [x.id, x]));
  assert.equal(by['g:powerKw'].num, 271.7);
  assert.match(by.gpu.state, /^288 GPUs/);
});

test('AMR: the fleet manager kpi message becomes k:<field> rows; other fleet topics do not', () => {
  const t = 'mfgx.tenant.x.deviceSubscription.mqtt.mqttClient.simsAmrFleetMqtt.sims-gateway.mqttTopics.sims.simsAmrFleetMqtt.fleet';
  const r = decodeNode(dev('simsAmrFleetMqtt'), { topic: t, value: { topic: 'acme/columbus-dc/fleet/kpi', message: '{"availabilityPct":90,"utilizationPct":61.5,"site":"COL"}' } });
  assert.ok(r.rows.some(x => x.id === 'k:availabilityPct' && x.num === 90));
  assert.ok(r.rows.some(x => x.id === 'k:utilizationPct' && x.num === 61.5));
  assert.ok(!r.rows.some(x => x.id === 'k:site'));
  assert.ok(r.hist.some(x => x.k === 'k:utilizationPct'));   /* in a trend */
  const m = decodeNode(dev('simsAmrFleetMqtt'), { topic: t, value: { topic: 'acme/columbus-dc/fleet/missions', message: '{"queueLength":3}' } });
  assert.ok(!m.rows.some(x => x.id.startsWith('k:')));
});

test('MQTT UNS: the topic becomes a uns:<area>/<device>/<metric> key', () => {
  const r = decodeNode(dev('simsMqttFactory'), { topic: 'mfgx.tenant.x.deviceSubscription.mqtt.mqttClient.simsMqttFactory.sims-gateway.mqttTopics.sims.simsMqttFactory.uns',
    value: { topic: 'acme/detroit/molding/IMM-01/cycleTime', message: '{"value":31.2,"quality":"Good"}' } });
  assert.ok(r.rows.some(x => x.id === 'uns:molding/IMM-01/cycleTime' && x.num === 31.2));
});

test('Modbus register block: derived words, 32-bit floats and bits (both live and starting values)', () => {
  const d = dev('simsDistilleryModbus');
  const [blk, ds] = Object.entries(d.derive).find(([, v]) => v.some(x => x.float)) || Object.entries(d.derive)[0];
  const words = Array.from({ length: 40 }, () => 0);
  const f = ds.find(x => x.float);
  if (f) { const b = Buffer.alloc(4); b.writeFloatBE(12.5); const hi = b.readUInt16BE(0), lo = b.readUInt16BE(2); const cd = f.order ? f.order === 'cdab' : true; words[f.i] = cd ? lo : hi; words[f.i + 1] = cd ? hi : lo; }
  const live = decodeNode(d, { topic: 'mfgx.x.deviceSubscription.modbus.modbusTCP.simsDistilleryModbus.sims-gateway.modbusValues.sims.simsDistilleryModbus.' + blk, value: { values: words } });
  if (f) { const row = live.rows.find(x => x.id === f.key); assert.ok(row, 'float key decoded'); assert.equal(row.num, +(12.5 * (f.scale || 1)).toFixed(4)); }
  const ctx = vm.createContext({ JSON, Math });
  vm.runInContext(DECODE_JS, ctx);
  const seeded = vm.runInContext('NATIVE_SEED(C, S)', Object.assign(ctx, { C: nativeCfg(d), S: { [blk]: { registerValues: words } } }));
  assert.ok(seeded.length > ds.length);
});

test('Modbus coil block: starting values arrive as coilValues (the Omron W bits), the state stays a raw code', () => {
  const d = dev('simsOmronNx102Modbus');
  const coils = Array.from({ length: 48 }, (_, i) => i === 16 || i === 21);
  const ctx = vm.createContext({ JSON, Math });
  vm.runInContext(DECODE_JS, ctx);
  const seeded = vm.runInContext('NATIVE_SEED(C, S)', Object.assign(ctx, { C: nativeCfg(d), S: { BITS: { coilValues: coils }, STATUS: { registerValues: [1, ...Array(55).fill(0)] } } }));
  const by = Object.fromEntries(seeded.map(x => [x.key, x.value]));
  assert.equal(by.running, true); assert.equal(by.estopOk, true); assert.equal(by.guardClosed, false); assert.equal(by.heatersOk, false);
  assert.equal(by.state, 1, 'state stays the raw code (the widget maps it once)');
});

test('the JSONata stamp step: rows get the time, samples get a 2-minute slot id, single rows stay arrays', async () => {
  const stamp = liveFlow(dev('simsFoodPlantOpcua')).nodes.find(n => n.id === 'stamp').data.transform;
  const out = await jsonata(stamp).evaluate({ rows: [{ id: 'a', num: 1 }], hist: [{ k: 'a', v: 1 }] });
  assert.ok(Array.isArray(out.rows) && out.rows[0].updated.match(/^\d\d:\d\d:\d\d$/));
  assert.match(out.hist[0].id, /^a_\d+$/);
  /* plus the heartbeat row the Live stream card reads */
  assert.ok(out.rows.some(r => r.id === '__stream' && typeof r.ms === 'number' && r.tag === 'Last message'));
  const empty = await jsonata(stamp).evaluate({ rows: [], hist: [] });
  assert.deepEqual(empty.hist, []);
  assert.deepEqual(empty.rows.map(r => r.id), ['__stream']);
});

test('the live flow upserts trend samples only when a message has some (an empty upsert redraws every trend)', async () => {
  const f = liveFlow(dev('simsFoodPlantOpcua'));
  const by = Object.fromEntries(f.nodes.map(n => [n.id, n]));
  assert.ok(!by.stamp.data.nextNodes.includes('hist'), 'stamp goes through the check, not straight to the history upsert');
  const gate = by[by.stamp.data.nextNodes.find(id => by[id].type === 'ifElse')];
  assert.deepEqual(gate.data.onTrueNextNodes, ['hist']);
  assert.deepEqual(gate.data.onFalseNextNodes, []);
  const stamp = jsonata(by.stamp.data.transform), test = jsonata(gate.data.transform);
  assert.equal(await test.evaluate(await stamp.evaluate({ rows: [{ id: 'a' }], hist: [] })), false);
  assert.equal(await test.evaluate(await stamp.evaluate({ rows: [{ id: 'a' }], hist: [{ k: 'a', v: 1 }] })), true);
  for (const n of f.nodes) { for (const k of [].concat(n.data.nextNodes || [], n.data.onTrueNextNodes || [], n.data.onFalseNextNodes || [])) { assert.ok(by[k], `${n.id} -> missing ${k}`); } }
});

test('every dashboard device gets a native tab and a live flow', () => {
  for (const d of DEVICES) {
    const t = nativeTab(d);
    assert.equal(t.tabTitle, 'Native');
    const des = t.props.design;
    for (const [id, nd] of Object.entries(des)) { for (const k of nd.nodes) { assert.ok(des[k], `${d.device}: ${id} -> missing ${k}`); } if (nd.parent) { assert.ok(des[nd.parent], `${d.device}: ${id} parent`); } }
    assert.ok(liveFlow(d).nodes.filter(n => n.type === 'deviceSubscription').length >= 1);
  }
});

test('Open Protocol results: the JSON tightening flattens into r:<field> keys', () => {
  const r = decodeNode(dev('simsTorqueSt10'), { topic: 'mfgx.tenant.x.deviceSubscription.tcp.tcpSocket.simsTorqueSt10.sims-gateway.tcpSocketReceiveData.sims.simsTorqueSt10.results',
    value: { mid: '0061', tighteningId: 410, status: 'NOK', torque: 22.71, angle: 41, torqueResult: 'High', vin: '1FTFW1E50PFA00417' } });
  const by = Object.fromEntries(r.rows.map(x => [x.id, x]));
  assert.equal(by['r:torque'].value, '22.71 Nm');
  assert.equal(by['r:status'].state, 'NOK');
  assert.equal(by.results.value, 'MID 0061 · #410');
  assert.ok(r.hist.some(h => h.k === 'r:torque'));
});

/* the standard TCP Socket driver publishes each received chunk as base64 text: the decoder reads the MID 0061 out of it
   (frames built by the simulator itself) and skips chunks of other MIDs */
test('Open Protocol through the standard TCP Socket driver: a base64 MID 0061 chunk flattens the same; other MIDs are skipped', async () => {
  const { result0061, start0002 } = await import('../../../.sims/openprotocol-torque/src/server/openprotocol.mjs');
  const topic = 'mfgx.tenant.x.deviceSubscription.tcp.tcpSocket.simsTorqueSt10.sims-gateway.tcpSocketReceiveData.sims.simsTorqueSt10.results';
  const res = { cellId: 1, channelId: 1, controllerName: 'TQ-ST10', vin: '1FTFW1E50PFA00417', jobId: 0, pset: 7, batchSize: 4, batchCounter: 2,
    tighteningStatus: 0, torqueStatus: 2, angleStatus: 1, torqueMin: 18, torqueMax: 22, torqueTarget: 20, torque: 22.71, angleMin: 30, angleMax: 60,
    angleTarget: 45, angle: 41, timestamp: '2026-12-05:12:00:00', psetChangedAt: '2026-12-05:08:00:00', batchStatus: 2, tighteningId: 410 };
  const b64 = s => Buffer.from(s, 'latin1').toString('base64');
  const r = decodeNode(dev('simsTorqueSt10'), { topic, value: b64(result0061(res)) });
  const by = Object.fromEntries(r.rows.map(x => [x.id, x]));
  assert.equal(by['r:torque'].value, '22.71 Nm');
  assert.equal(by['r:status'].state, 'NOK');
  assert.equal(by['r:torqueResult'].state, 'High');
  assert.equal(by.results.value, 'MID 0061 · #410');
  const skip = decodeNode(dev('simsTorqueSt10'), { topic, value: b64(start0002({ controllerName: 'TQ-ST10' })) });
  assert.ok(!skip.rows.some(x => x.id === 'results' || x.id.startsWith('r:')), 'a start acknowledge adds no result rows');
});

test('layout: rows balance by the section cols (no row of one under a full row), and every card sits in a row', async () => {
  const { balance } = await import('../generic.mjs');
  assert.deepEqual(balance(5, 4), [3, 2]);
  assert.deepEqual(balance(7, 4), [4, 3]);
  assert.deepEqual(balance(8, 4), [4, 4]);
  assert.deepEqual(balance(9, 4), [3, 3, 3]);
  assert.deepEqual(balance(3, 2), [2, 1]);
  for (const d of DEVICES) {
    const des = nativeTab(d).props.design;
    for (const [id, nd] of Object.entries(des)) {
      if (/^w\d+$/.test(id)) { assert.match(nd.parent, /^sec\d+r\d+$/, `${d.device}: ${id} is in a section row`); assert.ok(!/calc\(/.test(nd.props.width), `${d.device}: ${id} width is px or %`); }
    }
    const page = des.page.nodes;
    assert.ok(page.indexOf('healthSec') > page.indexOf('hdr') && page.indexOf('healthSec') < page.indexOf('tableCard'), 'health sits after the sections');
  }
});

test('MQTT Factory: every message adds one "__msg:" sample for the messages-per-second trend; devices without one add none', () => {
  const t = 'mfgx.tenant.x.deviceSubscription.mqtt.mqttClient.simsMqttFactory.sims-gateway.mqttTopics.sims.simsMqttFactory.uns';
  const r = decodeNode(dev('simsMqttFactory'), { topic: t, value: { topic: 'acme/detroit/molding/IMM-01/cycleTime', message: '{"value":31.2}' } });
  const m = r.hist.filter(h => h.k.startsWith('__msg:'));
  assert.equal(m.length, 1);
  assert.match(m[0].k, /uns:molding\/IMM-01\/cycleTime/);
  const f = decodeNode(dev('simsFoodPlantOpcua'), { ...H, topic: 'mfgx.tenant.x.deviceSubscription.opcua.opcuaClient.simsFoodPlantOpcua.sims-gateway.nodeValues.sims.simsFoodPlantOpcua.CIP_ReturnConductivity', value: { value: 0.35 } });
  assert.ok(!f.hist.some(h => h.k.startsWith('__msg:')));
});

test('MQTT live flows collect a second of messages and decode the batch into one upsert; other devices do not', () => {
  const t = 'mfgx.tenant.x.deviceSubscription.mqtt.mqttClient.simsMqttFactory.sims-gateway.mqttTopics.sims.simsMqttFactory.uns';
  const msg = (topic, v) => ({ topic: t, value: { topic, message: JSON.stringify({ value: v }) } });
  const r = decodeNode(dev('simsMqttFactory'), [msg('acme/detroit/molding/IMM-01/cycleTime', 31.2), msg('acme/detroit/molding/IMM-02/cycleTime', 29.9), msg('acme/detroit/molding/IMM-01/cycleTime', 30.5)]);
  const ids = r.rows.map(x => x.id);
  assert.equal(new Set(ids).size, ids.length, 'one row per key');
  assert.equal(r.rows.find(x => x.id === 'uns:molding/IMM-01/cycleTime').num, 30.5, 'the last message wins');
  assert.equal(r.rows.find(x => x.id === 'uns:molding/IMM-02/cycleTime').num, 29.9);
  /* the messages-per-second trend still counts the messages: one "__msg:" sample per distinct message */
  assert.equal(r.hist.filter(h => h.k.startsWith('__msg:')).length, 2);
  assert.equal(new Set(r.hist.map(h => h.k)).size, r.hist.length, 'one sample per key (the history id is key + second)');
  /* a single message still decodes as before */
  assert.equal(decodeNode(dev('simsMqttFactory'), msg('acme/detroit/molding/IMM-01/cycleTime', 31.2)).rows.find(x => x.id === 'uns:molding/IMM-01/cycleTime').num, 31.2);
  for (const d of DEVICES) {
    const f = liveFlow(d), by = Object.fromEntries(f.nodes.map(n => [n.id, n]));
    const mq = ['simsMqttFactory', 'simsAutoPlantMqtt', 'simsAmrFleetMqtt'].includes(d.device);
    assert.equal(!!by.collect, mq, d.device);
    for (const n of f.nodes.filter(x => x.type === 'deviceSubscription')) { assert.deepEqual(n.data.nextNodes, [mq ? 'collect' : 'msg'], d.device); }
    if (mq) { assert.deepEqual(by.collect.data.nextNodes, ['msg']); assert.equal(by.collect.data.batchTimeMs, 1000); assert.ok(by.collect.data.batchCount >= 2 && by.collect.data.batchCount <= 1000); }
  }
});
