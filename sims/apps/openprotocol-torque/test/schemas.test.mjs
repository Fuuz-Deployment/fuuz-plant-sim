/* The Effect Schemas at the edge: env, settings, tag addresses and the MID 0018 / 0019 data fields. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressErrors, decodeBatch, decodeEnv, decodePset, settingsErrors, settingsOf, SETTINGS_DEFAULTS } from '../src/server/schemas.ts';

test('env: defaults, a port, and a bad port refused at start', () => {
  assert.deepEqual(decodeEnv({}), { protocolPort: 4545, advertiseHost: 'localhost' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '4546', ADVERTISE_HOST: '198.18.0.40' }), { protocolPort: 4546, advertiseHost: '198.18.0.40' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '' }), { protocolPort: 4545, advertiseHost: 'localhost' });
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
});

test('settings: the shipped defaults pass; numbers or numeric strings; each bad value named', () => {
  assert.deepEqual(settingsErrors(SETTINGS_DEFAULTS), []);
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors({ keepAliveTimeoutS: '0', maxClients: '2', cellId: 9999, channelId: 99, other: 'kept' }), []);
  assert.deepEqual(settingsErrors({ keepAliveTimeoutS: -1, maxClients: 0, cellId: 10000, channelId: 1.5 }), [
    'keepAliveTimeoutS must be a number >= 0 (0 = never)',
    'maxClients must be a whole number >= 1',
    'cellId must be a whole number 0-9999 (4 digits in MID 0002 / 0061)',
    'channelId must be a whole number 0-99 (2 digits in MID 0002 / 0061)'
  ]);
  assert.deepEqual(settingsErrors({ maxClients: 'lots' }), ['maxClients must be a whole number >= 1']);
  assert.deepEqual(settingsOf({ cellId: '7', maxClients: '' }), { ...SETTINGS_DEFAULTS, cellId: 7 });
});

test('addresses: mid is 4 digits, param 2 digits, both optional', () => {
  assert.deepEqual(addressErrors({}), []);
  assert.deepEqual(addressErrors({ mid: '0061', param: '15' }), []);
  assert.deepEqual(addressErrors({ mid: '', param: '' }), []);
  assert.deepEqual(addressErrors({ mid: '61' }), ['mid must be 4 digits, e.g. 0061']);
  assert.deepEqual(addressErrors({ mid: null, param: 'x' }), ['mid must be 4 digits, e.g. 0061', 'param must be 2 digits, e.g. 15']);
});

test('MID 0018 / 0019 data', () => {
  assert.deepEqual(decodePset('007'), { ok: true, value: 7 });
  assert.equal(decodePset('000').ok, false);
  assert.equal(decodePset('abc').ok, false);
  assert.deepEqual(decodeBatch('00312'), { ok: true, value: { pset: 3, size: 12 } });
  assert.deepEqual(decodeBatch('00000'), { ok: true, value: { pset: 0, size: 0 } });
  for (const bad of ['000', '', '1e2', '0x7', ' 12', '7']) { assert.equal(decodeBatch(bad).ok, false, `batch "${bad}"`); }
  for (const bad of ['', '7', '1e2', '0x7', '-07', '0071']) { assert.equal(decodePset(bad).ok, false, `pset "${bad}"`); }
  assert.equal(decodeBatch('003-1').ok, false);
  assert.equal(decodeBatch('003xx').ok, false);
});
