/* Failure modes: P-F shapes, time- and usage-driven progress, F → atFailure → repair, sim_truth. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shapeValue } from '../src/engine/signals.mjs';
import { FailureRt } from '../src/engine/failures.mjs';
import { Rng } from '../src/engine/rng.mjs';
import { miniEngine, fixtureEngine, tagVal, sig, runUntil } from './lib/mini.mjs';

test('P-F curve shapes', () => {
  assert.equal(shapeValue('linear', 0.3), 0.3);
  assert.equal(shapeValue('exp', 0), 0);
  assert.ok(Math.abs(shapeValue('exp', 1) - 1) < 1e-12);
  assert.ok(Math.abs(shapeValue('exp', 0.5) - (Math.exp(2) - 1) / (Math.exp(4) - 1)) < 1e-12);
  assert.ok(shapeValue('exp', 0.5) < 0.15 && shapeValue('exp', 0.9) > 0.6, 'flat early, steep late');
  assert.equal(shapeValue('step', 0.39, 0.4), 0);
  assert.equal(shapeValue('step', 0.4, 0.4), 1);
  assert.equal(shapeValue('noise', 0.7), 0.7);
  assert.equal(shapeValue('linear', 1.7), 1, 'clamped');
});

const stub = () => {
  const truth = [];
  const m = { code: 'WU', siteCode: 'S', areaCode: 'A', lineCode: 'L', failed: [], engine: { emitTruth: fm => truth.push(fm.truthRow()) }, onFailure(fm, t) { this.failed.push([fm.id, t]); } };
  return { m, truth };
};

test('time-driven progress advances only with running time; P and F are stamped', () => {
  const { m, truth } = stub();
  const fm = new FailureRt({ id: 'wear', name: 'Wear', category: 'wear', mtbfHours: 1e9, onsetToPHours: { min: 10, max: 10 }, pfHours: { min: 30, max: 30 }, effects: [], atFailure: { reason: 'BREAKDOWN' } }, m, { ctx: {} }, new Rng(1, 'fm'));
  fm.inject(1000, { startP: 0 });
  assert.equal(fm.pP, 0.25);
  assert.equal(fm.phase, 'incipient');
  fm.advance(2000, 0, 1);
  assert.equal(fm.p, 0, 'no progress while not running');
  fm.advance(3000, 10, 1);
  assert.equal(fm.p, 0.25);
  assert.equal(fm.phase, 'detectable');
  assert.equal(fm.pMs, 3000);
  fm.advance(4000, 30, 1);
  assert.equal(fm.p, 1);
  assert.equal(fm.fMs, 4000);
  assert.deepEqual(m.failed, [['wear', 4000]]);
  assert.equal(fm.phase, 'failed');
  fm.clear(5000);
  assert.equal(fm.active, false);
  assert.deepEqual(truth.map(r => [r.p_ts, r.f_ts, r.cleared_ts]), [[null, null, null], [3000, null, null], [3000, 4000, null], [3000, 4000, 5000]]);
  assert.ok(truth.every(r => r.ts === 1000 && r.truth_id === truth[0].truth_id && r.injected_by === 'manual'));
});

test('random onsets: Exp(mtbf) running hours scaled by faultRate', () => {
  const { m, truth } = stub();
  const fm = new FailureRt({ id: 'w', name: 'W', category: 'wear', mtbfHours: 100, pfHours: { min: 1, max: 1 }, effects: [], atFailure: { reason: 'X' } }, m, { ctx: {} }, new Rng(2, 'fm'));
  let h = 0;
  while (!fm.active && h < 10000) { fm.advance(h, 1, 1); h++; }
  assert.ok(fm.active && truth[0].injected_by === 'random');
  /* faultRate 0 → never */
  const fm0 = new FailureRt({ id: 'w', name: 'W', category: 'wear', mtbfHours: 1, pfHours: { min: 1, max: 1 }, effects: [], atFailure: { reason: 'X' } }, m, { ctx: {} }, new Rng(2, 'fm'));
  for (let k = 0; k < 1000; k++) { fm0.advance(k, 1, 0); }
  assert.equal(fm0.active, false);
});

test('usage-driven progress: 0 below ½·pAt, P at pAt, F at fAt', () => {
  const { m } = stub();
  const fm = new FailureRt({ id: 'blade', name: 'Blade', category: 'tooling', usageDriven: { signal: 'Cuts', pAt: 1000, fAt: 1500 }, effects: [], atFailure: { reason: 'TOOLING' } }, m, { ctx: {} }, new Rng(3, 'fm'));
  fm.usageSignal = { x: 400 };
  fm.advance(1, 0, 1);
  assert.equal(fm.active, false);
  fm.usageSignal.x = 600;
  fm.advance(2, 0, 1);
  assert.ok(fm.active, 'onset when the counter crosses pAt/2');
  assert.ok(Math.abs(fm.p - 0.1) < 1e-12);
  assert.equal(fm.phase, 'incipient');
  fm.usageSignal.x = 1000;
  fm.advance(3, 0, 1);
  assert.ok(Math.abs(fm.p - fm.pP) < 1e-12);
  assert.equal(fm.phase, 'detectable');
  assert.equal(fm.pMs, 3);
  fm.usageSignal.x = 1500;
  fm.advance(4, 0, 1);
  assert.deepEqual(m.failed, [['blade', 4]]);
});

test('in the engine: effects on signals, F → Fault(reason, alarm) for durationMin, repair resets counters and fires events', () => {
  const { engine } = miniEngine([{
    key: 'A',
    signals: [
      sig('Vib', { type: 'expr', expr: '1' }, { lo: 0, hi: 50 }),
      sig('Flow', { type: 'expr', expr: '10' }, { lo: 0, hi: 50 }),
      sig('Cuts', { type: 'counter', on: 'piece', resetOn: 'repair:bear' }, { class: 'COUNTER', hi: 1e9 }),
      sig('Repairs', { type: 'counter', on: 'toolChange' }, { class: 'COUNTER', hi: 1e9 })
    ],
    failureModes: [{
      id: 'bear', name: 'Bearing', category: 'bearing', mtbfHours: 1e9, onsetToPHours: { min: 0, max: 0 }, pfHours: { min: 1, max: 1 },
      effects: [{ signal: 'Vib', mode: 'add', shape: 'linear', magnitude: 8 }, { signal: 'Flow', mode: 'mul', shape: 'exp', magnitude: -0.5 }],
      atFailure: { reason: 'BREAKDOWN', durationMin: { min: 30, max: 30 }, alarm: 'hot' },
      repair: { resetsSignals: ['Cuts'], event: 'toolChange' }
    }],
    alarms: [{ id: 'hot', code: 'BRG_HOT', severity: 5, text: 'Bearing hot' }]
  }]);
  const truth = [], facts = [], events = [];
  engine.on('truth', r => truth.push(r));
  engine.on('fact', (m, f) => facts.push(f));
  engine.on('event', (m, e) => events.push(e));
  runUntil(engine, () => tagVal(engine, 'A/Status/StateName') === 'Running', 3 * 3600000);
  engine.inject({ machine: 'A', failureMode: 'bear', startP: 0.5 });
  engine.step();
  assert.ok(Math.abs(tagVal(engine, 'A/Vib') - 5) < 0.2, 'add linear at p≈0.5: ' + tagVal(engine, 'A/Vib'));
  runUntil(engine, () => tagVal(engine, 'A/Status/StateName') === 'Fault', 2 * 3600000);
  assert.equal(tagVal(engine, 'A/Status/Reason'), 'BREAKDOWN');
  engine.step();
  assert.equal(tagVal(engine, 'A/Vib'), 9, 'effect at F = magnitude');
  assert.equal(tagVal(engine, 'A/Flow'), 5, 'mul exp at F: 10 × (1 − 0.5)');
  const al = events.filter(e => e.kind === 'alarm');
  assert.equal(al.length, 1);
  assert.equal(al[0].data.active, true);
  assert.ok(facts.some(f => f.type === 'CriticalAlarm' && f.payload.active && f.payload.code === 'BRG_HOT'));
  assert.ok(facts.some(f => f.type === 'Stop' && f.payload.reasonHint === 'BREAKDOWN' && f.payload.state === 'Fault'));
  assert.ok(tagVal(engine, 'A/Cuts') > 0);
  const tF = engine.now;
  runUntil(engine, () => tagVal(engine, 'A/Status/StateName') !== 'Fault', 2 * 3600000);
  assert.ok(Math.abs(engine.now - tF - 30 * 60000) <= 2000, 'Fault for durationMin');
  engine.step();
  assert.equal(tagVal(engine, 'A/Cuts'), 0, 'repair.resetsSignals');
  assert.equal(tagVal(engine, 'A/Repairs'), 1, 'repair.event fired');
  assert.equal(tagVal(engine, 'A/Vib'), 1, 'effects cleared');
  assert.ok(events.some(e => e.kind === 'production' && e.data.kind === 'tool_change'));
  assert.ok(facts.some(f => f.type === 'CriticalAlarm' && f.payload.active === false));
  const last = truth[truth.length - 1];
  assert.equal(truth[0].truth_id, last.truth_id);
  assert.ok(last.p_ts !== null && last.f_ts !== null && last.cleared_ts !== null);
  assert.deepEqual(JSON.parse(last.affected), ['ENTERPRISE/SITE/AREA/LINE/A/Vib', 'ENTERPRISE/SITE/AREA/LINE/A/Flow']);
  assert.equal(engine.scenarios()[0].active, false);
});

test('atFailure Slow: reduced speed, state Slow, then repaired', () => {
  const { engine } = miniEngine([{
    key: 'A', signals: [],
    failureModes: [{ id: 'fade', name: 'Fade', category: 'wear', mtbfHours: 1e9, pfHours: { min: 1, max: 1 }, effects: [], atFailure: { state: 'Slow', reason: 'SPEED_LOSS', durationMin: { min: 20, max: 20 } } }]
  }]);
  runUntil(engine, () => tagVal(engine, 'A/Status/StateName') === 'Running' && tagVal(engine, 'A/Status/Speed') >= 59.9, 3 * 3600000);
  engine.inject({ machine: 'A', failureMode: 'fade', startP: 1 });
  runUntil(engine, () => tagVal(engine, 'A/Status/StateName') === 'Slow', 600000);
  engine.step();
  assert.equal(tagVal(engine, 'A/Status/Speed'), 30);
  assert.ok(runUntil(engine, () => tagVal(engine, 'A/Status/StateName') === 'Running', 3600000));
});

test('hold freezes progress; clear repairs at once; fixture usage counter seeded below ½·pAt', () => {
  const { engine } = fixtureEngine({ modes: { RF01: 'autonomous' }, faultRate: 0, randomSensorFaults: false });
  const blade = engine.machines[0].failureById.get('bladeWear');
  assert.ok(blade.usageSignal.x < 140000 && blade.usageSignal.x >= 0);
  assert.equal(blade.active, false);
  engine.inject({ machine: 'RF01', failureMode: 'gearboxBearingWear', startP: 0.3, hold: true });
  runUntil(engine, () => false, 6 * 3600000);
  const fm = engine.machines[0].failureById.get('gearboxBearingWear');
  assert.equal(fm.p, 0.3, 'held');
  assert.deepEqual(engine.clearFailures({ machine: 'RF01' }), ['gearboxBearingWear']);
  assert.equal(fm.active, false);
});
