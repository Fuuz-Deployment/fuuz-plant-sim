/* Behaviour types, noise, decimals, RNG (contracts/profile.md § Behaviours). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Rng, Pink } from '../src/engine/rng.mjs';
import { miniEngine, tagVal, sig, runUntil } from './lib/mini.mjs';

const std = xs => { const m = xs.reduce((a, b) => a + b, 0) / xs.length; return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)); };
const lag1 = xs => { const m = xs.reduce((a, b) => a + b, 0) / xs.length; let n = 0, d = 0; for (let i = 0; i < xs.length; i++) { d += (xs[i] - m) ** 2; if (i) { n += (xs[i] - m) * (xs[i - 1] - m); } } return n / d; };
const samples = (engine, name, n) => { const out = []; for (let k = 0; k < n; k++) { engine.step(); out.push(tagVal(engine, name)); } return out; };

test('rng: same seed + label → same sequence; different label → different; gauss and pink have unit sd', () => {
  const a = new Rng(7, 'x'), b = new Rng(7, 'x'), c = new Rng(7, 'y');
  const sa = Array.from({ length: 50 }, () => a.next());
  assert.deepEqual(sa, Array.from({ length: 50 }, () => b.next()));
  assert.notDeepEqual(sa, Array.from({ length: 50 }, () => c.next()));
  const g = new Rng(3, 'g');
  const xs = Array.from({ length: 20000 }, () => g.normal());
  assert.ok(Math.abs(std(xs) - 1) < 0.03, 'gauss sd ' + std(xs));
  const p = new Pink(new Rng(3, 'p'));
  const ps = Array.from({ length: 20000 }, () => p.next());
  assert.ok(Math.abs(std(ps) - 1) < 0.15, 'pink sd ' + std(ps));
  assert.ok(lag1(ps) > 0.5, 'pink is correlated (lag-1 ' + lag1(ps) + ')');
  assert.ok(Math.abs(lag1(xs)) < 0.05, 'white is not');
});

test('constant, expr (number, boolean, string), decimals', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [
    sig('K', { type: 'constant', value: 'param.k * 2' }),
    sig('E', { type: 'expr', expr: '1 / 3' }, { decimals: 2 }),
    { name: 'Run', dataType: 'Boolean', class: 'STATE', behavior: { type: 'expr', expr: 'running' } },
    { name: 'Lot', dataType: 'String', class: 'STRING', behavior: { type: 'expr', expr: 'uow.id' } },
    sig('I', { type: 'expr', expr: '2.6' }, { dataType: 'Int32' })
  ], params: { k: 21 } }]);
  runUntil(engine, () => tagVal(engine, 'A/Status/StateName') === 'Running', 3 * 3600000);
  engine.step(); engine.step();
  assert.equal(tagVal(engine, 'A/K'), 42);
  assert.equal(tagVal(engine, 'A/E'), 0.33);
  assert.equal(tagVal(engine, 'A/Run'), true);
  assert.match(tagVal(engine, 'A/Lot'), /^C-\d{4}-\d{5}$/);
  assert.equal(tagVal(engine, 'A/I'), 3);
});

test('setpoint holds, and jumps within range snapped to step (Poisson changePerHour)', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [
    sig('Hold', { type: 'setpoint', value: 55 }),
    sig('Jump', { type: 'setpoint', value: 50, changePerHour: 120, range: { min: 40, max: 70 }, step: 5 }),
    sig('Pick', { type: 'setpoint', value: 1, changePerHour: 120, choices: [2, 3] })
  ] }]);
  const seen = new Set(samples(engine, 'A/Jump', 3600));
  assert.equal(tagVal(engine, 'A/Hold'), 55);
  assert.ok(seen.size > 3, 'changed several times');
  for (const v of seen) { assert.ok(v === 50 || (v >= 40 && v <= 70 && v % 5 === 0), 'snapped ' + v); }
  assert.ok([2, 3].includes(tagVal(engine, 'A/Pick')));
});

test('follow: first-order lag toward target; lagSec 0 jumps', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [
    sig('Slow', { type: 'follow', target: 't > param.t0 ? 100 : 0', lagSec: 10 }),
    sig('Jump', { type: 'follow', target: 't > param.t0 ? 100 : 0', lagSec: 0 })
  ], params: { t0: Math.floor(Date.UTC(2026, 9, 4, 12, 0, 30) / 1000) } }]);
  /* target steps 0 → 100 at t0 + 1 s: 10 s later ≈ 63 %, 60 s later ≈ 100 % */
  const s = samples(engine, 'A/Slow', 100);
  assert.equal(s[25], 0);
  assert.ok(Math.abs(s[39] - 100 * (1 - Math.exp(-1))) < 1.5, '1 tau ' + s[39]);
  assert.ok(s[99] > 99.5);
  assert.equal(tagVal(engine, 'A/Jump'), 100);
});

test('thermal: ambient + rise × load with time constant; cools at the same tau', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [
    sig('Temp', { type: 'thermal', ambient: 20, rise: 30, load: 't < param.tOff ? 1 : 0', tauSec: 100 })
  ], params: { tOff: Math.floor(Date.UTC(2026, 9, 4, 12, 20) / 1000) } }]);
  const s = samples(engine, 'A/Temp', 1200);
  assert.ok(Math.abs(s[99] - (20 + 30 * (1 - Math.exp(-1)) + 30 * Math.exp(-1) * 0)) < 12, 'starts near steady state ' + s[0]);
  assert.ok(Math.abs(s[1150] - 50) < 0.1, 'heated to 50: ' + s[1150]);
  const cool = samples(engine, 'A/Temp', 100);
  assert.ok(Math.abs(cool[99] - (20 + 30 * Math.exp(-1))) < 1, 'one tau of cooling: ' + cool[99]);
});

test('counter (event and rate, resetOn, wrapAt), perCycle latch, integrate with clamp', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [
    sig('Pieces', { type: 'counter', on: 'piece' }, { class: 'COUNTER', dataType: 'UInt32' }),
    sig('ByUow', { type: 'counter', on: 'piece', resetOn: 'uowStart', increment: 2 }, { class: 'COUNTER' }),
    sig('Rate', { type: 'counter', rate: 'running * 0.5' }, { class: 'COUNTER' }),
    sig('Wrap', { type: 'counter', on: 'piece', wrapAt: 7 }, { class: 'COUNTER' }),
    sig('CutMm', { type: 'perCycle', on: 'piece', value: 'cutLength * 1000' }, { hi: 15000 }),
    sig('Clamped', { type: 'perCycle', on: 'piece', value: 'cutLength * 1000' }, { hi: 1000 }),
    sig('OD', { type: 'integrate', start: 1500, rate: '-running * 10', resetOn: 'uowStart', min: 500 }, { hi: 2000 })
  ] }]);
  assert.equal(tagVal(engine, 'A/Pieces'), 0);
  runUntil(engine, () => tagVal(engine, 'A/Status/GoodCount') + tagVal(engine, 'A/Status/ScrapCount') >= 30, 3 * 3600000);
  engine.step();
  const total = tagVal(engine, 'A/Status/GoodCount') + tagVal(engine, 'A/Status/ScrapCount');
  assert.equal(tagVal(engine, 'A/Pieces'), total, 'one per piece');
  assert.equal(tagVal(engine, 'A/Wrap'), total % 7);
  assert.equal(tagVal(engine, 'A/CutMm'), 3000, 'latched cut length');
  assert.equal(tagVal(engine, 'A/Clamped'), 1000, 'saturates at the EURange');
  assert.ok(tagVal(engine, 'A/Rate') > 0);
  assert.equal(tagVal(engine, 'A/ByUow') % 2, 0);
  /* integrate: OD falls 10/s while running, clamped at 500 */
  runUntil(engine, () => tagVal(engine, 'A/OD') <= 500, 3600000);
  assert.equal(tagVal(engine, 'A/OD'), 500);
});

test('walk stays bounded and reverts toward the midpoint', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [sig('W', { type: 'walk', lo: 10, hi: 20, step: 0.5, revert: 0.05 })] }]);
  const s = samples(engine, 'A/W', 5000);
  assert.ok(Math.min(...s) >= 10 && Math.max(...s) <= 20);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  assert.ok(Math.abs(mean - 15) < 1.5, 'mean ' + mean);
});

test('noise: sigma, sigmaPct, pink; the noise tunable scales it', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [
    sig('S', { type: 'expr', expr: '10', noise: { sigma: 2 } }),
    sig('P', { type: 'expr', expr: '10', noise: { sigmaPct: 1 } }, { lo: 0, hi: 200 }),
    sig('K', { type: 'follow', target: 10, lagSec: 0, noise: { sigma: 2, pink: true } })
  ] }]);
  const s = [], p = [], k = [];
  for (let i = 0; i < 8000; i++) { engine.step(); s.push(tagVal(engine, 'A/S')); p.push(tagVal(engine, 'A/P')); k.push(tagVal(engine, 'A/K')); }
  assert.ok(Math.abs(std(s) - 2) < 0.1, 'sigma ' + std(s));
  assert.ok(Math.abs(std(p) - 2) < 0.1, 'sigmaPct 1% of 200 = 2: ' + std(p));
  assert.ok(Math.abs(std(k) - 2) < 0.5 && lag1(k) > 0.5, 'pink sd ' + std(k) + ' lag1 ' + lag1(k));
  engine.tun.noise = 0;
  engine.step();
  assert.equal(tagVal(engine, 'A/S'), 10);
});

test('sig.* reads the previous tick; module scope reads wu.*', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [
    sig('Ctr', { type: 'counter', rate: 1 }, { class: 'COUNTER' }),
    sig('Prev', { type: 'expr', expr: 'sig.Ctr' })
  ], modules: [{ key: 'A-M', signals: [sig('Good', { type: 'expr', expr: 'wu.GoodCount + wu.Ctr * 0' }), sig('Self', { type: 'expr', expr: 'sig.Good' })] }] }]);
  for (let k = 0; k < 5; k++) { engine.step(); }
  assert.equal(tagVal(engine, 'A/Prev'), tagVal(engine, 'A/Ctr') - 1);
  runUntil(engine, () => tagVal(engine, 'A/Status/GoodCount') > 3, 3 * 3600000);
  engine.step(); engine.step();
  assert.ok(tagVal(engine, 'A-M/Good') > 0, 'module reads wu.GoodCount');
});
