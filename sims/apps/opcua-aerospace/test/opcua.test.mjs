/*
 * opcua-aerospace end to end: the app (core + plant runtime + OPC UA server) on a random port, driven
 * by node-opcua's CLIENT the way a gateway would drive it, plus behavior tests under time acceleration.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import * as opcua from 'node-opcua';
import { main } from '../src/main.ts';

const { OPCUAClient, AttributeIds, StatusCodes, DataType, TimestampsToReturn, constructEventFilter } = opcua;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aero-'));
const PORT = 47000 + Math.floor(Math.random() * 1000);
const URL_ = `opc.tcp://localhost:${PORT}/UA/Aerospace`;
const ROOT = 'ns=1;s=ENT-ACME/SITE-WICHITA';
const N = rel => `${ROOT}/${rel}`;
const AC1 = N('AREA-COMPOSITES/LINE-CURE/AC01');
const LAY1 = N('AREA-COMPOSITES/LINE-LAYUP/LAY01');
const CNC1 = N('AREA-MACHINING/LINE-5AXIS/CNC01');
const MES = N('AREA-OPS/LINE-TRACE/MES01');
let ctx, sim;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 10000, step = 100) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { return v; } await sleep(step); } };
const val = id => sim.get(id).value;
const fast = (tf = 3000) => sim.setDevice({ timeFactor: tf, updateMs: 200 });
const slow = () => sim.setDevice({ timeFactor: 1, updateMs: 1000 });
/* every value a tag takes, from the core's change events */
function record(ids) {
  const seen = Object.fromEntries(ids.map(id => [id, [val(id)]]));
  const fn = batch => { for (const v of batch) { if (seen[v.id] && seen[v.id].at(-1) !== v.value) { seen[v.id].push(v.value); } } };
  sim.on('values', fn);
  return { seen, stop: () => sim.off('values', fn) };
}

async function open() {
  const client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 0, initialDelay: 100, maxDelay: 200 }, requestedSessionTimeout: 30000 });
  await client.connect(URL_);
  const session = await client.createSession();
  return { client, session, close: async () => { try { await session.close(); } catch { /* gone */ } try { await client.disconnect(); } catch { /* gone */ } } };
}
const read = (s, nodeId) => s.read({ nodeId, attributeId: AttributeIds.Value });
const portOpen = () => new Promise(r => { const c = net.connect(PORT, '127.0.0.1'); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });

/* the README's "## Fuuz subscriptions" table */
function fuuzRows() {
  const md = fs.readFileSync(new URL('../SIMULATOR.md', import.meta.url), 'utf8');
  const sec = md.split('## Fuuz subscriptions')[1].split('\n## ')[0];
  return sec.split('\n').filter(l => /^\| [a-z0-9_]+ \| `ns=/.test(l)).map(l => {
    const c = l.split('|').map(x => x.trim());
    return { key: c[1], nodeId: c[2].replace(/`/g, ''), type: c[3] };
  });
}

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', OPCUA_ADVERTISED_ENDPOINTS: `opc.tcp://localhost:${PORT + 1}/UA/Aerospace` }, handleSignals: false, protocolPort: PORT });
  sim = ctx.sim;
  /* deterministic tests: no random breakdowns or tag faults unless a test turns them on */
  sim.setSettings({ plant: { ...sim.cfg.settings.plant, breakdowns: false } });
  sim.setRandomFaults([]);
});
after(async () => { await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('identity: namespace, BuildInfo, endpoints (security None, advertised mapped URL)', async () => {
  const c = await open();
  try {
    assert.equal((await read(c.session, 'i=2255')).value.value[1], 'urn:plant-sims:opcua-aerospace');
    assert.equal((await read(c.session, 'i=2261')).value.value, 'AERO-WICHITA-01');
    assert.equal((await read(c.session, 'i=2263')).value.value, 'ACME Aerostructures');
    const eps = await c.client.getEndpoints();
    assert.ok(eps.every(e => e.securityPolicyUri.endsWith('#None')));
    const mapped = `opc.tcp://localhost:${PORT + 1}/UA/Aerospace`;
    assert.ok((await c.client.getEndpoints({ endpointUrl: mapped })).some(e => e.endpointUrl === mapped));
  } finally { await c.close(); }
});

test('browse the site tree; analog items with EURange', async () => {
  const c = await open();
  try {
    const names = (await c.session.browse(ROOT)).references.map(r => r.browseName.name);
    for (const a of ['AREA-COMPOSITES', 'AREA-MACHINING', 'AREA-QUALITY', 'AREA-ASSEMBLY', 'AREA-OPS', 'AREA-UTILITIES', 'Alarms']) { assert.ok(names.includes(a), 'has ' + a); }
    const dv = await read(c.session, AC1 + '/LagTC');
    assert.equal(dv.statusCode, StatusCodes.Good);
    assert.equal(dv.value.dataType, DataType.Float);
    assert.ok((await c.session.browse(AC1 + '/LagTC')).references.some(r => r.browseName.name === 'EURange'));
    const umati = (await c.session.browse(CNC1 + '/Monitoring')).references.map(r => r.browseName.name);
    assert.deepEqual(umati.sort(), ['Channel1', 'MachineTool', 'Spindle1']);
  } finally { await c.close(); }
});

test('Fuuz subscriptions: every README node id, one session and one subscription each, like the gateway', async () => {
  const rows = fuuzRows();
  assert.ok(rows.length >= 14 && rows.length <= 18, rows.length + ' rows');
  assert.equal(new Set(rows.map(r => r.key)).size, rows.length, 'unique keys');
  const conns = [];
  try {
    for (const r of rows) {
      const c = await open(); conns.push(c);
      const sub = await c.session.createSubscription2({ requestedPublishingInterval: 250, publishingEnabled: true, requestedLifetimeCount: 100, requestedMaxKeepAliveCount: 10 });
      const mi = await sub.monitor({ nodeId: r.nodeId, attributeId: AttributeIds.Value }, { samplingInterval: 250, queueSize: 5, discardOldest: true }, TimestampsToReturn.Both);
      const dv = await new Promise((res, rej) => { mi.once('changed', res); mi.once('err', rej); setTimeout(() => rej(new Error('no notification for ' + r.key)), 5000); });
      assert.equal(dv.statusCode, StatusCodes.Good, r.key);
      assert.equal(DataType[dv.value.dataType], r.type, `${r.key} data type`);
      assert.equal(dv.value.arrayType, opcua.VariantArrayType.Scalar, r.key + ' scalar');
    }
  } finally { for (const c of conns) { await c.close(); } }
});

test('writes: FeedOverride is writable, a process value is BadNotWritable', async () => {
  const c = await open();
  try {
    const ok = await c.session.write({ nodeId: CNC1 + '/Monitoring/Channel1/FeedOverride', attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Float, value: 90 } } });
    assert.equal(ok, StatusCodes.Good);
    assert.equal(val('CNC1_FeedOverride'), 90);
    await c.session.write({ nodeId: CNC1 + '/Monitoring/Channel1/FeedOverride', attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Float, value: 100 } } });
    const ro = await c.session.write({ nodeId: AC1 + '/LagTC', attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Float, value: 1 } } });
    assert.equal(ro, StatusCodes.BadNotWritable);
    assert.ok(sim.clients.list().some(x => x.protocol === 'OPC UA' && x.requests > 0));
  } finally { await c.close(); }
});

test('cure cycle: AC01 goes through every phase of the 8552 recipe, temperatures and pressure follow, parts move on', async () => {
  const rec = record(['AC1_Phase', 'AC1_CycleCount', 'CNC1_PartsProduced', 'TRACE_ShippedCount', 'LAY1_PlyCount']);
  let maxLag = 0, maxP = 0;
  const watch = batch => { for (const v of batch) { if (v.id === 'AC1_LagTC') { maxLag = Math.max(maxLag, v.value); } if (v.id === 'AC1_Pressure') { maxP = Math.max(maxP, v.value); } } };
  sim.on('values', watch);
  try {
    assert.ok(await until(() => val('AC1_RecipeId') === 'ACM-CURE-8552-B', 3000), 'AC01 cures the seeded 8552 skins: ' + val('AC1_RecipeId'));
    fast();
    assert.ok(await until(() => val('AC1_CycleCount') >= 1, 60000), 'a cure completes');
    const phases = rec.seen.AC1_Phase;
    const order = [1, 2, 4, 5, 6, 7, 8, 9, 10, 11];
    let i = 0; for (const p of phases) { if (p === order[i]) { i++; } }
    assert.equal(i, order.length, 'phase order ' + phases.join(','));
    assert.ok(maxLag >= 175 && maxLag < 186, 'lagging TC reached the 180 °C band: ' + maxLag);
    assert.ok(maxP > 98 && maxP < 103, 'pressure ~100 psig: ' + maxP);
    assert.equal(val('AC1_CureDeviation'), false);
    assert.ok(await until(() => val('CNC1_PartsProduced') + val('CNC2_PartsProduced') >= 2 && val('TRACE_ShippedCount') >= 1, 60000), 'machining and shipping count up');
    assert.ok(Math.max(...rec.seen.LAY1_PlyCount) >= 30, 'AFP ply count climbs to 32');
  } finally { sim.off('values', watch); rec.stop(); slow(); }
});

test('limit alarm trips and clears: cleanroom temperature holds layup (mirror over OPC UA, A&C event)', async () => {
  const c = await open();
  try {
    const sub = await c.session.createSubscription2({ requestedPublishingInterval: 100, publishingEnabled: true, requestedLifetimeCount: 100, requestedMaxKeepAliveCount: 10 });
    const ev = await sub.monitor({ nodeId: 'i=2253', attributeId: AttributeIds.EventNotifier }, { queueSize: 100, filter: constructEventFilter(['SourceName', 'ConditionName', 'Severity']), discardOldest: true }, 0);
    const events = []; ev.on('changed', f => events.push(f.map(x => x.value)));
    await sleep(300);
    fast(300);
    const f = sim.injectFault({ target: 'CR_Temp', type: 'offset', params: { value: 4 } });
    const A = N('Alarms/CR_Temp_hi');
    assert.ok(await until(async () => (await read(c.session, A + '/Active')).value.value === true, 10000), 'mirror Active');
    assert.ok(await until(async () => (await read(c.session, N('AREA-OPS/LINE-SCADA/ALM01/ActiveAlarmCode'))).value.value === 'CR_TEMP_HI', 5000), 'alarm summary shows it');
    assert.ok(await until(async () => (await read(c.session, LAY1 + '/State')).value.value === 4, 5000), 'LAY01 Held');
    assert.match((await read(c.session, LAY1 + '/StateText')).value.value, /Held: Cleanroom above 24/);
    assert.ok(await until(() => events.some(e => e[1] === 'CR_Temp_hi' && e[0] === 'AREA-COMPOSITES'), 5000), 'A&C event from the area');
    sim.clearFault(f.id);
    assert.ok(await until(async () => (await read(c.session, A + '/Active')).value.value === false, 10000), 'clears');
    assert.ok(await until(async () => (await read(c.session, LAY1 + '/State')).value.value !== 4, 5000), 'layup resumes');
    await sub.terminate();
  } finally { slow(); await c.close(); }
});

test('scenario: autoclave heater fault in the cure dwell = cure deviation, NCRs and MRB hold at unload', async () => {
  fast();
  try {
    /* wait for AC01 to be in a cure dwell */
    assert.ok(await until(() => val('AC1_Phase') === 8 && val('AC1_DwellElapsedMin') > 5, 90000), 'AC01 in CureDwell');
    const ncr0 = val('TRACE_NCRTotal');
    sim.setDevice({ timeFactor: 300 });
    sim.runScenario('autoclave-heater-fault');
    assert.ok(await until(() => val('AC1_State') === 4, 5000), 'AC01 Held');
    assert.ok(await until(() => val('AC1_OutOfSpec') === true, 10000), 'out of spec as the part cools');
    assert.ok(sim.alarms.list().some(a => a.active && a.code === 'AC1_CURE_OOS'), 'AC1_CURE_OOS alarm');
    assert.equal(val('AC1_CureDeviation'), true);
    assert.match(val('AC1_DeviationText'), /outside 180/);
    const serials = val('AC1_PartSerials').split(',');
    sim.stopScenario('autoclave-heater-fault');
    sim.clearAlarm('AC1_HEATER_FAULT');
    fast();
    assert.ok(await until(() => val('TRACE_NCRTotal') >= ncr0 + serials.length, 60000), 'one NCR per part in the load');
    assert.ok(val('TRACE_MRBHold') >= 1);
    assert.match(val('TRACE_LastNCR'), /Cure deviation CL-1/);
    assert.equal(ctx.runtime.mrb.filter(m => serials.includes(m.part.serial)).length, serials.length, 'the load is on MRB hold');
  } finally { slow(); }
});

test('fault with MTBF: a random breakdown takes a CNC Down (umati channel Interrupted), then it is repaired', async () => {
  sim.setSettings({ plant: { ...sim.cfg.settings.plant, breakdowns: true, mtbfScale: 0.002 } });
  const rec = record(['CNC1_State', 'CNC2_State', 'CNC1_ChannelState', 'CNC2_ChannelState', 'CNC1_ProgramState', 'CNC2_ProgramState']);
  const raised = [];
  const fn = e => { if (e.op === 'raised' && /^CNC\d_TOOL_BREAK$/.test(e.alarm.id)) { raised.push(e.alarm.id); } };
  sim.on('alarm', fn);
  fast(600);
  try {
    assert.ok(await until(() => raised.length > 0, 60000), 'a tool break was raised by the MTBF clock');
    const k = raised[0].slice(0, 4);
    assert.ok(await until(() => rec.seen[k + '_State'].includes(5), 5000), 'unit Down');
    assert.ok(rec.seen[k + '_ProgramState'].includes(3), 'program Interrupted');
    assert.ok(rec.seen[k + '_ChannelState'].includes(1), 'channel Interrupted');
    sim.setSettings({ plant: { ...sim.cfg.settings.plant, breakdowns: false, mtbfScale: 1 } });
    assert.ok(await until(() => !sim.alarms.list().some(a => a.active && /TOOL_BREAK/.test(a.id)), 30000), 'repaired: alarm cleared by the runtime');
  } finally { sim.off('alarm', fn); rec.stop(); slow(); sim.setSettings({ plant: { ...sim.cfg.settings.plant, breakdowns: false, mtbfScale: 1 } }); }
});

test('scenario: prepreg out-life expires, layup holds, a new lot is issued', async () => {
  const lot0 = val('PREPREG_MaterialLot');
  fast(2000);
  try {
    sim.runScenario('prepreg-outlife');
    assert.ok(await until(() => val('PREPREG_OutTimeH') >= 720, 30000), 'out-time crosses 720 h: ' + val('PREPREG_OutTimeH'));
    assert.ok(await until(() => sim.alarms.list().some(a => a.active && a.code === 'PREPREG_OUTLIFE_EXPIRED'), 5000), 'expired alarm');
    assert.ok(await until(() => val('LAY1_State') === 4 && /out-life/.test(val('LAY1_StateText')), 5000), 'AFP held');
    assert.ok(await until(() => val('PREPREG_MaterialLot') !== lot0 && val('PREPREG_OutTimeH') < 5, 20000), 'new lot');
    assert.ok(await until(() => !sim.alarms.list().some(a => a.active && a.code === 'PREPREG_OUTLIFE_EXPIRED'), 5000), 'alarm clears');
  } finally { slow(); }
});

test('traceability: FAI completes at the CMM; a fixture shift written over OPC UA fails KC-07 and drops Cpk', async () => {
  const rec = record(['TRACE_FAIStatus']);
  const c = await open();
  fast();
  try {
    assert.ok(await until(() => rec.seen.TRACE_FAIStatus.includes('Complete'), 90000), 'AS9102 FAI complete: ' + rec.seen.TRACE_FAIStatus.join(','));
    const failed0 = val('CMM1_Failed');
    const w = await c.session.write({ nodeId: CNC1 + '/FixtureOffset', attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Float, value: 0.85 } } });
    assert.equal(w, StatusCodes.Good);
    assert.ok(await until(() => val('CMM1_Failed') > failed0, 90000), 'a CNC01 part fails at the CMM');
    assert.ok(await until(() => val('CMM1_KCCpk') < 1.33, 60000), 'Cpk below 1.33: ' + val('CMM1_KCCpk'));
    assert.ok(sim.alarms.list().some(a => a.active && a.code === 'CMM_KC07_CPK_LOW'));
    assert.ok(ctx.runtime.mrb.some(m => /^CMM/.test(m.text)) || val('TRACE_NCRTotal') > 0);
  } finally {
    await c.session.write({ nodeId: CNC1 + '/FixtureOffset', attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Float, value: 0 } } });
    rec.stop(); slow(); await c.close();
  }
});

test('device faults: protocol errors, comm loss and power off over OPC UA', async () => {
  let c = await open();
  const LAG = AC1 + '/LagTC';
  try {
    let f = sim.injectFault({ target: 'device', type: 'protocolError', params: { rate: 1 } });
    assert.equal((await read(c.session, LAG)).statusCode, StatusCodes.BadCommunicationError);
    sim.clearFault(f.id);
    assert.equal((await read(c.session, LAG)).statusCode, StatusCodes.Good);
    f = sim.injectFault({ target: 'device', type: 'commLoss' });
    await sleep(300);
    assert.equal(await portOpen(), false, 'listener closed during comm loss');
    sim.clearFault(f.id);
    await sleep(300);
    await c.close();
    c = await until(async () => { try { return await open(); } catch { return null; } }, 10000, 300);
    assert.equal((await read(c.session, LAG)).statusCode, StatusCodes.Good, 'reconnects');
    await c.close();
    f = sim.injectFault({ target: 'device', type: 'powerOff' });
    assert.ok(await until(async () => !(await portOpen()), 5000), 'port closed');
    sim.clearFault(f.id);
    assert.ok(await until(() => portOpen(), 10000), 'port open again');
    c = await open();
    assert.equal((await read(c.session, LAG)).statusCode, StatusCodes.Good);
  } finally { await c.close(); }
});

test('a scrapped first article hands the FAI to the next part at the CMM; clearing the bag leak alarm by hand mends the bag', async () => {
  const rt = ctx.runtime;
  const cmm = rt.units.find(u => u.key === 'CMM1');
  const wo = { ...rt.wo, id: 'WO-TEST', faiSerial: 'X-1', faiStatus: 'Failed' };
  const part = serial => ({ serial, def: rt.wo.def, wo: wo.id, woRef: wo, fai: serial === 'X-1', history: [], ncrs: 0, queuedAt: 0 });
  const { mrb, queues } = rt, chance = rt.rng.chance, before = [cmm.part, cmm.phase, cmm.phaseT, cmm.total];
  try {
    rt.mrb = [{ part: part('X-1'), id: 'NCR-T', text: 'CMM: out', next: null, until: 0 }];
    rt.rng.chance = () => true;
    rt.mrbTick();
    assert.equal(wo.faiSerial, '', 'scrapped');
    rt.queues = { ...queues, cmm: [part('X-2')] };
    cmm.tryStart();
    assert.equal(wo.faiSerial, 'X-2');
    assert.equal(cmm.total, rt.wo.def.faiFeatures, 'measured as a first article');
  } finally { rt.mrb = mrb; rt.queues = queues; rt.rng.chance = chance; [cmm.part, cmm.phase, cmm.phaseT, cmm.total] = before; }
  const ac = rt.units.find(u => u.key === 'AC2');
  sim.raiseAlarm('AC2_BAG_LEAK');
  assert.equal(ac.bagLeak, true);
  sim.clearAlarm('AC2_BAG_LEAK');
  assert.equal(ac.bagLeak, false);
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
