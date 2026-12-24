/*
 * The e-coat process on the core, without OPC UA: the vendored hoist plan, the published spec, the
 * preset, and the runtime bridge (clock, SimSpeed = time factor, ScenarioFilmLow, run / stop, tag faults),
 * on a fake clock.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Simulator } from '@fuuz-sims/sdk';
import { createLine, SIGNALS, spec, BASE } from '../src/engine/line.ts';
import { LineRuntime } from '../src/engine/runtime.ts';
import { validateAddress, validateSettings, specOf } from '../src/main.ts';
import { buildPreset } from '../scripts/make-preset.mjs';

const PRESET = JSON.parse(fs.readFileSync(new URL('../presets/ecoat-line.json', import.meta.url), 'utf8'));
const TAGS_JSON = JSON.parse(fs.readFileSync(new URL('../tags.json', import.meta.url), 'utf8'));
const MIN = 60000;

function make(tf = 60) {
  const cfg = structuredClone(PRESET);
  cfg.device.timeFactor = tf;
  let t = 1_800_000_000_000;
  const clock = Object.assign(() => t, { advance: ms => { t += ms; } });
  const sim = new Simulator(cfg, { app: { id: 'ecoat-line', title: 't', protocol: 'OPC UA', version: '0' }, clock, validateAddress, validateSettings });
  const rt = new LineRuntime(sim);
  const v = id => sim.get(id).value;
  /* run `realMs` of real time: the core ticks every 50 ms (fake), the runtime every 250 ms */
  const run = async realMs => { for (let i = 0; i < realMs / 250; i++) { sim.advance(250); rt.tick(); if (i % 40 === 0) { await new Promise(r => setImmediate(r)); } } };
  return { sim, rt, v, run };
}
const flush = () => new Promise(r => setImmediate(r));

test('the vendored hoist plan gives the original cycle: 14 carriers, 280 simulated minutes', () => {
  const line = createLine();
  assert.equal(line.world.cycle.planned, 14);
  assert.equal(line.world.cycle.period, 280);
  assert.equal(line.world.cycle.plan.cranes, 2);
  assert.ok(Math.abs(line.world.cycle.plan.makespan - 238.92) < 0.01, 'makespan ' + line.world.cycle.plan.makespan);
});

test('spec: 133 signals, identical to the published tags.json (the MES wiring reads it)', () => {
  assert.equal(SIGNALS.length, 133);
  assert.deepEqual(spec(), TAGS_JSON);
  assert.equal(new Set(SIGNALS.map(s => s.tagId)).size, 133, 'tag ids unique');
  assert.equal(new Set(TAGS_JSON.filter(t => t.equipmentCode).map(t => t.equipmentCode)).size, 17, '17 pieces of equipment: 9 tanks, 2 hoists, 4 oven zones, the dip line and the oven');
});

test('preset is up to date with the generator, valid, and its spec (/api/ecoat/spec) equals tags.json', () => {
  assert.deepEqual(PRESET, JSON.parse(JSON.stringify(buildPreset())), 'run npm run make-preset');
  const { sim, rt } = make();
  assert.deepEqual(specOf(sim), TAGS_JSON);
  rt.stop();
});

test('process over a cycle: hoists move, rectifier follows the carrier, chemistry in range, oven dips on entry', () => {
  const line = createLine();
  const t7 = p => BASE + '/MOCK-ECOAT-DIP/MOCK-ECOAT-DIP-T7-E-COAT/' + p;
  const h1 = BASE + '/MOCK-ECOAT-DIP/MOCK-ECOAT-HOIST1/Position';
  let occ = 0, empty = 0, peakOcc = 0, peakEmpty = 0, minPh = 99, maxPh = 0, maxFilm = 0, minBake = 999;
  const pos = new Set(), carriers = new Set();
  for (let ms = 0; ms < 280 * MIN; ms += 5000) {
    const v = line.values(ms);
    if (v.get(t7('Occupied'))) { occ++; peakOcc = Math.max(peakOcc, v.get(t7('RectifierCurrent'))); carriers.add(v.get(t7('CarrierId'))); maxFilm = Math.max(maxFilm, v.get(t7('FilmBuild'))); }
    else { empty++; peakEmpty = Math.max(peakEmpty, v.get(t7('RectifierCurrent'))); }
    minPh = Math.min(minPh, v.get(t7('pH'))); maxPh = Math.max(maxPh, v.get(t7('pH')));
    pos.add(Math.round(v.get(h1)));
    if (v.get(BASE + '/MOCK-ECOAT-OVEN/MOCK-ECOAT-OVEN-BAKE-1/Occupied')) { minBake = Math.min(minBake, v.get(BASE + '/MOCK-ECOAT-OVEN/MOCK-ECOAT-OVEN-BAKE-1/Temperature')); }
  }
  assert.ok(occ > 0 && empty > 0);
  assert.ok(peakOcc > 500, 'rectifier current peaks with a carrier in T7: ' + peakOcc);
  assert.equal(peakEmpty, 0, 'no current when T7 is empty');
  assert.equal(carriers.size, 14, 'every carrier passes T7');
  assert.ok(maxFilm > 20 && maxFilm < 21.5, 'film build approaches 21 um: ' + maxFilm);
  assert.ok(minPh > 5.75 && maxPh < 5.95, `e-coat pH ${minPh}..${maxPh}`);
  assert.ok(pos.size > 10, 'hoist 1 travels');
  assert.ok(minBake < 176, 'bake 1 dips when a carrier enters: ' + minBake);
  const end = line.values(280 * MIN - 1);
  assert.equal(end.get(BASE + '/MOCK-ECOAT-DIP/CarriersCompleted'), 14);
  assert.equal(line.values(280 * MIN + 1).get(BASE + '/MOCK-ECOAT-DIP/CarriersCompleted'), 14, 'next round continues the count');
  /* low-film scenario: lower asymptote and solids */
  line.filmLow = true;
  let lowFilm = 0;
  for (let ms = 0; ms < 280 * MIN; ms += 5000) { const v = line.values(ms); if (v.get(t7('Occupied'))) { lowFilm = Math.max(lowFilm, v.get(t7('FilmBuild'))); } }
  assert.ok(lowFilm < 17.5, 'low-film asymptote ~17.4 um: ' + lowFilm);
});

test('runtime: process tags follow the line clock, SimClock advances, values freeze on stop', async () => {
  const { sim, rt, v, run } = make(60);
  assert.equal(v('SimClock'), '2026-11-11T11:00:00.000Z');
  await run(10000);                               /* 10 s real at x60 = 10 simulated minutes */
  assert.ok(Math.abs(rt.processMs - 10 * MIN) < 1000, 'process time ' + rt.processMs);
  assert.equal(v('SimClock').slice(0, 16), '2026-11-11T11:10');
  assert.equal(v('DIP_CycleMinutes'), 280);
  const before = { clock: v('SimClock'), pos: v('HOIST1_Position'), t: v('T1_Temperature') };
  sim.setDevice({ run: 'stop' });
  await run(5000);
  assert.equal(v('SimClock'), before.clock, 'line frozen while stopped');
  assert.equal(v('T1_Temperature'), before.t);
  sim.setDevice({ run: 'run' });
  await run(2000);
  assert.notEqual(v('SimClock'), before.clock, 'runs again');
  assert.ok(Math.abs(rt.processMs - 12 * MIN) < 1000, 'no jump over the stopped time: ' + rt.processMs);
  rt.stop();
});

test('runtime: SimSpeed is the device time factor, both ways, clamped like the original', async () => {
  const { sim, rt, v, run } = make(1);
  assert.equal(v('SimSpeed'), 1);
  sim.write('SimSpeed', 120, 'client');
  await flush();
  assert.equal(sim.cfg.device.timeFactor, 120);
  assert.equal(v('SimSpeed'), 120);
  const p0 = rt.processMs;
  await run(1000);
  assert.ok(Math.abs(rt.processMs - p0 - 120000) < 1000, 'x120: one real second = two simulated minutes');
  sim.write('SimSpeed', 5000, 'ui');
  await flush();
  assert.equal(sim.cfg.device.timeFactor, 600, 'clamped to 600');
  assert.equal(v('SimSpeed'), 600);
  sim.write('SimSpeed', 0, 'client');
  await flush();
  assert.equal(sim.cfg.device.timeFactor, 0.1, 'clamped to 0.1');
  sim.setDevice({ timeFactor: 30 });
  assert.equal(v('SimSpeed'), 30, 'Device page time factor mirrored into SimSpeed');
  rt.stop();
});

test('runtime: ScenarioFilmLow from a client or a scenario reaches the world', async () => {
  const { sim, rt, v, run } = make(60);
  sim.write('ScenarioFilmLow', true, 'client');
  assert.equal(rt.line.filmLow, true);
  await run(2000);
  assert.ok(v('T7_SolidsPct') < 18.3, 'solids fall: ' + v('T7_SolidsPct'));
  sim.write('ScenarioFilmLow', false, 'client');
  assert.equal(rt.line.filmLow, false);
  sim.runScenario('paint-drum-b');
  assert.equal(rt.line.filmLow, true, 'scenario step write');
  assert.equal(v('ScenarioFilmLow'), true);
  rt.stop();
});

test('runtime: a tag fault holds against the model (stuck), and clears back to the process', async () => {
  const { sim, rt, v, run } = make(60);
  await run(2000);
  sim.injectFault({ target: 'OVEN_BAKE1_Temperature', type: 'stuck' });
  await run(500);
  const held = v('OVEN_BAKE1_Temperature');
  const seen = new Set();
  for (let i = 0; i < 20; i++) { await run(250); seen.add(v('OVEN_BAKE1_Temperature')); }
  assert.deepEqual([...seen], [held], 'stuck value never flickers back to the truth');
  assert.ok(rt.line.values(rt.processMs).get(BASE + '/MOCK-ECOAT-OVEN/MOCK-ECOAT-OVEN-BAKE-1/Temperature') !== held, 'the process moved on');
  sim.injectFault({ target: 'T7_pH', type: 'quality', params: { quality: 'bad' } });
  await run(1000);
  assert.equal(sim.get('T7_pH').quality, 'bad');
  sim.clearFaults();
  await run(1000);
  assert.notEqual(v('OVEN_BAKE1_Temperature'), held, 'moves again after the fault clears');
  assert.equal(sim.get('T7_pH').quality, 'good');
  rt.stop();
});

test('runtime: a config reset restarts the line; a cloned tag on the same path is driven too', async () => {
  const { sim, rt, v, run } = make(60);
  await run(4000);
  assert.ok(rt.processMs > 3 * MIN);
  const t = sim.tag('T7_RectifierCurrent');
  sim.addTag({ ...structuredClone(t), id: 'Rectifier_Copy', address: { ...t.address } });
  await run(1000);
  assert.equal(v('Rectifier_Copy'), v('T7_RectifierCurrent'));
  sim.importConfig(structuredClone(PRESET));
  assert.ok(rt.processMs < 1000, 'line back at time zero');
  assert.equal(sim.tag('Rectifier_Copy'), null);
  rt.stop();
});

test('hoist move counts carry on from one cycle to the next', () => {
  const { world } = createLine();
  const at = min => world.snapshot(min, min * 60, Math.floor(min / world.cycle.period)).cranes.map(x => x.moves);
  const end = at(world.cycle.period - 0.01), next = at(world.cycle.period + 0.01);
  assert.ok(end.every(n => n > 0));
  next.forEach((n, i) => assert.ok(n >= end[i], `hoist ${i + 1}: ${end[i]} then ${n}`));
});
