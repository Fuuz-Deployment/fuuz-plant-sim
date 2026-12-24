/* The Effect Schemas at the edge: env (BROKER_URL), settings (every preset, settings.plant), addresses, UNS command payloads. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decodeEnv, plantErrors, plantControlErrors, onChangeErrors, PLANT_KEYS } from '../src/server/schemas.ts';
/* UNS /cmd payloads are decoded by mqtt-factory's UNS device, which this app now uses as is */
import { unsCommandValue } from '@fuuz-sims/mqtt-factory/src/server/schemas.ts';
import { validateAddress, validateSettings } from '../src/server/index.ts';
import { DEFAULT_PLANT } from '../src/plant.ts';

const PRESETS = fs.readdirSync(new URL('../presets/', import.meta.url)).filter(f => f.endsWith('.json'));

test('env: BROKER_URL default, MQTT URLs, a bad one refused at start', () => {
  assert.deepEqual(decodeEnv({}), { brokerUrl: 'mqtt://localhost:1883' });
  assert.deepEqual(decodeEnv({ BROKER_URL: '' }), { brokerUrl: 'mqtt://localhost:1883' });
  for (const u of ['mqtt://broker:1883', 'mqtts://b.example:8883', 'tcp://10.0.0.5:1883', 'ws://b:9001/mqtt', 'wss://b/mqtt', 'ssl://b:8883', 'MQTT://B:1883']) {
    assert.deepEqual(decodeEnv({ BROKER_URL: u }), { brokerUrl: u });
  }
  assert.throws(() => decodeEnv({ BROKER_URL: 'localhost:1883' }), /BROKER_URL must be an MQTT URL/);
  assert.throws(() => decodeEnv({ BROKER_URL: 'http://broker' }), /BROKER_URL/);
  assert.throws(() => decodeEnv({ BROKER_URL: 'mqtt://' }), /BROKER_URL/);
});

test('settings: every preset passes', () => {
  assert.ok(PRESETS.length >= 1);
  for (const f of PRESETS) {
    const cfg = JSON.parse(fs.readFileSync(new URL('../presets/' + f, import.meta.url), 'utf8'));
    assert.deepEqual(validateSettings(cfg.settings || {}), [], f);
  }
});

test('settings.plant: the defaults pass; numbers or numeric strings; each bad value named, in the old order', () => {
  assert.deepEqual([...PLANT_KEYS].sort(), Object.keys(DEFAULT_PLANT).sort());
  assert.deepEqual(plantErrors(undefined), []);
  assert.deepEqual(plantErrors(DEFAULT_PLANT), []);
  assert.deepEqual(plantErrors({}), []);
  assert.deepEqual(plantErrors({ bodyCycleS: '50', initialPbs: 0, pressScrapRate: null, startTime: '', utcOffsetH: '-5' }), []);
  assert.deepEqual(plantErrors({ startTime: '2026-11-30T13:30:00Z', shiftHours: 12, firstShiftStartH: 0 }), []);
  for (const bad of [null, 5, 'x', [1]]) { assert.deepEqual(plantErrors(bad), ['plant must be an object']); }
  assert.deepEqual(plantErrors({ nope: 1, bodyCycleS: 0, shiftHours: 'x', initialBodyStore: -1, utcOffsetH: 15, firstShiftStartH: 24, startTime: 'yesterday', other: 2 }), [
    'plant.bodyCycleS must be > 0',
    'plant.shiftHours must be > 0',
    'plant.initialBodyStore must be >= 0',
    'plant.shiftHours must be 4..12',
    'plant.utcOffsetH must be -12..14',
    'plant.firstShiftStartH must be 0..23',
    'plant.startTime must be an ISO date-time or empty',
    'plant: unknown setting nope',
    'plant: unknown setting other'
  ]);
  assert.deepEqual(plantErrors({ pbsCap: '' }), ['plant.pbsCap must be > 0']);
  assert.deepEqual(plantErrors({ shiftHours: 2 }), ['plant.shiftHours must be 4..12']);
  assert.deepEqual(plantErrors({ capChangeS: true }), ['plant.capChangeS must be > 0']);
  assert.deepEqual(plantErrors({ bodyCycleS: Infinity }), ['plant.bodyCycleS must be > 0']);
  assert.deepEqual(plantErrors({ pbsCap: 1e9 }), ['plant.pbsCap must be <= 10000']);
  assert.deepEqual(plantErrors({ tipDressWelds: 0 }), ['plant.tipDressWelds must be >= 1']);
  assert.deepEqual(plantErrors({ eolRepairS: { min: 60, max: 120 } }), []);
  for (const r of [5, { min: 9, max: 1 }, { min: -1, max: 1 }, { min: 'x', max: 1 }]) { assert.deepEqual(plantErrors({ eolRepairS: r }), ['plant.eolRepairS must be { min, max } in seconds, 0 <= min <= max']); }
  /* the MQTT settings keep the mqtt-factory checks, before the plant's */
  assert.deepEqual(validateSettings({ mqttVersion: 3, plant: { gaMtbfS: -1 } }), ['mqttVersion must be 4 (3.1.1) or 5', 'plant.gaMtbfS must be > 0']);
});

test('addresses: plantControl, onChange, and the factory device / metric rules', () => {
  assert.deepEqual(plantControlErrors('AndonPull'), []);
  assert.deepEqual(plantControlErrors('Nope'), ['plantControl must be one of AndonPull, AndonReason, AndonHoldS, PressFault, PressDieChange, RobotFault, PaintStopS, EolLeakRate']);
  assert.deepEqual(onChangeErrors(undefined), []);
  assert.deepEqual(onChangeErrors(true), []);
  assert.deepEqual(onChangeErrors('yes'), ['onChange must be true or false']);
  assert.deepEqual(validateAddress({ address: { plantControl: 'EolLeakRate' } }), []);
  assert.deepEqual(validateAddress({ address: { device: 'GA-LINE', metric: 'Station1/VIN', onChange: true } }), []);
  assert.deepEqual(validateAddress({ address: { device: 'GA-LINE', metric: 'JPH', onChange: 1 } }), ['onChange must be true or false']);
  assert.deepEqual(validateAddress({ address: { metric: 'x' } }), ['device is required: letters, digits, _ and - only (it is a Sparkplug device_id and a topic segment)']);
  assert.deepEqual(validateAddress({}), [
    'device is required: letters, digits, _ and - only (it is a Sparkplug device_id and a topic segment)',
    'metric is required (use / for folders, e.g. Cycle/CycleTime)'
  ]);
});

test('UNS command payloads: a JSON value, { "value": … }, else the text', () => {
  assert.equal(unsCommandValue('58'), 58);
  assert.equal(unsCommandValue('"T1-07"'), 'T1-07');
  assert.equal(unsCommandValue('true'), true);
  assert.equal(unsCommandValue('null'), null);
  assert.equal(unsCommandValue('{"value":55}'), 55);
  assert.equal(unsCommandValue('{"value":null,"ts":1}'), null);
  assert.deepEqual(unsCommandValue('{"v":55}'), { v: 55 });
  assert.deepEqual(unsCommandValue('[1,2]'), [1, 2]);
  assert.equal(unsCommandValue('Quality concern'), 'Quality concern');
  assert.equal(unsCommandValue(''), '');
  assert.equal(unsCommandValue('{bad'), '{bad');
});
