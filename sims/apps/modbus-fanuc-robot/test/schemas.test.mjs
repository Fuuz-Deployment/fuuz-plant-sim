/* The Effect Schemas at the edge: env, settings (every preset's), tag addresses and the write-request fields. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addressErrors, decodeCoilValue, decodeEnv, decodeWriteMultiple, settingsErrors, settingsOf, SETTINGS_DEFAULTS } from '../src/schemas.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => ({ f, cfg: JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8')) }));

test('env: defaults, ports, and a bad value refused at start', () => {
  assert.deepEqual(decodeEnv({}), { protocolPort: 502, advertiseHost: 'localhost', advertisePort: '502' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '5502' }), { protocolPort: 5502, advertiseHost: 'localhost', advertisePort: '5502' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', ADVERTISE_HOST: '198.18.0.61', ADVERTISE_PORT: '502' }), { protocolPort: 502, advertiseHost: '198.18.0.61', advertisePort: '502' });
  assert.equal(decodeEnv({ PROTOCOL_PORT: '0' }).protocolPort, 0);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: 'x' }), /ADVERTISE_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
});

test('settings: the defaults and every preset pass', () => {
  assert.deepEqual(settingsErrors(SETTINGS_DEFAULTS), []);
  assert.deepEqual(settingsErrors({}), []);
  assert.ok(presets.length > 0);
  for (const { f, cfg } of presets) { assert.deepEqual(settingsErrors(cfg.settings || {}), [], f); }
  assert.deepEqual(settingsOf({ unitId: 7 }), { ...SETTINGS_DEFAULTS, unitId: 7 });
  assert.deepEqual(settingsOf(undefined), SETTINGS_DEFAULTS);
});

test('settings: numbers or numeric strings; each bad value named, in order', () => {
  assert.deepEqual(settingsErrors({ unitId: '3', numModbus: '8', idleTimeoutS: '0', cycleTimeS: '4.5', rejectRate: '1', other: 'kept' }), []);
  assert.deepEqual(settingsErrors({
    wordOrder: 'CDAB', unitIdPolicy: 'x', unitId: 256, numModbus: 9, idleTimeoutS: -1, unmapped: 'drop', partialWrite: 'x', uopSource: 'pins',
    doutMap: { 19: 1 }, minPulseMs: -5, mode: 'AUTO1', cycleTimeS: 0, rejectRate: 2, snpxAsg: 'none'
  }), [
    'wordOrder must be lowFirst or highFirst', 'unitIdPolicy must be any or strict', 'unitId must be 0..255', 'numModbus must be 1..8',
    'idleTimeoutS must be >= 0', 'unmapped must be zero or exception', 'partialWrite must be merge or exception', 'uopSource must be flags, dout or none',
    'doutMap must map UI numbers 1..18 to DO numbers', 'minPulseMs must be >= 0', 'mode must be AUTO, T1 or T2', 'cycleTimeS must be > 0',
    'rejectRate must be 0..1', 'snpxAsg must be an array'
  ]);
  assert.deepEqual(settingsErrors({ unitId: 'one', numModbus: 1.5 }), ['unitId must be 0..255', 'numModbus must be 1..8']);
  assert.deepEqual(settingsErrors({ doutMap: null }), []);
  assert.deepEqual(settingsErrors({ doutMap: { 2: 10001 } }), ['doutMap must map UI numbers 1..18 to DO numbers']);
  assert.deepEqual(settingsErrors({ wordOrder: null }), ['wordOrder must be lowFirst or highFirst']);
});

test('settings: $SNPX_ASG entries stay inside 1..16384, name a variable and do not overlap', () => {
  assert.deepEqual(settingsErrors({ snpxAsg: [{ address: '1', size: '10', varName: 'R[1]' }, { address: 11, size: 2, varName: '$X' }] }), []);
  assert.deepEqual(settingsErrors({ snpxAsg: [{ address: 0, size: 10, varName: 'R[1]' }] }), ['snpxAsg[0].address must be 1..16384 (document address)']);
  assert.deepEqual(settingsErrors({ snpxAsg: [{ address: 16380, size: 10, varName: 'R[1]' }] }), ['snpxAsg[0].size must keep the entry inside 1..16384']);
  assert.deepEqual(settingsErrors({ snpxAsg: [{ address: 1, size: 1 }] }), ['snpxAsg[0].varName is required']);
  assert.deepEqual(settingsErrors({ snpxAsg: [{ address: 101, size: 100, varName: 'R[1]' }, { address: 1, size: 101, varName: 'POS[0]' }] }), ['snpxAsg entries at 1 and 101 overlap']);
  assert.deepEqual(settingsErrors({ unitId: -1, snpxAsg: [{ address: 1.5, size: 0, varName: '' }] }), [
    'unitId must be 0..255', 'snpxAsg[0].address must be 1..16384 (document address)', 'snpxAsg[0].size must keep the entry inside 1..16384', 'snpxAsg[0].varName is required'
  ]);
});

test('addresses: every preset tag passes; the old messages, in the old order', () => {
  for (const { f, cfg } of presets) { for (const t of cfg.tags) { assert.deepEqual(addressErrors(t), [], `${f} ${t.id}`); } }
  const tag = (address, more = {}) => ({ dataType: 'int16', address, ...more });
  assert.deepEqual(addressErrors(tag({})), ['table must be one of coil, discreteInput, inputRegister, holdingRegister, variable, internal']);
  assert.deepEqual(addressErrors({ dataType: 'int16' }), ['table must be one of coil, discreteInput, inputRegister, holdingRegister, variable, internal']);
  assert.deepEqual(addressErrors(tag({ table: 'internal', address: 'junk' })), []);
  assert.deepEqual(addressErrors(tag({ table: 'variable' })), ['varName is required for table "variable"']);
  assert.deepEqual(addressErrors(tag({ table: 'variable', varName: 'R' })), []);
  assert.deepEqual(addressErrors(tag({ table: 'coil', address: -1 })), ['address must be an integer >= 0']);
  assert.deepEqual(addressErrors(tag({ table: 'holdingRegister' })), ['address must be an integer >= 0']);
  assert.deepEqual(addressErrors(tag({ table: 'coil', address: 65535 }, { arrayLength: 2 })), ['coil tags must be bool', 'address range ends beyond 65535']);
  assert.deepEqual(addressErrors(tag({ table: 'discreteInput', address: '10' }, { dataType: 'bool', arrayLength: 8 })), []);
  assert.deepEqual(addressErrors(tag({ table: 'holdingRegister', address: 65535, format: 'float64', scale: 0 })), ['format must be int16, uint16, int32, uint32, float32 or string', 'scale must be > 0']);
  assert.deepEqual(addressErrors(tag({ table: 'holdingRegister', address: 65535, format: 'int32' })), ['address range ends beyond 65535']);
  assert.deepEqual(addressErrors(tag({ table: 'inputRegister', address: 0, format: 'string' })), ['string format needs words > 0']);
  assert.deepEqual(addressErrors(tag({ table: 'inputRegister', address: 65530, words: 8 }, { dataType: 'string' })), ['address range ends beyond 65535']);
  assert.deepEqual(addressErrors(tag({ table: 'inputRegister', address: 0, format: '', scale: '10' })), []);
});

test('write requests: the FC 05 coil value, the FC 15 / 16 quantity and byte count', () => {
  assert.deepEqual(decodeCoilValue(0xFF00), { ok: true, value: true });
  assert.deepEqual(decodeCoilValue(0), { ok: true, value: false });
  assert.deepEqual(decodeCoilValue(1), { ok: false, error: 'coil value must be FF00 or 0000' });
  assert.deepEqual(decodeWriteMultiple(15, { qty: 10, byteCount: 2, pduLength: 8 }), { ok: true, value: 10 });
  assert.deepEqual(decodeWriteMultiple(15, { qty: 10, byteCount: 1, pduLength: 7 }), { ok: false, error: 'bad quantity / byte count' });
  assert.equal(decodeWriteMultiple(15, { qty: 1969, byteCount: 247, pduLength: 253 }).ok, false);
  assert.equal(decodeWriteMultiple(15, { qty: 0, byteCount: 0, pduLength: 6 }).ok, false);
  assert.deepEqual(decodeWriteMultiple(16, { qty: 2, byteCount: 4, pduLength: 10 }), { ok: true, value: 2 });
  assert.equal(decodeWriteMultiple(16, { qty: 2, byteCount: 4, pduLength: 11 }).ok, false);
  assert.equal(decodeWriteMultiple(16, { qty: 124, byteCount: 248, pduLength: 254 }).ok, false);
});
