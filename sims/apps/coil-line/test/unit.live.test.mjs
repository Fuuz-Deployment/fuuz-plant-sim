/* LiveSim: selection persisted to the plant state file, a restart with the same selection resumes it
   (seqs continue, never reused), another selection starts fresh, tunables clamped, apply errors,
   no plant → still healthy. Ported from plant-sim; the selection now comes from the core config
   (startup(desired)), the time factor from the core's device (here a stand-alone clock). */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LiveSim } from '../src/engine/live.ts';
import { readState } from '../src/engine/plant.ts';
import { FIXTURES } from './lib/mini.mjs';

const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coil-live-')), 'plant.json');
after(() => fs.rmSync(path.dirname(stateFile), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));   /* only the folder made above */
const mk = (defaults = {}) => new LiveSim({ plantRoot: FIXTURES, stateFile, qdbHttp: null, defaults, log: () => {} });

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
  assert.deepEqual(a.setParams({ timeFactor: 9999, faultRate: -1, noise: 7, paused: false }), { timeFactor: 600, paused: false, faultRate: 0, noise: 5 });
  assert.throws(() => a.setParams({ timeFactor: 10, noise: 'loud' }), e => e.status === 400 && /noise must be a number/.test(e.message));
  await assert.rejects(a.apply({ type: 'example', faultRate: 'x' }), e => e.status === 400);
  assert.deepEqual(a.params(), { timeFactor: 600, paused: false, faultRate: 0, noise: 5 }, 'nothing changed');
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

  const b = mk({ type: 'example', size: 'M', seed: 3 });
  await b.startup();
  assert.equal(b.sel.seed, 3, 'resumed from the state file');
  const mb = b.engine.machines[0];
  assert.equal(mb.mode, 'autonomous');
  assert.equal(mb.cmdLastSeq, 41, 'command mailbox seq survives (a replayed old command is still ignored)');
  assert.ok(b.engine.startMs > st.simTime - 1, 'sim time never goes backwards');
  const firstFact = mb.factHist[0];
  assert.ok(firstFact.seq > seq.facts, 'fact ids continue past the persisted seq (no reuse)');
  b.persist(false);   /* simulate a crash: last persist was not clean */
  const st2 = readState(stateFile);
  const c = mk({ type: 'example', size: 'M', seed: 3 });
  await c.startup();
  assert.ok(c.engine.machines[0].factsSeq >= st2.seqs.RF01.facts + 100, 'unclean restart skips a margin: a visible gap, never a reused id');
  st2.seqs.RF01.cmdLastSeq = 1e300;   /* written by a version that took any number */
  fs.writeFileSync(stateFile, JSON.stringify(st2));
  const locked = mk({ type: 'example', size: 'M', seed: 3 });
  await locked.startup();
  assert.equal(locked.engine.machines[0].cmdLastSeq, 0, 'the mailbox takes commands again');
  /* another selection (a preset reset, a seed change): a fresh plant, not the resumed one */
  const d = mk({ type: 'example', size: 'M', seed: 4 });
  await d.startup();
  assert.equal(d.sel.seed, 4);
  assert.equal(d.engine.machines[0].cmdLastSeq, 0, 'fresh mailbox');
});

test('health says so when the engine no longer steps, with the real lag', async () => {
  fs.rmSync(stateFile, { force: true });
  const s = mk({ type: 'example', size: 'S', seed: 3 });
  await s.startup();
  assert.equal(s.health().ok, true);
  const step = s.engine.step;
  s.engine.step = () => { throw new Error('step'); };
  assert.throws(() => s.advance(120000), /step/);
  assert.equal(s.health().ok, false);
  assert.ok(s.health().lagMs >= 119000);
  s.engine.step = step;
  s.advance(0);
  assert.equal(s.health().ok, true);
  await s.shutdown();
});
