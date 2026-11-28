/* Every preset validates, and the cppagent presets generate a sane Devices.xml + agent.cfg. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig, validateConfig, Simulator } from '@plant-sim/sim-core';
import { validateAddress, buildModel } from '../src/mtc/devices.mjs';
import { validateSettings } from '../src/main.mjs';
import { Feed } from '../src/mtc/feed.mjs';
import { CppAgent } from '../src/mtc/cppagent.mjs';
import { parser, probeItems } from './lib.mjs';

const dir = new URL('../presets/', import.meta.url);
const load = f => JSON.parse(fs.readFileSync(new URL(f + '.json', dir), 'utf8'));
const ALL = ['fanuc-0i-tf-lathe', 'fanuc-robodrill-31i', 'haas-vf2-ngc', 'haas-st20-ngc', 'mori-nhx5000', 'mori-nlx2500'];

test('all six presets exist, validate, and have 40–70 data items', () => {
  assert.deepEqual(fs.readdirSync(dir).map(f => f.replace('.json', '')).sort(), [...ALL].sort());
  for (const p of ALL) {
    const cfg = normalizeConfig(load(p));
    assert.deepEqual(validateConfig(cfg, { validateAddress, validateSettings }), [], p);
    const n = buildModel(cfg).dataItems.length;
    assert.ok(n >= 40 && n <= 70, `${p}: ${n} data items`);
  }
});

test('per-vendor shape: ports, schema, backends, conditions', () => {
  const s = p => load(p).settings;
  assert.deepEqual(['fanuc-0i-tf-lathe', 'haas-vf2-ngc', 'mori-nhx5000'].map(p => [s(p).agentBackend, s(p).port, s(p).schemaVersion]), [['cppagent', 5000, '2.0'], ['node', 8082, '1.2'], ['cppagent', 5000, '1.3']]);
  const mori = buildModel(normalizeConfig(load('mori-nhx5000')));
  const conds = mori.dataItems.filter(d => d.category === 'CONDITION').map(d => d.type);
  assert.ok(conds.every(t => t === 'LOGIC_PROGRAM' || t === 'MOTION_PROGRAM'), 'MAPPS: logic / motion conditions only');
  assert.ok(!mori.dataItems.some(d => ['DOOR_STATE', 'CHUCK_STATE'].includes(d.type)), 'MAPPS: no door or chuck');
  assert.ok(mori.dataItems.some(d => d.type.startsWith('x:')), 'MAPPS x: extensions');
  const st20 = buildModel(normalizeConfig(load('haas-st20-ngc')));
  assert.ok(st20.byId.has('toolidlathe') && !st20.byId.has('toolid'));
});

test('cppagent files: Devices.xml (schema, namespace, every data item) and agent.cfg', async () => {
  for (const p of ['mori-nhx5000', 'fanuc-robodrill-31i']) {
    const cfg = load(p);
    const sim = new Simulator(cfg, { app: { id: 't' }, validateAddress, validateSettings });
    const feed = new Feed(sim);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mtccfg-'));
    const ca = new CppAgent({ dir: tmp, port: 5099, shdrPort: 7878, settings: () => sim.cfg.settings, feed, log: () => {} });
    ca.writeFiles();
    const xml = fs.readFileSync(path.join(tmp, 'Devices.xml'), 'utf8');
    const s = cfg.settings;
    assert.match(xml, new RegExp(`urn:mtconnect\\.org:MTConnectDevices:${s.schemaVersion.replace('.', '\\.')}`));
    if (s.extensionNamespace) { assert.match(xml, /xmlns:x="urn:dmgmori\.com/); }
    const items = probeItems(parser.parse(xml));
    assert.equal(items.length, cfg.tags.length);
    assert.equal(parser.parse(xml).MTConnectDevices.Devices.Device[0].name, cfg.device.name);
    const ac = fs.readFileSync(path.join(tmp, 'agent.cfg'), 'utf8');
    assert.match(ac, new RegExp(`SchemaVersion = ${s.schemaVersion}`));
    assert.match(ac, /Port = 5099/);
    assert.match(ac, /ServerIp = 127\.0\.0\.1/);
    assert.match(ac, new RegExp(`Device = ${cfg.device.name}`));
    assert.match(ac, /Port = 7878/);
    assert.match(ac, new RegExp(`DisableAgentDevice = ${s.disableAgentDevice ? 'true' : 'false'}`));
    assert.match(ac, /AutoAvailable = false/);
    feed.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
