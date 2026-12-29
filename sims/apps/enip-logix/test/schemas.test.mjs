/* The Effect Schemas at the edge: env, settings (every preset's), tag addresses. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addressErrors, decodeEnv, settingsErrors } from '../src/schemas.ts';
import { validateAddress, validators } from '../src/main.ts';

const PRESETS = fs.readdirSync(new URL('../presets/', import.meta.url)).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5));
const preset = id => JSON.parse(fs.readFileSync(new URL(`../presets/${id}.json`, import.meta.url), 'utf8'));

test('env: defaults, ports, addresses, and a bad value refused at start', () => {
  const defaults = { protocolPort: 44818, networkPort: undefined, bindHost: undefined, listIdentityPort: 44818, advertiseIp: undefined, advertiseHost: 'localhost', endpointPort: 44818 };
  assert.deepEqual(decodeEnv({}), defaults);
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', BIND_HOST: '', LISTIDENTITY_PORT: '', ADVERTISE_HOST: '', ADVERTISE_PORT: '' }), defaults);
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '0' }), { ...defaults, protocolPort: 0, endpointPort: 0 });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '44819', ADVERTISE_PORT: '44820' }), { ...defaults, protocolPort: 44819, endpointPort: 44820 });
  /* the L330ER's environment from install/sim.json (after src/launch.ts strips the L330ER_ prefix) */
  assert.deepEqual(decodeEnv({ BIND_HOST: '198.18.0.32', ADVERTISE_IP: '198.18.0.32', ADVERTISE_HOST: '198.18.0.32', LISTIDENTITY_PORT: '44818', OTHER: 'x' }),
    { ...defaults, bindHost: '198.18.0.32', advertiseIp: '198.18.0.32', advertiseHost: '198.18.0.32' });
  assert.equal(decodeEnv({ NETWORK_PORT: '44831' }).networkPort, 44831);
  assert.throws(() => decodeEnv({ NETWORK_PORT: 'x' }), /NETWORK_PORT must be a TCP port 0-65535/);
  assert.equal(decodeEnv({ ADVERTISE_IP: '' }).advertiseIp, '');
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /^Error: PROTOCOL_PORT must be a TCP port 0-65535$/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT/);
  assert.throws(() => decodeEnv({ LISTIDENTITY_PORT: '-1' }), /LISTIDENTITY_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: '4481x' }), /ADVERTISE_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ BIND_HOST: '198.18.0.31 ' }), /BIND_HOST must be a host name or address/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a/b' }), /ADVERTISE_HOST must be a host name or address/);
  assert.throws(() => decodeEnv({ ADVERTISE_IP: 'plc1' }), /ADVERTISE_IP must be an IPv4 address/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', ADVERTISE_IP: 'y' }), /^Error: PROTOCOL_PORT must be a TCP port 0-65535; ADVERTISE_IP must be an IPv4 address$/);
});

test('presets: there are two', () => { assert.deepEqual(PRESETS.sort(), ['ab-1756-l83e', 'ab-5069-l330er']); });

for (const id of PRESETS) {
  test(`settings: the ${id} preset's settings pass, with its tag database`, () => {
    const p = preset(id);
    assert.deepEqual(settingsErrors(p.settings), []);
    assert.deepEqual(validators().validateSettings(p.settings, p), []);
    for (const t of p.tags) { assert.deepEqual(validateAddress(t), [], t.id); }
  });
}

test('settings: lenient where the old checks were (defaults, numeric strings, null and "" as 0)', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors(undefined), []);
  assert.deepEqual(settingsErrors({ slot: '3', chassisSize: '17', connLimitCode: '282', maxConnections: null, emptySlotDelayMs: '', advertiseIp: '', udts: null, tags: null, other: 'kept' }), []);
  assert.deepEqual(settingsErrors({ advertiseIp: '10.1.2.3', programs: ['MainProgram', 'Filler'], keyswitch: 'prog', notRunningMode: 'faulted' }), []);
});

test('settings: each bad value named in the old words and order', () => {
  assert.deepEqual(settingsErrors({
    slot: 256, chassisSize: 0, emptySlotDelayMs: 1.5, maxConnectionSize: 499, maxConnections: 'many', maxSessions: null, protocolErrorStatus: 0,
    connLimitCode: 0x0100, keyswitch: 'REMOTE', notRunningMode: 'stopped', advertiseIp: 'plc', programs: ['Main Program'], udts: [], tags: 'x'
  }), [
    'slot must be an integer 0..255',
    'chassisSize must be an integer 1..256',
    'emptySlotDelayMs must be an integer 0..60000',
    'maxConnectionSize must be an integer 500..65535',
    'maxConnections must be an integer 0..4096',
    'maxSessions must be an integer 1..4096',
    'protocolErrorStatus must be an integer 1..255',
    'connLimitCode must be 275 (0x0113) or 282 (0x011A)',
    'keyswitch must be remote, run or prog',
    'notRunningMode must be program or faulted',
    'advertiseIp must be an IPv4 address',
    'programs must be a list of Logix names',
    'udts must be an object { NAME: { members: [...] } }',
    'tags must be an object { "Base": { type, dims?, access? } }'
  ]);
  assert.deepEqual(settingsErrors({ slot: undefined }), ['slot must be an integer 0..255']);
  assert.deepEqual(settingsErrors({ programs: 'MainProgram' }), ['programs must be a list of Logix names']);
  /* the shape first; the tag database only once the shape is valid */
  const cfg = { tags: [{ id: 't', dataType: 'float32', address: { tagPath: 'Line.Speed' } }] };
  assert.deepEqual(validators().validateSettings({ slot: -1 }, cfg), ['slot must be an integer 0..255']);
  assert.deepEqual(validators().validateSettings({}, cfg), ['tag t: Line is a structure; declare it in settings.tags']);
});

test('addresses: tagPath syntax first, then type, access and role; control on simulator-control tags', () => {
  assert.deepEqual(addressErrors({ tagPath: 'Line.Speed' }), []);
  assert.deepEqual(addressErrors({ tagPath: 'Program:MainProgram.Count', type: 'dint', access: 'ReadOnly', role: 'alarmCount' }), []);
  assert.deepEqual(addressErrors({ tagPath: 'Motor[3].Amps', type: 'MOTOR', access: '', role: null }), []);
  assert.deepEqual(addressErrors({}), ['tagPath: tagPath is required']);
  assert.deepEqual(addressErrors({ tagPath: 42 }), ['tagPath: tagPath is required']);
  assert.deepEqual(addressErrors({ tagPath: 'Program:Main', type: '1x' }), ['tagPath: program-scoped paths look like Program:<name>.<tag>']);
  assert.deepEqual(addressErrors({ tagPath: 'A[x]' }), ['tagPath: bad path segment "A[x]" (expected Name or Name[index])']);
  assert.deepEqual(addressErrors({ tagPath: 'A.64' }), ['tagPath: bit must be 0..63']);
  assert.deepEqual(addressErrors({ tagPath: 'A', type: '1x', access: 'readwrite', role: 'go' }), [
    'type must be a Logix type',
    'access must be ReadWrite, ReadOnly, None',
    'role must be one of alarmBits, alarmCode, alarmCount, start, stop, reset'
  ]);
  assert.deepEqual(addressErrors({ internal: true, control: 'slot' }), []);
  assert.deepEqual(addressErrors({ internal: 'true' }), []);
  assert.deepEqual(addressErrors({ internal: true, tagPath: 'bad path!' }), []);
  assert.deepEqual(addressErrors({ internal: true, control: 'reboot' }), ['control must be one of slot, maxConnections, download']);
  /* validateAddress: the same messages for a tag */
  assert.deepEqual(validateAddress({ id: 'x', dataType: 'int32', address: { tagPath: 'A', role: 'go' } }), ['role must be one of alarmBits, alarmCode, alarmCount, start, stop, reset']);
  assert.deepEqual(validateAddress({ id: 'x', dataType: 'int32', address: { internal: true, control: 'reboot' } }), ['control must be one of slot, maxConnections, download']);
});
