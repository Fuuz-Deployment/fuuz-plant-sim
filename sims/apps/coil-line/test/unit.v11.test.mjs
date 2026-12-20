/* Contract v1.1 semantics (profile.md): batch speed, applyTo target, counter.initial, peer./product.,
   followsShifts, reason defaults, changeovers without toolChange, quality-shift shape, fractional hour. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { miniEngine, tagVal, sig, runUntil } from './lib/mini.mjs';

test('batch: speedPct = speed = load = 1 in a producing phase, 0 otherwise; phase.state; turnaround reason, phase "" and sp undefined', () => {
  const { engine } = miniEngine([{ key: 'B', process: { type: 'batch', batchQty: { min: 50, max: 50 }, turnaroundMin: { min: 10, max: 10 }, turnaroundReason: 'CLEAN', phases: [
    { name: 'Heat', durationMin: { min: 10, max: 10 }, producing: true, setpoints: { temp: 'clamp(t % 1000, 0, 1e9)' } },
    { name: 'Hold', durationMin: { min: 10, max: 10 }, state: 'Idle' }] },
    signals: [sig('Sp', { type: 'expr', expr: 'speedPct' }), sig('Ld', { type: 'expr', expr: 'load' }), sig('Spd', { type: 'expr', expr: 'speed' }), sig('Tmp', { type: 'expr', expr: 'sp.temp' }, { lo: 0, hi: 2000 }),
      { name: 'Ph', dataType: 'String', class: 'STRING', behavior: { type: 'expr', expr: "phase == '' ? 'none' : phase" } }] }]);
  runUntil(engine, () => tagVal(engine, 'B/Status/Phase') === 'Heat', 3 * 3600000);
  engine.step(); engine.step();
  assert.deepEqual([tagVal(engine, 'B/Sp'), tagVal(engine, 'B/Ld'), tagVal(engine, 'B/Spd'), tagVal(engine, 'B/Status/Speed')], [1, 1, 1, 1]);
  const a = tagVal(engine, 'B/Tmp');
  engine.step();
  assert.equal(tagVal(engine, 'B/Tmp'), (a + 1) % 1000, 'setpoint expressions re-evaluated every update');
  runUntil(engine, () => tagVal(engine, 'B/Status/Phase') === 'Hold', 3600000);
  engine.step(); engine.step();
  assert.equal(tagVal(engine, 'B/Status/StateName'), 'Idle', 'phase state override');
  assert.equal(tagVal(engine, 'B/Sp'), 0);
  runUntil(engine, () => tagVal(engine, 'B/Status/Reason') === 'CLEAN', 3600000);
  engine.step(); engine.step();
  assert.equal(tagVal(engine, 'B/Status/StateName'), 'Changeover');
  assert.equal(tagVal(engine, 'B/Ph'), 'none');
  assert.equal(tagVal(engine, 'B/Tmp'), 0, 'sp.* undefined during turnaround');
});

test('effects applyTo target rise and decay with the behaviour dynamics; value effects are instant', () => {
  const fm = [{ id: 'hot', name: 'Hot', category: 'thermal', mtbfHours: 1e9, pfHours: { min: 1e6, max: 1e6 }, effects: [
    { signal: 'TT', mode: 'add', shape: 'step', magnitude: 30, applyTo: 'target' },
    { signal: 'TV', mode: 'add', shape: 'step', magnitude: 30 },
    { signal: 'FT', mode: 'mul', shape: 'step', magnitude: 1, applyTo: 'target' }] }].map(f => ({ ...f, atFailure: { reason: 'X' } }));
  const { engine } = miniEngine([{ key: 'A', failureModes: fm, signals: [
    sig('TT', { type: 'thermal', ambient: 20, rise: 0, load: 0, tauSec: 100 }),
    sig('TV', { type: 'thermal', ambient: 20, rise: 0, load: 0, tauSec: 100 }),
    sig('FT', { type: 'follow', target: 10, lagSec: 50 })] }]);
  engine.step();
  engine.inject({ machine: 'A', failureMode: 'hot', startP: 0.5, hold: true });
  engine.step();
  assert.equal(tagVal(engine, 'A/TV'), 50, 'value: instant');
  assert.ok(tagVal(engine, 'A/TT') < 21, 'target: starts rising');
  for (let k = 0; k < 99; k++) { engine.step(); }
  assert.ok(Math.abs(tagVal(engine, 'A/TT') - (20 + 30 * (1 - Math.exp(-1)))) < 0.5, 'one tau: ' + tagVal(engine, 'A/TT'));
  assert.ok(tagVal(engine, 'A/FT') > 15 && tagVal(engine, 'A/FT') < 20, 'follow target ×2 with lag: ' + tagVal(engine, 'A/FT'));
  engine.clearFailures({ machine: 'A' });
  engine.step();
  assert.equal(tagVal(engine, 'A/TV'), 20);
  assert.ok(tagVal(engine, 'A/TT') > 38, 'decays with tau, not instantly');
});

test('counter.initial: number, or {min,max} drawn per seed (same seed → same draw)', () => {
  const mk = seed => miniEngine([{ key: 'A', signals: [
    sig('N', { type: 'counter', on: 'piece', initial: 1234 }, { class: 'COUNTER', hi: 1e9 }),
    sig('R', { type: 'counter', on: 'piece', initial: { min: 1000, max: 9000 } }, { class: 'COUNTER', hi: 1e9 })] }], {}, { seed }).engine;
  const a = mk(1), b = mk(1), c = mk(2);
  assert.equal(tagVal(a, 'A/N'), 1234);
  const r = tagVal(a, 'A/R');
  assert.ok(r >= 1000 && r <= 9000 && Number.isInteger(r));
  assert.equal(tagVal(b, 'A/R'), r);
  assert.notEqual(tagVal(c, 'A/R'), r);
});

test('peer.<KEY_>.<Signal> reads another machine (previous tick); product.<attr> follows the product', () => {
  const { engine } = miniEngine([
    { key: 'COMP-01', signals: [sig('Discharge', { type: 'expr', expr: '7.5' })] },
    { key: 'USER', signals: [sig('Seen', { type: 'expr', expr: 'peer.COMP_01.Discharge + peer.COMP_01.State * 0' }), sig('Gone', { type: 'expr', expr: 'peer.NOPE.X + 1' }),
      sig('Gauge', { type: 'expr', expr: 'product.gauge' }), { name: 'Tool', dataType: 'String', class: 'STRING', behavior: { type: 'expr', expr: 'product.toolingCode' } }] }
  ], { products: [{ code: 'P1', toolingCode: 'T1', attributes: { gauge: 0.7 } }] });
  engine.step(); engine.step();
  assert.equal(tagVal(engine, 'USER/Seen'), 7.5);
  assert.equal(tagVal(engine, 'USER/Gone'), 1, 'missing peer reads 0');
  assert.equal(tagVal(engine, 'USER/Gauge'), 0.7);
  assert.equal(tagVal(engine, 'USER/Tool'), 'T1');
});

test('followsShifts false: no PlannedDown; reason defaults (SETUP / CHANGEOVER / WAIT_COIL on coil); changeovers do not fire toolChange', () => {
  const sh = { timeZone: 'America/Detroit', starts: ['06:00', '14:00', '22:00'], plannedDownMinPerShift: 30, weekendsOff: true };
  const { engine } = miniEngine([{ key: 'A' }], { shifts: sh });
  assert.equal(engine.machines[0].followsShifts, true);
  const { engine: e2, plant } = miniEngine([{ key: 'A' }, { key: 'U', followsShifts: false }], { shifts: sh });
  assert.equal(plant.machines[1].followsShifts, false, 'carried by resolve.mjs');
  e2.step(); e2.step();
  assert.equal(tagVal(e2, 'A/Status/StateName'), 'PlannedDown');
  assert.notEqual(tagVal(e2, 'U/Status/StateName'), 'PlannedDown');
  /* reasons + toolChange */
  const { engine: e3 } = miniEngine([{ key: 'A', process: { type: 'cyclic', nominalCpm: 60, partsPerCycle: 1, uowCycles: { min: 50, max: 50 }, setupMin: { min: 2, max: 2 }, changeoverMin: { min: 5, max: 5 }, changeoverEveryUow: { min: 2, max: 2 } },
    signals: [sig('Tools', { type: 'counter', on: 'toolChange' }, { class: 'COUNTER', hi: 1e9 })] }], { products: [{ code: 'P1', toolingCode: 'T1' }, { code: 'P2', toolingCode: 'T2' }] });
  const reasons = new Set();
  e3.on('event', (m, e) => { if (e.kind === 'state' && e.data.reason) { reasons.add(e.data.reason); } });
  e3.advanceTo(e3.startMs + 6 * 3600000);
  assert.ok(reasons.has('COIL_CHANGE') && reasons.has('CHANGEOVER'), [...reasons].join(','));
  assert.equal(tagVal(e3, 'A/Tools'), 0, 'no toolChange from changeovers');
});

test('quality shift follows its shape; hour is fractional', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [sig('H', { type: 'expr', expr: 'hour' }, { lo: 0, hi: 24 })],
    quality: { characteristics: [{ name: 'w', target: 10, sigma: 0, per: 'interval', everyMin: 1 }] },
    failureModes: [{ id: 'q', name: 'Q', category: 'process', mtbfHours: 1e9, pfHours: { min: 1e6, max: 1e6 }, effects: [{ signal: 'H', mode: 'add', shape: 'linear', magnitude: 0 }], quality: [{ characteristic: 'w', shift: 4, shape: 'linear' }], atFailure: { reason: 'X' } }] }], { shifts: { timeZone: 'America/Detroit' } });
  const q = [];
  engine.on('event', (m, e) => { if (e.kind === 'quality') { q.push(e.data.value); } });
  engine.advanceTo(engine.startMs + 30 * 60000);
  assert.equal(tagVal(engine, 'A/H'), 8.5, '08:30 Detroit');
  engine.inject({ machine: 'A', failureMode: 'q', startP: 0.5, hold: true });
  q.length = 0;
  runUntil(engine, () => q.length > 0, 3 * 3600000);
  assert.equal(q[0], 12, 'linear shape: 4 × 0.5');
});
