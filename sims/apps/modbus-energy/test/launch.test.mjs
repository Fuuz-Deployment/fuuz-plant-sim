/* src/launch.mjs: both devices in one process, each with its own env overrides, ports and state file. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ModbusRTU from 'modbus-serial';
import { instanceEnvs, launch } from '../src/launch.mjs';

test('INSTANCES splits the environment per device', () => {
  const list = instanceEnvs({ INSTANCES: 'msb1,drive', STATE_FILE: path.join('d', 'config.json'), UI_PORT: '7065', ADVERTISE_HOST: 'localhost',
    MSB1_PRESET: 'schneider-link150-pm5560', MSB1_PROTOCOL_PORT: '5565', DRIVE_PRESET: 'abb-acs880-fena21', DRIVE_UI_PORT: '7066', DRIVE_PROTOCOL_PORT: '5566' });
  assert.deepEqual(list.map(x => x.id), ['msb1', 'drive']);
  const [m, d] = list.map(x => x.env);
  assert.equal(m.UI_PORT, '7065'); assert.equal(d.UI_PORT, '7066');
  assert.equal(m.PROTOCOL_PORT, '5565'); assert.equal(d.PROTOCOL_PORT, '5566');
  assert.equal(m.PRESET, 'schneider-link150-pm5560'); assert.equal(d.PRESET, 'abb-acs880-fena21');
  assert.equal(m.ADVERTISE_HOST, 'localhost'); assert.equal(d.ADVERTISE_HOST, 'localhost');
  assert.equal(m.STATE_FILE, path.join('d', 'msb1', 'config.json'));
  assert.equal(d.STATE_FILE, path.join('d', 'drive', 'config.json'));
  assert.throws(() => instanceEnvs({ INSTANCES: 'a,b', UI_PORT: '1' }), /B_UI_PORT/);
  assert.equal(instanceEnvs({ PRESET: 'x' })[0].env.PRESET, 'x');
});

test('launch starts both devices with their own UI, Modbus port, endpoint and config', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'energy-launch-'));
  const started = await launch({
    INSTANCES: 'msb1,drive', STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1',
    MSB1_PRESET: 'schneider-link150-pm5560', MSB1_PROTOCOL_PORT: '0',
    DRIVE_PRESET: 'abb-acs880-fena21', DRIVE_UI_PORT: '0', DRIVE_PROTOCOL_PORT: '0', DRIVE_ADVERTISE_PORT: '5566'
  }, { handleSignals: false, protocolHost: '127.0.0.1' });
  try {
    assert.equal(started.length, 2);
    const [m, d] = started;
    assert.notEqual(m.port, d.port);
    assert.notEqual(m.server.port, d.server.port);
    for (const p of started) { assert.equal((await fetch(`http://127.0.0.1:${p.port}/api/health`)).status, 200); }
    assert.equal(m.sim.cfg.device.name, 'LINK150-MSB1');
    assert.equal(d.sim.cfg.device.name, 'ACS880-L3-FILLER');
    const meta = await fetch(`http://127.0.0.1:${d.port}/api/meta`).then(x => x.json());
    assert.match(meta.endpoints[0].url, /:5566$/);
    for (const p of started) {
      const c = new ModbusRTU();
      await c.connectTCP('127.0.0.1', { port: p.server.port }); c.setID(1); c.setTimeout(2500);
      try { assert.equal((await c.readHoldingRegisters(0, 1)).data.length, 1); } catch (e) { assert.ok(e.modbusCode, String(e)); } finally { c.close(() => {}); }
    }
    assert.ok(fs.existsSync(path.join(tmp, 'msb1', 'config.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'drive', 'config.json')));
  } finally {
    for (const p of started) { await p.server.close(); await p.shutdown(); }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
