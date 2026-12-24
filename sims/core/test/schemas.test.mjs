/* The Effect Schemas at the SDK's edges (src/schemas.ts): the environment and the top-level shape of request bodies. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeEnv, bodyFields, bodyList } from '../src/schemas.ts';
import { startSim, apiSecurity, fuuzSetup } from '../src/index.ts';

const appDir = new URL('../../apps/_template/', import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-schemas-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('env: the variables the SDK reads, unset or strings; other variables are left out', () => {
  assert.deepEqual(decodeEnv({}), {});
  const env = decodeEnv({ PRESET: 'p', UI_PORT: '0', SEED: '', SIM_API_TOKEN: undefined, FUUZ_DEVICES: 'a=1', PATH: '/bin', OTHER: 5 });
  assert.deepEqual(env, { PRESET: 'p', UI_PORT: '0', SEED: '', SIM_API_TOKEN: undefined, FUUZ_DEVICES: 'a=1' });
  /* process.env decodes as it is */
  assert.equal(typeof decodeEnv(process.env), 'object');
});

test('env: a variable that is not a string is refused with its name', () => {
  assert.throws(() => decodeEnv({ UI_PORT: 8080 }), { message: 'invalid environment: UI_PORT must be a string' });
  assert.throws(() => decodeEnv({ TIME_FACTOR: null }), { message: 'invalid environment: TIME_FACTOR must be a string' });
  assert.throws(() => decodeEnv({ FUUZ_ROLE: ['x'] }), { message: 'invalid environment: FUUZ_ROLE must be a string' });
  assert.throws(() => decodeEnv(null), /^Error: invalid environment: /);
  assert.throws(() => apiSecurity({ SIM_API_TOKEN: 42 }), { message: 'invalid environment: SIM_API_TOKEN must be a string' });
  assert.throws(() => fuuzSetup({ FUUZ_GATEWAY_NAME: true }), { message: 'invalid environment: FUUZ_GATEWAY_NAME must be a string' });
});

test('env: apiSecurity and fuuzSetup read the decoded strings as before', () => {
  assert.deepEqual(apiSecurity({ SIM_ALLOWED_ORIGINS: ' https://a.example/ ,,http://b:1', SIM_API_TOKEN: '' }), { origins: ['https://a.example', 'http://b:1'], token: null });
  assert.equal(fuuzSetup({ FUUZ_DEVICES: 'x=y' }), null);
  assert.deepEqual(fuuzSetup({ FUUZ_GATEWAY_NAME: 'gw', FUUZ_ROLE: '', FUUZ_DEVICES: 'a=1.2.3.4, b' }).devices, [{ id: 'a', address: '1.2.3.4' }, { id: 'b', address: '' }]);
});

test('env: startSim refuses an env with a non-string variable before it touches the state file', async () => {
  const file = path.join(tmp, 'bad.json');
  await assert.rejects(startSim({ app: { id: 't', title: 'T', protocol: 'x', version: '0' }, appDir, defaultPreset: 'example-device', env: { STATE_FILE: file, UI_PORT: 0 }, handleSignals: false }),
    { message: 'invalid environment: UI_PORT must be a string' });
  assert.equal(fs.existsSync(file), false);
});

test('bodies: bodyFields takes an object, bodyList an array or the list under its key; anything else is a 400', () => {
  const o = { a: 1 }, list = [{ id: 'g' }];
  assert.equal(bodyFields(o), o);
  for (const b of [null, [], [1, 2], 'abc', 5, true]) { assert.throws(() => bodyFields(b), { status: 400 }, JSON.stringify(b)); }
  assert.equal(bodyList(list, 'groups'), list);
  assert.equal(bodyList({ groups: list }, 'groups'), list);
  for (const b of [null, {}, 'abc', 5, { groups: 'x' }, { groups: null }]) { assert.throws(() => bodyList(b, 'groups'), { status: 400 }, JSON.stringify(b)); }
});

test('bodies over HTTP: a wrong shape answers 400 and changes nothing', async () => {
  const ctx = await startSim({ app: { id: 't', title: 'T', protocol: 'x', version: '0' }, appDir, defaultPreset: 'example-device', env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false });
  const base = `http://127.0.0.1:${ctx.port}`;
  const call = async (method, url, body) => (await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  try {
    const before = ctx.sim.exportConfig();
    for (const [method, url, ...bodies] of [
      ['PUT', '/api/device', null, [1, 2]], ['PUT', '/api/model', null, []], ['PUT', '/api/settings', null, 'x'],
      ['POST', '/api/tags', null, []], ['PUT', '/api/tags/Speed', null], ['PUT', '/api/log', null, 5],
      ['PUT', '/api/groups', null, {}, { groups: 'x' }, [null]], ['PUT', '/api/scenarios', {}, { scenarios: {} }, [null]],
      ['PUT', '/api/postings', {}, [null]], ['PUT', '/api/alarms/catalog', {}, [null]], ['PUT', '/api/faults/random', {}, [null]],
      ['PUT', '/api/alarms/ack-tags', null], ['POST', '/api/faults', null, [1]],
      ['POST', '/api/tags/import', null, {}, { tags: 'x' }, [null]],
      ['POST', '/api/config/import', null, [], {}, { device: { name: 'x' } }, { tags: [] }]
    ]) {
      for (const b of bodies) { assert.equal(await call(method, url, b), 400, `${method} ${url} ${JSON.stringify(b)}`); }
    }
    assert.deepEqual(ctx.sim.exportConfig(), before);
  } finally { await ctx.shutdown(); }
});
