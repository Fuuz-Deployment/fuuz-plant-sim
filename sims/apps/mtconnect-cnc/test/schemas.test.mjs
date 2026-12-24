/* The Effect Schemas at the edge: env, settings (every preset's), components, tag addresses and the agent's query parameters. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeConfig } from '@fuuz-sims/sdk';
import { componentErrors, decodeEnv, decodeQuery, intParam, settingsErrors } from '../src/schemas.ts';
import { validateAddress, validateModel } from '../src/mtc/devices.ts';
import { validateSettings } from '../src/main.ts';

const PRESETS = fs.readdirSync(new URL('../presets/', import.meta.url)).map(f => f.replace(/\.json$/, ''));
const preset = id => JSON.parse(fs.readFileSync(new URL(`../presets/${id}.json`, import.meta.url), 'utf8'));

test('env: defaults, ports, backend, the endpoint, and a bad value refused at start', () => {
  assert.deepEqual(decodeEnv({}), { protocolPort: undefined, advertisePort: '', advertiseHost: undefined, backend: 'auto', bin: undefined, agentDir: undefined, shdrPort: undefined, cppagentPort: undefined });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '5021', AGENT_BACKEND: 'node', SHDR_PORT: '0', CPPAGENT_PORT: '5099', MTCAGENT_BIN: '/opt/mtcagent', AGENT_DIR: '/data/x' }),
    { protocolPort: 5021, advertisePort: '5021', advertiseHost: undefined, backend: 'node', bin: '/opt/mtcagent', agentDir: '/data/x', shdrPort: 0, cppagentPort: 5099 });
  assert.equal(decodeEnv({ PROTOCOL_PORT: '0', ADVERTISE_PORT: '5022' }).protocolPort, 0);
  assert.equal(decodeEnv({ PROTOCOL_PORT: '0', ADVERTISE_PORT: '5022' }).advertisePort, '5022');
  assert.equal(decodeEnv({ ADVERTISE_HOST: '198.18.0.21' }).advertiseHost, '198.18.0.21');
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', AGENT_BACKEND: '', AGENT_DIR: '', ADVERTISE_HOST: '' }), decodeEnv({}));
  assert.equal(decodeEnv({ AGENT_BACKEND: 'cppagent' }).backend, 'cppagent');
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ SHDR_PORT: '70000' }), /SHDR_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ CPPAGENT_PORT: '-1' }), /CPPAGENT_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: 'x' }), /ADVERTISE_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST must be a host name or address/);
  assert.throws(() => decodeEnv({ AGENT_BACKEND: 'java' }), /AGENT_BACKEND must be auto, node or cppagent/);
});

test('every preset is checked here (all six)', () => { assert.equal(PRESETS.length, 6); });

for (const id of PRESETS) {
  test(`settings: the ${id} preset's settings pass`, () => {
    const p = preset(id);
    assert.deepEqual(settingsErrors(p.settings), []);
    assert.deepEqual(componentErrors(p.settings.components).errors, []);
    assert.deepEqual(validateSettings(p.settings, p), []);
    for (const t of normalizeConfig(p).tags) { assert.deepEqual(validateAddress(t), [], `${id} ${t.id}`); }
  });
}

test('settings: lenient where the old checks were, each bad value named in the old words and order', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors({ agentBackend: '', streaming: undefined, schemaVersion: 1.2, port: '8082', bufferSize: '333', other: 'kept' }), []);
  assert.deepEqual(settingsErrors({ agentBackend: 'java', streaming: 'sometimes', nativeCodeFormat: 'hex', schemaVersion: '3.0', port: 0, bufferSize: 4 }), [
    'agentBackend must be one of cppagent, node',
    'streaming must be one of allow, refuse',
    'nativeCodeFormat must be one of asIs, bareNumber',
    'schemaVersion must be one of 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 2.0, 2.1, 2.2, 2.3, 2.4, 2.5',
    'port must be 1..65535',
    'bufferSize must be 8..1048576'
  ]);
  /* as before: null is a value (not the default) for these keys */
  assert.deepEqual(settingsErrors({ agentBackend: null, port: null, schemaVersion: '' }), [
    'agentBackend must be one of cppagent, node',
    'schemaVersion must be one of 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 2.0, 2.1, 2.2, 2.3, 2.4, 2.5',
    'port must be 1..65535'
  ]);
  assert.deepEqual(settingsErrors({ port: 1.5 }), ['port must be 1..65535']);
  assert.deepEqual(settingsErrors({ port: 65536, bufferSize: (1 << 20) + 1 }), ['port must be 1..65535', 'bufferSize must be 8..1048576']);
});

test('components: id, duplicate, type, parent, then the tags, in the old order', () => {
  const comps = [{ id: 'ctl', type: 'Controller' }, { id: 'ctl', type: 'Controller' }, { id: '1x', type: 'Linear' }, { id: 'x', type: 'linear axis', parent: 'ctl' }, { id: 'y', type: 'Linear', parent: 'nope' }, null];
  assert.deepEqual(componentErrors(comps).errors, [
    'duplicate component id ctl',
    'component id "1x" is not a valid XML id',
    'component x: type must be an element name such as Linear or Controller',
    'component id undefined is not a valid XML id',
    'component y: unknown parent nope'
  ]);
  assert.deepEqual(componentErrors([{ id: 'a', type: 'Linear', parent: 'b' }, { id: 'b', type: 'Linear', parent: 'a' }]).errors, ['component a: its parents form a loop', 'component b: its parents form a loop']);
  assert.deepEqual(componentErrors('not a list').errors, []);
  const cfg = { tags: [
    { id: 'a', address: { dataItemId: 'Xact', component: 'x' } },
    { id: 'b', address: { dataItemId: 'Xact', component: 'device' } },
    { id: 'c', address: { dataItemId: 'z1', component: 'zz' } },
    { id: 'd', address: { dataItemId: 'ctl' } },
    { id: 'e', address: {} }
  ] };
  assert.deepEqual(validateModel({ components: [{ id: 'ctl', type: 'Controller' }, { id: 'x', type: 'Linear', parent: 'ctl' }] }, cfg), [
    'duplicate dataItemId Xact',
    'tag c: unknown component zz',
    'dataItemId ctl clashes with a component id'
  ]);
});

test('addresses: dataItemId, category, type, role and CONDITION tags, in the old order and words', () => {
  const tag = (address, dataType = 'float') => ({ id: 't', dataType, address });
  assert.deepEqual(validateAddress(tag({ dataItemId: 'Xact', category: 'SAMPLE', type: 'POSITION' })), []);
  assert.deepEqual(validateAddress(tag({ dataItemId: 'cool', category: 'EVENT', type: 'x:COOLANT', role: '' })), []);
  assert.deepEqual(validateAddress(tag({ dataItemId: 'cond', category: 'CONDITION', type: 'SYSTEM' }, 'string')), []);
  assert.deepEqual(validateAddress(tag({ dataItemId: 'ex', category: 'EVENT', type: 'EXECUTION', role: 'execution' })), []);
  assert.deepEqual(validateAddress(tag({})), ['dataItemId is required (the MTConnect DataItem id)']);
  assert.deepEqual(validateAddress(tag({ dataItemId: '', category: 'x' })), ['dataItemId is required (the MTConnect DataItem id)']);
  assert.deepEqual(validateAddress({ id: 't', dataType: 'float' }), ['dataItemId is required (the MTConnect DataItem id)']);
  assert.deepEqual(validateAddress(tag({ dataItemId: '1x', category: 'VALUE', type: 'position', role: 'boss' })), [
    'dataItemId must be an XML id (letters, digits, _ . -)',
    'category must be SAMPLE, EVENT or CONDITION',
    'type must be an MTConnect type such as EXECUTION or x:COOLANT',
    'role must be one of availability, estop, execution, alarmText'
  ]);
  assert.deepEqual(validateAddress(tag({ dataItemId: 'c', category: 'CONDITION', type: 'SYSTEM' })), ['CONDITION items must be string tags (their value is the summary level)']);
  assert.deepEqual(validateAddress(tag({ dataItemId: 'c', category: 'SAMPLE' })), ['type must be an MTConnect type such as EXECUTION or x:COOLANT']);
  /* already broken before (a list, not an id): refused now */
  assert.deepEqual(validateAddress(tag({ dataItemId: ['Xact'], category: 'SAMPLE', type: 'POSITION' })), ['dataItemId must be an XML id (letters, digits, _ . -)']);
});

test('query parameters: the last of a repeated one; integers as Number() reads them; the old INVALID_REQUEST text', () => {
  assert.deepEqual(decodeQuery(new URLSearchParams('from=5&count=10&path=//Linear&other=1&count=20')), { from: '5', count: '20', path: '//Linear' });
  assert.deepEqual(decodeQuery(new URLSearchParams('')), {});
  assert.deepEqual(intParam('42', 'count'), { ok: true, value: 42 });
  assert.deepEqual(intParam('-5', 'count'), { ok: true, value: -5 });
  assert.deepEqual(intParam('', 'count'), { ok: true, value: 0 });
  assert.deepEqual(intParam('1e3', 'from'), { ok: true, value: 1000 });
  assert.deepEqual(intParam('1.5', 'from'), { ok: false, error: "'from' must be an integer" });
  assert.deepEqual(intParam('abc', 'at'), { ok: false, error: "'at' must be an integer" });
  assert.deepEqual(intParam('x', 'interval'), { ok: false, error: "'interval' must be an integer" });
});
