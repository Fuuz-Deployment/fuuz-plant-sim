/*
 * Plant selection on the core: POST /plant swaps the plant (core tags, OPC UA nodes, settings.plant),
 * a preset reset brings the shipped plant back, a tag added in the UI becomes an OPC UA node, and a
 * restart resumes the plant (sim time and mailbox seqs) from the plant state file.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as opcua from 'node-opcua';
import { main } from '../src/main.ts';

const { OPCUAClient, AttributeIds, DataType, StatusCodes } = opcua;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coil-plant-'));
const PORT = 43000 + Math.floor(Math.random() * 1000);
const ENDPOINT = `opc.tcp://localhost:${PORT}/UA/PlantSim`;
const BL01 = 'ns=1;s=ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-BL/WC-BL01/BL01/Status/StateName';
const RF01 = 'ns=1;s=ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 10000, step = 100) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { return v; } await sleep(step); } };
const env = () => ({ STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' });
let app, UI;

async function withSession(fn) {
  const c = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 3, initialDelay: 200, maxDelay: 500 } });
  await c.connect(ENDPOINT);
  const s = await c.createSession();
  try { return await fn(s); } finally { try { await s.close(); } catch { /* gone */ } try { await c.disconnect(); } catch { /* gone */ } }
}
const status = (s, nodeId) => s.read({ nodeId, attributeId: AttributeIds.Value }).then(dv => dv.statusCode);
const post = async (p, body) => { const r = await fetch(UI + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

before(async () => {
  app = await main({ env: env(), protocolPort: PORT, controlPort: null, log: () => {} });
  UI = `http://127.0.0.1:${app.port}`;
});
after(async () => { await app.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('the plant engine follows the device\'s irregularity, also when it changes', async () => {
  const engine = () => app.bridge.engine.tun.irregularity;
  assert.equal(engine(), 1, "'normal' is the default");
  app.sim.setDevice({ irregularity: 'off' });
  assert.ok(await until(() => engine() === 0));
  app.sim.setDevice({ irregularity: 'normal' });
});

test('POST /plant (size M): new core tags, settings.plant, OPC UA nodes for the new line', async () => {
  const sim = app.sim;
  assert.equal(sim.tags().length, 245);
  await withSession(async s => assert.equal((await status(s, BL01)).value, StatusCodes.BadNodeIdUnknown.value));
  const r = await post('/api/plant-sim/plant', { type: 'steel-processing', size: 'M', seed: 9 });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(sim.tags().length, 366);
  assert.deepEqual(sim.cfg.settings.plant, { type: 'steel-processing', size: 'M', seed: 9 });
  await withSession(async s => assert.equal((await status(s, BL01)).value, StatusCodes.Good.value));
  const bad = await post('/api/plant-sim/plant', { type: 'nope' });
  assert.equal(bad.status, 404);
  assert.equal(sim.tags().length, 366, 'a failed apply keeps the plant');
});

test('POST /api/config/reset to the S preset brings the S plant back', async () => {
  const r = await post('/api/config/reset', { preset: 'steel-processing-S' });
  assert.equal(r.status, 200);
  assert.ok(await until(() => app.bridge.live.sel.size === 'S' && String(app.bridge.live.sel.seed) === '20261004'));
  assert.equal(app.sim.tags().length, 245);
  await withSession(async s => assert.equal((await status(s, BL01)).value, StatusCodes.BadNodeIdUnknown.value));
});

test('a tag added in the UI is an OPC UA node; deleting it removes the node', async () => {
  const nodeId = 'ns=1;s=ENT-ACME/SITE-DETROIT/Extra/Setpoint';
  const r = await post('/api/tags', { id: 'Extra_Setpoint', dataType: 'float64', writable: true, generator: { type: 'manual', value: 5 }, address: { path: 'ENT-ACME/SITE-DETROIT/Extra/Setpoint' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await withSession(async s => {
    assert.equal((await s.read({ nodeId, attributeId: AttributeIds.Value })).value.value, 5);
    const w = await s.write({ nodeId, attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Double, value: 7.5 } } });
    assert.equal(w.value, StatusCodes.Good.value);
  });
  assert.equal(app.sim.get('Extra_Setpoint').value, 7.5);
  await fetch(UI + '/api/tags/Extra_Setpoint', { method: 'DELETE' });
  await sleep(100);
  await withSession(async s => assert.equal((await status(s, nodeId)).value, StatusCodes.BadNodeIdUnknown.value));
});

test('a restart resumes the plant: sim time and the mailbox seq carry on', async () => {
  await withSession(async s => {
    const w = await s.write({ nodeId: RF01 + 'PLC/Cmd/Request', attributeId: AttributeIds.Value, value: { value: { dataType: DataType.String, value: JSON.stringify({ seq: 7, code: 'CMD-T-7', type: 'PermissiveGrant', payload: { workOrderNumber: 'X', checksum: 1, limitPieces: 1 } }) } } });
    assert.equal(w.value, StatusCodes.Good.value);
  });
  const t0 = app.bridge.engine.now;
  await app.shutdown();
  app = await main({ env: env(), protocolPort: PORT, controlPort: null, log: () => {} });
  UI = `http://127.0.0.1:${app.port}`;
  assert.ok(app.bridge.engine.now >= t0, 'sim time never goes back');
  assert.equal(app.bridge.engine.machineByCode.get('RF01').cmdLastSeq, 7);
  await withSession(async s => assert.equal((await s.read({ nodeId: RF01 + 'PLC/Cmd/LastSeq', attributeId: AttributeIds.Value })).value.value, 7));
});

test('a device rename restarts the server with the new ProductName', async () => {
  const productName = () => withSession(async s => (await s.read({ nodeId: 'i=2261', attributeId: AttributeIds.Value })).value.value).catch(() => null);
  assert.equal(await productName(), 'plant-sim');
  app.sim.setDevice({ name: 'COIL-LINE-X' });
  assert.ok(await until(async () => (await productName()) === 'COIL-LINE-X', 10000), 'renamed');
  app.sim.setDevice({ name: 'plant-sim' });
  assert.ok(await until(async () => (await productName()) === 'plant-sim', 10000));
});
