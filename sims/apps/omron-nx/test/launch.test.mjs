/* src/launch.mjs: several controllers in one process, each with its own env overrides and state file. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { instanceEnvs, launch } from '../src/launch.mjs';

test('INSTANCES splits the environment per controller', () => {
  const list = instanceEnvs({ INSTANCES: 'nx102,cp2e', STATE_FILE: path.join('d', 'config.json'), UI_PORT: '7045', SEED: '1',
    NX102_PRESET: 'omron-nx102-9000', NX102_MODBUS_PORT: '5545', CP2E_PRESET: 'omron-cp2e-n30dt', CP2E_UI_PORT: '7046', CP2E_MODBUS_PORT: '5546' });
  assert.deepEqual(list.map(x => x.id), ['nx102', 'cp2e']);
  const [nx, cp] = list.map(x => x.env);
  assert.equal(nx.UI_PORT, '7045'); assert.equal(cp.UI_PORT, '7046');
  assert.equal(nx.MODBUS_PORT, '5545'); assert.equal(cp.MODBUS_PORT, '5546');
  assert.equal(nx.PRESET, 'omron-nx102-9000'); assert.equal(cp.PRESET, 'omron-cp2e-n30dt');
  assert.equal(nx.SEED, '1'); assert.equal(cp.SEED, '1');
  assert.equal(nx.STATE_FILE, path.join('d', 'nx102', 'config.json'));
  assert.equal(cp.STATE_FILE, path.join('d', 'cp2e', 'config.json'));
  assert.throws(() => instanceEnvs({ INSTANCES: 'a,b', UI_PORT: '1' }), /B_UI_PORT/);
  assert.equal(instanceEnvs({ PRESET: 'x' })[0].env.PRESET, 'x');
});

test('launch starts every controller with its own UI, Modbus port and config', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omron-launch-'));
  const started = await launch({
    INSTANCES: 'nx102,cp2e', STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1',
    NX102_PRESET: 'omron-nx102-9000', NX102_MODBUS_PORT: '0', NX102_OPCUA_PORT: '0',
    CP2E_PRESET: 'omron-cp2e-n30dt', CP2E_UI_PORT: '0', CP2E_MODBUS_PORT: '0'
  }, { handleSignals: false, protocolHost: '127.0.0.1' });
  try {
    assert.equal(started.length, 2);
    const [nx, cp] = started;
    assert.notEqual(nx.port, cp.port);
    assert.notEqual(nx.modbus.port, cp.modbus.port);
    for (const p of started) { assert.equal((await fetch(`http://127.0.0.1:${p.port}/api/health`)).status, 200); }
    assert.equal(nx.sim.cfg.settings.family, 'NX102');
    assert.equal(cp.sim.cfg.settings.family, 'CP2E');
    assert.ok(fs.existsSync(path.join(tmp, 'nx102', 'config.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'cp2e', 'config.json')));
  } finally {
    for (const p of started) { await p.shutdown(); }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
