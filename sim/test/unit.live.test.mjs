/* LiveSim: selection persisted to STATE_FILE, restart resumes it (seqs continue, never reused),
   tunables clamped, apply errors, no plant → still healthy. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LiveSim } from '../src/live.mjs';
import { readState } from '../src/plant.mjs';
import { FIXTURES, HERE } from './lib/mini.mjs';

const stateFile = path.join(HERE, '..', '.tmp', 'live-test-state.json');
const mk = (defaults = {}) => new LiveSim({ plantRoot: FIXTURES, stateFile, opcua: null, qdbHttp: null, defaults, log: () => {} });

test('no plant: healthy, /state has plant null; unknown type 404, bad size 400', async () => {
  fs.rmSync(stateFile, { force: true });
  const s = mk();
  await s.startup();
  assert.equal(s.health().ok, true);
  assert.equal(s.health().plant, null);
  assert.deepEqual(s.state().plant, null);
  assert.deepEqual(s.state().machines, []);
  await assert.rejects(s.apply({ type: 'nope' }), e => e.status === 404);
  await assert.rejects(s.apply({ type: 'example', size: 'XL' }), e => e.status === 400);
  await assert.rejects(s.apply({ type: 'example', modes: { RF99: 'autonomous' } }), e => e.status === 400);
});

test('selection, tunables and modes persist; a clean restart continues the seqs, a crash skips a margin', async () => {
  fs.rmSync(stateFile, { force: true });
  const a = mk({ type: 'example', size: 'M', seed: 3, timeFactor: 600 });
  await a.startup();
  assert.equal(a.sel.type, 'example');
  assert.deepEqual(a.setParams({ timeFactor: 9999, faultRate: -1, noise: 7, paused: false }), { timeFactor: 600, paused: false, faultRate: 0, noise: 5, irregularity: 1 });
  a.engine.setMode('RF01', 'autonomous');
  a.engine.advanceTo(a.engine.now + 6 * 3600000);
  const m = a.engine.machines[0];
  const seq = { facts: m.factsSeq, events: m.eventsSeq };
  m.cmdLastSeq = 41;
  await a.shutdown();
  const st = readState(stateFile);
  assert.equal(st.type, 'example');
  assert.equal(st.modes.RF01, 'autonomous');
  assert.equal(st.seqs.RF01.clean, true);
  assert.ok(st.simTime > Date.now(), 'sim time ran ahead at 600×');

  const b = mk({ type: 'other' });
  await b.startup();
  assert.equal(b.sel.seed, 3, 'resumed from the state file, not the defaults');
  assert.equal(b.tun.timeFactor, 600);
  const mb = b.engine.machines[0];
  assert.equal(mb.mode, 'autonomous');
  assert.equal(mb.cmdLastSeq, 41, 'command mailbox seq survives (a replayed old command is still ignored)');
  assert.ok(b.engine.startMs > st.simTime - 1, 'sim time never goes backwards');
  const firstFact = mb.factHist[0];
  assert.ok(firstFact.seq > seq.facts, 'fact ids continue past the persisted seq (no reuse)');
  b.persist(false);   /* simulate a crash: last persist was not clean */
  const st2 = readState(stateFile);
  const c = mk();
  await c.startup();
  assert.ok(c.engine.machines[0].factsSeq >= st2.seqs.RF01.facts + 100, 'unclean restart skips a margin: a visible gap, never a reused id');
});

test('apply: a value that is not a number is refused before anything changes', async () => {
  fs.rmSync(stateFile, { force: true });
  const s = mk();
  await s.startup();
  await s.apply({ type: 'example', size: 'S', faultRate: 2 });
  for (const bad of [{ faultRate: 'x' }, { noise: 'NaN' }, { timeFactor: 'fast' }, { timeFactor: 5, noise: '' }, { timeFactor: 5, modes: { NOPE: 'autonomous' } }]) {
    await assert.rejects(s.apply({ type: 'example', size: 'S', ...bad }), e => e.status === 400, JSON.stringify(bad));
  }
  assert.deepEqual([s.tun.faultRate, s.tun.noise, s.tun.timeFactor], [2, 1, 1]);
  await s.apply({ type: 'example', size: 'S', timeFactor: '5', faultRate: null });
  assert.deepEqual([s.tun.faultRate, s.tun.timeFactor], [2, 5]);
  await s.shutdown();
});

test('tunables that are not numbers are a 400 and change nothing', async () => {
  fs.rmSync(stateFile, { force: true });
  const s = mk({ type: 'example', size: 'M', seed: 3, timeFactor: 5 });
  await s.startup();
  assert.throws(() => s.setParams({ noise: 2, timeFactor: 'fast' }), e => e.status === 400 && /timeFactor/.test(e.message));
  assert.deepEqual([s.tun.timeFactor, s.tun.noise], [5, 1]);
  await s.shutdown();
});

test('after the computer slept, sim time jumps to the wall clock; sim time that ran ahead never goes back', async () => {
  fs.rmSync(stateFile, { force: true });
  const s = mk({ type: 'example', size: 'M', seed: 3, timeFactor: 1 });
  await s.startup();
  const e = s.engine;
  const gap = 30 * 86400000;   /* 30 days asleep: more than any computer simulates in the time a tick may take */
  e.now -= gap; s.anchorSim = e.now; s.anchorWall = Date.now() - gap;
  let steps = 0; const step = e.step.bind(e); e.step = () => { steps++; step(); };
  s.tick();
  assert.ok(Math.abs(e.now - Date.now()) < 5000, 'at the wall clock, ' + (e.now - Date.now()) + ' ms off');
  assert.ok(steps * e.stepMs < gap / 2, 'the gap is not simulated');
  const at = e.now;
  e.skipTo(at - 3600000);
  assert.equal(e.now, at, 'never back');
  await s.shutdown();
});

test('health says so when the engine no longer steps (its tick fails), with the real lag', async () => {
  fs.rmSync(stateFile, { force: true });
  const s = mk({ type: 'example', size: 'S', seed: 3 });
  await s.startup();
  assert.equal(s.health().ok, true);
  s.anchorWall -= 120000;                       /* two minutes without a step */
  assert.equal(s.health().ok, false);
  assert.ok(s.health().lagMs >= 120000);
  s.tick();
  assert.equal(s.health().ok, true);
  await s.shutdown();
});

test('a plant that breaks the engine while it runs is stopped and said so; the process goes on and another plant starts', async () => {
  fs.rmSync(stateFile, { force: true });
  const s = mk({ type: 'example', size: 'S', seed: 3, timeFactor: 600 });
  await s.startup();
  assert.equal(s.health().plantError, undefined);
  s.engine.step = () => { throw new TypeError('x is not a function'); };
  s.anchorWall -= 60000;
  s.tick();
  assert.equal(s.engine, null);
  assert.match(s.health().plantError, /Plant example \(size S\) was stopped: .*x is not a function/);
  assert.equal(s.health().plant, null);
  assert.deepEqual(s.state().machines, []);
  s.tick();
  assert.equal(readState(stateFile).type, undefined, 'a restart does not start it again');
  await s.apply({ type: 'example', size: 'S' });
  assert.equal(s.health().plantError, undefined);
  await s.shutdown();
});

test('a plant the engine cannot build is a 400; the running one keeps its clock and its tunables', async () => {
  fs.rmSync(stateFile, { force: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-bad-'));
  const doc = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'profiles', 'example', 'profile.json'), 'utf8'));
  const machines = nodes => nodes.flatMap(n => [...(n.machine ? [n.machine] : []), ...machines(n.children || [])]);
  machines(doc.tree).forEach(m => { m.process = { type: 'batch' }; });
  fs.mkdirSync(path.join(root, 'profiles', 'bad'), { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles', 'bad', 'profile.json'), JSON.stringify({ ...doc, id: 'bad' }));
  const s = new LiveSim({ plantRoot: [FIXTURES, root], stateFile, opcua: null, qdbHttp: null, defaults: { type: 'example', size: 'S', seed: 3 }, log: () => {} });
  await s.startup();
  await assert.rejects(s.apply({ type: 'bad', size: 'S', timeFactor: 600 }), e => e.status === 400 && /cannot be used: the engine failed on it/.test(e.message));
  assert.deepEqual([s.sel.type, s.tun.timeFactor], ['example', 1]);
  assert.ok(Math.abs(s.simNow() - s.engine.now) < 5000);
  await s.shutdown();
  fs.rmSync(root, { recursive: true });
});

test('a plant that cannot be resumed says why, and runs again once its file is corrected', async () => {
  fs.rmSync(stateFile, { force: true });
  const a = mk({ type: 'example', size: 'S', seed: 3 });
  await a.startup();
  await a.shutdown();
  const without = new LiveSim({ plantRoot: path.join(FIXTURES, 'none'), stateFile, opcua: null, qdbHttp: null, defaults: {}, log: () => {} });
  await without.startup();
  assert.match(without.health().plantError, /^Not resumed: unknown plant type example/);
  await without.shutdown();
  const b = mk();
  await b.startup();
  assert.deepEqual([b.sel.type, b.sel.seed, b.health().plantError], ['example', 3, undefined]);
  await b.shutdown();
});
