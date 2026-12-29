/* device.irregularity: the same seed gives the same run, whatever the tick size; 'off' is exact time; counts of one
   machine stay in step; values arrive late, never early, and catch up after a gap. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Simulator, Rng, Pace, RHYTHMS, ScanTiming, repeatEvery, varied } from '../src/index.ts';

const app = { id: 't', title: 'T', protocol: 'none', version: '0' };
const tag = (id, generator, more = {}) => ({ id, name: id, dataType: 'int32', generator, ...more });
const CONFIG = {
  tags: [
    tag('Total', { type: 'counter', ratePerS: 1 }), tag('Good', { type: 'counter', ratePerS: 0.95 }), tag('Reject', { type: 'counter', ratePerS: 0.05 }),
    tag('Heartbeat', { type: 'counter', ratePerS: 1 }), tag('RunHours', { type: 'counter', ratePerS: 1 / 60 }, { unit: 'h', dataType: 'float32' }),
    tag('Level', { type: 'sine', min: 0, max: 100, periodS: 60 }, { dataType: 'float32', decimals: 2, noise: { sigma: 0.5 }, range: { min: 0, max: 100 } })
  ],
  model: { initial: 'Running', states: { Running: {} } }
};
/* a run of `seconds` on a fake clock: the simulator and every values event */
function run(irregularity, { seconds = 1800, tickMs = 50, seed = 7, equipment, timeFactor = 1 } = {}) {
  let now = 1_700_000_000_000;
  const sim = new Simulator({ ...structuredClone(CONFIG), device: { name: 'd', updateMs: 1000, seed, irregularity, timeFactor } }, { app, clock: () => now, ...(equipment ? { equipment } : {}) });
  const seen = [];
  sim.on('values', b => { for (const v of b) { seen.push([now, v.id, v.value]); } });
  for (let t = 0; t < seconds * 1000 / timeFactor; t += tickMs) { now += tickMs; sim.tick(); }
  return { sim, seen, value: id => sim.get(id).value, times: id => seen.filter(x => x[1] === id).map(x => x[0]) };
}
const gapsOf = ts => ts.slice(1).map((t, i) => t - ts[i]);

test("off, and a config without the field, keep exact time", () => {
  const off = run('off'), none = run(undefined);
  assert.deepEqual(off.seen, none.seen);
  assert.deepEqual([...new Set(gapsOf(off.times('Total')))], [1000]);
  assert.equal(off.value('Total'), 1799);     /* the first update has no time behind it */
  /* what the SDK gave before it had the setting */
  assert.equal(createHash('sha256').update(JSON.stringify(off.seen)).digest('hex').slice(0, 16), '4f338e38d5a74a21');
});

test('the same seed gives the same run, another seed another one', () => {
  assert.deepEqual(run('normal').seen, run('normal').seen);
  assert.notDeepEqual(run('normal').seen, run('normal', { seed: 8 }).seen);
});

test('values arrive late, never early, with a short gap now and then, and keep to the interval on average', () => {
  const t = run('normal', { seconds: 7200 }).times('Level'), gaps = gapsOf(t);
  assert.ok(new Set(gaps).size > 10, 'many different intervals');
  assert.ok(gaps.some(g => g > 1900), 'a gap');
  assert.ok(Math.max(...gaps) <= 6000, 'no gap longer than a few seconds: ' + Math.max(...gaps));
  const mean = (t.at(-1) - t[0]) / gaps.length;
  assert.ok(mean > 1000 && mean < 1150, 'mean interval ' + mean);
});

test('the counts of one machine stay in step; heartbeats and hours follow the clock', () => {
  const r = run('high', { seconds: 7200 });
  const total = r.value('Total'), parts = r.value('Good') + r.value('Reject');
  assert.ok(Math.abs(total - parts) <= 2, `${total} made, ${parts} good and rejected`);
  assert.ok(Math.abs(total - 7200) > 20 && Math.abs(total - 7200) < 1500, 'the machine did not keep its rated pace: ' + total);
  assert.ok(Math.abs(r.value('Heartbeat') - 7200) <= 2, 'heartbeat ' + r.value('Heartbeat'));
  assert.ok(Math.abs(r.value('RunHours') - 120) <= 1, 'hours ' + r.value('RunHours'));
  for (const id of ['Total', 'Good', 'Reject']) {
    const v = r.seen.filter(x => x[1] === id).map(x => x[2]);
    assert.ok(v.every((x, i) => !i || x >= v[i - 1]), id + ' never goes back');
  }
});

test('a pace depends on the time that passed alone, not on how it was cut up', () => {
  for (const kind of Object.keys(RHYTHMS)) {
    const one = new Pace(new Rng('5', 'x'), kind, () => 1), many = new Pace(new Rng('5', 'x'), kind, () => 1);
    one.advance(3600);
    for (let i = 0; i < 14400; i++) { many.advance(0.25); }
    assert.ok(Math.abs(one.worked - many.worked) < 1e-6, kind);
    assert.ok(one.worked > 3600 * 0.8 && one.worked < 3600 * 1.2, `${kind} worked ${one.worked}`);
  }
});

test('a clock jump costs nothing and counts as worked', () => {
  let now = 1_700_000_000_000;
  const sim = new Simulator({ ...structuredClone(CONFIG), device: { name: 'd', updateMs: 1000, irregularity: 'normal', timeFactor: 600 } }, { app, clock: () => now });
  sim.tick();
  now += 60 * 3600_000;                        /* the computer slept 60 h: four years of simulated time */
  const t0 = performance.now();
  sim.tick();
  assert.ok(performance.now() - t0 < 500, 'the tick took ' + (performance.now() - t0) + ' ms');
  assert.ok(Math.abs(sim.worked('device', 'machine') / (600 * 60 * 3600) - 1) < 1e-6);
});

test('the slow wander of a sensor is the same for the elements of an array', () => {
  const at = arrayLength => {
    let now = 1_700_000_000_000;
    const sim = new Simulator({ tags: [tag('T', { type: 'constant', value: 50 }, { dataType: 'float32', noise: { sigma: 1 }, ...(arrayLength ? { arrayLength } : {}) })], device: { name: 'd', updateMs: 1000, irregularity: 'high' } }, { app, clock: () => now });
    const xs = []; for (let i = 0; i < 3000; i++) { now += 1000; sim.tick(); const v = sim.get('T').value; xs.push(arrayLength ? v.reduce((a, b) => a + b) / v.length : v); }
    const m = xs.reduce((a, b) => a + b) / xs.length, c = lag => xs.slice(lag).reduce((a, x, i) => a + (x - m) * (xs[i] - m), 0);
    return c(60) / c(0);
  };
  assert.ok(at(0) > 0.4 && at(50) > 0.4, `${at(0)} ${at(50)}`);
});

test('each kind of equipment has its own rhythm: a press hardly varies, people do, a process never stops', () => {
  const spread = kind => {
    const p = new Pace(new Rng('5', kind), kind, () => 1), xs = Array.from({ length: 200 }, () => p.advance(30));
    const m = xs.reduce((a, b) => a + b) / xs.length;
    return { sd: Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length) / m, min: Math.min(...xs) };
  };
  assert.ok(spread('press').sd * 2 < spread('manual').sd);
  assert.ok(spread('process').min > 10, 'no stop');
  assert.ok(spread('manual').min < spread('process').min);
});

test('peaks of a sine differ, inside its range', () => {
  const peaks = run('normal', { seconds: 3600 }).seen.filter(x => x[1] === 'Level').map(x => x[2]);
  assert.ok(Math.min(...peaks) >= 0 && Math.max(...peaks) <= 100);
  const tops = []; for (let i = 0; i + 60 <= peaks.length; i += 60) { tops.push(Math.max(...peaks.slice(i, i + 60))); }
  assert.ok(Math.max(...tops) - Math.min(...tops) > 3, tops.join(' '));
});

test('setting: checked, changed while running, kept by a loaded config that does not say', () => {
  const { sim } = run('normal', { seconds: 10 });
  assert.equal(sim.irregularity(), 1);
  assert.throws(() => sim.setDevice({ irregularity: 'wild' }), e => e.status === 400);
  sim.setDevice({ irregularity: 'off' });
  assert.equal(sim.irregularity(), 0);
  sim.setDevice({ irregularity: 'high' });
  sim.load({ ...structuredClone(CONFIG), device: { name: 'other' } });
  assert.equal(sim.cfg.device.irregularity, 'high');
});

test('ScanTiming: off is on time; the same scan is equally late for every value; a fast scan is exact', () => {
  let k = 0;
  const s = new ScanTiming(new Rng('1', 's'), () => k);
  assert.equal(s.lateBy(5000, 1000), 0);
  k = 2;
  assert.equal(s.lateBy(5000, 1000), s.lateBy(5000, 1000));
  for (let t = 0; t < 1e6; t += 1000) { const l = s.lateBy(t, 1000); assert.ok(l >= 0 && l <= 450); }
  assert.equal(s.lateBy(5000, 100), 0);
});

test('repeatEvery keeps its rate and stops', async () => {
  let n = 0;
  const at250 = [], timing = new ScanTiming(new Rng('1', 'q'), () => 2);
  const r = repeatEvery(20, () => { n++; }, timing), late = repeatEvery(250, () => at250.push(performance.now()), timing);
  const t0 = performance.now();
  await new Promise(f => setTimeout(f, 1400));
  r.stop(); late.stop();
  assert.ok(at250.length >= 4 && at250.length <= 5, String(at250.length));
  assert.ok(at250.every((t, i) => t - t0 >= 250 * (i + 1) - 5 && t - t0 < 250 * (i + 1.45) + 60), 'late on the grid, never early: ' + at250.map(t => Math.round(t - t0)));
  const at = n;
  assert.ok(at >= 35 && at <= 70, String(at));
  await new Promise(f => setTimeout(f, 60));
  assert.equal(n, at);
});

test('varied: the duration itself when off, around it otherwise', () => {
  const rng = new Rng('1', 'v'), next = new Rng('1', 'v').next();
  assert.equal(varied(rng, 60, 0), 60);
  assert.equal(rng.next(), next, 'off draws nothing');
  const xs = Array.from({ length: 2000 }, () => varied(rng, 60, 1, 0.1)), mean = xs.reduce((a, b) => a + b) / xs.length;
  assert.ok(Math.abs(mean - 60) < 1 && Math.min(...xs) >= 30 && Math.max(...xs) <= 180);
});
