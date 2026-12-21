/* The Effect Schemas at the edge: env, settings (every preset's included), settings.plant and tag addresses.
   main.ts's validateSettings / validateAddress hand straight to settingsErrors / addressErrors. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addressErrors, decodeEnv, DEFAULT_PLANT, plantOf, settingsErrors } from '../src/schemas.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => ({ f, p: JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8')) }));

test('env: defaults, values, and a bad value refused at start', () => {
  assert.deepEqual(decodeEnv({}), { port: 4840, resourcePath: '/UA/Aerospace', altHosts: [], advertised: [], advertiseHost: 'localhost', advertisePort: 4840, pkiDir: null });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', OPCUA_PATH: '', ADVERTISE_PORT: '', PKI_DIR: '' }), decodeEnv({}));
  assert.deepEqual(decodeEnv({
    PROTOCOL_PORT: '4891', OPCUA_PATH: '/UA/Wing', OPCUA_ALT_HOSTS: ' pc1, pc1.tail.ts.net ,,', ADVERTISE_HOST: '198.18.0.41',
    OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4841/UA/Wing, opc.tcp://localhost:4841/UA/Wing,opc.tcp://[::1]:4842', PKI_DIR: 'C:\\sims\\pki'
  }), {
    port: 4891, resourcePath: '/UA/Wing', altHosts: ['pc1', 'pc1.tail.ts.net'], advertised: ['opc.tcp://localhost:4841/UA/Wing', 'opc.tcp://[::1]:4842'],
    advertiseHost: '198.18.0.41', advertisePort: 4891, pkiDir: 'C:\\sims\\pki'
  });
  assert.equal(decodeEnv({ PROTOCOL_PORT: '4891', ADVERTISE_PORT: '4999' }).advertisePort, 4999);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: '-1' }), /ADVERTISE_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
  assert.throws(() => decodeEnv({ OPCUA_PATH: 'UA/Aerospace' }), /OPCUA_PATH must be a resource path starting with \//);
  assert.throws(() => decodeEnv({ OPCUA_ALT_HOSTS: 'pc1,bad host' }), /OPCUA_ALT_HOSTS/);
  assert.throws(() => decodeEnv({ OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4841/UA,not a url' }), /OPCUA_ADVERTISED_ENDPOINTS/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', OPCUA_PATH: 'y' }), /PROTOCOL_PORT.*; OPCUA_PATH/);
});

test('settings: every preset passes, and the address of every preset tag', () => {
  assert.ok(presets.length >= 1);
  for (const { f, p } of presets) {
    assert.deepEqual(settingsErrors(p.settings || {}), [], f);
    for (const t of p.tags) { assert.deepEqual(addressErrors(t.address), [], `${f} ${t.id}`); }
  }
});

test('settings: OPC UA settings, each bad value named (messages as before)', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors({ enterprise: 'ENT-X', site: 'SITE-Y', security: 'all', allowAnonymous: false, username: 'op', other: 1 }), []);
  assert.deepEqual(settingsErrors({ enterprise: undefined, security: undefined }), []);
  assert.deepEqual(settingsErrors({ enterprise: 'A/B', site: 3, security: 'some', allowAnonymous: false }), [
    'enterprise must be a name without /',
    'site must be a name without /',
    'security must be "none" or "all"',
    'set a username when anonymous access is off'
  ]);
  assert.deepEqual(settingsErrors({ enterprise: null, security: null }), ['enterprise must be a name without /', 'security must be "none" or "all"']);
  assert.deepEqual(settingsErrors({ allowAnonymous: false, username: '' }), ['set a username when anonymous access is off']);
});

test('settings.plant: known keys, > 0, integers, booleans, the NDT reject rate (messages and order as before)', () => {
  assert.deepEqual(settingsErrors({ plant: DEFAULT_PLANT }), []);
  assert.deepEqual(settingsErrors({ plant: {} }), []);
  assert.deepEqual(settingsErrors({ plant: { mtbfScale: '0.5', queueCap: '8', ndtRejectRate: 0 } }), []);
  for (const bad of [null, [], 'x', 3]) { assert.deepEqual(settingsErrors({ plant: bad }), ['plant must be an object'], JSON.stringify(bad)); }
  const keys = Object.keys(DEFAULT_PLANT).join(', ');
  assert.deepEqual(settingsErrors({ plant: { speed: 1, mtbfScale: 0, queueCap: 2.5, woQty: -3, lotKg: 'lots', autoRun: 'yes', ndtRejectRate: 1.5 } }), [
    `plant.speed is not a plant setting (${keys})`,
    'plant.mtbfScale must be > 0',
    'plant.woQty must be > 0',
    'plant.lotKg must be > 0',
    'plant.queueCap must be an integer',
    'plant.autoRun must be true or false',
    'plant.ndtRejectRate must be 0..1'
  ]);
  assert.deepEqual(settingsErrors({ enterprise: 'A/B', plant: { breakdowns: 1 } }), ['enterprise must be a name without /', 'plant.breakdowns must be true or false']);
});

test('plantOf: defaults under the saved values, numeric strings as numbers', () => {
  assert.deepEqual(plantOf(undefined), DEFAULT_PLANT);
  assert.deepEqual(plantOf({ plant: { mrbHoldS: '600', breakdowns: false, woStart: '' } }), { ...DEFAULT_PLANT, mrbHoldS: 600, breakdowns: false });
  assert.equal(plantOf({ plant: { autoRun: false } }).autoRun, false);
});

test('addresses: path segments and node id forms (messages as before)', () => {
  assert.deepEqual(addressErrors({}), []);
  assert.deepEqual(addressErrors(null), []);
  assert.deepEqual(addressErrors({ path: 'AREA-COMPOSITES/LINE-CURE/AC01/LagTC', nodeId: '' }), []);
  for (const nodeId of ['s=AC01.LagTC', 'i=1234', 'g=72962b91-fa75-4ae6-8d28-b404dc7daf63', 'b=M/RbKBsRVkePCePcx24oRA==']) { assert.deepEqual(addressErrors({ nodeId }), [], nodeId); }
  assert.deepEqual(addressErrors({ path: '/AREA' }), ['path must be segments separated by / (no empty segments)']);
  assert.deepEqual(addressErrors({ path: 'A//B' }), ['path must be segments separated by / (no empty segments)']);
  assert.deepEqual(addressErrors({ path: 7 }), ['path must be segments separated by / (no empty segments)']);
  assert.deepEqual(addressErrors({ path: 'A/', nodeId: 'ns=1;s=x' }), ['path must be segments separated by / (no empty segments)', 'nodeId must look like s=…, i=…, g=… or b=…']);
  assert.deepEqual(addressErrors({ nodeId: 1234 }), ['nodeId must look like s=…, i=…, g=… or b=…']);
  assert.deepEqual(addressErrors({ path: 'A B/C' }), []);
});
