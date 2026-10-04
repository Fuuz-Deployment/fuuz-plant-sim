/*
 * Scripted MES run (agent E): a node-opcua client plays the coil module's coilCommandDispatch.
 *
 * The sim runs steel-processing size S on its own ports (4950 / 4951). RF02 and SL01 are switched
 * to mesDriven through the control API, then driven ONLY by writing PLC/Cmd/Request over OPC UA,
 * exactly as the Phase F commandTemplates will render it:
 *   { seq, code, type, payload }   (seq = LastSeq + 1, code = the CoilLineCommand code)
 * Facts are read from a subscription on PLC/Facts/Ring (what gateway subscription B sees).
 *
 * RF02: (CoilOff of the autonomous coil) → SelectTooling T-TRIM → CoilOn (COIL-048-PM-CHAR lot)
 *       → LoadJob TEST-WO-2101 → LoadCutLine 1 (6.5 m x 18) → jam injected mid-run
 *       → CutLineDone → LoadCutLine 2 (4.2 m x 22) → CutLineDone → CompleteJob → CoilOff
 * SL01: a multi-job slit run (contract v1.2): SelectTooling T-SLIT → CoilOn TEST-1250GV-001
 *       → LoadSlitPattern (TEST-WO-2301 2 x 300, -2302 1 x 200, -2303 2 x 150) → drops until the
 *       master is used up → SlitRunDone → CoilEnd; then a 12 t master (several drops) with
 *       TEST-WO-2304 1 x 400 and -2305 2 x 300 → CoilOff (no-op)
 *
 * Asserts: an ack fact for every command, Count pieces per cut line == quantity, Stop (JAM) /
 * Resume around the jam, SlitCoil per strand per drop, SlitTrim per drop, weights summing to the
 * master, Count facts carrying slitRunCode, fact ids <WU>:<seq> strictly increasing and contiguous.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../../sim/src/main.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const opcua = createRequire(path.join(ROOT, 'sim', 'package.json'))('node-opcua');
const { OPCUAClient, MessageSecurityMode, SecurityPolicy, AttributeIds, DataType, StatusCodes, ClientSubscription, ClientMonitoredItem, TimestampsToReturn } = opcua;

const OPC_PORT = Number(process.env.E_OPC_PORT || 4950), API_PORT = Number(process.env.E_API_PORT || 4951);
const API = 'http://localhost:' + API_PORT;
const ENDPOINT = 'opc.tcp://localhost:' + OPC_PORT + '/UA/PlantSim';
const WU = {
  RF02: 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF02/RF02',
  SL01: 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-SLIT/WC-SL01/SL01'
};
const nid = (wu, p) => 'ns=1;s=' + WU[wu] + '/' + p;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const post = async (p, body) => { const r = await fetch(API + p, { method: 'POST', body: JSON.stringify(body) }); const j = await r.json(); if (r.status >= 400) { throw new Error(p + ': ' + j.error); } return j; };
const get = async p => (await fetch(API + p)).json();

let srv, client, session, sub, tmp;
const facts = { RF02: new Map(), SL01: new Map() };   /* fact id → fact, as seen through the ring subscription */
let cmdNo = 9000;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plant-sim-e-'));
  srv = await startServer({ plantRoot: ROOT, stateFile: path.join(tmp, 'plant.json'), opcuaPort: OPC_PORT, controlPort: API_PORT, qdbHttp: null, defaults: { type: null }, logger: () => {} });
  /* no random failures, minor stops or sensor faults: the only stop in the run is the injected jam */
  await post('/params', { faultRate: 0 });
  await post('/plant', { type: 'steel-processing', size: 'S', seed: 41, timeFactor: 120, faultRate: 0 });
  client = OPCUAClient.create({ applicationName: 'plant-sim-agent-e-mes', securityMode: MessageSecurityMode.None, securityPolicy: SecurityPolicy.None, endpointMustExist: false, connectionStrategy: { maxRetry: 3, initialDelay: 200 } });
  await client.connect(ENDPOINT);
  session = await client.createSession();
  sub = ClientSubscription.create(session, { requestedPublishingInterval: 100, requestedMaxKeepAliveCount: 20, requestedLifetimeCount: 600, maxNotificationsPerPublish: 200, publishingEnabled: true, priority: 1 });
  for (const wu of Object.keys(WU)) {
    const mi = ClientMonitoredItem.create(sub, { nodeId: nid(wu, 'PLC/Facts/Ring'), attributeId: AttributeIds.Value }, { samplingInterval: 50, discardOldest: false, queueSize: 1000 }, TimestampsToReturn.Both);
    mi.on('changed', dv => { for (const f of JSON.parse(dv.value.value || '[]')) { facts[wu].set(f.id, f); } });
  }
  await sleep(500);
});

after(async () => {
  try { await sub?.terminate(); } catch { /* ignore */ }
  try { await session?.close(); await client?.disconnect(); } catch { /* ignore */ }
  await srv?.stop();
  if (tmp) { fs.rmSync(tmp, { recursive: true, force: true }); }
});

const read = async (wu, p) => (await session.read({ nodeId: nid(wu, p), attributeId: AttributeIds.Value })).value.value;
const waitFor = async (what, fn, ms = 60000) => {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { throw new Error('timed out waiting for ' + what); } await sleep(50); }
};
const sorted = wu => [...facts[wu].values()].sort((a, b) => a.seq - b.seq);
const factAfter = (wu, seq0, pred) => sorted(wu).find(f => f.seq > seq0 && pred(f));

/* one command, exactly as the commandTemplates render it: { seq, code, type, payload } into PLC/Cmd/Request */
const sent = { RF02: [], SL01: [] };
async function command(wu, type, payload) {
  const seq = (await read(wu, 'PLC/Cmd/LastSeq')) + 1;
  const code = 'CMD-' + String(++cmdNo).padStart(6, '0');
  const body = JSON.stringify({ seq, code, type, payload });
  const w = await session.write({ nodeId: nid(wu, 'PLC/Cmd/Request'), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.String, value: body } } });
  assert.equal(w.value, StatusCodes.Good.value, type + ' write');
  const res = JSON.parse(await read(wu, 'PLC/Cmd/LastResult'));
  assert.equal(res.seq, seq);
  assert.equal(res.status, 'Acknowledged', type + ' refused: ' + res.message);
  sent[wu].push({ seq, code, type, payload });
  return { seq, code };
}

function assertFactStream(wu, fromSeq) {
  const all = sorted(wu).filter(f => f.seq > fromSeq);
  for (let k = 1; k < all.length; k++) { assert.equal(all[k].seq, all[k - 1].seq + 1, wu + ': fact seq contiguous at ' + all[k].id); }
  for (const f of all) {
    assert.equal(f.id, wu + ':' + f.seq);
    assert.equal(f.workUnit, wu);
    assert.match(f.occurredAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  }
  for (let k = 1; k < all.length; k++) { assert.ok(all[k].occurredAt >= all[k - 1].occurredAt, 'occurredAt never goes back'); }
  /* the ring subscription saw everything the PLC emitted (nothing lost between 100 ms snapshots) */
  return all;
}

function assertAcks(wu, all) {
  for (const c of sent[wu]) {
    const acks = all.filter(f => (f.type === 'CommandAck' || f.type === 'CommandFailed') && f.payload.commandSeq === c.seq);
    assert.equal(acks.length, 1, c.type + ' seq ' + c.seq + ': exactly one ack fact');
    assert.equal(acks[0].type, 'CommandAck', c.type);
    assert.equal(acks[0].payload.commandCode, c.code);
  }
}

function countsBySeq(all, wo) {
  const out = {};
  for (const f of all.filter(x => x.type === 'Count' && x.payload.workOrderNumber === wo)) {
    assert.equal(f.payload.postingKey, f.id, 'postingKey = fact id');
    out[f.payload.sequence] = (out[f.payload.sequence] || 0) + f.payload.pieces;
  }
  return out;
}

/* Shift breaks (06/14/22 starts, 30 min mid-shift = 09:45, 17:45, 01:45 America/Detroit) put the line
   in PlannedDown, which would mask the injected jam. Before a timed section, skip past a break that
   would start inside it. */
const BREAKS_MIN = [9 * 60 + 45, 17 * 60 + 45, 1 * 60 + 45];
const localMin = iso => { const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Detroit', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(iso)); return Number(p.find(x => x.type === 'hour').value) * 60 + Number(p.find(x => x.type === 'minute').value); };
async function clearOfBreaks(windowMin) {
  const now = localMin((await get('/state')).simTime);
  const next = Math.min(...BREAKS_MIN.map(b => (b - now + 1440) % 1440));
  const inBreak = BREAKS_MIN.some(b => (now - b + 1440) % 1440 < 30);
  if (next > windowMin && !inBreak) { return; }
  const wait = inBreak ? 0 : next;
  await post('/params', { timeFactor: 600 });
  const target = (now + wait + 32) % 1440;
  await waitFor('past the shift break', async () => { const m = localMin((await get('/state')).simTime); return ((m - target + 1440) % 1440) < 600; }, 120000);
}

async function clearAutonomousCoil(wu) {
  await post('/machines/' + wu + '/mode', { mode: 'mesDriven' });
  /* the mode switch shows on the wire at the next standard-tag sample (1 sim-s), not at once */
  await waitFor(wu + ' Status/Mode MesDriven', async () => (await read(wu, 'Status/Mode')) === 'MesDriven', 10000);
  if (await read(wu, 'Status/UowId')) { await command(wu, 'CoilOff', {}); }
  assert.equal(await read(wu, 'Status/UowId'), '');
}

test('RF02 driven over OPC UA: tooling, coil, job, two cut lines with a jam, complete, coil off', async () => {
  const wu = 'RF02';
  const seq0 = await read(wu, 'PLC/Facts/Seq');
  await clearAutonomousCoil(wu);
  const good0 = await read(wu, 'Status/GoodCount');
  await waitFor('RF02 waiting for the MES', async () => (await read(wu, 'Status/Reason')) === 'WAIT_JOB');

  await post('/params', { timeFactor: 600 });
  await command(wu, 'SelectTooling', { toolingCode: 'T-TRIM' });
  const tc = await waitFor('ToolingChanged', () => factAfter(wu, seq0, f => f.type === 'ToolingChanged'));
  assert.equal(tc.payload.toolingCode, 'T-TRIM');

  await command(wu, 'CoilOn', { lotNumber: 'TEST-048CH-001', materialCode: 'COIL-048-PM-CHAR', weightKg: 5600, thicknessMm: 0.48, widthMm: 1200 });
  assert.equal(await read(wu, 'Status/UowId'), 'TEST-048CH-001');
  await command(wu, 'LoadJob', { workOrderNumber: 'TEST-WO-2101', productCode: 'TRIM-048-CHAR', productionExecutionCode: 'PE-TEST-2101' });
  assert.equal(await read(wu, 'Status/JobId'), 'TEST-WO-2101');
  /* the coil change runs first (Changeover, COIL-CHANGE); then keep a break-free hour for the cut lines */
  await waitFor('coil set up', async () => (await read(wu, 'Status/Reason')) === 'WAIT_JOB');
  await clearOfBreaks(60);
  await waitFor('RF02 waiting for a cut line', async () => (await read(wu, 'Status/Reason')) === 'WAIT_JOB');
  await post('/params', { timeFactor: 600 });
  await command(wu, 'LoadCutLine', { workOrderNumber: 'TEST-WO-2101', sequence: 1, lengthM: 6.5, quantity: 18 });
  assert.equal(await read(wu, 'Status/CutLineSeq'), 1);

  /* coil change + thread run fast; slow down once the line is running so the jam lands mid cut line */
  await waitFor('RF02 Running', async () => (await read(wu, 'Status/StateName')) === 'Running');
  await post('/params', { timeFactor: 20 });
  const fSeqBeforeJam = await read(wu, 'PLC/Facts/Seq');
  await post('/scenarios/inject', { machine: wu, failureMode: 'stripMistrack', startP: 1 });
  const stop = await waitFor('Stop (JAM)', () => factAfter(wu, fSeqBeforeJam, f => f.type === 'Stop'));
  assert.equal(stop.payload.reasonHint, 'JAM');
  assert.equal(stop.payload.state, 'Fault');
  await post('/params', { timeFactor: 600 });
  const resume = await waitFor('Resume', () => factAfter(wu, stop.seq, f => f.type === 'Resume'));
  const done1 = await waitFor('CutLineDone 1', () => factAfter(wu, seq0, f => f.type === 'CutLineDone' && f.payload.sequence === 1));
  assert.ok(stop.seq < resume.seq && resume.seq < done1.seq, 'Stop / Resume inside cut line 1');
  assert.deepEqual([done1.payload.workOrderNumber, done1.payload.pieces], ['TEST-WO-2101', 18]);
  await waitFor('RF02 back to WAIT_JOB', async () => (await read(wu, 'Status/Reason')) === 'WAIT_JOB');

  await command(wu, 'LoadCutLine', { workOrderNumber: 'TEST-WO-2101', sequence: 2, lengthM: 4.2, quantity: 22 });
  const done2 = await waitFor('CutLineDone 2', () => factAfter(wu, seq0, f => f.type === 'CutLineDone' && f.payload.sequence === 2));
  assert.equal(done2.payload.pieces, 22);
  await command(wu, 'CompleteJob', { workOrderNumber: 'TEST-WO-2101' });
  assert.equal(await read(wu, 'Status/JobId'), '');
  await command(wu, 'CoilOff', {});
  const coilEnd = await waitFor('CoilEnd', () => factAfter(wu, seq0, f => f.type === 'CoilEnd'));
  assert.equal(coilEnd.payload.lotNumber, 'TEST-048CH-001');
  /* 5600 kg of 0.48 x 1200 is about 1239 m; 117 + 92.4 m cut + 6 m thread → about 1023 m (4.5 t) back to stock */
  assert.ok(coilEnd.payload.remainingKg > 4400 && coilEnd.payload.remainingKg < 4700, 'remainingKg ' + coilEnd.payload.remainingKg);
  await post('/params', { timeFactor: 120 });
  await sleep(300);

  const all = assertFactStream(wu, seq0);
  assertAcks(wu, all);
  assert.deepEqual(countsBySeq(all, 'TEST-WO-2101'), { 1: 18, 2: 22 }, 'Count pieces per cut line == quantity');
  assert.equal((await read(wu, 'Status/GoodCount')) - good0, 40, 'GoodCount growth == counted pieces');
  /* the API's fact history agrees with what the subscription saw */
  const api = (await get('/facts?machine=RF02&sinceSeq=' + seq0 + '&limit=2000')).filter(f => f.seq <= all[all.length - 1].seq);
  assert.deepEqual(api.map(f => f.id), all.map(f => f.id));
  const summary = Object.entries(all.reduce((a, f) => ({ ...a, [f.type]: (a[f.type] || 0) + 1 }), {}));
  console.log('RF02 facts:', JSON.stringify(Object.fromEntries(summary)), 'Stop/Resume', stop.id, '→', resume.id);
});

/* One slit run on the mounted master, driven as coil module 351 does it, then checked fact by fact. */
async function slitRun(wu, seq0, { lotNumber, masterKg, runCode, lanes }) {
  const used = lanes.reduce((a, l) => a + l.widthMm * l.coilsAcross, 0);
  const strands = lanes.reduce((a, l) => a + l.coilsAcross, 0);
  await command(wu, 'CoilOn', { lotNumber, materialCode: 'COIL-1250-GALV-060', weightKg: masterKg, thicknessMm: 0.6, widthMm: 1250 });
  await command(wu, 'LoadSlitPattern', { runCode, masterWidthMm: 1250, usedWidthMm: used, trimWidthMm: 1250 - used, lanes });
  await waitFor(wu + '-HEAD/Mults = ' + strands, async () => (await read(wu, 'SL01-HEAD/Mults')) === strands, 10000);
  const done = await waitFor('SlitRunDone ' + runCode, () => factAfter(wu, seq0, f => f.type === 'SlitRunDone' && f.payload.runCode === runCode), 90000);
  /* the run uses the master up: the PLC takes it off and reports CoilEnd */
  const coilEnd = await waitFor('CoilEnd ' + lotNumber, () => factAfter(wu, seq0, f => f.type === 'CoilEnd' && f.payload.lotNumber === lotNumber));
  assert.ok(coilEnd.payload.remainingKg < 1, 'remainingKg ' + coilEnd.payload.remainingKg);
  await sleep(200);

  const all = sorted(wu).filter(f => f.seq > seq0);
  const coils = all.filter(f => f.type === 'SlitCoil' && f.payload.runCode === runCode);
  const trims = all.filter(f => f.type === 'SlitTrim' && f.payload.runCode === runCode);
  const drops = trims.length;
  assert.ok(drops >= 1, 'at least one drop');
  assert.equal(coils.length, strands * drops, 'one SlitCoil per strand per drop');
  const strandLane = lanes.flatMap(l => Array(l.coilsAcross).fill(l));
  for (let d = 0; d < drops; d++) {
    const drop = coils.slice(d * strands, (d + 1) * strands);
    assert.deepEqual(drop.map(f => f.payload.strand), strandLane.map((_, k) => k + 1), 'strands 1..' + strands + ' in drop ' + (d + 1));
    drop.forEach((f, k) => {
      const lane = strandLane[k];
      assert.deepEqual([f.payload.laneSequence, f.payload.workOrderNumber, f.payload.widthMm], [lane.sequence, lane.workOrderNumber, lane.widthMm]);
      assert.equal(f.payload.postingKey, f.id);
      assert.equal(f.payload.lengthM, drop[0].payload.lengthM, 'all strands of a drop have the same length');
    });
    /* the drop's trim fact follows its strands */
    assert.ok(trims[d].seq > drop[strands - 1].seq);
  }
  for (const t of trims) { assert.equal(t.payload.postingKey, t.id); }
  const kg = l => l.reduce((a, f) => a + f.payload.weightKg, 0);
  const total = kg(coils) + kg(trims);
  assert.ok(Math.abs(total - masterKg) < 0.01 * (coils.length + trims.length) + 0.5, 'slit + trim ' + total.toFixed(2) + ' kg vs master ' + masterKg);
  assert.ok(Math.abs(kg(trims) / masterKg - (1250 - used) / 1250) < 0.002, 'trim share = trim width share');
  for (const lane of lanes) {
    const laneCoils = coils.filter(f => f.payload.laneSequence === lane.sequence);
    assert.ok(Math.abs(kg(laneCoils) / masterKg - lane.widthMm * lane.coilsAcross / 1250) < 0.002, 'lane ' + lane.sequence + ' weight share');
    const dl = done.payload.lanes.find(x => x.sequence === lane.sequence);
    assert.equal(dl.producedCoils, lane.coilsAcross * drops);
    assert.ok(Math.abs(dl.producedKg - kg(laneCoils)) < 0.01, 'SlitRunDone lane kg');
  }
  /* Count facts during the run carry slitRunCode (the ingest must not post them to 320: 352 already posts the slit coils) */
  const counts = all.filter(f => f.type === 'Count' && f.payload.slitRunCode === runCode);
  assert.equal(counts.reduce((a, f) => a + f.payload.pieces + f.payload.scrapPieces, 0), coils.length, 'Count pieces + scrap == slit coils');
  assert.equal(counts.reduce((a, f) => a + f.payload.pieces, 0), coils.filter(f => f.payload.good).length, 'good pieces == good slit coils');
  console.log('SL01 run', runCode, 'on', lotNumber + ':', drops, 'drop(s) x', strands, 'strands,', total.toFixed(1), 'kg, trim', kg(trims).toFixed(1), 'kg; lanes', JSON.stringify(done.payload.lanes));
  return { coils, trims, counts };
}

test('SL01 driven over OPC UA: masters slit for several jobs at once (LoadSlitPattern, coil module §12)', async () => {
  const wu = 'SL01';
  const seq0 = await read(wu, 'PLC/Facts/Seq');
  await clearAutonomousCoil(wu);   /* the mode switch drops the autonomous slit run; CoilOff takes the master off */
  const good0 = await read(wu, 'Status/GoodCount');
  await waitFor('SL01 waiting for the MES', async () => (await read(wu, 'Status/Reason')) === 'WAIT_JOB');
  await post('/params', { timeFactor: 600 });
  await command(wu, 'SelectTooling', { toolingCode: 'T-SLIT' });
  await waitFor('ToolingChanged', () => factAfter(wu, seq0, f => f.type === 'ToolingChanged' && f.payload.toolingCode === 'T-SLIT'));

  /* run 1, the seed's master TEST-1250GV-001 (7400 kg, about 1257 m): three jobs,
     2 x 300 (2301) + 1 x 200 (2302) + 2 x 150 (2303) = 1100 mm, 150 mm trim, 5 strands on 6 of the 12 knives */
  const r1 = await slitRun(wu, seq0, { lotNumber: 'TEST-1250GV-001', masterKg: 7400, runCode: 'CSR-TEST-0001', lanes: [
    { sequence: 1, workOrderNumber: 'TEST-WO-2301', widthMm: 300, coilsAcross: 2 },
    { sequence: 2, workOrderNumber: 'TEST-WO-2302', widthMm: 200, coilsAcross: 1 },
    { sequence: 3, workOrderNumber: 'TEST-WO-2303', widthMm: 150, coilsAcross: 2 }] });
  /* run 2, a heavier master (a sim lot, not in the seed: 12 t, about 2040 m) so the run is cut in several drops:
     1 x 400 (2304) + 2 x 300 (2305) = 1000 mm, 250 mm trim, 3 strands */
  const r2 = await slitRun(wu, seq0, { lotNumber: 'SIM-1250GV-12T', masterKg: 12000, runCode: 'CSR-TEST-0002', lanes: [
    { sequence: 1, workOrderNumber: 'TEST-WO-2304', widthMm: 400, coilsAcross: 1 },
    { sequence: 2, workOrderNumber: 'TEST-WO-2305', widthMm: 300, coilsAcross: 2 }] });
  assert.ok(r2.trims.length >= 2, '12 t master is cut in at least two drops (got ' + r2.trims.length + ')');
  await command(wu, 'CoilOff', {});   /* 313 still sends CoilOff: harmless, acknowledged as a no-op */
  await post('/params', { timeFactor: 120 });
  await sleep(300);

  const all = assertFactStream(wu, seq0);
  assertAcks(wu, all);
  const counts = all.filter(f => f.type === 'Count');
  assert.ok(counts.every(f => f.payload.slitRunCode === 'CSR-TEST-0001' || f.payload.slitRunCode === 'CSR-TEST-0002'), 'every Count during the runs carries slitRunCode');
  assert.equal((await read(wu, 'Status/GoodCount')) - good0, counts.reduce((a, f) => a + f.payload.pieces, 0), 'GoodCount growth == counted pieces');
  assert.equal(r1.counts.length + r2.counts.length, counts.length);
  console.log('SL01 facts:', JSON.stringify(all.reduce((a, f) => ({ ...a, [f.type]: (a[f.type] || 0) + 1 }), {})));
});
