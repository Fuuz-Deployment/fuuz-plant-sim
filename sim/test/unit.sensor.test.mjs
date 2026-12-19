/*
 * The sensor-effect chain (sim/src/sensor.mjs): effects compose, worst quality wins, the timestamp rule (COMMS / STALE
 * freeze the source timestamp, STUCK is Good with moving timestamps), GAP / DEADBAND publish nothing, QUANTIZE /
 * NOISE / OUTLIER, determinism from the seed, profile-configured effects (signal.sensor), API validation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { miniEngine, tagVal, tagQ, sig } from './lib/mini.mjs';
import { Q } from '../src/util.mjs';
import { worstQ } from '../src/sensor.mjs';

const ramp = (extra = {}) => sig('T', { type: 'expr', expr: '50 + t % 7' }, { lo: 0, hi: 100, ...extra });
const mk = (extra, engineOpts) => {
  const { engine } = miniEngine([{ key: 'A', signals: [ramp(extra), sig('S', { type: 'expr', expr: "'x'" }, { dataType: 'String', class: 'STRING' })] }], {}, engineOpts);
  const P = engine.tags.find(t => t.signal === 'T').path;
  const i = engine.tagIndex.get(P);
  return { engine, P, i, val: () => tagVal(engine, 'A/T'), q: () => tagQ(engine, 'A/T'), ts: () => engine.ts[i] };
};

test('worst-of quality ordering', () => {
  assert.equal(worstQ(Q.Good, Q.Uncertain), Q.Uncertain);
  assert.equal(worstQ(Q.UncertainLastUsableValue, Q.Uncertain), Q.UncertainLastUsableValue);
  assert.equal(worstQ(Q.BadOutOfRange | 0, Q.UncertainLastUsableValue), Q.BadOutOfRange | 0);
  assert.equal(worstQ(Q.BadOutOfRange | 0, Q.BadNotConnected | 0), Q.BadNotConnected | 0);
});

test('effects compose with add: DRIFT under COMMS reads BadNotConnected, the frozen value, a frozen source timestamp', () => {
  const { engine, P, val, q, ts } = mk();
  engine.step();
  engine.injectSensorFault({ path: P, fault: 'DRIFT', holdSec: 7200 });
  for (let k = 0; k < 5; k++) { engine.step(); }
  const tGood = ts(), vGood = val();
  engine.injectSensorFault({ path: P, fault: 'COMMS', holdSec: 60, add: true });
  assert.deepEqual(engine.sensorFaultsFor(engine.machines[0]).map(f => f.fault), ['DRIFT', 'COMMS'], 'chain in stage order');
  for (let k = 0; k < 5; k++) { engine.step(); }
  assert.equal(q(), Q.BadNotConnected, 'worst quality wins');
  assert.equal(val(), vGood, 'value frozen at the last published sample');
  assert.equal(ts(), tGood, 'COMMS freezes the source timestamp');
  /* COMMS expires; DRIFT is still there and keeps creeping */
  for (let k = 0; k < 70; k++) { engine.step(); }
  assert.ok(ts() > tGood, 'timestamp moves again');
  assert.deepEqual(engine.sensorFaultsFor(engine.machines[0]).map(f => f.fault), ['DRIFT']);
  /* without add, an injection replaces the chain (the old single-fault behaviour) */
  engine.injectSensorFault({ path: P, fault: 'STALE', holdSec: 60 });
  engine.step();
  assert.deepEqual(engine.sensorFaultsFor(engine.machines[0]).map(f => f.fault), ['STALE']);
  assert.equal(q(), Q.UncertainLastUsableValue);
});

test('STALE freezes the timestamp; STUCK is the silent failure: frozen value, Good, timestamps moving', () => {
  const { engine, P, val, q, ts } = mk();
  engine.step();
  engine.injectSensorFault({ path: P, fault: 'STALE', holdSec: 60 });
  const t0 = ts();
  engine.step(); engine.step();
  assert.equal(ts(), t0);
  engine.injectSensorFault({ path: P, fault: 'STUCK', holdSec: 60 });
  engine.step();
  const v0 = val(), t1 = ts();
  for (let k = 0; k < 10; k++) { engine.step(); }
  assert.equal(val(), v0, 'stuck value');
  assert.equal(q(), Q.Good, 'still Good');
  assert.ok(ts() > t1, 'fresh timestamps');
});

test('GAP drops samples (nothing published), DEADBAND suppresses small changes, QUANTIZE snaps to its step', () => {
  const { engine, P, i, val, ts } = mk();
  engine.injectSensorFault({ path: P, fault: 'GAP', holdSec: 3600, params: { p: 1 } });
  const t0 = ts(), v0 = val();
  for (let k = 0; k < 5; k++) { engine.step(); }
  assert.equal(ts(), t0, 'p = 1: no sample at all');
  assert.equal(val(), v0);
  engine.injectSensorFault({ path: P, fault: 'DEADBAND', holdSec: 3600, params: { abs: 100 } });
  engine.step();
  const t1 = ts();
  for (let k = 0; k < 5; k++) { engine.step(); }
  assert.equal(ts(), t1, 'every change inside the deadband: not reported');
  engine.injectSensorFault({ path: P, fault: 'QUANTIZE', holdSec: 3600, params: { step: 5 } });
  for (let k = 0; k < 7; k++) { engine.step(); assert.equal(val() % 5, 0, 'multiple of 5: ' + val()); }
  assert.equal(engine.q[i], 0);
  assert.throws(() => engine.injectSensorFault({ path: P, fault: 'GAP', params: { p: 2 } }), /parameter/);
  assert.throws(() => engine.injectSensorFault({ path: P, effects: [{ fault: 'NONE' }, { fault: 'GAP' }] }), /NONE cannot/);
  assert.deepEqual(engine.sensorFaultsFor(engine.machines[0]).map(f => f.fault), ['QUANTIZE'], 'a refused injection changed nothing');
});

test('NOISE and OUTLIER are deterministic from the seed; numeric effects skip String signals', () => {
  const run = seed => {
    const { engine, P, val } = mk({}, { seed });
    engine.injectSensorFault({ path: P, effects: [{ fault: 'NOISE', holdSec: 3600, params: { sigmaPct: 2 } }, { fault: 'OUTLIER', holdSec: 3600, params: { p: 0.2 } }] });
    const out = [];
    for (let k = 0; k < 50; k++) { engine.step(); out.push(val()); }
    return out;
  };
  const a = run(1), b = run(1), c = run(2);
  assert.deepEqual(a, b, 'same seed, same samples');
  assert.notDeepEqual(a, c, 'another seed differs');
  assert.ok(a.some(v => v > 100 || v < 0), 'OUTLIER produced wild samples');
  const { engine } = mk();
  const S = engine.tags.find(t => t.signal === 'S').path;
  assert.deepEqual(engine.injectSensorFault({ path: S, fault: 'NOISE' }), [], 'NOISE skips a String');
  assert.deepEqual(engine.injectSensorFault({ path: S, fault: 'STUCK' }), [S], 'STUCK applies to anything');
});

test('profile effects (signal.sensor) model the instrument: always on, not listed as faults, survive NONE', () => {
  const { engine, P, val } = mk({ sensor: [{ type: 'QUANTIZE', step: 2 }] });
  for (let k = 0; k < 7; k++) { engine.step(); assert.equal(val() % 2, 0, 'quantised to 2: ' + val()); }
  assert.deepEqual(engine.sensorFaultsFor(engine.machines[0]), []);
  engine.injectSensorFault({ path: P, fault: 'COMMS', holdSec: 1 });
  engine.injectSensorFault({ path: P, fault: 'NONE' });
  engine.step();
  assert.equal(val() % 2, 0, 'still quantised after NONE');
  const bad = miniEngine([{ key: 'B', signals: [sig('W', { type: 'expr', expr: "'x'" }, { dataType: 'String', class: 'STRING', sensor: [{ type: 'NOISE', sigmaPct: 1 }] })] }]).engine;
  assert.ok(bad.warnings.some(w => /NOISE does not apply/.test(w)), 'a numeric effect on a String warns and is skipped');
});
