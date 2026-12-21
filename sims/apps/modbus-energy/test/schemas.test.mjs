/* The Effect Schemas at the edge: env, settings (every preset's), tag addresses and the write values. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decodeCoil, decodeEnv, isWritableValue, settingsErrors } from '../src/schemas.ts';
import { validateAddress } from '../src/map.ts';
import { validateSettings } from '../src/main.ts';

const PRESETS = ['schneider-link150-pm5560', 'abb-acs880-fena21'];
const preset = id => JSON.parse(fs.readFileSync(new URL(`../presets/${id}.json`, import.meta.url), 'utf8'));

test('env: defaults, ports, the endpoint, and a bad value refused at start', () => {
  assert.deepEqual(decodeEnv({}), { protocolPort: 502, advertiseHost: 'localhost', endpointPort: '502' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '5565' }), { protocolPort: 5565, advertiseHost: 'localhost', endpointPort: '5565' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '0', ADVERTISE_PORT: '5566', ADVERTISE_HOST: '198.18.0.50' }), { protocolPort: 0, advertiseHost: '198.18.0.50', endpointPort: '5566' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', ADVERTISE_HOST: '' }), { protocolPort: 502, advertiseHost: 'localhost', endpointPort: '502' });
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: '-1' }), /ADVERTISE_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST must be a host name or address/);
});

for (const id of PRESETS) {
  test(`settings: the ${id} preset's settings pass`, () => {
    assert.deepEqual(settingsErrors(preset(id).settings), []);
    assert.deepEqual(validateSettings(preset(id).settings), []);
  });
}

test('settings: lenient where the old checks were, each bad value named in the old words and order', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors({ serialBaud: '9600', maxConnections: 4, mode: undefined, units: undefined, other: 'kept' }), []);
  assert.deepEqual(settingsErrors({ mode: 'bus', missingUnit: 'x', unitIdPolicy: null, connectionLimit: 'drop', serialBaud: 0, serialTimeoutMs: 'soon', maxConnections: -1 }), [
    'mode must be one of gateway, device',
    'missingUnit must be one of exception0B, exception0A, silent',
    'unitIdPolicy must be one of any, strict',
    'connectionLimit must be one of refuse, closeOldest',
    'serialBaud must be > 0',
    'serialTimeoutMs must be > 0',
    'maxConnections must be > 0'
  ]);
  assert.deepEqual(settingsErrors({ units: [] }), ['units must be a non-empty array']);
  assert.deepEqual(settingsErrors({ mode: 'bus', units: 'x' }), ['mode must be one of gateway, device', 'units must be a non-empty array']);
  assert.deepEqual(settingsErrors({ units: [{ unit: 1 }, { unit: '1', wordOrder: 'middle' }, { unit: 300, wordOrder: 'middle' }, null, { unit: 2, unmapped: 'nan', partialWrite: 'some' }] }), [
    'units: duplicate unit 1',
    'units[1].wordOrder must be highFirst or lowFirst',
    'units[2].unit must be 1..247',
    'units[3].unit must be 1..247',
    'units[4].unmapped must be zero, ffff or exception',
    'units[4].partialWrite must be merge or exception'
  ]);
});

test('addresses: unit, table, address and format in the old order and words', () => {
  const tag = (address, extra = {}) => ({ id: 't', dataType: 'float32', address, ...extra });
  const ctx = { tags: [], settings: { units: [{ unit: 1 }] } };
  assert.deepEqual(validateAddress(tag({ unit: 1, table: 'holdingRegister', address: 0, format: 'float32' }), ctx), []);
  assert.deepEqual(validateAddress(tag({ unit: 1, table: 'internal' }), ctx), []);
  assert.deepEqual(validateAddress(tag({ unit: 0, table: 'internal' }), ctx), ['unit must be 1..247']);
  assert.deepEqual(validateAddress(tag({ unit: 'x', table: 'register', address: 0 }), ctx), ['unit must be 1..247', 'table must be one of holdingRegister, inputRegister, coil, discreteInput, internal']);
  assert.deepEqual(validateAddress(tag({ unit: 1, table: 'coil', address: 70000 }), ctx), ['address must be 0..65535 (0-based wire address)']);
  assert.deepEqual(validateAddress(tag({ unit: 1, table: 'inputRegister', address: 1, format: 'float16' }), ctx), ['format must be one of int16, uint16, int32, uint32, int64, uint64, float32, float64, string']);
  assert.deepEqual(validateAddress(tag({ unit: 2, table: 'coil', address: 65535 }, { arrayLength: 2 }), ctx), ['value runs past address 65535', 'coils and discrete inputs need a bool tag', 'unit 2 is not in settings.units']);
  const other = tag({ unit: 1, table: 'holdingRegister', address: 1, format: 'float32' }, { id: 'o' });
  assert.deepEqual(validateAddress(tag({ unit: '1', table: 'holdingRegister', address: '0', format: 'float32' }), { ...ctx, tags: [other] }), ['overlaps o at 1']);
});

test('write values: the FC5 coil value, and a register write that decodes to a finite number', () => {
  assert.deepEqual(decodeCoil(0xFF00), { ok: true, value: true });
  assert.deepEqual(decodeCoil(0), { ok: true, value: false });
  assert.deepEqual(decodeCoil(0x0001), { ok: false, error: 'coil value must be FF00 or 0000' });
  assert.equal(isWritableValue(12.5), true);
  assert.equal(isWritableValue('LINE-3'), true);
  assert.equal(isWritableValue(NaN), false);
  assert.equal(isWritableValue(Infinity), false);
});
