/* The Effect Schemas at the edges: env, settings (and the cross-field rules), REST bodies, tag addresses. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeEnv, settingsErrors, normalizeSettings, decodeLoadBody, decodePresetBody, decodeWriteBody, decodeFillBody, addressErrors } from '../src/schemas.ts';
import { SETTINGS_DEFAULTS } from '../src/scale.ts';

test('env: the default ports, overrides, and a bad port', () => {
  assert.deepEqual(decodeEnv({}), { sicsPort: 4001, continuousPort: 4002, sharedDataPort: 1701, advertiseHost: 'localhost' });
  assert.deepEqual(decodeEnv({ SICS_PORT: '8001', CONTINUOUS_PORT: '8002', SHARED_DATA_PORT: '8003', ADVERTISE_HOST: 'scale1' }), { sicsPort: 8001, continuousPort: 8002, sharedDataPort: 8003, advertiseHost: 'scale1' });
  assert.throws(() => decodeEnv({ SICS_PORT: '70000' }), /SICS_PORT must be a TCP port/);
});

test('settings: the preset is valid; each bad value has its own message; cross-field rules', () => {
  assert.deepEqual(settingsErrors(SETTINGS_DEFAULTS), []);
  assert.deepEqual(settingsErrors({ unit: 'stone' }), ['unit must be one of g, kg, lb, oz, t, custom']);
  assert.deepEqual(settingsErrors({ motionPeriodS: 0 }), ['motionPeriodS must be 0.1 to 10 s']);
  assert.deepEqual(settingsErrors({ tolMode: 'ppm', tolPlus: -1 }).sort(), ['tolMode must be weight or percent', 'tolPlus must be a number >= 0 (kg, or % of the target)'].sort());
  assert.deepEqual(settingsErrors({ customName: 'kg' }), ['customName must be 1-6 letters and digits, starting with a letter, and not a built-in unit']);
  assert.deepEqual(settingsErrors({ capacityKg: 60, targetKg: 61 }), ['targetKg must be within the capacity']);
  assert.deepEqual(settingsErrors({ targetKg: 61 }), ['targetKg must be within the capacity'], 'against the default 60 kg');
  assert.deepEqual(settingsErrors({ capacityKg: 10 }), ['targetKg must be within the capacity'], 'the default 25 kg target');
  assert.deepEqual(settingsErrors({ capacityKg: 6000, incrementKg: 0.001 }), ['capacityKg / incrementKg must be at most 1000000 divisions']);
  assert.deepEqual(settingsErrors({ sharedUser: 'a b' }), ['sharedUser has no spaces or ~']);
  assert.equal(normalizeSettings({ targetKg: '12.5', unit: 'lb', bogus: 1 }, SETTINGS_DEFAULTS).targetKg, 12.5);
});

test('REST bodies: load, preset tare, write, fill', () => {
  assert.deepEqual(decodeLoadBody({ add: '2.5', unit: 'lb' }), { ok: true, value: { op: 'add', value: 2.5, unit: 'lb' } });
  assert.equal(decodeLoadBody({ add: 1, set: 2 }).ok, false);
  assert.equal(decodeLoadBody({ remove: -1 }).ok, false);
  assert.equal(decodeLoadBody({ add: 1, unit: 'stone' }).ok, false);
  assert.deepEqual(decodePresetBody({ value: 1.2 }), { ok: true, value: { value: 1.2, unit: null } });
  assert.equal(decodePresetBody({}).ok, false);
  assert.deepEqual(decodeWriteBody({ target: '25', tolMode: 'percent', latchMode: false, extra: 1 }), { ok: true, value: { target: 25, tolMode: 'percent', latchMode: false } });
  assert.equal(decodeWriteBody({}).ok, false);
  assert.equal(decodeWriteBody({ unit: 'stone' }).ok, false);
  assert.deepEqual(decodeFillBody({ target: 10, unit: 'kg', cycles: 0, fastRate: 3 }, v => v), { ok: true, value: { targetKg: 10, cycles: 0, fastRateKgS: 3 } });
  assert.equal(decodeFillBody({ fineRate: 0 }, v => v).ok, false);
});

test('tag addresses: a shared-data field name or nothing', () => {
  assert.deepEqual(addressErrors({ sdf: 'wt0101' }), []);
  assert.deepEqual(addressErrors({}), []);
  assert.deepEqual(addressErrors({ sdf: 'weight' }), ['sdf must be a shared-data field like wt0101']);
});
