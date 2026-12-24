/*
 * opcua-mes end to end: the app on random ports, driven by a node-opcua CLIENT (as a gateway or an
 * ERP would) and by the control API (as the UI would).
 */
import { fileURLToPath } from 'node:url';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OPCUAClient, AttributeIds, DataType, VariantArrayType, StatusCodes, MessageSecurityMode, SecurityPolicy,
  ClientSubscription, ClientMonitoredItem, TimestampsToReturn, constructEventFilter, coerceNodeId
} from 'node-opcua';
import net from 'node:net';
import { main } from '../src/main.ts';
import { Mes, RS as MES_RS } from '../src/mes.ts';
import { Rng } from '@fuuz-sims/sdk';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opcua-mes-'));
const OPC_PORT = await new Promise((res, rej) => { const s = net.createServer().once('error', rej).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });   /* a free port, so parallel test files never collide */
let ctx, base, url;

const JOC = 'ns=1;s=JobManagement-JobOrderControl';
const JOR = 'ns=1;s=JobManagement-JobOrderResults';
const N = p => `ns=1;s=${p}`;
const u64 = v => (Array.isArray(v) ? v[0] * 4294967296 + v[1] : Number(v));
const RS = { OK: 1, UNKNOWN_ID: 2, INVALID_STATE: 8, UNABLE: 16, INVALID_REQUEST: 2 ** 32, UNKNOWN_WC: 2 ** 33, DB_OFFLINE: 2 ** 35 };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) }); return r.json(); };

async function connect(opts = {}) {
  const client = OPCUAClient.create({ endpointMustExist: false, securityMode: MessageSecurityMode.None, securityPolicy: SecurityPolicy.None, connectionStrategy: { maxRetry: opts.maxRetry ?? 2, initialDelay: 200, maxDelay: 500 }, requestedSessionTimeout: 20000 });
  await client.connect(url);
  const session = await client.createSession();
  return { client, session, close: async () => { try { await session.close(); } catch { /* gone */ } try { await client.disconnect(); } catch { /* gone */ } } };
}

let c;   /* the main client */

/* ISA-95 Job Control V2 data type ids (nodeset ns=1 → server ns=2): JobOrder 3008, Material 3010, Equipment 3005, State 3006 */
async function jobOrder(fields) {
  const s = c.session;
  const mat = await s.constructExtensionObject(coerceNodeId('ns=2;i=3010'), { materialDefinitionID: fields.item, materialUse: 'Produced', quantity: String(fields.quantity ?? 20) });
  const eq = fields.workCenter ? [await s.constructExtensionObject(coerceNodeId('ns=2;i=3005'), { ID: fields.workCenter, equipmentUse: 'Production' })] : [];
  return s.constructExtensionObject(coerceNodeId('ns=2;i=3008'), { jobOrderID: fields.id, priority: fields.priority ?? 9, description: [{ text: fields.description || 'test job' }], materialRequirements: [mat], equipmentRequirements: eq });
}

async function call(name, args, object = JOC) {
  const r = await c.session.call({ objectId: object, methodId: `${object}-${name}`, inputArguments: args });
  assert.equal(r.statusCode.name, 'Good', `${name} call status ${r.statusCode.toString()}`);
  return r.outputArguments;
}
const comment = { dataType: DataType.LocalizedText, arrayType: VariantArrayType.Array, value: [] };
const byId = async (name, id) => u64((await call(name, [{ dataType: DataType.String, value: id }, comment]))[0].value);
const withJo = async (name, f) => u64((await call(name, [{ dataType: DataType.ExtensionObject, value: await jobOrder(f) }, comment]))[0].value);
const read = async (nodeId) => c.session.read({ nodeId, attributeId: AttributeIds.Value });

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', ADVERTISE_HOST: 'localhost', ADVERTISE_PORT: String(OPC_PORT + 1) }, handleSignals: false, opcuaPort: OPC_PORT });
  base = `http://127.0.0.1:${ctx.port}`;
  url = `opc.tcp://localhost:${OPC_PORT}/UA/MES`;
  /* deterministic: no rolling schedule from here on; the seeded jobs stay */
  await api('PUT', '/api/settings', { autoSchedule: false });
  c = await connect();
});

after(async () => { await c?.close(); await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('namespaces, BuildInfo, Job Control objects, seeded job orders', async () => {
  const nsa = (await read('i=2255')).value.value;
  assert.deepEqual(nsa.slice(1), ['urn:plant-sims:opcua-mes', 'http://opcfoundation.org/UA/ISA95-JOBCONTROL_V2/', 'http://opcfoundation.org/UA/Machinery/Jobs/']);
  const status = (await read('i=2256')).value.value;
  assert.equal(status.buildInfo.productName, 'Plant MES');
  assert.equal(u64((await read(`${JOC}-MaxDownloadableJobOrders`)).value.value), 20);
  const list = (await read(`${JOC}-JobOrderList`)).value.value;
  assert.ok(list.length >= 8, 'seeded schedule: ' + list.length);
  assert.ok(list[0].jobOrder.jobOrderID.startsWith('WO-'));
  assert.ok(list.some(x => x.state[0].stateNumber === 3), 'some job is Running');
  const eq = (await read(`${JOC}-EquipmentID`)).value.value;
  assert.deepEqual([...eq], ['WC-MIX01', 'WC-FILL01', 'WC-PACK01', 'WC-ASSY01']);
});

test('every method: valid and invalid calls return the ISA-95 ReturnStatus bits', async () => {
  /* free WC-ASSY01: abort what runs or waits there (Abort valid), then Clear the aborted ones */
  const list = (await read(`${JOC}-JobOrderList`)).value.value;
  for (const x of list.filter(x => x.jobOrder.equipmentRequirements?.[0]?.ID === 'WC-ASSY01' && x.state[0].stateNumber <= 4)) {
    assert.equal(await byId('Abort', x.jobOrder.jobOrderID), RS.OK);
    assert.equal(await byId('Clear', x.jobOrder.jobOrderID), RS.OK);
  }
  assert.equal(await byId('Abort', 'NOPE-1'), RS.UNKNOWN_ID);

  /* Store */
  assert.equal(await withJo('Store', { id: 'T-100', item: 'GIFT-DUO', workCenter: 'WC-ASSY01', quantity: 16 }), RS.OK);
  assert.equal(await withJo('Store', { id: 'T-100', item: 'GIFT-DUO', workCenter: 'WC-ASSY01' }), RS.UNABLE, 'duplicate id');
  assert.equal(await withJo('Store', { id: '', item: 'GIFT-DUO' }), RS.INVALID_REQUEST, 'missing id');
  assert.equal(await withJo('Store', { id: 'T-101', item: 'NO-SUCH-ITEM' }), RS.UNKNOWN_WC, 'unknown material');
  assert.equal(await withJo('Store', { id: 'T-102', item: 'GIFT-DUO', workCenter: 'WC-NOPE' }), RS.UNKNOWN_WC, 'unknown work center');
  /* Update */
  assert.equal(await withJo('Update', { id: 'T-100', item: 'GIFT-DUO', workCenter: 'WC-ASSY01', quantity: 16, priority: 9 }), RS.OK);
  assert.equal(await withJo('Update', { id: 'T-999', item: 'GIFT-DUO' }), RS.UNKNOWN_ID);
  /* Start / RevokeStart */
  assert.equal(await byId('Start', 'T-999'), RS.UNKNOWN_ID);
  assert.equal(await byId('RevokeStart', 'T-100'), RS.INVALID_STATE, 'not released yet');
  assert.equal(await byId('Start', 'T-100'), RS.OK);
  assert.equal(await byId('Start', 'T-100'), RS.INVALID_STATE);
  /* the server itself starts it (AllowedToStart → Running): WC-ASSY01 was freed above */
  await sleep(1200);
  const jr = await call('RequestJobResponseByJobOrderID', [{ dataType: DataType.String, value: 'T-100' }], JOR);
  assert.equal(u64(jr[1].value), RS.OK);
  assert.equal(jr[0].value.jobState[0].stateNumber, 3, 'Running');
  assert.equal(await byId('RevokeStart', 'T-100'), RS.INVALID_STATE, 'already running');
  assert.equal(await byId('Cancel', 'T-100'), RS.INVALID_STATE, 'cannot cancel a running job');
  /* Pause / Resume */
  assert.equal(await byId('Pause', 'T-100'), RS.OK);
  assert.equal(await byId('Pause', 'T-100'), RS.INVALID_STATE);
  const p = await call('RequestJobResponseByJobOrderID', [{ dataType: DataType.String, value: 'T-100' }], JOR);
  assert.deepEqual([p[0].value.jobState[0].stateNumber, p[0].value.jobState[1].stateText.text], [4, 'Suspended']);
  assert.equal(await byId('Resume', 'T-100'), RS.OK);
  assert.equal(await byId('Resume', 'T-100'), RS.INVALID_STATE);
  /* RevokeStart on a released job */
  assert.equal(await withJo('StoreAndStart', { id: 'T-200', item: 'GIFT-DUO', workCenter: 'WC-ASSY01', quantity: 5, priority: 1 }), RS.OK);
  assert.equal(await byId('RevokeStart', 'T-200'), RS.OK, 'released but waiting (WC busy)');
  assert.equal(await byId('Cancel', 'T-200'), RS.OK);
  assert.equal(await byId('Cancel', 'T-200'), RS.UNKNOWN_ID, 'gone after Cancel');
  /* Stop: Running → Ended.Completed; Clear only after the end */
  assert.equal(await byId('Clear', 'T-100'), RS.INVALID_STATE);
  assert.equal(await byId('Stop', 'T-100'), RS.OK);
  assert.equal(await byId('Stop', 'T-100'), RS.INVALID_STATE);
  const ended = await call('RequestJobResponseByJobOrderID', [{ dataType: DataType.String, value: 'T-100' }], JOR);
  assert.deepEqual([ended[0].value.jobState[0].stateNumber, ended[0].value.jobState[1].stateText.text], [5, 'Completed']);
  assert.ok(ended[0].value.materialActuals.some(m => m.materialUse === 'Produced'));
  assert.equal(await byId('Clear', 'T-100'), RS.OK);
  assert.equal(await byId('Clear', 'T-100'), RS.UNKNOWN_ID);
  /* RequestJobResponseByJobOrderState */
  const isaState = async n => c.session.constructExtensionObject(coerceNodeId('ns=2;i=3006'), { stateNumber: n, stateText: { text: '' } });
  const bs = await call('RequestJobResponseByJobOrderState', [{ dataType: DataType.ExtensionObject, arrayType: VariantArrayType.Array, value: [await isaState(3)] }], JOR);
  assert.equal(u64(bs[1].value), RS.OK);
  assert.ok(bs[0].value.length >= 1 && bs[0].value.every(r => r.jobState[0].stateNumber === 3));
  const none = await call('RequestJobResponseByJobOrderState', [{ dataType: DataType.ExtensionObject, arrayType: VariantArrayType.Array, value: [] }], JOR);
  assert.equal(u64(none[1].value), RS.INVALID_REQUEST);
  const unknown = await call('RequestJobResponseByJobOrderID', [{ dataType: DataType.String, value: 'NOPE' }], JOR);
  assert.equal(u64(unknown[1].value), RS.UNKNOWN_ID);
});

test('a stored + started job runs to completion (time acceleration) and the flat mirror follows', async () => {
  assert.equal(await withJo('StoreAndStart', { id: 'T-300', item: 'GIFT-DUO', workCenter: 'WC-ASSY01', quantity: 24, priority: 9 }), RS.OK);
  await api('PUT', '/api/device', { timeFactor: 600 });
  let r;
  for (let i = 0; i < 12; i++) {
    await sleep(500);
    r = (await call('RequestJobResponseByJobOrderID', [{ dataType: DataType.String, value: 'T-300' }], JOR))[0].value;
    if (r.jobState[0].stateNumber === 5) { break; }
  }
  await api('PUT', '/api/device', { timeFactor: 1 });
  assert.equal(r.jobState[0].stateNumber, 5, 'Ended');
  const good = r.materialActuals.find(m => m.materialUse === 'Produced');
  assert.equal(good.quantity, '24');
  assert.ok(good.materialLotID.startsWith('LOT-ASSY01-'), 'lot genealogy: ' + good.materialLotID);
  assert.ok(r.materialActuals.some(m => m.materialUse === 'Consumed' && m.materialDefinitionID === 'PK-GIFTBOX'));
  assert.ok(r.jobResponseData.some(p => p.ID === 'QC.NetWeight'), 'quality results');
  /* the mirror: some slot holds T-300 with State Ended.* and progress 100 */
  const tags = await api('GET', '/api/tags');
  const slot = tags.find(t => /^Job\d+_JobOrderID$/.test(t.id) && t.value === 'T-300');
  assert.ok(slot, 'T-300 has a slot');
  const n = slot.id.slice(3, 5);
  const v = id => tags.find(t => t.id === `Job${n}_${id}`).value;
  assert.match(v('State'), /^Ended\./);
  assert.equal(v('QtyGood'), 24);
  assert.equal(v('Progress'), 100);
  const opc = await read(N(`MES/JobOrders/Slot${n}/QtyGood`));
  assert.equal(opc.value.value, 24);
  assert.ok((await read(N('MES/WorkCenters/WC-ASSY01/OEE'))).statusCode.isGood());
});

test('events: a concrete MesJobOrderStatusEventType on every state change, via the Server object', async () => {
  const sub = ClientSubscription.create(c.session, { requestedPublishingInterval: 100, requestedMaxKeepAliveCount: 20, requestedLifetimeCount: 600, publishingEnabled: true });
  await new Promise(r => sub.on('started', r));
  const filter = constructEventFilter(['EventType', 'Message', 'SourceName', '2:JobState']);
  const item = ClientMonitoredItem.create(sub, { nodeId: 'i=2253', attributeId: AttributeIds.EventNotifier }, { queueSize: 100, filter, discardOldest: true, samplingInterval: 0 }, TimestampsToReturn.Neither);
  const got = [];
  item.on('changed', ev => got.push(ev));
  await sleep(300);
  assert.equal(await withJo('Store', { id: 'T-400', item: 'GIFT-DUO', workCenter: 'WC-ASSY01', quantity: 5 }), RS.OK);
  assert.equal(await byId('Start', 'T-400'), RS.OK);
  assert.equal(await byId('Abort', 'T-400'), RS.OK);
  /* wait for the events asserted below, not a count: a free work center auto-starts the job (Running) between
     AllowedToStart and Aborted, so Aborted can be the third event */
  const has = rx => got.some(e => rx.test(e[1].value?.text || ''));
  for (let i = 0; i < 100 && !(has(/T-400 AllowedToStart/) && has(/T-400 Aborted/)); i++) { await sleep(100); }
  await sub.terminate();
  const msgs = got.map(e => e[1].value?.text);
  assert.ok(msgs.some(m => /T-400 AllowedToStart/.test(m)), JSON.stringify(msgs));
  assert.ok(msgs.some(m => /T-400 Aborted/.test(m)), JSON.stringify(msgs));
  const evType = got[0][0].value.toString();
  assert.ok(evType.startsWith('ns=1;'), 'own concrete subtype: ' + evType);
  const st = got.find(e => /Aborted/.test(e[1].value?.text))[3].value;
  assert.equal(st[0].stateNumber, 6);
  assert.equal(await byId('Clear', 'T-400'), RS.OK);
});

test('variable dispatch path: JSON request, id writes, ReturnStatus and Seq', async () => {
  const seq0 = (await read(N('MES/Dispatch/Seq'))).value.value;
  const w = async (field, value) => {
    const st = await c.session.write({ nodeId: N('MES/Dispatch/' + field), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.String, value } } });
    assert.equal(st.name, 'Good');
    await sleep(50);
    return { rs: u64((await read(N('MES/Dispatch/ReturnStatus'))).value.value), text: (await read(N('MES/Dispatch/ResultText'))).value.value };
  };
  let r = await w('Request', JSON.stringify({ command: 'Store', jobOrder: { jobOrderID: 'D-1', item: 'CASE-TOM-12', quantity: 40, workCenter: 'WC-PACK01' } }));
  assert.equal(r.rs, RS.OK, r.text);
  r = await w('StartJobOrderID', 'D-1');
  assert.equal(r.rs, RS.OK);
  r = await w('StartJobOrderID', 'D-1');
  assert.equal(r.rs, RS.INVALID_STATE);
  r = await w('Request', JSON.stringify({ command: 'Abort', jobOrderID: 'D-1' }));
  assert.equal(r.rs, RS.OK);
  r = await w('Request', 'not json');
  assert.equal(r.rs, RS.INVALID_REQUEST);
  r = await w('CancelJobOrderID', 'NOPE');
  assert.equal(r.rs, RS.UNKNOWN_ID);
  /* the UI path: the core API's write (what Tags → Write does) */
  await api('POST', '/api/tags/Dispatch_Request/write', { value: JSON.stringify({ jobOrderID: 'UI-1', item: 'JAR-TOM-500G', quantity: 120 }) });
  await sleep(50);
  assert.equal(u64((await read(N('MES/Dispatch/ReturnStatus'))).value.value), RS.OK, 'plain job order JSON = StoreAndStart');
  assert.equal((await read(N('MES/Dispatch/LastJobOrderID'))).value.value, 'UI-1');
  assert.equal((await read(N('MES/Dispatch/Seq'))).value.value, seq0 + 7);
  /* read-only mirror variables refuse writes */
  const st = await c.session.write({ nodeId: N('MES/Info/JobOrderCount'), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.UInt16, value: 1 } } });
  assert.notEqual(st.name, 'Good');
});

test('database offline: variables BadResourceUnavailable, methods refuse with bit 35, Info stays readable', async () => {
  await api('POST', '/api/alarms/DB_OFFLINE/raise', {});
  const v = await read(N('MES/WorkCenters/WC-FILL01/QtyGood'));
  assert.equal(v.statusCode.name, 'BadResourceUnavailable');
  assert.equal((await read(`${JOC}-JobOrderList`)).statusCode.name, 'BadResourceUnavailable');
  assert.equal((await read(N('MES/Info/DatabaseOnline'))).value.value, false);
  assert.equal(await byId('Start', 'UI-1'), RS.UNABLE + RS.DB_OFFLINE);
  await api('POST', '/api/alarms/DB_OFFLINE/clear', {});
  assert.ok((await read(N('MES/WorkCenters/WC-FILL01/QtyGood'))).statusCode.isGood());
  assert.equal((await read(N('MES/Info/DatabaseOnline'))).value.value, true);
});

test('protocol errors and latency from device faults', async () => {
  const f = await api('POST', '/api/faults', { target: 'device', type: 'protocolError', params: { rate: 1 } });
  await assert.rejects(read(N('MES/Info/JobOrderCount')), /BadInternalError/);
  await api('DELETE', '/api/faults/' + f.id);
  const l = await api('POST', '/api/faults', { target: 'device', type: 'latency', params: { ms: 400, jitterMs: 0 } });
  const t0 = Date.now();
  await read(N('MES/Info/JobOrderCount'));
  assert.ok(Date.now() - t0 >= 380, 'read delayed');
  await api('DELETE', '/api/faults/' + l.id);
  const clients = await api('GET', '/api/clients');
  assert.ok(clients.some(x => x.protocol === 'OPC UA' && x.requests > 10), 'the client shows up with its requests');
});

test('rename: the new name is visible (Info/SystemName, ApplicationName on GetEndpoints)', async () => {
  await api('PUT', '/api/device', { name: 'MES-MONTERREY-02' });
  await sleep(100);
  assert.equal((await read(N('MES/Info/SystemName'))).value.value, 'MES-MONTERREY-02');
  const probe = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 1 } });
  await probe.connect(url);
  const eps = await probe.getEndpoints();
  /* the forwarded-port URL is advertised too: a client that came in on it gets endpoints for it */
  const viaPublished = await probe.getEndpoints({ endpointUrl: `opc.tcp://localhost:${OPC_PORT + 1}/UA/MES` });
  await probe.disconnect();
  assert.equal(eps[0].server.applicationName.text, 'MES-MONTERREY-02');
  assert.ok(viaPublished.some(e => e.endpointUrl === `opc.tcp://localhost:${OPC_PORT + 1}/UA/MES`), viaPublished.map(e => e.endpointUrl).join(' '));
});

test('power off closes the port; power on brings the server back with the same address space', async () => {
  await c.close();
  const f = await api('POST', '/api/faults', { target: 'device', type: 'powerOff' });
  await sleep(500);
  await assert.rejects(connect({ maxRetry: 0 }));
  await api('DELETE', '/api/faults/' + f.id);
  for (let i = 0; i < 40 && !ctx.app.server.server; i++) { await sleep(100); }
  await sleep(300);
  c = await connect();
  assert.equal(u64((await read(`${JOC}-MaxDownloadableJobOrders`)).value.value), 20);
  assert.ok((await read(N('MES/Info/JobOrderCount'))).value.value > 0, 'jobs survive the power cycle');
});

/* the engine alone, on its own clock */
function engine(settings = {}) {
  const cfg = { ...ctx.sim.cfg.settings, autoSchedule: true, ...settings };
  const clock = { t: 0 };
  const m = new Mes(cfg, { rng: new Rng('7', 'mes'), settings: () => cfg, now: () => clock.t });
  return { m, run: (s, dt = 10) => { for (let i = 0; i < s; i += dt) { clock.t += dt; m.tick(dt); } } };
}

test('a client job stays readable after it ends: the schedule archives its own jobs first', () => {
  const { m, run } = engine();
  m.seed();
  run(600);
  m.storeAndStart({ jobOrderID: 'ERP-1', item: 'GIFT-DUO', workCenter: 'WC-ASSY01', quantity: 5, priority: 9 });
  m.abort('ERP-1');
  run(8 * 3600);
  assert.equal(m.get('ERP-1')?.state, 'Aborted');
  assert.ok(m.list().filter(j => j.state === 'Running').length >= 2, 'the schedule still runs');
  assert.ok(m.jobs.size <= m.maxJobs());
});

test('aborting the job on a broken work center leaves it Down until it is repaired', () => {
  const { m, run } = engine({ autoSchedule: false });
  const events = [];
  m.onEvent = (kind, _job, info) => { if (kind === 'wc') { events.push(info.state); } };
  m.storeAndStart({ jobOrderID: 'A', item: 'GIFT-DUO', workCenter: 'WC-ASSY01', quantity: 5000 });
  const w = m.wc.get('WC-ASSY01');
  w.nextDownAt = 0;
  run(1, 1);
  assert.equal(w.state, 'Down');
  w.downUntil = 100;
  m.abort('A');
  assert.equal(w.state, 'Down');
  run(110);
  assert.deepEqual(events, ['Down', 'Idle'], 'the repair is announced, so WC_DOWN clears');
});

test('job orders with an unreadable date or a quantity below 1 are refused; Update to another item takes its work master', () => {
  const { m } = engine({ autoSchedule: false, autoStart: false });
  for (const bad of [{ startTime: 'tomorrow' }, { endTime: '2026-13-45' }, { quantity: 0.4 }]) {
    assert.equal(m.store({ jobOrderID: 'B', ...bad }).rs, MES_RS.INVALID_REQUEST, JSON.stringify(bad));
  }
  assert.equal(m.store({ jobOrderID: 'B', startTime: '2026-12-24T06:00:00Z', quantity: 1 }).rs, MES_RS.OK);
  const [, other] = m.cfg.items;
  m.update({ jobOrderID: 'B', item: other.id });
  assert.equal(m.get('B').workMasterID, other.workMaster || 'WM-' + other.id);
});

test('a master data change clears the WC_DOWN alarms of the replaced engine', () => {
  ctx.sim.raiseAlarm('WC_DOWN_ASSY01');
  const { workCenters } = ctx.sim.cfg.settings;
  ctx.sim.setSettings({ workCenters: workCenters.map(w => ({ ...w, name: w.name + ' ' })) });
  assert.ok(!ctx.sim.alarms.list().some(a => a.active && a.id === 'WC_DOWN_ASSY01'));
  ctx.sim.setSettings({ workCenters });
});

test('power on while the port is taken: tried again until it is free', async () => {
  await c.close();
  const f = await api('POST', '/api/faults', { target: 'device', type: 'powerOff' });
  const squatter = net.createServer();
  const until = async fn => { for (let i = 0; i < 100; i++) { if (await fn()) { return; } await sleep(100); } assert.fail('timed out: ' + fn); };
  try {
    await until(() => !ctx.app.server.server);
    await until(() => new Promise(r => { squatter.once('error', () => r(false)); squatter.listen(OPC_PORT, () => r(true)); }));
    await api('DELETE', '/api/faults/' + f.id);
    await until(() => ctx.sim.log.entries.some(e => /link change failed: .*EADDRINUSE/.test(e.summary)));
    await new Promise(r => squatter.close(r));
    await until(async () => { try { c = await connect({ maxRetry: 0 }); return true; } catch { return false; } });
  } finally { squatter.close(); }
});

test('asyncua (Python) as an independent client, if installed', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const py = [process.env.SIMS_PYTHON, ...['Scripts/python.exe', 'bin/python'].map(p => new URL('../../../.venv-test/' + p, import.meta.url)).filter(u => fs.existsSync(u)).map(u => fileURLToPath(u)), 'python3', 'python', 'py'].filter(Boolean).find(p => spawnSync(p, ['-c', 'import asyncua'], { encoding: 'utf8' }).status === 0);
  if (!py) { t.skip('Python with asyncua is not installed (pip install asyncua) — skipped'); return; }
  const script = `
import asyncio, sys
from asyncua import Client, ua
async def main():
    async with Client(url=sys.argv[1]) as c:
        await c.load_data_type_definitions()
        joc = c.get_node("${JOC}")
        n = await c.get_node("${JOC}-MaxDownloadableJobOrders").read_value()
        jo = ua.ISA95JobOrderDataType(JobOrderID="PY-1", Priority=5)
        rs = await joc.call_method("2:Store", jo, ua.Variant([], ua.VariantType.LocalizedText))
        print(n, rs)
asyncio.run(main())
`;
  const { execFile } = await import('node:child_process');
  const r = await new Promise(res => execFile(py, ['-c', script, url], { encoding: 'utf8', timeout: 30000 }, (err, stdout, stderr) => res({ status: err ? (err.code ?? 1) : 0, stdout, stderr })));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), /^20 1$/);
});
