/*
 * The roofing nodes over OPC UA on the real steel-processing plant (contracts/roll-former-hmi.md), as the Fuuz gateway will
 * use them: the writable UInt32 watchdog, DownloadJob through PLC/Cmd/Request with the checksum read back as a UInt32,
 * the node data types, and a machine-side scenario through the control API.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as opcua from 'node-opcua';
import { startServer } from '../src/main.mjs';
import { HERE } from './lib/mini.mjs';
import { PLANT_ROOT } from './lib/profile-run.mjs';
import { cutListChecksum, hex8 } from '../src/roofing.mjs';

const { OPCUAClient, MessageSecurityMode, SecurityPolicy, AttributeIds, DataType, StatusCodes } = opcua;
const OPC_PORT = 24910, API_PORT = 24911;
const API = 'http://localhost:' + API_PORT;
const ENDPOINT = 'opc.tcp://localhost:' + OPC_PORT + '/UA/PlantSim';
const WU = 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01';
const id = p => 'ns=1;s=' + WU + '/' + p;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const post = async (p, body) => (await fetch(API + p, { method: 'POST', body: JSON.stringify(body) })).json();

let srv, client, session;
before(async () => {
  const stateFile = path.join(HERE, '..', '.tmp', 'opcua-roofing-state.json');
  fs.rmSync(stateFile, { force: true });
  srv = await startServer({ plantRoot: PLANT_ROOT, stateFile, opcuaPort: OPC_PORT, controlPort: API_PORT, qdbHttp: null, defaults: { type: 'steel-processing', size: 'M', seed: 5, timeFactor: 1 }, logger: () => {} });
  await post('/params', { faultRate: 0 });
  await post('/machines/RF01/mode', { mode: 'mesDriven' });
  client = OPCUAClient.create({ applicationName: 'plant-sim-roofing-test', securityMode: MessageSecurityMode.None, securityPolicy: SecurityPolicy.None, endpointMustExist: false, connectionStrategy: { maxRetry: 3, initialDelay: 200 } });
  await client.connect(ENDPOINT);
  session = await client.createSession();
});
after(async () => {
  try { await session?.close(); await client?.disconnect(); } catch { /* ignore */ }
  await srv?.stop();
});

const read = async p => (await session.read({ nodeId: id(p), attributeId: AttributeIds.Value })).value;
const writeStr = async (p, value) => session.write({ nodeId: id(p), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.String, value } } });
const writeU32 = async (p, value) => session.write({ nodeId: id(p), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.UInt32, value } } });

test('PLC/Cmd/MesWatchdog is writable as UInt32 and reads back; a String write is refused', async () => {
  assert.equal((await writeU32('PLC/Cmd/MesWatchdog', 41)).value, StatusCodes.Good.value);
  assert.equal((await read('PLC/Cmd/MesWatchdog')).value, 41);
  assert.equal((await writeStr('PLC/Cmd/MesWatchdog', 'x')).value, StatusCodes.BadTypeMismatch.value);
});

test('node data types: PackState Int32, Bundle/Full Boolean, Job/Checksum UInt32, Coil/GaugeMm Double; heartbeat moves', async () => {
  assert.equal((await read('Status/PackState')).dataType, DataType.Int32);
  assert.equal((await read('Status/PackMode')).value, 1, 'MES-driven = Production');
  assert.equal((await read('Bundle/Full')).dataType, DataType.Boolean);
  assert.equal((await read('Job/Checksum')).dataType, DataType.UInt32);
  assert.equal((await read('Coil/GaugeMm')).dataType, DataType.Double);
  const h0 = (await read('PLC/Heartbeat')).value;
  await sleep(2200);
  assert.ok((await read('PLC/Heartbeat')).value >= h0 + 1, 'heartbeat on the wall clock');
});

test('DownloadJob through PLC/Cmd/Request: ACK in LastResult, Job/Id and the UInt32 Job/Checksum read back', async () => {
  await writeU32('PLC/Cmd/MesWatchdog', 42);
  const lines = [{ sequence: 1, lengthMm: 6000, quantity: 20 }, { sequence: 2, lengthMm: 4500, quantity: 12 }];
  const sum = cutListChecksum('TEST-WO-RF-0001', 'CORR-042-ZN', lines);
  const seq = (await read('PLC/Cmd/LastSeq')).value + 1;
  const w = await writeStr('PLC/Cmd/Request', JSON.stringify({ seq, code: 'CMD-RF-T1', type: 'DownloadJob', payload: { workOrderNumber: 'TEST-WO-RF-0001', profileCode: 'CORR-042-ZN', checksum: hex8(sum), lines } }));
  assert.equal(w.value, StatusCodes.Good.value);
  const lr = JSON.parse((await read('PLC/Cmd/LastResult')).value);
  assert.equal(lr.seq, seq);
  assert.equal(lr.status, 'Acknowledged', lr.message);
  await sleep(1200);
  assert.equal((await read('Job/Id')).value, 'TEST-WO-RF-0001');
  assert.equal((await read('Job/Checksum')).value, sum);
  /* the live server runs on the wall clock: inside a planned shift break the line is PlannedDown, PackState Stopped (1) */
  const inBreak = (await read('Status/StateName')).value === 'PlannedDown';
  assert.equal((await read('Status/PackState')).value, inBreak ? 1 : 3, inBreak ? 'planned break = Stopped (1)' : 'job held, not started = Idle (3)');
  /* a grant with the wrong checksum: NACK with a reasonCode in LastResult */
  await writeStr('PLC/Cmd/Request', JSON.stringify({ seq: seq + 1, code: 'CMD-RF-T2', type: 'PermissiveGrant', payload: { workOrderNumber: 'TEST-WO-RF-0001', checksum: 1, limitPieces: 1 } }));
  const nack = JSON.parse((await read('PLC/Cmd/LastResult')).value);
  assert.deepEqual([nack.status, nack.reasonCode], ['Failed', 'JOB_MISMATCH']);
});

test('control API machine side: printer out of labels shows on RF01-TAGPRN/PrinterStatus', async () => {
  const r = await post('/machines/RF01/roof', { action: 'printer', value: 'OutOfLabels' });
  assert.equal(r.ok, true, JSON.stringify(r));
  await sleep(2200);
  assert.equal((await read('RF01-TAGPRN/PrinterStatus')).value, 2);
  const bad = await post('/machines/RF01/roof', { action: 'nope' });
  assert.equal(bad.ok, false);
});
