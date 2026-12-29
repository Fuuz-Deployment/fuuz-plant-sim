/* The Effect Schemas at the edge: env, settings (every preset's), the plant program in settings.cheese, tag addresses
   and the HMI vat number. */
import fs from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressErrors, cheeseConfigOf, cheeseErrors, decodeEnv, decodeListen, decodeVatNumber, DEFAULTS } from '../src/schemas.ts';
import { validateAddress, validateSettings } from '../src/main.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => ({ f, cfg: JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8')) }));

test('env: defaults, ports, and a bad value refused at start', () => {
  assert.deepEqual(decodeEnv({}), { protocolPort: 44818, advertiseHost: 'localhost', advertisePort: 44818 });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '5592' }), { protocolPort: 5592, advertiseHost: 'localhost', advertisePort: 5592 });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', ADVERTISE_HOST: '198.18.0.92', ADVERTISE_PORT: '44818' }), { protocolPort: 44818, advertiseHost: '198.18.0.92', advertisePort: 44818 });
  assert.deepEqual(decodeEnv({ BIND_HOST: 'a b', OTHER: 'x' }), { protocolPort: 44818, advertiseHost: 'localhost', advertisePort: 44818 });
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: 'x' }), /ADVERTISE_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
});

test('env: BIND_HOST, absent or empty = every address', () => {
  assert.deepEqual(decodeListen({}), { host: undefined, networkPort: undefined });
  assert.deepEqual(decodeListen({ BIND_HOST: '' }), { host: undefined, networkPort: undefined });
  assert.deepEqual(decodeListen({ BIND_HOST: '198.18.0.92' }), { host: '198.18.0.92', networkPort: undefined });
  assert.deepEqual(decodeListen({ BIND_HOST: '127.0.0.1', PROTOCOL_PORT: 'not read here' }), { host: '127.0.0.1', networkPort: undefined });
  assert.deepEqual(decodeListen({ NETWORK_PORT: '44892' }), { host: undefined, networkPort: 44892 });
  assert.throws(() => decodeListen({ NETWORK_PORT: '4489x' }), /NETWORK_PORT must be a TCP port/);
  assert.throws(() => decodeListen({ BIND_HOST: '198.18.0.92 ' }), /BIND_HOST must be a host name or address/);
  assert.throws(() => decodeListen({ BIND_HOST: '198.18.0.92/24' }), /BIND_HOST/);
});

test('settings: every preset passes, and its plant program', () => {
  assert.ok(presets.length >= 1);
  for (const { f, cfg } of presets) {
    assert.deepEqual(validateSettings(cfg.settings), [], f);
    assert.deepEqual(validateSettings(cfg.settings, cfg), [], f);
    assert.deepEqual(cheeseErrors(cfg.settings.cheese), [], f);
  }
  assert.deepEqual(cheeseErrors(undefined), []);
  assert.deepEqual(cheeseErrors({}), []);
  assert.deepEqual(cheeseErrors(DEFAULTS), []);
  assert.deepEqual(cheeseErrors({ tankerIntervalMin: 30, blockKg: 20, vatRecipes: ['MOZZ-LMPS'], faultMtbfH: { PKG_SEAL_FAULT: 0 }, other: 'kept' }), []);
  assert.deepEqual(cheeseErrors({ recipes: { X: { fillL: 15000, product: 'cheddar' } }, vatRecipes: ['X', 'CHEDDAR-MILD'] }), []);
  assert.deepEqual(validateSettings({ cheese: { tankerIntervalMin: 30 } }), []);
});

test('settings.cheese: each bad value is named, in the old order and words', () => {
  assert.deepEqual(validateSettings({ cheese: null }), ['cheese must be an object']);
  assert.deepEqual(validateSettings({ cheese: [] }), ['cheese must be an object']);
  assert.deepEqual(validateSettings({ cheese: 'x' }), ['cheese must be an object']);
  assert.deepEqual(cheeseErrors({
    vatRecipes: ['NOPE', 'CHEDDAR-MILD', 'X'],
    recipes: { X: { fillL: 50, setTemp: 0, cookTemp: -1, yieldPct: 'a', product: 'brie' }, Y: { fillL: 30000, setTemp: 40, cookTemp: 35 } },
    tankerIntervalMin: 0, unloadLpm: 10, sampleMin: 0, rinseMin: 61, siloCapacityL: 1, holdTubeL: 1, htstCipAfterH: 100, htstCipMin: 0,
    cheddaringTauS: 1, millCapacityKgph: 1, blockKg: 0, packIdealBpm: 0, shipBlocksPerH: -1,
    faultMtbfH: { PKG_SEAL_FAULT: -1 }
  }), [
    'cheese.vatRecipes: unknown recipe NOPE',
    'cheese.recipes.X.setTemp must be a positive number',
    'cheese.recipes.X.cookTemp must be a positive number',
    'cheese.recipes.X.yieldPct must be a positive number',
    'cheese.recipes.X.fillL must be 1000..20000 L (Vat.Volume range)',
    'cheese.recipes.X: cookTemp below setTemp',
    'cheese.recipes.X.product must be cheddar or mozzarella',
    'cheese.recipes.Y.fillL must be 1000..20000 L (Vat.Volume range)',
    'cheese.recipes.Y: cookTemp below setTemp',
    'cheese.tankerIntervalMin must be 1..1440',
    'cheese.unloadLpm must be 50..3000',
    'cheese.sampleMin must be 0.1..60',
    'cheese.rinseMin must be 0.1..60',
    'cheese.siloCapacityL must be 10000..500000',
    'cheese.holdTubeL must be 10..2000',
    'cheese.htstCipAfterH must be 0.1..72',
    'cheese.htstCipMin must be 1..240',
    'cheese.cheddaringTauS must be 100..100000',
    'cheese.millCapacityKgph must be 100..20000',
    'cheese.blockKg must be 1..300',
    'cheese.packIdealBpm must be 0.5..60',
    'cheese.shipBlocksPerH must be 0..10000',
    'cheese.faultMtbfH must be { KIND: hours ≥ 0 }'
  ]);
  assert.deepEqual(cheeseErrors({ recipes: { X: { fillL: -5 } } }), ['cheese.recipes.X.fillL must be a positive number', 'cheese.recipes.X.fillL must be 1000..20000 L (Vat.Volume range)']);
  assert.deepEqual(cheeseErrors({ vatRecipes: [] }), ['cheese.vatRecipes must list 1-6 recipe names (one per vat)']);
  assert.deepEqual(cheeseErrors({ vatRecipes: Array(7).fill('CHEDDAR-MILD') }), ['cheese.vatRecipes must list 1-6 recipe names (one per vat)']);
  assert.deepEqual(cheeseErrors({ vatRecipes: 'CHEDDAR-MILD' }), ['cheese.vatRecipes must list 1-6 recipe names (one per vat)']);
  assert.deepEqual(cheeseErrors({ vatRecipes: ['A', 'A', 5] }), ['cheese.vatRecipes: unknown recipe A', 'cheese.vatRecipes: unknown recipe A', 'cheese.vatRecipes: unknown recipe 5']);
  assert.deepEqual(cheeseErrors({ tankerIntervalMin: 'soon', blockKg: null, shipBlocksPerH: null }), ['cheese.tankerIntervalMin must be 1..1440', 'cheese.blockKg must be 1..300', 'cheese.shipBlocksPerH must be 0..10000']);
  /* the plant calculates with these: a number in quotes would join as text */
  assert.deepEqual(cheeseErrors({ blockKg: '20', faultMtbfH: { PKG_SEAL_FAULT: '1' }, recipes: { X: { fillL: '15000' } } }), ['cheese.recipes.X.fillL must be a positive number', 'cheese.blockKg must be 1..300', 'cheese.faultMtbfH must be { KIND: hours ≥ 0 }']);
  for (const tankerVolumeL of [null, 5, {}, { min: 20000, max: 10000 }, { min: 'a', max: 20000 }]) { assert.deepEqual(cheeseErrors({ tankerVolumeL }), ['cheese.tankerVolumeL must be { min, max } in litres, 1000..60000'], JSON.stringify(tankerVolumeL)); }
  assert.deepEqual(cheeseErrors({ faultMtbfH: 5 }), ['cheese.faultMtbfH must be { KIND: hours ≥ 0 }']);
  assert.deepEqual(cheeseErrors({ faultMtbfH: { VAT_AGITATOR: 'often' } }), ['cheese.faultMtbfH must be { KIND: hours ≥ 0 }']);
  /* values that used to throw inside validateSettings are now named */
  assert.deepEqual(cheeseErrors({ recipes: { X: null } }), ['cheese.recipes.X must be an object']);
  assert.deepEqual(cheeseErrors({ faultMtbfH: null }), ['cheese.faultMtbfH must be { KIND: hours ≥ 0 }']);
  /* the controller's own rules come first, as before */
  assert.deepEqual(validateSettings({ slot: 300, cheese: { blockKg: 0 } }), ['slot must be an integer 0..255', 'cheese.blockKg must be 1..300']);
});

test('cheeseConfigOf: the defaults under settings.cheese, a recipe given in part keeps the rest of its default', () => {
  assert.deepEqual(cheeseConfigOf(undefined), cheeseConfigOf({}));
  assert.equal(cheeseConfigOf({}).tankerIntervalMin, 50);
  const c = cheeseConfigOf({ cheese: { tankerIntervalMin: 30, recipes: { X: { fillL: 9000 } }, faultMtbfH: { PKG_SEAL_FAULT: 0 } } });
  assert.equal(c.tankerIntervalMin, 30);
  assert.deepEqual(c.recipes.X, { ...c.recipes['CHEDDAR-MILD'], fillL: 9000 });
  assert.equal(cheeseConfigOf({ cheese: { recipes: { X: { product: 'mozzarella' } } } }).recipes.X.cookTemp, c.recipes['MOZZ-LMPS'].cookTemp);
  assert.equal(c.recipes['CHEDDAR-MILD'].fillL, 18000);
  assert.equal(c.faultMtbfH.PKG_SEAL_FAULT, 0);
  assert.equal(c.faultMtbfH.VAT_AGITATOR, 300);
});

test('addresses: the block is an object, then the Logix rules', () => {
  assert.deepEqual(addressErrors({ tagPath: 'Vat1.Temp' }), []);
  assert.deepEqual(addressErrors(undefined), []);
  assert.deepEqual(addressErrors('Vat1.Temp'), ['address must be an object { tagPath, type?, access?, … }']);
  assert.deepEqual(validateAddress({ id: 'T', dataType: 'float32', address: 'Vat1.Temp' }), ['address must be an object { tagPath, type?, access?, … }']);
  assert.deepEqual(validateAddress({ id: 'T', dataType: 'float32', address: {} }), ['tagPath: tagPath is required']);
  assert.deepEqual(validateAddress({ id: 'T', dataType: 'float32', address: { internal: true, control: 'nope' } }), ['control must be one of slot, maxConnections, download']);
  for (const { f, cfg } of presets) {
    for (const t of cfg.tags) { assert.deepEqual(validateAddress(t), [], `${f} ${t.id}`); }
  }
});

test('HMI vat number: 1..vats, anything else is not a vat', () => {
  assert.deepEqual(decodeVatNumber(1, 6), { ok: true, value: 0 });
  assert.deepEqual(decodeVatNumber('6', 6), { ok: true, value: 5 });
  assert.deepEqual(decodeVatNumber(7, 6), { ok: false, error: 'vat number must be 1..6' });
  assert.deepEqual(decodeVatNumber(0, 6), { ok: false, error: 'vat number must be 1..6' });
  assert.deepEqual(decodeVatNumber(3, 2), { ok: false, error: 'vat number must be 1..2' });
  assert.equal(decodeVatNumber('x', 6).ok, false);
});
