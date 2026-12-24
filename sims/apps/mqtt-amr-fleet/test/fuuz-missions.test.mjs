/* Robots that ask Fuuz for a mission (src/server/fuuz-missions.ts), against the real fleet and a Fuuz that this test plays. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FuuzMissions, ANSWER_MS } from '../src/server/fuuz-missions.ts';
import { FleetRuntime } from '../src/fleet.ts';
import { missionOffer } from '../src/server/schemas.ts';
import { Simulator } from '@fuuz-sims/sdk';
import { validateAddress, validateSettings } from '../src/server/index.ts';

const PRESET = JSON.parse(fs.readFileSync(new URL('../presets/acme-columbus-dc.json', import.meta.url), 'utf8'));

function make(source, { connected = true } = {}) {
  const cfg = structuredClone(PRESET);
  cfg.settings.fleet = { startTime: '2026-11-30T14:00:00Z', demandPct: 0, batteryStart: { min: 80, max: 80 }, estopMtbfS: 1e9, obstacleMtbfS: 1e9, locLossMtbfS: 1e9, driveFaultMtbfS: 1e9, aisleBlockMtbfS: 1e9, chargerFaultMtbfS: 1e9 };
  cfg.randomFaults = [];
  const sim = new Simulator(cfg, { validateAddress, validateSettings });
  const fleet = new FleetRuntime(sim), t = { now: 0, source, connected, sent: [] };
  fleet.queue = [];
  const f = new FuuzMissions(fleet, { source: () => t.source, connected: () => t.connected, now: () => t.now, publish: async n => { t.sent.push(n); return t.connected; } });
  fleet.on((kind, p) => { if (kind === 'mission') { f.phase(p); } });
  const run = s => { for (let i = 0; i < s * 4; i++) { t.now += 250; fleet.step(0.25); f.tick(); } };
  const offer = (mission, more = {}) => { const o = missionOffer({ needId: t.sent.at(-1).needId, startedAt: new Date().toISOString(), answeredAt: new Date().toISOString(), mission, ...more }); assert.ok(o.ok, o.error); return f.offer(o.value); };
  return { fleet, f, t, run, offer };
}
const PARK = { id: 'F-1', fuuzId: 'c1', type: 'park', priority: '2' };
const MOVE = { id: 'F-2', fuuzId: 'c2', type: 'transport', from: 'RCV-1', to: 'RK-01', load: 'Seat frame' };

test('source Fuuz: free robots ask one at a time; the mission runs on the robot that asked', () => {
  const { fleet, f, t, run, offer } = make('fuuz');
  f.tick(); f.tick();
  assert.equal(t.sent.length, 1, 'one request until it is answered');
  const robot = t.sent[0].robot;
  assert.equal(t.sent[0].runId, f.runId);
  t.now += 300;
  assert.deepEqual(offer(MOVE), { accepted: true, missionId: 'F-2' });
  f.tick();
  assert.notEqual(t.sent[1].robot, robot, 'the next one asks');
  offer(null);
  run(1);
  const m = fleet.active.get('F-2');
  assert.deepEqual([m.robot, m.fuuzId, m.source, m.load], [robot, 'c2', 'Fuuz', 'Seat frame']);
  const a = f.asks.find(x => x.missionId === 'F-2');
  assert.equal(a.result, 'mission');
  assert.equal(a.roundTripMs, 300);
  assert.ok(a.startMs >= 300, 'asked to driving');
});

test('nothing waiting: each robot asks less and less often, and at once when Fuuz has news', () => {
  const { f, t, offer } = make('fuuz');
  const pass = ms => { for (const end = t.now + ms; t.now < end;) { const n = t.sent.length; f.tick(); if (t.sent.length > n) { offer(null); } t.now += 100; } };
  pass(2000);
  assert.equal(t.sent.length, 10, 'each robot once');
  pass(35000);
  assert.equal(t.sent.length, 20, 'again after 30 s');
  pass(35000);
  assert.equal(t.sent.length, 20, 'then a minute');
  f.news({ robot: 'PM-02', type: 'park' });
  f.tick();
  assert.equal(t.sent.at(-1).robot, 'PM-02');
});

test('source simulator: robots ask only while Fuuz has missions, and the fleet does not take a robot that asks', () => {
  const { fleet, f, t, run, offer } = make('simulator');
  run(2);
  assert.equal(t.sent.length, 0);
  f.news({ type: 'milkrun' });
  fleet.newMission('milkrun');
  f.tick();
  assert.match(t.sent[0].robot, /^TUG/);
  fleet.step(0.25);
  assert.equal(fleet.active.size, 0, 'the tuggers are kept for Fuuz');
  offer({ id: 'F-3', fuuzId: 'c3', type: 'milkrun' });
  run(1);
  assert.match(t.sent[1].robot, /^TUG/, 'there may be more');
  while (f.asks[0].result === 'asking') { offer(null); f.tick(); }
  const asked = t.sent.length;
  run(120);
  assert.equal(t.sent.length, asked, 'nothing for them: no more requests until there is news');
  assert.ok([...fleet.active.values()].some(m => !m.fuuzId), 'the fleet goes on with its own');
});

test('source manual: only a user asks; a robot that cannot is refused with the reason', () => {
  const { fleet, f, t, run, offer } = make('manual');
  f.news({});
  run(2);
  assert.equal(t.sent.length, 0);
  assert.deepEqual(f.ask('tug-01'), { ok: true, robot: 'TUG-01' });
  assert.equal(t.sent[0].by, 'user');
  assert.match(f.ask('TUG-01').reason, /already asking/);
  assert.equal(offer({ ...MOVE, id: 'F-1' }).accepted, true);
  assert.match(f.ask('TUG-01').reason, /on mission F-1/, 'its mission is about to start');
  run(1);
  assert.match(f.ask('TUG-01').reason, /on mission F-1/);
  assert.match(f.ask('X-9').reason, /Unknown robot X-9/);
  fleet.robots[0].estop = { until: 1e12, by: 'test' };
  assert.match(f.ask('PM-01').reason, /emergency stop/);
  assert.equal(f.ask('any').ok, true);
  t.connected = false;
  assert.match(f.ask('any').reason, /broker/);
});

test('no answer: the request ends, a late one is refused, and a mission is never run twice', () => {
  const { fleet, f, t, run, offer } = make('manual');
  f.ask('PM-01');
  t.now += ANSWER_MS + 1; f.tick();
  assert.equal(f.asks[0].result, 'no answer');
  assert.deepEqual(offer(MOVE), { accepted: false, retry: true, reason: 'This request is no longer open' });
  f.ask('PM-01');
  assert.equal(offer(MOVE).accepted, true);
  assert.deepEqual(offer(MOVE), { accepted: true, missionId: 'F-2', had: true }, 'the same message twice');
  while (!fleet.done.length) { run(5); }
  fleet.done.length = 0;                      /* long ago */
  const before = fleet.queue.length + fleet.active.size;
  assert.equal(f.ask('PM-01').ok, true);
  assert.equal(offer(MOVE).had, true, 'Fuuz sends it again');
  assert.equal(fleet.queue.length + fleet.active.size, before);
  assert.match(f.asks[0].reason, /F-2 was sent before/);
});

test('a mission that can never run is refused for good, one that cannot run now for a while', () => {
  const { fleet, f, offer } = make('manual');
  f.ask('PM-01');
  const bad = offer({ ...MOVE, to: 'CHG-1' });
  assert.deepEqual([bad.accepted, bad.retry], [false, false]);
  f.ask('PM-01');
  assert.equal(offer({ id: 'F-5', fuuzId: 'c5', type: 'milkrun' }).retry, true, 'the wrong robot');
  assert.equal(fleet.queue.length, 0);
});

test('an answer is checked: ids and text', () => {
  for (const bad of [{}, { needId: 'x', mission: { id: 'F-1' } }, { needId: 'x', mission: { ...PARK, id: 'a b' } }, []]) { assert.equal(missionOffer(bad).ok, false, JSON.stringify(bad)); }
});
