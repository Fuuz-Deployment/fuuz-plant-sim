/* src/launch.mjs: several PLCs in one process, each with its own env overrides and state file. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { instanceEnvs, launch } from '../src/launch.mjs';

test('INSTANCES splits the environment per PLC', () => {
  const list = instanceEnvs({ INSTANCES: 's7-1516,s7-1215c', STATE_FILE: path.join('d', 'config.json'), UI_PORT: '7041', ADVERTISE_HOST: 'localhost',
    S7_1516_PRESET: 'siemens-1516-3pn', S7_1516_PROTOCOL_PORT: '102', S7_1516_OPCUA_PORT: '4941',
    S7_1215C_PRESET: 'siemens-1215c', S7_1215C_UI_PORT: '7042', S7_1215C_PROTOCOL_PORT: '10242', S7_1215C_OPCUA_PORT: '4942' });
  assert.deepEqual(list.map(x => x.id), ['s7-1516', 's7-1215c']);
  const [a, b] = list.map(x => x.env);
  assert.equal(a.UI_PORT, '7041'); assert.equal(b.UI_PORT, '7042');
  assert.equal(a.PROTOCOL_PORT, '102'); assert.equal(b.PROTOCOL_PORT, '10242');
  assert.equal(a.OPCUA_PORT, '4941'); assert.equal(b.OPCUA_PORT, '4942');
  assert.equal(a.PRESET, 'siemens-1516-3pn'); assert.equal(b.PRESET, 'siemens-1215c');
  assert.equal(a.ADVERTISE_HOST, 'localhost'); assert.equal(b.ADVERTISE_HOST, 'localhost');
  assert.equal(a.STATE_FILE, path.join('d', 's7-1516', 'config.json'));
  assert.equal(b.STATE_FILE, path.join('d', 's7-1215c', 'config.json'));
  assert.throws(() => instanceEnvs({ INSTANCES: 'a,b', UI_PORT: '1' }), /B_UI_PORT/);
  assert.equal(instanceEnvs({ PRESET: 'x' })[0].env.PRESET, 'x');
});

test('launch starts every PLC with its own UI, S7comm port, OPC UA port and config', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's7-launch-'));
  const started = await launch({
    INSTANCES: 's7-1516,s7-1215c', STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1',
    S7_1516_PRESET: 'siemens-1516-3pn', S7_1516_PROTOCOL_PORT: '0', S7_1516_OPCUA_PORT: '0',
    S7_1215C_PRESET: 'siemens-1215c', S7_1215C_UI_PORT: '0', S7_1215C_PROTOCOL_PORT: '0', S7_1215C_OPCUA_PORT: '0'
  }, { handleSignals: false, protocolHost: '127.0.0.1' });
  try {
    assert.equal(started.length, 2);
    const [a, b] = started;
    assert.notEqual(a.port, b.port);
    assert.notEqual(a.server.port, b.server.port);
    for (const p of started) { assert.equal((await fetch(`http://127.0.0.1:${p.port}/api/health`)).status, 200); }
    assert.equal(a.sim.cfg.settings.family, '1500');
    assert.equal(b.sim.cfg.settings.family, '1200');
    assert.ok(fs.existsSync(path.join(tmp, 's7-1516', 'config.json')));
    assert.ok(fs.existsSync(path.join(tmp, 's7-1215c', 'config.json')));
  } finally {
    for (const p of started) { p.line.close(); await p.server.close(); await p.shutdown(); }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
