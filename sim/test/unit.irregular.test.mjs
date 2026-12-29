/* The irregularity tunable: 0 is exact time, a run repeats from its seed, sample times stay in order, counts stay in step. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureEngine } from './lib/mini.mjs';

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

test('changed while it runs', () => {
  const { engine } = run(1);
  engine.tun.irregularity = 0;
  const seen = [];
  engine.sink = { sample(i, t) { seen.push(t); }, event() {}, fact() {}, command() {}, truth() {} };
  const from = engine.now;
  engine.advanceTo(from + 60000);
  assert.ok(seen.length && seen.every(t => (t - from) % engine.stepMs === 0));
});
