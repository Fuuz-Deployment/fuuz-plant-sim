/* src/launch.mjs: several machines in one process, each with its own env overrides, state file and agent. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { instanceEnvs, launch } from '../src/launch.mjs';
import { get } from './lib.mjs';

test('INSTANCES splits the environment per machine', () => {
  const list = instanceEnvs({ INSTANCES: 'fanuc-lathe,haas-vf2', STATE_FILE: path.join('d', 'config.json'), UI_PORT: '7021', ADVERTISE_HOST: 'localhost',
    FANUC_LATHE_PRESET: 'fanuc-0i-tf-lathe', FANUC_LATHE_PROTOCOL_PORT: '5021', HAAS_VF2_PRESET: 'haas-vf2-ngc', HAAS_VF2_UI_PORT: '7022', HAAS_VF2_PROTOCOL_PORT: '5022' });
  assert.deepEqual(list.map(x => x.id), ['fanuc-lathe', 'haas-vf2']);
  const [f, h] = list.map(x => x.env);
  assert.equal(f.UI_PORT, '7021'); assert.equal(h.UI_PORT, '7022');
  assert.equal(f.PROTOCOL_PORT, '5021'); assert.equal(h.PROTOCOL_PORT, '5022');
  assert.equal(f.PRESET, 'fanuc-0i-tf-lathe'); assert.equal(h.PRESET, 'haas-vf2-ngc');
  assert.equal(h.ADVERTISE_HOST, 'localhost');
  assert.equal(f.STATE_FILE, path.join('d', 'fanuc-lathe', 'config.json'));
  assert.equal(h.AGENT_DIR, path.join('d', 'haas-vf2', 'agent'));
  assert.throws(() => instanceEnvs({ INSTANCES: 'a,b', UI_PORT: '1' }), /B_UI_PORT/);
  assert.equal(instanceEnvs({ PRESET: 'x' })[0].env.PRESET, 'x');
});

test('launch serves every machine on its own agent port, with its own Device page URLs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mtc-launch-'));
  const started = await launch({
    INSTANCES: 'fanuc-lathe,haas-vf2', STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', AGENT_BACKEND: 'node',
    FANUC_LATHE_PRESET: 'fanuc-0i-tf-lathe', FANUC_LATHE_PROTOCOL_PORT: '0', FANUC_LATHE_ADVERTISE_PORT: '5021',
    HAAS_VF2_PRESET: 'haas-vf2-ngc', HAAS_VF2_UI_PORT: '0', HAAS_VF2_PROTOCOL_PORT: '0', HAAS_VF2_ADVERTISE_PORT: '5022'
  }, { handleSignals: false, protocolHost: '127.0.0.1' });
  try {
    assert.equal(started.length, 2);
    const [f, h] = started;
    assert.notEqual(f.server.port, h.server.port);
    const pf = await get(`http://127.0.0.1:${f.server.port}/probe`);
    const ph = await get(`http://127.0.0.1:${h.server.port}/probe`);
    assert.equal(pf.status, 200); assert.equal(ph.status, 200);
    assert.match(ph.text, /sender="NGC"/);
    assert.doesNotMatch(pf.text, /sender="NGC"/);
    for (const [p, port] of [[f, 5021], [h, 5022]]) {
      const { endpoints } = await (await fetch(`http://127.0.0.1:${p.port}/api/meta`)).json();
      assert.ok(endpoints.every(x => x.url.includes(`:${port}/`)), JSON.stringify(endpoints));
    }
    assert.ok(fs.existsSync(path.join(tmp, 'fanuc-lathe', 'config.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'haas-vf2', 'config.json')));
  } finally {
    for (const p of started) { await p.server.close(); await p.shutdown(); }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
