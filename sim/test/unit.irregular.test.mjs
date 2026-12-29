/* The irregularity tunable: 0 is exact time, a run repeats from its seed, sample times stay in order, counts agree. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Rng } from '../src/rng.mjs';
import { Pace, ScanTiming } from '../src/irregular.mjs';
import * as sdk from '../../sims/core/src/irregular.ts';
import { fixtureEngine, miniEngine, tagVal } from './lib/mini.mjs';

const HOURS = 2;
function run(irregularity, seed = 11) {
  const { engine } = fixtureEngine({ seed, faultRate: 1, autoMes: true, irregularity });
  const byTag = new Map(), facts = [];
  engine.sink = { sample(i, t, v) { let a = byTag.get(i); if (!a) { byTag.set(i, a = []); } a.push([t, v]); }, event() {}, fact() {}, command() {}, truth() {} };
  engine.on('fact', (m, r) => facts.push(r));
  engine.advanceTo(engine.startMs + HOURS * 3600000);
  return { engine, byTag, facts };
}

test('0 samples on the grid, and is the default', () => {
  const exact = run(0), none = run(undefined);
  assert.deepEqual([...exact.byTag], [...none.byTag]);
  const { startMs, stepMs } = exact.engine;
  for (const a of exact.byTag.values()) { for (const [t] of a) { assert.equal((t - startMs) % stepMs, 0); } }
});

test('0 gives what the engine gave before it had the tunable', () => {
  assert.equal(createHash('sha256').update(JSON.stringify([...run(0).byTag])).digest('hex').slice(0, 16), '62e93904eb2f394d');
});

test('the same seed repeats the run; another seed and another setting do not', () => {
  const a = run(1);
  assert.deepEqual([...a.byTag], [...run(1).byTag]);
  assert.notDeepEqual([...a.byTag], [...run(1, 12).byTag]);
  assert.notDeepEqual([...a.byTag], [...run(0).byTag]);
});

test('samples come at uneven times, in order, with short gaps; facts are made all the same', () => {
  for (const k of [1, 2]) {
    const { byTag, facts, engine } = run(k);
    const a = byTag.get(engine.tags.findIndex(x => x.path.endsWith('/LineSpeed')));
    const gaps = a.slice(1).map(([t], i) => t - a[i][0]);
    assert.ok(new Set(gaps).size > 20, 'uneven');
    assert.ok(Math.max(...gaps) <= 5 * engine.stepMs + 4000, 'longest gap ' + Math.max(...gaps));
    for (const s of byTag.values()) { for (let i = 1; i < s.length; i++) { assert.ok(s[i][0] >= s[i - 1][0], 'in order'); } }
    assert.ok(a.at(-1)[0] <= engine.now, 'never in the future');
    assert.ok(facts.length > 0);
  }
});

test('the counts of the facts and of the machine agree, whatever the pace', () => {
  for (const k of [0, 2]) {
    const { engine, facts } = run(k);
    const sum = f => facts.filter(x => x.type === 'Count').reduce((a, x) => a + (x.payload[f] || 0), 0);
    const good = tagVal(engine, 'RF01/Status/GoodCount') - sum('pieces'), scrap = tagVal(engine, 'RF01/Status/ScrapCount') - sum('scrapPieces');
    assert.ok(sum('pieces') > 100 && good >= 0 && good < 100 && scrap >= 0 && scrap < 10, `irregularity ${k}: ${good} good and ${scrap} scrap not reported yet`);
  }
});

test('neighbours without a buffer keep to each other, and do not slow each other down for good', () => {
  const FLOW = { type: 'continuousFlow', nominalRate: 50, rateUnit: 'L', uowDurationMin: { min: 6000, max: 6000 } };
  const CYCLIC = { type: 'cyclic', nominalCpm: 60, partsPerCycle: 1, uowCycles: { min: 90000, max: 90000 } };
  for (const process of [FLOW, CYCLIC]) {
    const { engine } = miniEngine([{ key: 'A', process }, { key: 'B', process }], { line: { sequence: ['A', 'B'], buffers: [] } }, { irregularity: 1 });
    const [a, b] = engine.machines, nominal = process.nominalRate ?? process.nominalCpm, hours = [];
    for (let h = 0; h < 8; h++) {
      const seen = [];
      for (let i = 0; i < 3600; i++) {
        const before = a.pace.runRate;
        engine.step();
        if (a.speed > 0 && b.speed > 0) { seen.push(b.speed); assert.ok(b.speed <= b.speedLimit * before + 1e-9, 'B outran A'); }
      }
      assert.ok(new Set(seen).size > 1000, `${process.type}: the speed stood still in hour ${h}`);
      hours.push(seen.reduce((x, y) => x + y) / seen.length);
    }
    for (const m of hours.slice(1)) { assert.ok(m > 0.94 * nominal, `${process.type}: ${hours.map(x => x.toFixed(1))}`); }
  }
});

test('the SDK has the same Pace and ScanTiming', () => {
  for (const kind of ['machine', 'strip']) {
    const a = new Pace(new Rng('1', kind), kind, () => 1), b = new sdk.Pace(new Rng('1', kind), kind, () => 1);
    for (let i = 0; i < 5000; i++) { assert.equal(a.advance(1.5), b.advance(1.5)); }
  }
  const a = new ScanTiming(new Rng('1', 's'), () => 1), b = new sdk.ScanTiming(new Rng('1', 's'), () => 1);
  for (let t = 1000; t < 5e6; t += 1000) { assert.equal(a.lateBy(t, 1000), b.lateBy(t, 1000)); assert.equal(a.gap(t), b.gap(t)); }
});

test('changed while it runs', () => {
  const { engine } = run(1);
  engine.tun.irregularity = 0;
  const seen = [];
  engine.sink = { sample(i, t) { seen.push(t); }, event() {}, fact() {}, command() {}, truth() {} };
  const from = engine.now;
  engine.advanceTo(from + 60000);
  assert.ok(seen.length && seen.every(t => (t - from) % engine.stepMs === 0));
});
