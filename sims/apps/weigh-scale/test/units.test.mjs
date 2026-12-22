/* Unit conversions (exact factors of the kilogram), the display increment in each unit, rounding and formatting. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromKg, toKg, incrementIn, niceStep, decimalsOf, roundTo, formatTo, countsOf, unitLabel, isUnit } from '../src/units.ts';

const close = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} != ${b}`);

test('kg to and from every built-in unit uses the defined factors', () => {
  assert.equal(fromKg(1, 'g'), 1000);
  assert.equal(toKg(1500, 'g'), 1.5);
  assert.equal(fromKg(2.5, 'kg'), 2.5);
  assert.equal(toKg(1, 'lb'), 0.45359237);            /* the international pound, exactly */
  assert.equal(toKg(16, 'oz'), 0.45359237);           /* 16 avoirdupois ounces = 1 lb */
  assert.equal(toKg(2, 't'), 2000);
  assert.equal(fromKg(500, 't'), 0.5);
  close(fromKg(0.45359237, 'lb'), 1);
  close(fromKg(1, 'lb'), 2.2046226218487757);         /* 1e8 / 45359237 */
  close(fromKg(1, 'oz'), 35.27396194958041);          /* 1.6e9 / 45359237 */
  close(fromKg(25, 'lb'), 55.11556554621939);
  for (const u of ['g', 'kg', 'lb', 'oz', 't']) { for (const kg of [0.01, 1, 12.34, 59.99]) { close(toKg(fromKg(kg, u), u), kg); } }
});

test('custom unit: pieces (weight / piece weight) and a factor (weight x factor)', () => {
  const pcs = { name: 'pcs', mode: 'pieces', pieceWeightKg: 0.05, factor: 1 };
  close(fromKg(1.25, 'custom', pcs), 25);
  close(toKg(25, 'custom', pcs), 1.25);
  const bags = { name: 'bag', mode: 'factor', pieceWeightKg: 1, factor: 0.04 };   /* a 25 kg bag */
  close(fromKg(50, 'custom', bags), 2);
  close(toKg(3, 'custom', bags), 75);
  assert.equal(unitLabel('custom', pcs), 'pcs');
  assert.equal(unitLabel('lb', pcs), 'lb');
  assert.equal(isUnit('oz'), true);
  assert.equal(isUnit('stone'), false);
});

test('the display increment in each unit is the nearest 1-2-5 step to d converted', () => {
  assert.equal(incrementIn('kg', 0.01), 0.01);
  assert.equal(incrementIn('g', 0.01), 10);
  assert.equal(incrementIn('lb', 0.01), 0.02);         /* 0.022046 lb */
  assert.equal(incrementIn('oz', 0.01), 0.5);          /* 0.3527 oz */
  assert.equal(incrementIn('t', 0.01), 0.00001);
  assert.equal(incrementIn('custom', 0.01, { name: 'pcs', mode: 'pieces', pieceWeightKg: 0.05, factor: 1 }), 1);
  assert.equal(niceStep(0.003), 0.002);
  assert.equal(niceStep(0.0042), 0.005);
  assert.equal(niceStep(7.5), 10);
  assert.equal(niceStep(1.4), 1);
});

test('rounding to the increment, decimals and the continuous output counts', () => {
  assert.equal(decimalsOf(0.01), 2);
  assert.equal(decimalsOf(0.5), 1);
  assert.equal(decimalsOf(10), 0);
  assert.equal(decimalsOf(0.00001), 5);
  assert.equal(roundTo(12.344, 0.01), 12.34);
  assert.equal(roundTo(12.345, 0.01), 12.35);         /* half away from zero */
  assert.equal(roundTo(-12.345, 0.01), -12.35);
  assert.equal(roundTo(1.03, 0.02), 1.04);
  assert.equal(roundTo(12.26, 0.5), 12.5);
  assert.equal(roundTo(12344, 10), 12340);
  assert.equal(formatTo(12.3, 0.01), '12.30');
  assert.equal(formatTo(-0.001, 0.01), '0.00');
  assert.equal(formatTo(55.11556, 0.02), '55.12');
  assert.equal(countsOf(12.34, 0.01), 1234);
  assert.equal(countsOf(-2.5, 0.02), 250);
});
