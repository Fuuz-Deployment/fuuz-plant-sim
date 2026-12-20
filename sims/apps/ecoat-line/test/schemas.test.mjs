/* The Effect Schemas at the edge (src/schemas.ts): env, settings (every preset's included) and tag addresses.
   main.ts's validateSettings / validateAddress hand straight to settingsErrors / addressErrors. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addressErrors, decodeEnv, settingsErrors, SIGNAL_TYPES } from '../src/schemas.ts';
import { validateAddress, validateSettings } from '../src/main.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => ({ f, p: JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8')) }));
const PATH = 'path must be segments separated by / (no empty segments)';
const SIGNAL = 'signalType must be one of Measurement, State, Text, Alarm, Speed, CountTotal, CountGood';

test('env: defaults, values, and a bad value refused at start', () => {
  const d = { port: 4870, resourcePath: '/UA/PlantSim', altHosts: [], advertised: [], advertiseHost: 'localhost', advertisePort: 4870, pkiDir: null };
  assert.deepEqual(decodeEnv({}), d);
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', OPCUA_PATH: '', ADVERTISE_PORT: '', PKI_DIR: '', OPCUA_ALT_HOSTS: '' }), d);
  assert.deepEqual(decodeEnv({
    PROTOCOL_PORT: '4871', OPCUA_PATH: '/UA/Ecoat', OPCUA_ALT_HOSTS: ' pc1, pc1.tail.ts.net ,,', ADVERTISE_HOST: '198.18.0.41',
    OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4872/UA/Ecoat, opc.tcp://localhost:4872/UA/Ecoat,opc.tcp://[::1]:4873', PKI_DIR: 'C:\\sims\\pki'
  }), {
    port: 4871, resourcePath: '/UA/Ecoat', altHosts: ['pc1', 'pc1.tail.ts.net'], advertised: ['opc.tcp://localhost:4872/UA/Ecoat', 'opc.tcp://[::1]:4873'],
    advertiseHost: '198.18.0.41', advertisePort: 4871, pkiDir: 'C:\\sims\\pki'
  });
  assert.equal(decodeEnv({ PROTOCOL_PORT: '4871', ADVERTISE_PORT: '4999' }).advertisePort, 4999);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: '-1' }), /ADVERTISE_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
  assert.throws(() => decodeEnv({ OPCUA_PATH: 'UA/PlantSim' }), /OPCUA_PATH must be a resource path starting with \//);
  assert.throws(() => decodeEnv({ OPCUA_ALT_HOSTS: 'pc1,bad host' }), /OPCUA_ALT_HOSTS/);
  assert.throws(() => decodeEnv({ OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4872/UA,not a url' }), /OPCUA_ADVERTISED_ENDPOINTS/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', OPCUA_PATH: 'y' }), /PROTOCOL_PORT.*; OPCUA_PATH/);
});

test('settings: every preset passes, and the address of every preset tag', () => {
  assert.ok(presets.length >= 1);
  for (const { f, p } of presets) {
    assert.deepEqual(validateSettings(p.settings || {}), [], f);
    for (const t of p.tags) { assert.deepEqual(validateAddress(t), [], `${f} ${t.id}`); }
  }
});

test('settings: security and anonymous access, each bad value named (messages as before)', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors({ security: 'all', allowAnonymous: false, username: 'op', password: 'x', alternateHostnames: 'pc1', other: 1 }), []);
  assert.deepEqual(settingsErrors({ security: undefined, allowAnonymous: true }), []);
  assert.deepEqual(settingsErrors({ security: 'some', allowAnonymous: false }), ['security must be "none" or "all"', 'set a username when anonymous access is off']);
  assert.deepEqual(settingsErrors({ security: null }), ['security must be "none" or "all"']);
  assert.deepEqual(settingsErrors({ security: '' }), ['security must be "none" or "all"']);
  assert.deepEqual(settingsErrors({ allowAnonymous: false, username: '' }), ['set a username when anonymous access is off']);
  assert.deepEqual(settingsErrors({ allowAnonymous: 'no' }), []);
});

test('addresses: path segments and signal types (messages as before)', () => {
  assert.deepEqual(addressErrors({}), []);
  assert.deepEqual(addressErrors(null), []);
  assert.deepEqual(addressErrors({ path: '', signalType: '' }), []);
  assert.deepEqual(addressErrors({ path: 'ENT-ACME/SITE-DETROIT/AREA-COATING/MOCK-LN-ECOAT/Sim/SimSpeed', signalType: 'Measurement' }), []);
  for (const signalType of SIGNAL_TYPES) { assert.deepEqual(addressErrors({ signalType }), [], signalType); }
  assert.deepEqual(addressErrors({ path: 'A B/C' }), []);
  assert.deepEqual(addressErrors({ path: '/AREA' }), [PATH]);
  assert.deepEqual(addressErrors({ path: 'A//B' }), [PATH]);
  assert.deepEqual(addressErrors({ path: 7 }), [PATH]);
  assert.deepEqual(addressErrors({ path: null }), [PATH]);
  assert.deepEqual(addressErrors({ signalType: 'measurement' }), [SIGNAL]);
  assert.deepEqual(addressErrors({ path: 'A/', signalType: 3 }), [PATH, SIGNAL]);
  assert.deepEqual(validateAddress({ id: 'x', address: { path: 'A//B' } }), [PATH]);
});
