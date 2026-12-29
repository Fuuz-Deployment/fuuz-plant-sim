/* The plant-sim engine, read as a gateway reads it: every representative node (tools/fuuz-wire-engine.mjs) is served
 * Good by the real engine running that plant type (in-process, spare ports). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ENGINE_PLANTS, ENGINE_ENDPOINT, engineNodes } from '../../../tools/fuuz-wire-engine.mjs';

const SIMS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REPO = path.resolve(SIMS, '..');

test('the plant types are the shipped ones, and the gateway reaches the engine on the host', () => {
  const shipped = fs.readdirSync(path.join(REPO, 'profiles')).filter(d => !d.startsWith('_') && fs.existsSync(path.join(REPO, 'profiles', d, 'profile.json')));
  assert.deepEqual(ENGINE_PLANTS.map(p => p.plantType).sort(), shipped.sort());
  assert.equal(new URL(ENGINE_ENDPOINT).hostname, 'host.docker.internal');
  const compose = fs.readFileSync(path.join(SIMS, 'gateway', 'install', 'docker-compose.yml'), 'utf8');
  assert.match(compose, /host\.docker\.internal:\$\{SIMS_HOST:-host-gateway\}/, 'the shared gateway reaches the host on Linux too');
});

test('the real engine serves every representative node Good, plant by plant', { timeout: 240000 }, async () => {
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
