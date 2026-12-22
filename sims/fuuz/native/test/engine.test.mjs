/*
 * The plant-sim engine packages (simsEngine*): the package list, the wiring and the dashboards agree, and every node
 * a package subscribes to is served Good by the real engine running that plant type (in-process, spare ports).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ENGINE_PLANTS, ENGINE_ENDPOINT, engineNodes, engineDevices } from '../../../tools/fuuz-wire-engine.mjs';
import { ENGINE } from '../../dashboards/engine.mjs';
import { definitions } from '../../package.mjs';

const SIMS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REPO = path.resolve(SIMS, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(SIMS, 'fuuz', 'packages.json'), 'utf8'));
const sub = (device, key, name, type, configuration, description) => ({ id: `sims.${device}.${key}`, name, description, deviceSubscriptionTypeId: type, configuration });

test('one package per shipped plant type, listing exactly the wired subscriptions', async () => {
  const shipped = fs.readdirSync(path.join(REPO, 'profiles')).filter(d => !d.startsWith('_') && fs.existsSync(path.join(REPO, 'profiles', d, 'profile.json')));
  assert.deepEqual(ENGINE_PLANTS.map(p => p.plantType).sort(), shipped.sort(), 'every shipped plant type has a package');
  for (const p of ENGINE_PLANTS) {
    const pkg = CFG.packages.find(x => x.id === p.id);
    assert.ok(pkg, p.id + ' in packages.json');
    assert.ok(!pkg.name.includes('/') && !pkg.name.includes('&'), pkg.name);
    const { nodes } = engineNodes(p.plantType);
    assert.deepEqual(pkg.devices[0].subscriptions, nodes.map(n => n.key), p.id + ': packages.json matches the wiring (regenerate it)');
    assert.ok(nodes.length >= 8 && nodes.length <= 30, p.id + ': ' + nodes.length + ' nodes (the gateway opens a session per subscription)');
  }
});

test('devices point at the engine on the host; ids and names are unique', async () => {
  const ids = new Set(), names = new Set();
  for (const d of engineDevices(sub)) {
    assert.equal(d.configuration.endpoint, ENGINE_ENDPOINT);
    assert.equal(d.driver, 'opcuaClient');
    for (const { row } of await d.subscriptions()) {
      assert.ok(!ids.has(row.id) && !names.has(row.name), row.id);
      ids.add(row.id); names.add(row.name);
      assert.match(row.configuration.nodes[0], /^ns=1;s=ENT-/);
    }
  }
  const compose = fs.readFileSync(path.join(SIMS, 'gateway', 'install', 'docker-compose.yml'), 'utf8');
  assert.match(compose, /host\.docker\.internal:host-gateway/, 'the shared gateway reaches the host on Linux too');
});

test('dashboards show only subscribed keys; package definitions build', () => {
  for (const d of ENGINE) {
    const keys = new Set(CFG.packages.find(x => x.id === d.package).devices[0].subscriptions);
    assert.deepEqual(Object.keys(d.subs).sort(), [...keys].sort(), d.package);
    for (const s of d.sections) {
      for (const w of s.widgets) { for (const k of [w.key, ...(w.series || []).map(x => x.key)].filter(Boolean)) { assert.ok(keys.has(k), d.package + ' widget ' + k); } }
    }
  }
  const defs = definitions(ENGINE_PLANTS.map(p => p.id));
  assert.equal(defs.length, ENGINE_PLANTS.length);
  for (const x of defs) {
    const subs = x.selections.find(s => s.modelName === 'DeviceSubscription').selected.map(s => s.id);
    assert.ok(subs.every(id => id.startsWith('sims.' + x.definition.id + '.')), x.definition.id);
  }
});

test('the real engine serves every subscribed node Good, plant by plant', { timeout: 240000 }, async () => {
  const simReq = createRequire(path.join(REPO, 'sim', 'package.json'));
  const { startServer } = await import(pathToFileURL(path.join(REPO, 'sim', 'src', 'main.mjs')).href);
  const { OPCUAClient, AttributeIds, MessageSecurityMode, SecurityPolicy } = await import(pathToFileURL(simReq.resolve('node-opcua')).href);
  const OPC = 24970, API = 24971;
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-pkg-')), 'plant.json');
  const srv = await startServer({ plantRoot: REPO, stateFile, opcuaPort: OPC, controlPort: API, qdbHttp: null, defaults: { type: null, size: 'S', seed: 7, timeFactor: 1 }, logger: () => {} });
  const client = OPCUAClient.create({ applicationName: 'engine-package-test', securityMode: MessageSecurityMode.None, securityPolicy: SecurityPolicy.None, endpointMustExist: false, connectionStrategy: { maxRetry: 3, initialDelay: 200 } });
  try {
    /* no random failures or sensor faults: this checks the addresses, not the quality model */
    await fetch(`http://localhost:${API}/params`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ faultRate: 0 }) });
    for (const p of ENGINE_PLANTS) {
      const r = await fetch(`http://localhost:${API}/plant`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: p.plantType, size: 'S', seed: 7 }) });
      assert.ok(r.ok, p.plantType + ' apply: HTTP ' + r.status);
      for (let i = 0; i < 80; i++) { const h = await (await fetch(`http://localhost:${API}/health`)).json(); if (h.plant?.type === p.plantType) { break; } await new Promise(res => setTimeout(res, 250)); }
      await new Promise(res => setTimeout(res, 1500));
      await client.connect(`opc.tcp://localhost:${OPC}/UA/PlantSim`);
      const session = await client.createSession();
      const { nodes } = engineNodes(p.plantType);
      const dvs = await session.read(nodes.map(n => ({ nodeId: n.nodeId, attributeId: AttributeIds.Value })));
      const bad = nodes.map((n, i) => [n.nodeId, dvs[i].statusCode.name]).filter(([, st]) => st !== 'Good');
      assert.deepEqual(bad, [], p.plantType + ': nodes not Good');
      await session.close(); await client.disconnect();
    }
  } finally {
    try { await client.disconnect(); } catch { /* closed */ }
    await srv.stop();
    fs.rmSync(path.dirname(stateFile), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });   /* only the folder made above */
  }
});
