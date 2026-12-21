/* The Effect Schemas at the SDK's edges (src/schemas.ts): the environment and the top-level shape of request bodies. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeEnv, bodyFields, bodyObject, bodyList } from '../src/schemas.ts';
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

test('bodies: bodyFields reads an object; arrays and other values read as {}; null throws the old TypeError', () => {
  const o = { a: 1 };
  assert.equal(bodyFields(o, 'a'), o);
  for (const b of [[], [1, 2], 'abc', 5, true, false, 0, '']) { assert.deepEqual(bodyFields(b, 'a'), {}, JSON.stringify(b)); }
  assert.throws(() => bodyFields(null, 'release'), { name: 'TypeError', message: "Cannot read properties of null (reading 'release')" });
  /* the same message V8 gives */
  assert.throws(() => null.release, { message: "Cannot read properties of null (reading 'release')" });
});

test('bodies: bodyObject reads null as {} too', () => {
  const o = { tag: 'x' };
  assert.equal(bodyObject(o), o);
  for (const b of [null, [], 'abc', 5, true]) { assert.deepEqual(bodyObject(b), {}); }
});

test('bodies: bodyList takes an array, or the list under its key', () => {
  const list = [{ id: 'g' }];
  assert.equal(bodyList(list, 'groups'), list);
  assert.equal(bodyList({ groups: list }, 'groups'), list);
  assert.equal(bodyList({ groups: 'x' }, 'groups'), 'x');
  assert.equal(bodyList({}, 'groups'), undefined);
  assert.equal(bodyList('abc', 'groups'), undefined);
  assert.throws(() => bodyList(null, 'groups'), { message: "Cannot read properties of null (reading 'groups')" });
});

test('bodies over HTTP: the answers the routes gave before', async () => {
  const ctx = await startSim({ app: { id: 't', title: 'T', protocol: 'x', version: '0' }, appDir, defaultPreset: 'example-device', env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false });
  const base = `http://127.0.0.1:${ctx.port}`;
  const call = async (method, url, body) => { const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body }); return [r.status, await r.json()]; };
  try {
    assert.deepEqual(await call('PUT', '/api/device', 'null'), [500, { error: "Cannot read properties of null (reading 'name')" }]);
    assert.equal((await call('PUT', '/api/device', '[1,2]'))[0], 200);
    assert.deepEqual(await call('POST', '/api/device/state', '"abc"'), [400, { error: 'unknown state undefined' }]);
    assert.deepEqual(await call('POST', '/api/faults', 'null'), [500, { error: "Cannot read properties of null (reading 'target')" }]);
    assert.deepEqual(await call('POST', '/api/faults', '[1]'), [400, { error: 'unknown device fault undefined', details: ['unknown device fault undefined'] }]);
    assert.equal((await call('POST', '/api/tags', 'null'))[0], 400);
    assert.deepEqual(await call('PUT', '/api/alarms/ack-tags', 'null'), [200, {}]);
    assert.deepEqual(await call('PUT', '/api/groups', 'null'), [500, { error: "Cannot read properties of null (reading 'groups')" }]);
    assert.deepEqual(await call('PUT', '/api/groups', '{"groups":"x"}'), [500, { error: '(cfg.groups || []).forEach is not a function' }]);
    assert.deepEqual(await call('PUT', '/api/tags/NoSuch', 'null'), [404, { error: 'no tag NoSuch' }]);
    assert.deepEqual(await call('PUT', '/api/log', 'null'), [500, { error: "Cannot read properties of null (reading 'on')" }]);
    assert.deepEqual(await call('PUT', '/api/log', '5'), [200, { on: true }]);
  } finally { await ctx.shutdown(); }
});
