/*
 * Slit run over OPC UA (plc-interface.md § Slit runs): a node-opcua client writes CoilOn and a
 * 3-lane LoadSlitPattern to PLC/Cmd/Request on a MES-driven slitter and subscribes to
 * PLC/Facts/Ring → SlitCoil per strand per drop, SlitTrim per drop, SlitRunDone; the slit + trim
 * weights add up to the master within the trim.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as opcua from 'node-opcua';
import { startServer } from '../src/main.mjs';
import { HERE } from './lib/mini.mjs';
import { writeSlitPlant } from './lib/slitplant.mjs';

const { OPCUAClient, MessageSecurityMode, SecurityPolicy, AttributeIds, DataType, StatusCodes, ClientSubscription, ClientMonitoredItem, TimestampsToReturn } = opcua;
const OPC_PORT = 24900, API = 'http://localhost:24901';
const WU = 'ENT-T/SITE-T/AREA-T/LINE-SL/SL01';
const id = p => 'ns=1;s=' + WU + '/' + p;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let srv, client, session, sub;
const facts = new Map();

before(async () => {
  const root = writeSlitPlant(path.join(HERE, '..', '.tmp', 'slit-root'));
  const stateFile = path.join(HERE, '..', '.tmp', 'slit-test-state.json');
  fs.rmSync(stateFile, { force: true });
  srv = await startServer({ plantRoot: root, stateFile, opcuaPort: OPC_PORT, controlPort: 24901, qdbHttp: null, defaults: { type: 'slit', size: 'M', seed: 5, timeFactor: 60 }, logger: () => {} });
  await fetch(API + '/params', { method: 'POST', body: JSON.stringify({ faultRate: 0 }) });
  client = OPCUAClient.create({ securityMode: MessageSecurityMode.None, securityPolicy: SecurityPolicy.None, endpointMustExist: false, connectionStrategy: { maxRetry: 3, initialDelay: 200 } });
  await client.connect('opc.tcp://localhost:' + OPC_PORT + '/UA/PlantSim');
  session = await client.createSession();
});

after(async () => {
  try { await sub?.terminate(); await session?.close(); await client?.disconnect(); } catch { /* ignore */ }
  await srv?.stop();
});

const read = nodeId => session.read({ nodeId, attributeId: AttributeIds.Value });
const write = (seq, type, payload) => session.write({ nodeId: id('PLC/Cmd/Request'), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.String, value: JSON.stringify({ seq, code: 'CMD-' + seq, type, payload }) } } });
const lastResult = async () => JSON.parse((await read(id('PLC/Cmd/LastResult'))).value.value);

test('LoadSlitPattern with 3 lanes → SlitCoil per strand per drop → SlitTrim → SlitRunDone; weights add up to the master', async () => {
  sub = ClientSubscription.create(session, { requestedPublishingInterval: 100, requestedMaxKeepAliveCount: 20, requestedLifetimeCount: 600, maxNotificationsPerPublish: 100, publishingEnabled: true });
  const mi = ClientMonitoredItem.create(sub, { nodeId: id('PLC/Facts/Ring'), attributeId: AttributeIds.Value }, { samplingInterval: 50, discardOldest: true, queueSize: 200 }, TimestampsToReturn.Both);
  mi.on('changed', dv => { for (const f of JSON.parse(dv.value.value || '[]')) { facts.set(f.id, f); } });
  await sleep(300);
  assert.equal((await read(id('Status/Reason'))).value.value, 'WAIT-PATTERN', 'reasonRoles.WAIT_JOB');

  /* refused before a coil is mounted */
  const pattern = { runCode: 'SR-TEST-1', masterWidthMm: 1250, usedWidthMm: 1200, trimWidthMm: 50, lanes: [
    { sequence: 1, workOrderNumber: 'WO-A', widthMm: 300, coilsAcross: 2 },
    { sequence: 2, workOrderNumber: 'WO-B', widthMm: 200, coilsAcross: 2 },
    { sequence: 3, workOrderNumber: 'WO-C', widthMm: 100, coilsAcross: 2 }] };
  let w = await write(1, 'LoadSlitPattern', pattern);
  assert.equal(w.value, StatusCodes.Good.value);
  assert.equal((await lastResult()).status, 'Failed');
  await write(2, 'CoilOn', { lotNumber: 'MASTER-1', materialCode: 'MASTER-1250', weightKg: 9000, thicknessMm: 0.8, widthMm: 1250 });
  assert.equal((await lastResult()).status, 'Acknowledged');
  await write(3, 'LoadSlitPattern', pattern);
  const r = await lastResult();
  assert.equal(r.status, 'Acknowledged', r.message);
  let strands = 0;
  for (let k = 0; k < 40 && strands !== 6; k++) { await sleep(50); strands = (await read(id('Strands'))).value.value; }   /* signals are sampled on the next step */
  assert.equal(strands, 6, 'uow.mults = Σ coilsAcross');

  await fetch(API + '/params', { method: 'POST', body: JSON.stringify({ timeFactor: 600 }) });
  let done = null;
  for (let k = 0; k < 400 && !done; k++) { await sleep(100); done = [...facts.values()].find(f => f.type === 'SlitRunDone'); }
  assert.ok(done, 'SlitRunDone arrived');
  await sleep(300);
  const all = [...facts.values()].sort((a, b) => a.seq - b.seq);
  for (let k = 1; k < all.length; k++) { assert.equal(all[k].seq, all[k - 1].seq + 1, 'no fact lost from the ring (contiguous seqs)'); }
  const coils = all.filter(f => f.type === 'SlitCoil'), trims = all.filter(f => f.type === 'SlitTrim');
  const lengthM = 9000 / (7850 * 0.0008 * 1.25);
  const drops = Math.floor(lengthM / 400);
  assert.equal(trims.length, drops);
  assert.equal(coils.length, 6 * drops, '6 strands × ' + drops + ' drops');
  for (let d = 0; d < drops; d++) {
    assert.deepEqual(coils.slice(d * 6, d * 6 + 6).map(c => c.payload.strand), [1, 2, 3, 4, 5, 6], 'one SlitCoil per strand per drop');
  }
  assert.deepEqual([...new Set(coils.map(c => c.payload.workOrderNumber))], ['WO-A', 'WO-B', 'WO-C']);
  const slitKg = coils.reduce((a, c) => a + c.payload.weightKg, 0), trimKg = trims.reduce((a, c) => a + c.payload.weightKg, 0);
  assert.ok(Math.abs(slitKg - 9000 * 1200 / 1250) < 0.1, 'slit kg ' + slitKg);
  assert.ok(Math.abs(trimKg - 9000 * 50 / 1250) < 0.1, 'trim kg ' + trimKg);
  assert.ok(Math.abs(slitKg + trimKg - 9000) < 0.1, 'slit + trim = master');
  assert.deepEqual(done.payload.lanes.map(l => [l.sequence, l.producedCoils]), [[1, 2 * drops], [2, 2 * drops], [3, 2 * drops]]);
  const wa = coils.filter(c => c.payload.workOrderNumber === 'WO-A').reduce((a, c) => a + c.payload.weightKg, 0);
  assert.ok(Math.abs(done.payload.lanes[0].producedKg - wa) < 0.01);
  assert.ok(all.some(f => f.type === 'CoilEnd' && f.payload.lotNumber === 'MASTER-1'));
  /* GoodCount reconciles with the Count facts of the run */
  const counted = all.filter(f => f.type === 'Count').reduce((a, f) => a + f.payload.pieces, 0);
  assert.equal(counted, (await read(id('Status/GoodCount'))).value.value);
  assert.equal((await read(id('Status/Reason'))).value.value, 'WAIT-PATTERN');
});
