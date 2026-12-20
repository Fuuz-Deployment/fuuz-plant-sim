/*
 * Address-space parity with plant-sim: the app's ns=1 tree (steel-processing S, the plant the MES is
 * wired to) must equal the snapshot of the ORIGINAL server in test/fixtures/original-address-space.S.json
 * (scripts/snapshot-original.mjs regenerates it from the repository's sim/): every node id, browse name,
 * display name, description, node class, type definition, data type, value rank, access level,
 * sampling interval, EURange / EngineeringUnits, the references between them, and namespace 1 = urn:plant-sim.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/main.mjs';
import { snapshotAddressSpace } from './lib/ua-snapshot.mjs';

const ref = JSON.parse(fs.readFileSync(new URL('./fixtures/original-address-space.S.json', import.meta.url), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coil-parity-'));
const PORT = 45000 + Math.floor(Math.random() * 1000);
let app, snap;

before(async () => {
  app = await main({ env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, protocolPort: PORT, controlPort: null, log: () => {} });
  snap = await snapshotAddressSpace(`opc.tcp://localhost:${PORT}/UA/PlantSim`);
});
after(async () => { await app.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('namespace 1 is urn:plant-sim, one root (the enterprise folder)', () => {
  assert.equal(snap.namespaceUri, 'urn:plant-sim');
  assert.equal(snap.namespaceUri, ref.namespaceUri);
  assert.deepEqual(snap.roots, ref.roots);
});

test('same nodes, in the same browse order', () => {
  const missing = ref.order.filter(id => !snap.nodes[id]);
  const extra = snap.order.filter(id => !ref.nodes[id]);
  assert.deepEqual({ missing: missing.slice(0, 10), extra: extra.slice(0, 10) }, { missing: [], extra: [] });
  assert.equal(snap.order.length, ref.order.length);
  assert.deepEqual(snap.order, ref.order);
});

test('every node has the same attributes and references', () => {
  const diffs = [];
  for (const id of ref.order) {
    const a = snap.nodes[id], b = ref.nodes[id];
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) { diffs.push(`${id} ${k}: got ${JSON.stringify(a[k])?.slice(0, 200)} want ${JSON.stringify(b[k])?.slice(0, 200)}`); }
    }
  }
  assert.deepEqual(diffs.slice(0, 15), [], diffs.length + ' differences');
});

test('the fixture covers what the MES and the gateway use', () => {
  const RF01 = 'ns=1;s=ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/';
  for (const leaf of ['PLC/Heartbeat', 'PLC/Cmd/Request', 'PLC/Cmd/MesWatchdog', 'PLC/Cmd/LastSeq', 'PLC/Cmd/LastResult', 'PLC/Facts/Seq', 'PLC/Facts/Ring', 'Status/PackState', 'Job/Checksum', 'Permissive/Granted', 'Roof/PanelLengthAct', 'Events/Ring']) {
    assert.ok(snap.nodes[RF01 + leaf], leaf);
  }
  assert.equal(snap.nodes[RF01 + 'PLC/Cmd/Request'].dataType, 'ns=0;i=12');
  assert.equal(snap.nodes[RF01 + 'PLC/Cmd/MesWatchdog'].dataType, 'ns=0;i=7');
  assert.equal(snap.nodes[RF01 + 'PLC/Cmd/Request'].accessLevel & 3, 3);
  for (const u of ['RF02', 'CTL01', 'SL01']) { assert.ok(Object.keys(snap.nodes).some(id => id.includes('/' + u + '/PLC/Cmd/Request')), u); }
});
