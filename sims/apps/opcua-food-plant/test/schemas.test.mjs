/* The Effect Schemas at the edge: env, settings (every preset's included), settings.packml, tag addresses and
   SetMachSpeed's argument. main.ts's validateSettings / validateAddress hand straight to settingsErrors / addressErrors. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addressErrors, decodeEnv, machSpeedArg, settingsErrors } from '../src/schemas.ts';
import { validateSettings } from '../src/main.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => ({ f, p: JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8')) }));

test('env: defaults, values, and a bad value refused at start', () => {
  assert.deepEqual(decodeEnv({}), { port: 4840, resourcePath: '/UA/FoodPlant', altHosts: [], advertised: [], advertiseHost: 'localhost', advertisePort: 4840, pkiDir: null });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', OPCUA_PATH: '', ADVERTISE_PORT: '', PKI_DIR: '' }), decodeEnv({}));
  assert.deepEqual(decodeEnv({
    PROTOCOL_PORT: '4841', OPCUA_PATH: '/UA/Dairy', OPCUA_ALT_HOSTS: ' pc1, pc1.tail.ts.net ,,', ADVERTISE_HOST: '198.18.0.41',
    OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4842/UA/Dairy, opc.tcp://localhost:4842/UA/Dairy,opc.tcp://[::1]:4843', PKI_DIR: 'C:\\sims\\pki'
  }), {
    port: 4841, resourcePath: '/UA/Dairy', altHosts: ['pc1', 'pc1.tail.ts.net'], advertised: ['opc.tcp://localhost:4842/UA/Dairy', 'opc.tcp://[::1]:4843'],
    advertiseHost: '198.18.0.41', advertisePort: 4841, pkiDir: 'C:\\sims\\pki'
  });
  assert.equal(decodeEnv({ PROTOCOL_PORT: '4841', ADVERTISE_PORT: '4999' }).advertisePort, 4999);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: '-1' }), /ADVERTISE_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
  assert.throws(() => decodeEnv({ OPCUA_PATH: 'UA/FoodPlant' }), /OPCUA_PATH must be a resource path starting with \//);
  assert.throws(() => decodeEnv({ OPCUA_ALT_HOSTS: 'pc1,bad host' }), /OPCUA_ALT_HOSTS/);
  assert.throws(() => decodeEnv({ OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4841/UA,not a url' }), /OPCUA_ADVERTISED_ENDPOINTS/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', OPCUA_PATH: 'y' }), /PROTOCOL_PORT.*; OPCUA_PATH/);
});

test('settings: every preset passes, and the address of every preset tag', () => {
  assert.ok(presets.length >= 1);
  for (const { f, p } of presets) {
    assert.deepEqual(settingsErrors(p.settings || {}), [], f);
    assert.deepEqual(validateSettings(p.settings || {}), [], f);
    for (const t of p.tags) { assert.deepEqual(addressErrors(t.address), [], `${f} ${t.id}`); }
  }
});

test('settings: OPC UA settings, each bad value named (messages as before)', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors({ enterprise: 'ENT-X', site: 'SITE-Y', security: 'all', allowAnonymous: false, username: 'op', other: 1 }), []);
  assert.deepEqual(settingsErrors({ enterprise: undefined, security: undefined, packml: undefined }), []);
  assert.deepEqual(settingsErrors({ enterprise: 'A/B', site: 3, security: 'some', allowAnonymous: false }), [
    'enterprise must be a name without /',
    'site must be a name without /',
    'security must be "none" or "all"',
    'set a username when anonymous access is off'
  ]);
  assert.deepEqual(settingsErrors({ enterprise: null, security: null }), ['enterprise must be a name without /', 'security must be "none" or "all"']);
  assert.deepEqual(settingsErrors({ allowAnonymous: false, username: '' }), ['set a username when anonymous access is off']);
});

test('settings.packml: machines list, keys, names, design speed (messages and order as before)', () => {
  const ok = { key: 'Filler', name: 'FILLER01', designSpeed: 300 };
  assert.deepEqual(settingsErrors({ packml: { machines: [] } }), []);
  assert.deepEqual(settingsErrors({ packml: { autoRun: 'yes', actingS: 'x', machines: [ok, { ...ok, key: 'Capper', designSpeed: '25' }] } }), []);
  for (const bad of [{}, { machines: {} }, { machines: 'Filler' }, { machines: null }, 3, 'x', null]) {
    assert.deepEqual(settingsErrors({ packml: bad }), ['packml.machines must be an array'], JSON.stringify(bad));
  }
  assert.deepEqual(settingsErrors({ packml: { machines: [ok, { key: 'Filler', name: '', designSpeed: 0 }, { key: '1x', name: 'X', designSpeed: 'fast' }, {}, {}] } }), [
    'packml.machines[1]: duplicate key Filler',
    'packml.machines[1].name is required',
    'packml.machines[1].designSpeed must be > 0',
    'packml.machines[2].key must be an identifier (the mirror tag prefix)',
    'packml.machines[2].designSpeed must be > 0',
    'packml.machines[3].key must be an identifier (the mirror tag prefix)',
    'packml.machines[3].name is required',
    'packml.machines[3].designSpeed must be > 0',
    'packml.machines[4].key must be an identifier (the mirror tag prefix)',
    'packml.machines[4]: duplicate key undefined',
    'packml.machines[4].name is required',
    'packml.machines[4].designSpeed must be > 0'
  ]);
  assert.deepEqual(settingsErrors({ site: 'A/B', packml: { machines: [{ ...ok, key: 'a b' }] } }), ['site must be a name without /', 'packml.machines[0].key must be an identifier (the mirror tag prefix)']);
});

test('SetMachSpeed argument: a number >= 0 (numeric text too), else out of range', () => {
  assert.equal(machSpeedArg(0), 0);
  assert.equal(machSpeedArg(250.5), 250.5);
  assert.equal(machSpeedArg('120'), 120);
  for (const bad of [-1, Number.NaN, undefined, null, 'fast', {}]) { assert.equal(machSpeedArg(bad), null, String(bad)); }
});

test('addresses: path segments and node id forms (messages as before)', () => {
  assert.deepEqual(addressErrors({}), []);
  assert.deepEqual(addressErrors(null), []);
  assert.deepEqual(addressErrors({ path: 'AREA-PROCESS/LINE-HTST/HTST01/HoldTubeTemp', nodeId: '' }), []);
  for (const nodeId of ['s=HTST01.HoldTubeTemp', 'i=1234', 'g=72962b91-fa75-4ae6-8d28-b404dc7daf63', 'b=M/RbKBsRVkePCePcx24oRA==']) { assert.deepEqual(addressErrors({ nodeId }), [], nodeId); }
  assert.deepEqual(addressErrors({ path: '/AREA' }), ['path must be segments separated by / (no empty segments)']);
  assert.deepEqual(addressErrors({ path: 'A//B' }), ['path must be segments separated by / (no empty segments)']);
  assert.deepEqual(addressErrors({ path: 7 }), ['path must be segments separated by / (no empty segments)']);
  assert.deepEqual(addressErrors({ path: 'A/', nodeId: 'ns=1;s=x' }), ['path must be segments separated by / (no empty segments)', 'nodeId must look like s=…, i=…, g=… or b=…']);
  assert.deepEqual(addressErrors({ nodeId: 1234 }), ['nodeId must look like s=…, i=…, g=… or b=…']);
  assert.deepEqual(addressErrors({ path: 'A B/C' }), []);
});
