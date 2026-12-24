/* The scale model in model time: settling and motion detection, zero, tare, over / under, the target / produce
 * latch (once per fill, reset on unload or tare), percent tolerance and the fill sequence. rng 0.5 = no noise,
 * no turbulence and the nominal spill, so every number here is exact. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScale, SETTINGS_DEFAULTS } from '../src/scale.ts';

function rig(over = {}) {
  const s = { ...SETTINGS_DEFAULTS, powerUpZero: false, ...over };
  const sc = createScale({ settings: () => s, rng: () => 0.5 });
  const run = ms => sc.step(sc.time + ms);
  const untilStable = (max = 10000) => { const t0 = sc.time; while (!sc.stable && sc.time - t0 < max) { run(50); } return sc.time - t0; };
  run(1000);
  return { s, sc, run, untilStable };
}

test('a load change is dynamic first, stable after the settle time plus the motion period, within ±1 d', () => {
  const { sc, run, untilStable } = rig();
  assert.equal(sc.stable, true, 'empty platform is stable');
  sc.addLoad(10);
  run(100);
  assert.equal(sc.status().motion, true, 'dynamic right after the load');
  const ms = untilStable();
  assert.ok(ms >= 800 && ms <= 2500, `stable after ${ms} ms (settle 1.2 s, period 0.3 s)`);
  const st = sc.status();
  assert.equal(st.gross, 10);
  assert.equal(st.net, 10);
  assert.equal(st.unitLabel, 'kg');
});

test('motion settings: a longer period and a wider band change when the reading counts as stable', () => {
  const slow = rig({ motionPeriodS: 2 });
  slow.sc.addLoad(5);
  const a = slow.untilStable();
  const fast = rig({ motionPeriodS: 0.1, motionBandD: 5 });
  fast.sc.addLoad(5);
  const b = fast.untilStable();
  assert.ok(a > b + 1000, `period 2 s settles later (${a} ms) than period 0.1 s with a 5 d band (${b} ms)`);
});

test('zero: captured when stable and in range; + / - outside ±2 % of capacity; ZI works while dynamic', () => {
  const { sc, run, untilStable } = rig();
  sc.addLoad(0.5); untilStable();
  assert.equal(sc.zero(), 'A');
  assert.equal(sc.status().gross, 0);
  sc.addLoad(2); untilStable();                    /* 2.5 kg from the calibrated zero: over 1.2 kg (2 % of 60) */
  assert.equal(sc.zero(), '+');
  sc.addLoad(-2); run(100);
  assert.equal(sc.zero(), 'I', 'Z refuses while dynamic');
  assert.equal(sc.zeroImmediate(), 'D', 'ZI zeroes at once, dynamic');
  untilStable();
});

test('tare, preset tare and clear: net = gross - tare; tare must be > 0 and within capacity', () => {
  const { sc, untilStable } = rig();
  assert.equal(sc.tare(), '-', 'nothing to tare');
  sc.addLoad(1.2); untilStable();
  assert.equal(sc.tare(), 'S');
  sc.addLoad(10); untilStable();
  let st = sc.status();
  assert.deepEqual([st.gross, st.tare, st.net, st.netMode], [11.2, 1.2, 10, true]);
  assert.equal(sc.presetTare(2.345), 'A');
  assert.equal(sc.status().tare, 2.35, 'preset tare rounds to d');
  assert.equal(sc.presetTare(61), '+');
  assert.equal(sc.clearTare(), 'A');
  st = sc.status();
  assert.equal(st.tare, 0);
  assert.equal(st.net, st.gross);
});

test('overload above capacity + 9 d, underload below -20 d', () => {
  const { sc, untilStable } = rig();
  sc.addLoad(60.09); untilStable();
  assert.equal(sc.status().overload, false, 'capacity + 9 d still weighs');
  sc.addLoad(0.01); untilStable();
  assert.equal(sc.status().overload, true);
  assert.equal(sc.tare(), '+', 'no tare above capacity');
  sc.unload(); untilStable();
  sc.addLoad(0.3); untilStable(); sc.zero(); sc.unload(); untilStable();   /* zero with 0.3 kg on, then take it off */
  assert.equal(sc.status().underload, true, '-0.30 kg is below -20 d');
});

test('in tolerance latches produce once per fill; unload re-arms; tare re-arms', () => {
  const { sc, run, untilStable } = rig();
  const produced = [];
  sc.on(e => { if (e.type === 'produce') { produced.push(e); } });
  sc.addLoad(24.97); untilStable();
  let st = sc.status();
  assert.equal(st.inTolerance, true, '24.97 is within 25 -0.05');
  assert.equal(st.latched, true);
  assert.equal(st.fillCount, 1);
  sc.addLoad(0.02); untilStable(); run(500);
  assert.equal(produced.length, 1, 'still the same fill: no second event');
  sc.addLoad(0.1); untilStable();
  st = sc.status();
  assert.deepEqual([st.inTolerance, st.over, st.latched], [false, true, true], 'over the band: still latched (latch mode)');
  sc.unload(); untilStable(); run(100);
  st = sc.status();
  assert.equal(st.latched, false, 'unload resets the latch');
  sc.addLoad(25); untilStable();
  assert.equal(produced.length, 2);
  sc.addLoad(1); untilStable(); sc.tare();
  assert.equal(sc.status().latched, false, 'tare resets the latch');
  assert.equal(sc.status().fillCount, 2);
});

test('latch mode off: the output follows in tolerance, still one event per fill', () => {
  const { sc, untilStable } = rig({ latchMode: false });
  sc.addLoad(25); untilStable();
  assert.equal(sc.status().latched, true);
  sc.addLoad(0.2); untilStable();
  assert.equal(sc.status().latched, false);
  sc.addLoad(-0.2); untilStable();
  assert.equal(sc.status().latched, true);
  assert.equal(sc.status().fillCount, 1);
});

test('percent tolerance: ±1 % of a 25 kg target is 24.75 .. 25.25', () => {
  const { sc, untilStable } = rig({ tolMode: 'percent', tolPlus: 1, tolMinus: 1 });
  sc.addLoad(24.76); untilStable();
  const st = sc.status();
  assert.deepEqual([st.lowLimit, st.highLimit, st.inTolerance], [24.75, 25.25, true]);
});

test('the fill sequence: container, tare, fast feed, fine feed at target - fine feed, cut-off at target - spill, produce', () => {
  const { sc, run } = rig();
  const events = [];
  sc.on(e => events.push(e));
  sc.startFill({ cycles: 1, holdS: 1 });
  const phases = new Set();
  let fastSeen = false;
  for (let i = 0; i < 1200 && sc.phase !== 'idle'; i++) { run(50); phases.add(sc.phase); if (sc.status().fastFeed) { fastSeen = true; } }
  assert.equal(sc.phase, 'idle');
  assert.ok(fastSeen);
  for (const p of ['container', 'fast', 'fine', 'spill', 'settle', 'hold', 'unload']) { assert.ok(phases.has(p), `went through ${p}`); }
  const types = events.map(e => e.type);
  for (const t of ['tare', 'fill-start', 'fine-feed', 'cut-off', 'produce', 'unload', 'fill-done']) { assert.ok(types.includes(t), `event ${t}`); }
  const fine = events.find(e => e.type === 'fine-feed'), cut = events.find(e => e.type === 'cut-off'), prod = events.find(e => e.type === 'produce');
  assert.ok(fine.netKg >= 23 && fine.netKg < 23.2, `fine feed from ${fine.netKg} (target 25 - 2)`);
  assert.ok(cut.netKg >= 24.8 && cut.netKg < 24.85, `cut-off at ${cut.netKg} (target 25 - spill 0.2)`);
  assert.ok(Math.abs(prod.netKg - 25) <= 0.05, `produced at ${prod.netKg}`);
  assert.equal(sc.status().fillCount, 1);
  assert.equal(sc.status().tare, 0, 'unload cleared the auto tare');
});

test('a fill with its own target is judged by it, not by the setpoint', () => {
  const { s, sc, run } = rig();
  const events = [];
  sc.on(e => events.push(e));
  sc.startFill({ cycles: 1, holdS: 1, targetKg: 10 });
  let seen = 0;
  for (let i = 0; i < 1200 && sc.phase !== 'idle'; i++) { run(50); if (sc.phase === 'hold') { seen = sc.status().target; } }
  assert.equal(seen, 10);
  assert.equal(sc.status().fillCount, 1);
  assert.ok(Math.abs(events.find(e => e.type === 'produce').netKg - 10) <= 0.05);
  assert.equal(events.some(e => e.type === 'out-of-tolerance'), false);
  assert.equal(sc.status().target, s.targetKg, 'idle: the setpoint again');
});

test('several fills count one produce each; a spill far too big settles out of tolerance with no produce', () => {
  const { sc, run } = rig();
  sc.startFill({ cycles: 3, holdS: 0.5 });
  for (let i = 0; i < 4000 && sc.phase !== 'idle'; i++) { run(50); }
  assert.equal(sc.status().fillCount, 3);
  /* a spill setpoint smaller than what is really in flight overfills: rng 1 = +15 % of 2 kg in flight */
  const s3 = { ...SETTINGS_DEFAULTS, powerUpZero: false, spillKg: 2, fineFeedKg: 3 };
  let r = 0.5;
  const sc3 = createScale({ settings: () => s3, rng: () => r });
  sc3.step(1000);
  const ev3 = [];
  sc3.on(e => ev3.push(e.type));
  sc3.startFill({ cycles: 1, holdS: 0.2 });
  r = 1;
  for (let i = 0; i < 4000 && sc3.phase !== 'idle'; i++) { sc3.step(sc3.time + 50); }
  assert.ok(ev3.includes('out-of-tolerance'), ev3.join(','));
  assert.equal(sc3.status().fillCount, 0);
});

test('power cycle: zero not captured until the power-up zero, and the fill stops', () => {
  const s = { ...SETTINGS_DEFAULTS, powerUpZero: true };
  const sc = createScale({ settings: () => s, rng: () => 0.5 });
  assert.equal(sc.status().zeroCaptured, false);
  sc.step(2000);
  assert.equal(sc.status().zeroCaptured, true);
  sc.startFill();
  sc.step(3000);
  sc.power(false);
  assert.equal(sc.phase, 'idle');
  sc.power(true);
  assert.equal(sc.status().zeroCaptured, false);
  sc.step(6000);
  assert.equal(sc.status().zeroCaptured, true);
});

test('display unit: the same load in g, lb, oz, t and pieces', () => {
  const { s, sc, untilStable } = rig();
  sc.addLoad(1.25); untilStable();
  const v = u => { s.unit = u; return sc.status(); };
  assert.deepEqual([v('g').gross, v('g').increment], [1250, 10]);
  assert.deepEqual([v('lb').gross, v('lb').increment], [2.76, 0.02]);   /* 2.7558 lb */
  assert.deepEqual([v('oz').gross, v('oz').increment], [44, 0.5]);      /* 44.09 oz */
  assert.equal(v('t').gross, 0.00125);
  const p = v('custom');
  assert.deepEqual([p.gross, p.unitLabel], [25, 'pcs']);
});

test('a fill started at power-up waits for the power-up zero, then produces', () => {
  const s = { ...SETTINGS_DEFAULTS, powerUpZero: true };
  const sc = createScale({ settings: () => s, rng: () => 0.5 });
  sc.startFill({ cycles: 1, holdS: 0.5 });
  sc.step(100);
  assert.equal(sc.loadKg, 0, 'no container before zero is captured');
  for (let i = 0; i < 2000 && sc.phase !== 'idle'; i++) { sc.step(sc.time + 50); }
  assert.equal(sc.status().zeroCaptured, true);
  assert.equal(sc.status().fillCount, 1);
});
