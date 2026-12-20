/* The Effect Schemas at the edge: env, settings (every preset's), tag addresses and the FC 05 coil value. */
import fs from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeAddressHead, decodeCoilValue, decodeEnv, scaleErrors, settingsErrors, settingsOf, wordOrderErrors, SETTINGS_DEFAULTS } from '../src/schemas.ts';
import { validateAddress } from '../src/map.ts';
import { validateSettings } from '../src/main.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => ({ f, cfg: JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8')) }));

test('env: defaults, ports, and a bad value refused at start', () => {
  assert.deepEqual(decodeEnv({}), { protocolPort: 502, advertiseHost: 'localhost', advertisePort: 502 });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '5593', ADVERTISE_HOST: 'localhost', ADVERTISE_PORT: '5593' }), { protocolPort: 5593, advertiseHost: 'localhost', advertisePort: '5593' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '5593' }), { protocolPort: 5593, advertiseHost: 'localhost', advertisePort: 5593 });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '' }), { protocolPort: 502, advertiseHost: 'localhost', advertisePort: 502 });
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: 'x' }), /ADVERTISE_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
});

test('settings: every preset and the defaults pass', () => {
  assert.ok(presets.length >= 1);
  for (const { f, cfg } of presets) { assert.deepEqual(validateSettings(cfg.settings), [], f); }
  assert.deepEqual(settingsErrors(SETTINGS_DEFAULTS), []);
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors(undefined), []);
  assert.deepEqual(settingsErrors({ unitId: '7', maxConnections: '2', idleTimeoutS: '30', utcOffsetH: '-6', other: 'kept' }), []);
});

test('settings: each bad value is named, in the old order and words', () => {
  assert.deepEqual(settingsErrors({
    wordOrder: 'middle', unitIdPolicy: 'maybe', unitId: 256, unmapped: 'never', partialWrite: 'sometimes', maxConnections: 0, idleTimeoutS: -1,
    angelsSharePctYr: 16, dumpBarrelsPerDay: 1.5, bottlingMtbfMin: 0, doublerChargeL: 100, doublerWaterL: -1, fermenterCapacityL: 0,
    beerWellCapacityL: 100, barrelGal: 70, initialBarrels: -1, utcOffsetH: 15
  }), [
    'wordOrder must be lowFirst or highFirst',
    'unitIdPolicy must be any or strict',
    'unitId must be 0..255',
    'unmapped must be range, zero or exception',
    'partialWrite must be merge or exception',
    'maxConnections must be 1..64',
    'idleTimeoutS must be >= 0',
    'angelsSharePctYr must be 0..15',
    'dumpBarrelsPerDay must be an integer 0..2000',
    'bottlingMtbfMin must be > 0',
    'doublerChargeL must be 500..20000',
    'doublerWaterL must be >= 0',
    'fermenterCapacityL must be > 0 and beerWellCapacityL >= 20000',
    'barrelGal must be 5..65',
    'initialBarrels must be an integer >= 0',
    'utcOffsetH must be -12..14'
  ]);
  assert.deepEqual(settingsErrors({ beerWellCapacityL: 100 }), ['fermenterCapacityL must be > 0 and beerWellCapacityL >= 20000']);
  assert.deepEqual(settingsErrors({ unitId: 'one' }), ['unitId must be 0..255']);
  assert.deepEqual(settingsErrors({ doublerChargeL: null }), ['doublerChargeL must be 500..20000']);
});

test('settingsOf: defaults under the saved values, numbers as numbers', () => {
  const s = settingsOf({ unitId: '7', initialBarrels: '100', wordOrder: 'highFirst', autoFaults: false });
  assert.equal(s.unitId, 7);
  assert.equal(s.initialBarrels, 100);
  assert.equal(s.wordOrder, 'highFirst');
  assert.equal(s.autoFaults, false);
  assert.equal(s.dumpBarrelsPerDay, 60);
  assert.equal(settingsOf(undefined).maxConnections, 8);
  assert.equal(settingsOf({ dumpBarrelsPerDay: null }).dumpBarrelsPerDay, 60);
});

test('addresses: table and wire address first, then type, scale and word order', () => {
  assert.deepEqual(decodeAddressHead({ table: 'input', address: '12' }), { ok: true, value: { table: 'input', address: 12 } });
  assert.deepEqual(decodeAddressHead({}), { ok: false, error: 'table must be one of coil, discrete, input, holding' });
  assert.deepEqual(decodeAddressHead({ table: 'x', address: -1 }), { ok: false, error: 'table must be one of coil, discrete, input, holding' });
  for (const address of [undefined, '', null, -1, 65536, 1.5, 'x']) {
    assert.deepEqual(decodeAddressHead({ table: 'holding', address }), { ok: false, error: 'address must be an integer 0..65535 (0-based wire address)' }, String(address));
  }
  assert.deepEqual(scaleErrors({}), []);
  assert.deepEqual(scaleErrors({ scale: '' }), []);
  assert.deepEqual(scaleErrors({ scale: 10 }), []);
  assert.deepEqual(scaleErrors({ scale: 0 }), ['scale must be > 0']);
  assert.deepEqual(wordOrderErrors({ wordOrder: '' }), []);
  assert.deepEqual(wordOrderErrors({ wordOrder: 'highFirst' }), []);
  assert.deepEqual(wordOrderErrors({ wordOrder: null }), ['wordOrder must be empty (use the setting), lowFirst or highFirst']);

  const tag = (dataType, address, extra = {}) => ({ id: 'T', dataType, address, ...extra });
  assert.deepEqual(validateAddress(tag('float32', { table: 'input', address: 0 })), []);
  assert.deepEqual(validateAddress(tag('float32', { table: 'nope', address: 0 })), ['table must be one of coil, discrete, input, holding']);
  assert.deepEqual(validateAddress(tag('float32', { table: 'coil', address: 0 })), ['coil tags must be dataType bool (type bool)']);
  assert.deepEqual(validateAddress(tag('string', { table: 'holding', address: 0, type: 'string' })), ['type string needs length 1..240 (characters)']);
  assert.deepEqual(validateAddress(tag('float32', { table: 'holding', address: 0, scale: 0, wordOrder: 'x' })), ['scale must be > 0', 'scale applies to integer types only', 'wordOrder must be empty (use the setting), lowFirst or highFirst']);
  assert.deepEqual(validateAddress(tag('text', { table: 'input', address: 0, type: 'int16' })), ['type int16 needs a numeric (or bool) dataType, not text']);
  assert.deepEqual(validateAddress(tag('float32', { table: 'input', address: 65535 })), ['address range 65535-65536 ends beyond 65535']);
  const other = { id: 'O', dataType: 'uint32', address: { table: 'input', address: 1 } };
  assert.deepEqual(validateAddress(tag('float32', { table: 'input', address: 0 }), { tags: [other] }), ['input 0-1 overlaps tag O (1-2)']);
  for (const { f, cfg } of presets) {
    for (const t of cfg.tags) { assert.deepEqual(validateAddress(t, { tags: cfg.tags.filter(o => o.id !== t.id) }), [], `${f} ${t.id}`); }
  }
});

test('FC 05 coil value: FF00 on, 0000 off, anything else refused', () => {
  assert.deepEqual(decodeCoilValue(0xFF00), { ok: true, value: true });
  assert.deepEqual(decodeCoilValue(0), { ok: true, value: false });
  assert.deepEqual(decodeCoilValue(1), { ok: false, error: 'coil value must be FF00 or 0000' });
  assert.deepEqual(decodeCoilValue(0x00FF), { ok: false, error: 'coil value must be FF00 or 0000' });
});
