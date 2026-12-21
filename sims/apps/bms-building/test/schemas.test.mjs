/* The Effect Schemas at the edge: env, settings (every preset's), tag addresses (OPC UA path + Modbus) and the FC 05 coil value. */
import fs from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeAddressHead, decodeCoilValue, decodeEnv, pathErrors, scaleErrors, settingsErrors, settingsOf, wordOrderErrors, SETTINGS_DEFAULTS } from '../src/schemas.ts';
import { validateAddress, validateSettings, meta } from '../src/main.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => ({ f, cfg: JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8')) }));

test('env: defaults, ports, lists, and a bad value refused at start', () => {
  const dflt = { protocolPort: 502, opcuaPort: 4840, resourcePath: '/UA/BMS', altHosts: [], advertised: [], advertiseHost: 'localhost', advertisePort: 502, advertiseOpcuaPort: 4840, pkiDir: null };
  assert.deepEqual(decodeEnv({}), dflt);
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', OPCUA_PORT: '', OPCUA_PATH: '', ADVERTISE_PORT: '', ADVERTISE_OPCUA_PORT: '', PKI_DIR: '', OTHER: 'x' }), dflt);
  assert.deepEqual(decodeEnv({
    PROTOCOL_PORT: '5611', OPCUA_PORT: '4911', OPCUA_PATH: '/UA/B1', OPCUA_ALT_HOSTS: ' pc1, pc1.tail.ts.net ,,', ADVERTISE_HOST: '198.18.0.61',
    OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4912/UA/B1, opc.tcp://localhost:4912/UA/B1,opc.tcp://[::1]:4913', PKI_DIR: 'C:\\sims\\pki'
  }), {
    protocolPort: 5611, opcuaPort: 4911, resourcePath: '/UA/B1', altHosts: ['pc1', 'pc1.tail.ts.net'], advertised: ['opc.tcp://localhost:4912/UA/B1', 'opc.tcp://[::1]:4913'],
    advertiseHost: '198.18.0.61', advertisePort: '5611', advertiseOpcuaPort: '4911', pkiDir: 'C:\\sims\\pki'
  });
  /* the Device page shows ADVERTISE_PORT / ADVERTISE_OPCUA_PORT as given, else the protocol ports */
  const e = decodeEnv({ PROTOCOL_PORT: '5611', OPCUA_PORT: '4911', ADVERTISE_PORT: '15611', ADVERTISE_OPCUA_PORT: '14911' });
  assert.equal(e.advertisePort, '15611');
  assert.equal(e.advertiseOpcuaPort, '14911');
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ OPCUA_PORT: '70000' }), /OPCUA_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: '-1' }), /ADVERTISE_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_OPCUA_PORT: 'x' }), /ADVERTISE_OPCUA_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
  assert.throws(() => decodeEnv({ OPCUA_PATH: 'UA/BMS' }), /OPCUA_PATH must be a resource path starting with \//);
  assert.throws(() => decodeEnv({ OPCUA_ALT_HOSTS: 'pc1,bad host' }), /OPCUA_ALT_HOSTS/);
  assert.throws(() => decodeEnv({ OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4912/UA,not a url' }), /OPCUA_ADVERTISED_ENDPOINTS/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', OPCUA_PORT: 'y' }), /PROTOCOL_PORT.*; OPCUA_PORT/);
});

test('env: the Device page endpoints read the process environment', () => {
  const keep = { ...process.env };
  try {
    for (const k of ['ADVERTISE_HOST', 'ADVERTISE_PORT', 'ADVERTISE_OPCUA_PORT', 'PROTOCOL_PORT', 'OPCUA_PORT', 'OPCUA_PATH']) { delete process.env[k]; }
    assert.deepEqual(meta.endpoints(), [{ label: 'Modbus TCP', url: 'localhost:502  (unit 1)' }, { label: 'OPC UA', url: 'opc.tcp://localhost:4840/UA/BMS' }]);
    Object.assign(process.env, { PROTOCOL_PORT: '5611', OPCUA_PORT: '4911', ADVERTISE_HOST: 'host.docker.internal' });
    assert.deepEqual(meta.endpoints(), [{ label: 'Modbus TCP', url: 'host.docker.internal:5611  (unit 1)' }, { label: 'OPC UA', url: 'opc.tcp://host.docker.internal:4911/UA/BMS' }]);
  } finally {
    for (const k of Object.keys(process.env)) { if (!(k in keep)) { delete process.env[k]; } }
    Object.assign(process.env, keep);
  }
});

test('settings: every preset, the defaults and numeric strings pass', () => {
  assert.ok(presets.length >= 3);
  for (const { f, cfg } of presets) { assert.deepEqual(validateSettings(cfg.settings), [], f); }
  assert.deepEqual(settingsErrors(SETTINGS_DEFAULTS), []);
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors(undefined), []);
  assert.deepEqual(settingsErrors(null), []);
  assert.deepEqual(settingsErrors({ unitId: '7', maxConnections: '2', idleTimeoutS: '30', utcOffsetH: '-6', weatherVariability: '0', other: 'kept' }), []);
  assert.deepEqual(settingsErrors({ clockStart: '2026-07-13T05:00' }), []);
  assert.deepEqual(settingsErrors({ clockStart: '2026-07-13T05:00Z' }), []);
  assert.deepEqual(settingsErrors({ security: 'all', allowAnonymous: false, username: 'op', password: 'x' }), []);
});

test('settings: each bad value is named, in the old order and words', () => {
  assert.deepEqual(settingsErrors({
    wordOrder: 'middle', unitIdPolicy: 'maybe', unitId: 256, unmapped: 'never', maxConnections: 0, idleTimeoutS: -1,
    enterprise: 'A/B', site: 3, security: 'some', allowAnonymous: false, username: '', clockStart: 'soon',
    utcOffsetH: 15, weatherOffsetF: 41, weatherVariability: 4, overrideMin: 0, chillerLockoutF: 91, boilerLockoutF: 19,
    econHighLimitF: 29, filterLoadingPerDay: 11, filterAlarmInWC: 0, zoneAlarmDevF: 0.4, zoneAlarmDelayMin: 241, equipmentMtbfDays: 0
  }), [
    'wordOrder must be lowFirst or highFirst',
    'unitIdPolicy must be any or strict',
    'unitId must be 0..255',
    'unmapped must be range, zero or exception',
    'maxConnections must be 1..64',
    'idleTimeoutS must be >= 0',
    'enterprise must be a name without /',
    'site must be a name without /',
    'security must be "none" or "all"',
    'set a username when anonymous access is off',
    'clockStart must be a local date-time like 2026-07-13T05:00, or empty',
    'utcOffsetH must be -12..14',
    'weatherOffsetF must be -40..40',
    'weatherVariability must be 0..3',
    'overrideMin must be 1..1440',
    'chillerLockoutF must be -20..90',
    'boilerLockoutF must be 20..100',
    'econHighLimitF must be 30..90',
    'filterLoadingPerDay must be 0..10',
    'filterAlarmInWC must be 0.1..3',
    'zoneAlarmDevF must be 0.5..20',
    'zoneAlarmDelayMin must be 0..240',
    'equipmentMtbfDays must be 0.01..3650'
  ]);
  /* null and '' override the default and are judged as before (+null = 0, +'' = 0) */
  assert.deepEqual(settingsErrors({ unitId: null, maxConnections: '', overrideMin: null, enterprise: null }), ['maxConnections must be 1..64', 'enterprise must be a name without /', 'overrideMin must be 1..1440']);
  assert.deepEqual(settingsErrors({ unitId: 'one' }), ['unitId must be 0..255']);
  assert.deepEqual(settingsErrors({ allowAnonymous: false }), ['set a username when anonymous access is off']);
  assert.deepEqual(settingsErrors({ weatherOffsetF: 'warm' }), ['weatherOffsetF must be -40..40']);
});

test('settingsOf: the saved settings over the defaults, as saved', () => {
  assert.deepEqual(settingsOf(undefined), SETTINGS_DEFAULTS);
  assert.deepEqual(settingsOf({ unitId: '7', extra: 1 }), { ...SETTINGS_DEFAULTS, unitId: '7', extra: 1 });
});

test('addresses: OPC UA path, Modbus table / address / scale / word order (messages as before)', () => {
  for (const { f, cfg } of presets) {
    for (const t of cfg.tags) { assert.deepEqual(validateAddress(t, { tags: cfg.tags.filter(o => o !== t) }), [], `${f} ${t.id}`); }
  }
  assert.deepEqual(pathErrors({}), []);
  assert.deepEqual(pathErrors(null), []);
  assert.deepEqual(pathErrors({ path: '' }), []);
  assert.deepEqual(pathErrors({ path: 'AHU-1/SupplyAirTemp' }), []);
  for (const path of ['/AHU-1', 'A//B', 'A/', ' A', 7, null]) { assert.deepEqual(pathErrors({ path }), ['path must be segments separated by / (no empty segments)'], JSON.stringify(path)); }
  assert.deepEqual(decodeAddressHead({ table: 'input', address: '12' }), { ok: true, value: { table: 'input', address: 12 } });
  assert.deepEqual(decodeAddressHead({ table: 'inputs', address: 'x' }), { ok: false, error: 'table must be one of coil, discrete, input, holding' });
  assert.deepEqual(decodeAddressHead({ address: 1 }), { ok: false, error: 'table must be one of coil, discrete, input, holding' });
  for (const address of [undefined, '', null, -1, 65536, 1.5, 'x']) {
    assert.deepEqual(decodeAddressHead({ table: 'holding', address }), { ok: false, error: 'address must be an integer 0..65535 (0-based wire address)' }, JSON.stringify(address));
  }
  assert.deepEqual(scaleErrors({}), []);
  assert.deepEqual(scaleErrors({ scale: '' }), []);
  assert.deepEqual(scaleErrors({ scale: '10' }), []);
  assert.deepEqual(scaleErrors({ scale: 0 }), ['scale must be > 0']);
  assert.deepEqual(wordOrderErrors({ wordOrder: '' }), []);
  assert.deepEqual(wordOrderErrors({ wordOrder: 'lowFirst' }), []);
  assert.deepEqual(wordOrderErrors({ wordOrder: 'middle' }), ['wordOrder must be empty (use the setting), lowFirst or highFirst']);
  /* a tag: path first, then the Modbus checks; no table = OPC UA only */
  const tag = (address, dataType = 'float32') => ({ id: 'T1', name: 'T1', dataType, address });
  assert.deepEqual(validateAddress(tag({ path: 'A/B' })), []);
  assert.deepEqual(validateAddress(tag({ path: 'A//B', table: 'bogus' })), ['path must be segments separated by / (no empty segments)', 'table must be one of coil, discrete, input, holding']);
  assert.deepEqual(validateAddress(tag({ path: 'A', table: 'coil', address: 3 })), ['coil tags must be dataType bool (type bool)']);
  assert.deepEqual(validateAddress(tag({ table: 'holding', address: 0, scale: -1, wordOrder: 'x' }, 'int16')), ['scale must be > 0', 'wordOrder must be empty (use the setting), lowFirst or highFirst']);
  assert.deepEqual(validateAddress(tag({ table: 'holding', address: 0, scale: 10 })), ['scale applies to integer types only']);
  assert.deepEqual(validateAddress(tag({ table: 'input', address: 65535 })), ['address range 65535-65536 ends beyond 65535']);
  assert.deepEqual(validateAddress(tag({ table: 'input', address: 4 }), { tags: [{ id: 'T0', dataType: 'float32', address: { table: 'input', address: 5 } }, { id: 'U', dataType: 'float32', address: { path: 'X' } }] }),
    ['input 4-5 overlaps tag T0 (5-6)']);
});

test('FC 05 coil value: FF00 / 0000, anything else refused', () => {
  assert.deepEqual(decodeCoilValue(0xFF00), { ok: true, value: true });
  assert.deepEqual(decodeCoilValue(0), { ok: true, value: false });
  assert.deepEqual(decodeCoilValue(1), { ok: false, error: 'coil value must be FF00 or 0000' });
  assert.deepEqual(decodeCoilValue(0x00FF), { ok: false, error: 'coil value must be FF00 or 0000' });
});
