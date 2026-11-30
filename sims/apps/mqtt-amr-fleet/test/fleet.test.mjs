/*
 * Fleet behaviour on the shipped preset, on a fake clock with time acceleration (no broker): the site graph, mission
 * flow and KPIs, motion limits, traffic (no gridlock over a shift, even at peak demand), battery and charging, faults
 * and their recovery, aisle closures, the VDA 5050 state body. Everything is driven by simulated time, so nothing here
 * depends on how fast the machine running the tests is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Simulator } from '@plant-sim/sim-core';
import { FleetRuntime } from '../src/fleet.mjs';
import { SITE, ROBOTS, TYPES, MISSIONS, nodeById, stationById as ST } from '../src/site.mjs';
const stationById = id => ST[id]?.kind;
import { stateBody, factsheetBody } from '../src/vda.mjs';
import { validateAddress, validateSettings } from '../src/server/index.mjs';
import { buildPreset } from '../scripts/make-preset.mjs';

const PRESET = JSON.parse(fs.readFileSync(new URL('../presets/acme-columbus-dc.json', import.meta.url), 'utf8'));
const START = '2026-11-30T14:00:00Z';   /* 09:00 plant time, shift A */
const QUIET = { estopMtbfS: 1e9, obstacleMtbfS: 1e9, locLossMtbfS: 1e9, driveFaultMtbfS: 1e9, aisleBlockMtbfS: 1e9, chargerFaultMtbfS: 1e9 };

function make(fleet = {}, { tf = 50, seed } = {}) {
  const cfg = structuredClone(PRESET);
  cfg.device.timeFactor = tf;
  if (seed) { cfg.device.seed = seed; }
  cfg.settings.fleet = { startTime: START, ...fleet };
  let t = 1_800_000_000_000;
  const clock = Object.assign(() => t, { advance: ms => { t += ms; } });
  const sim = new Simulator(cfg, { app: { id: 'mqtt-amr-fleet', title: 't', protocol: 'MQTT', version: '0' }, clock, validateAddress, validateSettings });
  const f = new FleetRuntime(sim);
  const events = [];
  f.on((k, p) => { if (k === 'event') { events.push(p); } });
  /* run `simS` simulated seconds (core ticks every 250 ms of fake wall time); `each` sees every tick; stop early on until() */
  const run = async (simS, { until, each } = {}) => {
    const steps = Math.ceil((simS / tf) * 4);
    for (let i = 0; i < steps; i++) {
      sim.advance(250);
      f.tick();
      each?.();
      if (i % 40 === 0) { await new Promise(r => setImmediate(r)); }
      if (until && until()) { return true; }
    }
    return false;
  };
  const robot = s => f.robots.find(r => r.serial === s);
  const write = (id, v) => sim.write(id, v, 'ui');
  const alarm = id => sim.alarms.list().find(a => a.active && a.id === id);
  return { sim, f, run, robot, write, alarm, events };
}

test('the preset is up to date with its generator and valid: 10 robots of 3 types, 104 tags', () => {
  assert.deepEqual(PRESET, JSON.parse(JSON.stringify(buildPreset())), 'run npm run make-preset');
  const s = make();
  assert.equal(s.sim.tags().length, 104);
  assert.deepEqual(Object.fromEntries(Object.keys(TYPES).map(t => [t, ROBOTS.filter(r => r.type === t).length])), { pallet: 4, cart: 3, tugger: 3 });
  assert.equal(new Set(ROBOTS.map(r => r.serial)).size, 10);
  assert.ok(ROBOTS.every(r => nodeById[r.home]?.station), 'every robot starts on a station');
});

test('site graph: every station reachable from every other, stations are dead-end spurs, ids unique', () => {
  const s = make(QUIET);
  const r = s.f.robots[0];
  assert.equal(new Set(SITE.nodes.map(n => n.id)).size, SITE.nodes.length);
  assert.equal(new Set(SITE.edges.map(e => e.id)).size, SITE.edges.length);
  for (const a of SITE.stations) {
    assert.equal(SITE.edges.filter(e => e.a === a.id || e.b === a.id).length, 1, a.id + ' has one access edge');
    for (const b of SITE.stations) { if (a !== b) { assert.ok(s.f.plan(r, a.id, b.id), `${a.id} → ${b.id}`); } }
  }
  for (const m of Object.values(MISSIONS)) { for (const [opts] of m.stops) { assert.ok(opts.every(o => SITE.stations.some(x => x.id === o)), m.name); } }
});

test('missions flow: generated, dispatched to compatible types, completed; KPIs in range', async () => {
  const s = make(QUIET);
  const c0 = s.f.stats.completed;
  const seen = new Map();
  await s.run(3600, { each: () => { for (const r of s.f.robots) { if (r.mission) { seen.set(r.mission.id, [r.type, r.mission.type]); } } } });
  const k = s.f.kpi();
  assert.ok(s.f.stats.completed - c0 > 60, `completed ${s.f.stats.completed - c0} in an hour`);
  for (const [, [type, mt]] of seen) { assert.ok(MISSIONS[mt].types.includes(type), `${type} ran ${mt}`); }
  assert.ok(new Set([...seen.values()].map(x => x[1])).size === Object.keys(MISSIONS).length, 'every mission type ran');
  assert.ok(k.utilizationPct > 15 && k.utilizationPct < 100, 'utilization ' + k.utilizationPct);
  assert.ok(k.missionsPerHour > 60 && k.missionsPerHour < 250, 'missions/h ' + k.missionsPerHour);
  assert.ok(k.onTimePct > 70 && k.onTimePct <= 100, 'on time ' + k.onTimePct);
  assert.ok(k.avgMissionTimeS > 60 && k.avgMissionTimeS < 900, 'avg mission ' + k.avgMissionTimeS);
  assert.ok(k.distanceKmShift > 0 && k.energyKwhShift > 0);
  assert.equal(k.robots.length, 10);
  assert.equal(s.sim.get('Fleet_missionsCompletedShift').value, k.missionsCompletedShift);
  assert.equal(s.sim.get('PM_01_State').value, s.robot('PM-01').state);
});

test('motion: speed within the type limits, acceleration bounded, one robot per intersection', async () => {
  const s = make(QUIET);
  let prev = new Map(), maxAcc = 0;
  await s.run(1200, {
    each: () => {
      const holders = new Map();
      for (const r of s.f.robots) {
        assert.ok(r.v <= r.T.speedMax + 1e-9, `${r.serial} ${r.v} > ${r.T.speedMax}`);
        if (r.loads.length) { assert.ok(r.v <= r.T.speedLoaded + 1e-9, `${r.serial} loaded ${r.v}`); }
        const p = prev.get(r.serial);
        if (p !== undefined) { maxAcc = Math.max(maxAcc, (r.v - p) / (250 * 50 / 1000)); }
        prev.set(r.serial, r.v);
      }
      for (const [n, sr] of s.f.locks) { assert.ok(!holders.has(n)); holders.set(n, sr); }
    }
  });
  assert.ok(maxAcc <= 0.81, 'accel ' + maxAcc);   /* the cart robot's 0.8 m/s² */
  assert.ok(s.f.robots.some(r => r.distance > 200), 'robots drove');
});

for (const [label, demand, seed] of [['normal demand', 100, 'soak-1'], ['peak demand (220 %)', 220, 'soak-2']]) {
  test(`traffic: no gridlock over 6 h at ${label} with random faults on`, async () => {
    const s = make({ estopMtbfS: 7200, obstacleMtbfS: 1200, locLossMtbfS: 14400, driveFaultMtbfS: 21600, aisleBlockMtbfS: 3600 }, { tf: 100, seed });
    s.write('Sim_DemandPct', demand);
    let worst = 0;
    const doneAt = [];
    await s.run(6 * 3600, {
      each: () => {
        doneAt.push(s.f.stats.completed);
        for (const r of s.f.robots) { if (r.wait?.for === 'traffic' && !s.f.halted(r)) { worst = Math.max(worst, s.f.now - r.wait.since); } }
      }
    });
    /* every hour the fleet completes missions */
    const perTick = 3600 / (250 * 100 / 1000);
    for (let h = 1; h * perTick < doneAt.length; h++) {
      const a = doneAt[(h - 1) * perTick], b = doneAt[h * perTick];
      assert.ok(b < a || b - a > 30, `hour ${h}: ${b - a} missions`);   /* b < a: the shift changed */
    }
    assert.ok(worst < 600, `longest traffic wait ${Math.round(worst)} s`);
  });
}

test('battery: low battery sends a robot to charge after its mission; it charges to the target and returns to work', async () => {
  const s = make({ ...QUIET, chargeTargetPct: 60 });
  const r = s.robot('CB-01');
  s.write('Sim_LowBattery', 'CB-01');
  assert.equal(s.sim.get('Sim_LowBattery').value, 'CB-01');
  await s.run(10);
  assert.ok(r.battery <= 14.1, 'battery ' + r.battery);
  assert.equal(s.sim.get('Sim_LowBattery').value, '', 'one-shot control resets');
  assert.ok(await s.run(1800, { until: () => r.state === 'CHARGING' }), 'goes to a charger, state ' + r.state);
  assert.equal(nodeById[r.node].kind, 'charger');
  assert.ok(s.events.some(e => e.type === 'battery' && e.robot === 'CB-01'));
  assert.ok(s.alarm('AMR_LOW_BATTERY'));
  assert.ok(stateBody(s.f, r).batteryState.charging);
  assert.ok(stateBody(s.f, r).errors.some(e => e.errorType === 'batteryLow' && e.errorLevel === 'WARNING'));
  const b0 = r.battery;
  assert.ok(await s.run(4 * 3600, { until: () => !r.charging && r.battery >= 59 }), 'charged, battery ' + r.battery);
  assert.ok(r.battery > b0 + 40);
  assert.ok(await s.run(3600, { until: () => !!r.mission }), 'back on missions');
});

test('e-stop: the robot stops at once with a FATAL emergencyStop, the alarm is raised, and it resumes after the reset', async () => {
  const s = make(QUIET);
  const r = s.robot('PM-02');
  assert.ok(await s.run(3600, { until: () => r.mission && r.seg && r.v > 0.3 }), 'PM-02 driving a mission');
  const m = r.mission.id;
  s.write('Sim_EStop', 'PM-02');
  await s.run(1);
  assert.equal(r.state, 'ESTOP');
  assert.equal(r.v, 0);
  const st = stateBody(s.f, r);
  assert.equal(st.safetyState.eStop, 'MANUAL');
  assert.equal(st.driving, false);
  assert.ok(st.errors.some(e => e.errorType === 'emergencyStop' && e.errorLevel === 'FATAL'));
  assert.match(s.alarm('AMR_ESTOP').text, /PM-02/);
  assert.ok(await s.run(400, { until: () => !r.estop }), 'reset');
  assert.ok(!s.alarm('AMR_ESTOP'), 'alarm cleared');
  assert.ok(await s.run(1800, { until: () => r.mission?.id !== m }), 'mission finished');
  assert.ok(s.f.done.some(d => d.id === m && d.result === 'COMPLETED'));
});

test('localization loss: positionInitialized false, MANUAL mode, FATAL error; initPosition relocalizes', async () => {
  const s = make(QUIET);
  const r = s.robot('TUG-02');
  s.write('Sim_LocalizationLoss', 'TUG-02');
  await s.run(2);
  let st = stateBody(s.f, r);
  assert.equal(r.state, 'LOST');
  assert.equal(st.agvPosition.positionInitialized, false);
  assert.ok(st.agvPosition.localizationScore < 0.5);
  assert.equal(st.operatingMode, 'MANUAL');
  assert.ok(st.errors.some(e => e.errorType === 'localizationError' && e.errorLevel === 'FATAL'));
  assert.ok(s.alarm('AMR_LOCALIZATION'));
  s.f.relocalize(r, 'test');
  await s.run(2);
  st = stateBody(s.f, r);
  assert.equal(st.agvPosition.positionInitialized, true);
  assert.equal(st.operatingMode, 'AUTOMATIC');
  assert.ok(!s.alarm('AMR_LOCALIZATION'));
});

test('drive fault: SERVICE mode; an unloaded mission is re-queued and done by another robot; repaired later', async () => {
  const s = make({ ...QUIET, repairS: { min: 600, max: 600 } });
  let r = null;
  assert.ok(await s.run(3600, { until: () => (r = s.f.robots.find(x => x.mission && !x.loads.length && x.seg)) }), 'a robot driving to its pick');
  const m = r.mission;
  s.write('Sim_DriveFault', r.serial);
  await s.run(2);
  assert.equal(r.state, 'FAULT');
  assert.equal(r.mode, 'SERVICE');
  assert.equal(r.mission, null);
  assert.ok(stateBody(s.f, r).errors.some(e => e.errorType === 'driveFault' && e.errorLevel === 'FATAL'));
  assert.ok(s.events.some(e => e.type === 'mission' && e.missionId === m.id && /re-queued/.test(e.text)));
  assert.ok(await s.run(1800, { until: () => s.f.done.some(d => d.id === m.id) }), 'mission done anyway');
  assert.notEqual(s.f.done.find(d => d.id === m.id).robot, r.serial);
  assert.ok(await s.run(900, { until: () => !r.fault }), 'repaired');
  assert.equal(r.mode, 'AUTOMATIC');
});

test('aisle closure: routes avoid the closed edge until it re-opens', async () => {
  const s = make({ ...QUIET, aisleBlockS: { min: 900, max: 900 } });
  s.write('Sim_BlockAisle', 'M050-M060');
  await s.run(1);
  assert.ok(s.f.blocked.has('E-M050-M060'));
  assert.ok(s.alarm('AISLE_BLOCKED'));
  const r = s.f.robots[0];
  const p = s.f.plan(r, 'M040', 'M070');
  assert.ok(p && p[p.indexOf('M050') + 1] !== 'M060', 'route ' + p);
  let used = false;
  await s.run(800, { each: () => { for (const x of s.f.robots) { if (x.seg && ((x.seg.from === 'M050' && x.seg.to === 'M060') || (x.seg.from === 'M060' && x.seg.to === 'M050'))) { used = true; } } } });
  assert.equal(used, false, 'nobody drove the closed aisle');
  assert.ok(await s.run(300, { until: () => !s.f.blocked.size }), 're-opened');
  assert.ok(!s.alarm('AISLE_BLOCKED'));
});

test('VDA 5050 state body: order nodes even / edges odd sequence ids, lastNode, released base, actions, loads', async () => {
  const s = make(QUIET);
  const r = s.robot('TUG-01');
  s.write('Sim_Mission', 'milkrun');
  assert.ok(await s.run(1800, { until: () => r.mission?.type === 'milkrun' && r.seg }), 'TUG-01 on a milk run');
  const st = stateBody(s.f, r);
  assert.match(st.orderId, /^M-\d+-\d$/);
  assert.ok(st.nodeStates.length >= 1 && st.nodeStates.every(n => n.sequenceId % 2 === 0 && n.sequenceId > st.lastNodeSequenceId));
  assert.ok(st.edgeStates.every(e => e.sequenceId % 2 === 1));
  assert.ok(st.nodeStates.some(n => n.released));
  assert.equal(st.lastNodeId, r.seg.from);
  assert.ok(st.driving || r.v === 0);
  assert.ok(st.actionStates.some(a => ['pick', 'drop'].includes(a.actionType) && ['WAITING', 'RUNNING', 'FINISHED'].includes(a.actionStatus)));
  assert.ok(await s.run(1800, { until: () => r.loads.length === 3 }), 'three carts hitched');
  assert.ok(await s.run(1800, { until: () => r.loads.length === 2 }), 'one cart dropped at LINE-1');
  const st2 = stateBody(s.f, r);
  assert.equal(st2.loads.length, 2);
  assert.ok(st2.loads.every(l => l.loadType === 'TRAIN' && l.weight > 0));
  assert.equal(st2.information[0].infoType, 'robotState');
  const fs_ = factsheetBody(r);
  assert.equal(fs_.typeSpecification.agvClass, 'TUGGER');
  assert.ok(fs_.protocolFeatures.agvActions.some(a => a.actionType === 'initPosition'));
});

test('controls validate: unknown fleet settings and addresses are refused', () => {
  assert.deepEqual(validateSettings({ fleet: { lowBatteryPct: 20 } }), []);
  assert.ok(validateSettings({ fleet: { nope: 1 } }).length);
  assert.ok(validateSettings({ stateIntervalMs: 60000 }).length, 'VDA 5050: state at least every 30 s');
  assert.ok(validateSettings({ majorVersion: '2' }).length);
  assert.deepEqual(validateAddress({ address: { robot: 'PM-01', field: 'Battery' } }), []);
  assert.ok(validateAddress({ address: { robot: 'XX-9', field: 'Battery' } }).length);
  assert.ok(validateAddress({ address: { fleetControl: 'Nope' } }).length);
});

test('mission request: a transport on a chosen robot runs queued → assigned → to source → loading → to destination → unloading → done', async () => {
  const s = make(QUIET);
  const r = s.robot('CB-02');
  /* the request must wait for CB-02 to finish whatever it is doing, then run on CB-02 only */
  const res = s.f.requestMission({ type: 'transport', from: 'RK-03', to: 'PACK-1', robot: 'CB-02', priority: 1, load: 'P-20817 Wiring harness kit', requestId: 'req-1' }, 'test');
  assert.equal(res.accepted, true, res.reason);
  assert.match(res.missionId, /^M-\d+$/);
  assert.equal(res.mission.phase, 'QUEUED');
  assert.equal(res.mission.requestId, 'req-1');
  assert.ok(s.f.missions().queued.some(m => m.id === res.missionId), 'in the queue at once');
  const phases = [];
  let sawLoad = false;
  const done = await s.run(3600, {
    each: () => {
      const m = s.f.queue.find(x => x.id === res.missionId) || s.f.active.get(res.missionId) || s.f.done.find(x => x.id === res.missionId);
      if (m && phases[phases.length - 1] !== m.phase) { phases.push(m.phase); }
      if (r.loads.some(l => l.loadId === 'P-20817 Wiring harness kit')) { sawLoad = true; }
    },
    until: () => s.f.done.some(x => x.id === res.missionId)
  });
  assert.ok(done, 'finished, phases ' + phases.join(' > '));
  const d = s.f.done.find(x => x.id === res.missionId);
  assert.equal(d.robot, 'CB-02');
  assert.equal(d.result, 'COMPLETED');
  assert.deepEqual(d.stops, ['RK-03', 'PACK-1']);
  /* a phase may be shorter than one fake tick, so check the order of what was seen and that every step has a time */
  const ORDER = ['QUEUED', 'ASSIGNED', 'TO_SOURCE', 'LOADING', 'TO_DESTINATION', 'UNLOADING', 'DONE'];
  assert.deepEqual(phases, [...phases].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)), 'phases in order: ' + phases.join(' > '));
  for (const p of ORDER) { assert.ok(d.times[p], 'time for ' + p); }
  assert.ok(sawLoad, 'the requested load rode on the robot');
  assert.ok(s.events.some(e => e.type === 'request' && e.missionId === res.missionId));
});

test('mission request: rejected with a reason for bad input or an unavailable robot', () => {
  const s = make(QUIET);
  const why = req => s.f.requestMission(req, 'test').reason || '';
  assert.match(why({ type: 'teleport' }), /unknown mission type/);
  assert.match(why({ type: 'transport', from: 'RK-03' }), /choose a destination/);
  assert.match(why({ type: 'transport', from: 'XX-1', to: 'PACK-1' }), /unknown station XX-1/);
  assert.match(why({ type: 'transport', from: 'RK-03', to: 'RK-03' }), /same station/);
  assert.match(why({ type: 'transport', from: 'CHG-1', to: 'PACK-1' }), /cannot be a source/);
  assert.match(why({ type: 'transport', from: 'RK-03', to: 'PACK-1', robot: 'ZZ-9' }), /unknown robot/);
  assert.match(why({ type: 'transport', from: 'RK-03', to: 'PACK-1', priority: 7 }), /priority/);
  assert.match(why({ type: 'transport', from: 'RK-03', to: 'PACK-1', load: '<script>' }), /load/);
  assert.match(why({ type: 'milkrun', robot: 'PM-01' }), /pallet robot/);
  assert.match(why({ type: 'charge' }), /choose a robot/);
  s.f.doFault(s.robot('PM-03'));
  assert.match(why({ type: 'transport', from: 'RCV-1', to: 'RK-01', robot: 'PM-03' }), /PM-03 is not available: faulted/);
  s.robot('CB-01').battery = 10;
  assert.match(why({ type: 'transport', from: 'RK-01', to: 'PACK-1', robot: 'CB-01' }), /battery is low/);
  for (const r of s.f.robots) { s.f.doFault(r); }
  assert.match(why({ type: 'transport', from: 'RK-01', to: 'PACK-1' }), /no .* robot is available/);
  assert.ok(s.events.filter(e => e.type === 'request' && e.level === 'WARNING').length >= 12);
});

test('mission request: send a robot to charge; the options list the site', async () => {
  const s = make(QUIET);
  const o = s.f.requestOptions();
  assert.ok(['transport', 'charge', 'park', 'putaway', 'milkrun'].every(t => o.types.some(x => x.id === t)));
  assert.equal(o.robots.length, 10);
  assert.ok(o.stations.filter(x => x.pickDrop).length >= 20);
  assert.ok(o.stations.some(x => x.kind === 'charger'));
  assert.ok(o.loads.length && o.priorities.length === 3);
  const r = s.robot('PM-04');
  const res = s.f.requestMission({ type: 'charge', robot: 'PM-04' }, 'test');
  assert.equal(res.accepted, true, res.reason);
  assert.ok(await s.run(3600, { until: () => s.f.done.some(x => x.id === res.missionId) }), 'done');
  assert.equal(s.f.done.find(x => x.id === res.missionId).phase, 'DONE');
  assert.equal(stationById(r.node), 'charger');
});
