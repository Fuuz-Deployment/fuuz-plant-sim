/*
 * Fleet behavior on the shipped preset, on a fake clock with time acceleration (no broker): the site graph, mission
 * flow and KPIs, motion limits, traffic (no gridlock over a shift, even at peak demand), battery and charging, faults
 * and their recovery, aisle closures, the VDA 5050 state body. Everything is driven by simulated time, so nothing here
 * depends on how fast the machine running the tests is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Simulator } from '@fuuz-sims/sdk';
import { FleetRuntime } from '../src/fleet.ts';
import { SITE, ROBOTS, TYPES, MISSIONS, nodeById, stationById as ST } from '../src/site.ts';
const stationById = id => ST[id]?.kind;
import { stateBody, factsheetBody } from '../src/vda.ts';
import { validateAddress, validateSettings } from '../src/server/index.ts';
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

/* ── orders, cancels and requests that end badly ── */

const order = (orderId, nodes, more = {}) => ({ orderId, orderUpdateId: 0, nodes: nodes.map((n, k) => ({ sequenceId: 2 * k, released: true, actions: [], ...(typeof n === 'string' ? { nodeId: n } : n) })), edges: [], ...more });
const act = (actionId, actionType) => ({ actionId, actionType, blockingType: 'HARD' });
/* a fleet without demand: every robot idle at its home */
const calm = (extra = {}) => { const s = make({ ...QUIET, demandPct: 0, batteryStart: { min: 80, max: 80 }, ...extra }, { tf: 4 }); s.f.queue = []; return s; };

test('demand: 0 % stops new missions, and they come back when it is raised', async () => {
  const s = make(QUIET);
  s.write('Sim_DemandPct', 0);
  await s.run(3600);
  const c0 = s.f.mSeq;
  await s.run(1800);
  assert.equal(s.f.mSeq, c0, 'none at 0 %');
  s.write('Sim_DemandPct', 100);
  await s.run(1800);
  assert.ok(s.f.mSeq - c0 > 25, `${s.f.mSeq - c0} missions in half an hour`);
});

test('drive fault while picking: no phantom load, the mission is done by another robot from its source', async () => {
  const s = calm();
  const res = s.f.requestMission({ type: 'transport', from: 'RK-03', to: 'PACK-1' }, 'test');
  let r;
  assert.ok(await s.run(900, { until: () => (r = s.f.robots.find(x => x.handling?.action === 'pick')) }), 'picking');
  s.f.doFault(r);
  assert.equal(r.handling, null);
  await s.run(120);
  assert.equal(r.loads.length, 0);
  const m = s.f.active.get(res.missionId);
  assert.notEqual(m.robot, r.serial);
  assert.deepEqual(Object.keys(m.times).slice(0, 3), ['QUEUED', 'ASSIGNED', 'TO_SOURCE'], 'its steps start over');
  assert.ok(await s.run(1500, { until: () => s.f.done.some(d => d.id === res.missionId) }), 'done');
  assert.equal(s.f.done.find(d => d.id === res.missionId).result, 'COMPLETED');
});

test('requested charge: its charger fails on the way: another one; none left: the mission is FAILED', async () => {
  const s = calm();
  const r = s.robot('PM-01');
  s.f.requestMission({ type: 'transport', from: 'RCV-1', to: 'RK-01', robot: 'PM-03' }, 'test');   /* leaves CHG-1 */
  assert.ok(await s.run(60, { until: () => !s.f.claims.get('CHG-1') }));
  const res = s.f.requestMission({ type: 'charge', robot: 'PM-01', to: 'CHG-4' }, 'test');
  await s.run(5);
  s.f.chargerFault('CHG-4');
  assert.equal(r.task?.dest, 'CHG-1');
  assert.equal(r.mission?.id, res.missionId);
  for (const c of ['CHG-1', 'CHG-2', 'CHG-3']) { s.f.chargerFault(c); }
  await s.run(5);
  const d = s.f.done.find(x => x.id === res.missionId);
  assert.equal(d?.phase, 'FAILED');
  assert.equal(r.mission, null);
  assert.ok(s.f.kpi().missionsFailedShift >= 1);
});

test('mission request: a type named like an Object method is refused; so are such station ids', () => {
  const s = calm();
  for (const type of ['constructor', 'toString', '__proto__']) { assert.match(s.f.requestMission({ type }, 'test').reason, /unknown mission type/); }
  assert.match(s.f.requestMission({ type: 'transport', from: 'constructor', to: 'PACK-1' }, 'test').reason, /unknown station/);
});

test('order: every node in its order, actions on the way, the master sequence ids in state', async () => {
  const s = calm();
  const r = s.robot('PM-01');   /* at PARK-1 */
  assert.equal(s.f.acceptOrder(r, order('O-1', ['PARK-1', 'N040', 'N050', 'M050', 'M060', { nodeId: 'RK-03', actions: [act('p1', 'pick')] }, 'M060', 'M080', { nodeId: 'RK-04', actions: [act('d1', 'drop')] }].map((n, k) => ({ ...(typeof n === 'string' ? { nodeId: n } : n), sequenceId: 100 + 2 * k })))), null);
  const seen = [], last = [];
  let loaded = false;
  assert.ok(await s.run(900, { each: () => { if (seen.at(-1) !== r.node) { seen.push(r.node); } const st = stateBody(s.f, r); if (last.at(-1) !== st.lastNodeSequenceId) { last.push(st.lastNodeSequenceId); } if (r.loads.length) { loaded = true; } }, until: () => r.order.done }), 'done, at ' + r.node);
  assert.deepEqual(seen, ['PARK-1', 'N040', 'N050', 'M050', 'M060', 'RK-03', 'M060', 'M070', 'M080', 'RK-04']);
  assert.deepEqual(last, [100, 102, 104, 106, 108, 110, 112, 114, 116]);
  assert.ok(loaded);
  assert.equal(r.loads.length, 0);
  const st = stateBody(s.f, r);
  assert.deepEqual(st.actionStates.map(a => a.actionStatus), ['FINISHED', 'FINISHED']);
  assert.deepEqual(st.nodeStates, []);
});

test('order: a station visited twice runs the action of the visit it belongs to', async () => {
  const s = calm();
  const r = s.robot('PM-01');
  assert.equal(s.f.acceptOrder(r, order('O-3', ['PARK-1', 'RK-01', 'RK-02', { nodeId: 'RK-01', actions: [act('p', 'pick')] }])), null);
  let early = false;
  assert.ok(await s.run(900, { until: () => r.order.done, each: () => { if (r.loads.length && r.order.master.pos < 3) { early = true; } } }));
  assert.equal(early, false);
  assert.equal(r.node, 'RK-01');
  assert.equal(r.loads.length, 1);
});

test('order base and horizon: it waits at the last released node; an update stitched there goes on; bad updates are refused', async () => {
  const s = calm();
  const r = s.robot('PM-01');
  s.f.acceptOrder(r, order('O-2', ['PARK-1', 'N040', 'N050', { nodeId: 'N060', released: false }, { nodeId: 'N070', released: false }]));
  await s.run(120);
  assert.equal(r.node, 'N050', 'did not drive into the horizon');
  let st = stateBody(s.f, r);
  assert.equal(st.newBaseRequest, true);
  assert.deepEqual(st.nodeStates.map(n => [n.nodeId, n.released]), [['N060', false], ['N070', false]]);
  assert.equal(r.state, 'WAITING');
  const upd = (u, nodes) => s.f.acceptOrder(r, order('O-2', nodes, { orderUpdateId: u }));
  assert.match(upd(1, [{ nodeId: 'N060', sequenceId: 6 }]), /must start at the last released node N050/);
  assert.equal(upd(1, [{ nodeId: 'N050', sequenceId: 4 }, { nodeId: 'M050', sequenceId: 6 }]), null);
  assert.ok(await s.run(120, { until: () => r.order.done }));
  assert.equal(r.node, 'M050');
  st = stateBody(s.f, r);
  assert.equal(st.orderUpdateId, 1);
  assert.match(upd(0, ['PARK-1']), /older/);
  assert.ok(stateBody(s.f, r).errors.some(e => e.errorType === 'orderUpdateError'));
  assert.equal(upd(1, ['PARK-1']), null, 'the same update again is ignored');
  assert.equal(r.order.done, true, 'and not driven again');
});

test('order refusals: another order while one is active, unsupported actions, startCharging off a charger, broken sequences', async () => {
  const s = calm();
  const r = s.robot('PM-01');
  const why = o => s.f.acceptOrder(r, o) || '';
  assert.match(why(order('A', ['PARK-1', { nodeId: 'N040', actions: [act('x', 'wave')] }])), /not supported/);
  assert.match(why(order('A', ['PARK-1', { nodeId: 'N040', actions: [act('x', 'startCharging')] }])), /not a charger/);
  assert.match(why(order('A', ['PARK-1', { nodeId: 'N040', sequenceId: 0 }])), /sequenceId/);
  assert.match(why(order('A', ['PARK-1', { nodeId: 'N040', released: false }, 'N050'])), /released after/);
  assert.match(why(order('A', ['PARK-1', 'constructor'])), /unknown nodeId/);
  assert.match(why(order('A', ['PARK-1', 'N040'], { edges: [{ edgeId: 'e', sequenceId: 1, startNodeId: 'N050', endNodeId: 'N040' }] })), /does not join/);
  assert.equal(r.task, null, 'none was started');
  assert.equal(why(order('A', ['PARK-1', 'N040', 'N050'])), '');
  assert.match(why(order('B', ['PARK-1', 'N040'])), /still active/);
  assert.equal(r.order.orderId, 'A');
});

test('order load: a robot a master control loaded gets no fleet missions until it is unloaded', async () => {
  const s = calm();
  const r = s.robot('PM-01');
  s.f.acceptOrder(r, order('L-1', ['PARK-1', { nodeId: 'RK-01', actions: [act('p', 'pick')] }]));
  assert.ok(await s.run(600, { until: () => r.order.done }));
  assert.equal(r.loads.length, 1);
  assert.equal(s.f.available(r), false);
  s.f.acceptOrder(r, order('L-2', [r.node, { nodeId: 'RK-02', actions: [act('d', 'drop')] }]));
  assert.ok(await s.run(600, { until: () => r.order.done }));
  assert.equal(s.f.available(r), true);
});

test('cancelOrder: a waiting action FAILED; an unloaded mission goes to another robot, a loaded one is CANCELLED; nothing to cancel is false', async () => {
  const s = calm();
  const r = s.robot('PM-01');
  assert.equal(s.f.cancelOrder(r), false);
  s.f.acceptOrder(r, order('C-1', ['PARK-1', 'N040', { nodeId: 'RK-01', actions: [act('p', 'pick')] }]));
  await s.run(4);
  const ia = { actionId: 'c', actionType: 'cancelOrder', actionStatus: 'WAITING' };
  assert.equal(s.f.cancelOrder(r, ia), true);
  assert.equal(r.order.actions[0].status, 'FAILED');
  assert.ok(await s.run(60, { until: () => ia.actionStatus === 'FINISHED' }), 'stopped');
  assert.equal(r.v, 0);
  /* unloaded */
  const a = s.f.newMission('replenish');
  await s.run(5);
  const first = a.robot;
  s.f.cancelOrder(s.robot(first));
  await s.run(5);
  assert.ok(a.robot && a.robot !== first, `${first} then ${a.robot}`);
  /* loaded */
  const by = s.robot(a.robot);
  assert.ok(await s.run(900, { until: () => by.loads.length }));
  s.f.cancelOrder(by);
  assert.equal(s.f.done[0].id, a.id);
  assert.equal(s.f.done[0].phase, 'CANCELLED');
  assert.equal(by.loads.length, 0);
});

test('fleet orders: a new orderUpdateId whenever the nodes change, never a lower one; order ids do not churn without a route', async () => {
  const s = make({ ...QUIET, aisleBlockMtbfS: 900, obstacleMtbfS: 600 }, { tf: 8, seed: 'orders' });
  const last = new Map();
  await s.run(3 * 3600, { each: () => {
    for (const r of s.f.robots) {
      const o = r.order; if (!o || o.done) { continue; }
      const st = stateBody(s.f, r), dest = JSON.stringify([o.actions.map(a => a.nodeId), o.nodes.at(-1).nodeId]), was = last.get(r.serial);
      if (was && was.id === o.orderId) {
        assert.ok(o.orderUpdateId >= was.upd, `${o.orderId}: update ${was.upd} then ${o.orderUpdateId}`);
        if (was.upd === o.orderUpdateId) { assert.equal(dest, was.dest, `${r.serial} ${o.orderId}#${o.orderUpdateId}`); }
      }
      last.set(r.serial, { id: o.orderId, upd: o.orderUpdateId, dest });
      if (r.seg) { assert.ok(st.nodeStates.length, `${r.serial} drives without nodeStates (${r.state})`); }
    }
  } });
  const t = calm(), r = t.robot('PM-01');
  for (const e of SITE.edges) { if (e.a === 'RK-01' || e.b === 'RK-01') { t.f.blocked.set(e.id, { reason: 't', until: 1e12, since: 0 }); } }
  t.f.requestMission({ type: 'transport', from: 'RK-01', to: 'RK-02', robot: 'PM-01' }, 'test');
  await t.run(3);
  const id = r.order.orderId, since = r.wait.since;
  await t.run(4);
  assert.equal(r.order.orderId, id);
  assert.equal(r.wait.since, since, 'the wait goes on');
  assert.ok(stateBody(t.f, r).errors.some(e => e.errorType === 'noRouteFound'));
});

test('no two robots in the same place: 6 busy hours, off-lane and spur waits left out', async () => {
  const s = make(QUIET, { tf: 4, seed: 'overlap' });
  s.write('Sim_DemandPct', 200);
  let worst = Infinity, who = '';
  await s.run(6 * 3600, { each: () => {
    const R = s.f.robots.filter(r => !r.offLane);
    for (let i = 0; i < R.length; i++) { for (let j = i + 1; j < R.length; j++) {
      const d = Math.hypot(R[i].x - R[j].x, R[i].y - R[j].y);
      if (d < worst) { worst = d; who = `${R[i].serial} ${R[i].node}>${R[i].seg?.to} pull ${R[i].pull} / ${R[j].serial} ${R[j].node}>${R[j].seg?.to} pull ${R[j].pull}`; }
    } }
  } });
  assert.ok(worst > 0.9, `${worst.toFixed(2)} m: ${who}`);
});

test('one robot per station: 2 busy hours with requests, cancels and closed aisles', async () => {
  const s = make({ ...QUIET, aisleBlockMtbfS: 900 }, { tf: 4, seed: 'stations' });
  s.write('Sim_DemandPct', 220);
  let shared = '', n = 0;
  await s.run(2 * 3600, { each: () => {
    if (++n % 600 === 0) { const r = s.f.robots[(n / 600) % 10]; if (n % 1200) { s.f.cancelOrder(r); } else { s.f.requestMission({ type: 'park', robot: r.serial }, 'test'); } }
    const at = s.f.robots.filter(r => !r.seg && ST[r.node]).map(r => r.node);
    if (!shared && new Set(at).size < at.length) { shared = at.sort().join(' '); }
  } });
  assert.equal(shared, '');
});

test('queue: a waiting mission gains priority with time; the limit counts requested missions, not the demand of the fleet', () => {
  const s = calm({ maxQueue: 2 });
  const ask = priority => s.f.requestMission({ type: 'transport', from: 'RK-02', to: 'PACK-1', robot: 'PM-01', priority }, 'test');
  for (const r of s.f.robots) { r.paused = true; }
  s.f.queue = Array.from({ length: 5 }, (_, i) => ({ id: `WMS-${i}`, type: 'outbound', types: [], priority: 3, created: s.f.now, stops: [{ station: 'PACK-1' }] }));
  const low = ask(3);
  assert.ok(low.accepted, low.reason);
  s.f.queue.find(m => m.id === low.missionId).created -= 2 * 1800 + 1;
  assert.ok(ask(1).accepted);
  assert.match(ask(1).reason, /queue is full \(2\)/);
  s.robot('PM-01').paused = false;
  s.f.dispatch();
  assert.equal(s.robot('PM-01').mission.id, low.missionId);
});

test('aisles: a spur such as N040-PARK-1 closes; an unknown aisle closes nothing', () => {
  const s = calm();
  s.f.blockAisle('N040-PARK-1');
  assert.deepEqual([...s.f.blocked.keys()], ['E-N040-PARK-1']);
  s.f.blockAisle('M050 > M060');
  s.f.blockAisle('NOPE-1');
  assert.deepEqual([...s.f.blocked.keys()], ['E-N040-PARK-1', 'E-M050-M060']);
  assert.ok(s.events.some(e => e.type === 'aisle' && /No aisle NOPE-1/.test(e.text)));
});

test('missions: ids go on after a restart; requested ones stay listed when the fleet is busy; a canceled one is reported', async () => {
  const a = make(QUIET), id0 = a.f.mSeq;
  a.f.reset();
  assert.ok(a.f.mSeq >= id0);
  const s = make(QUIET);
  s.write('Sim_DemandPct', 220);
  const res = s.f.requestMission({ type: 'transport', from: 'RK-02', to: 'PACK-1', priority: 1, requestId: 'q' }, 'test');
  await s.run(2 * 3600);
  assert.equal(s.f.missions().recent.find(m => m.id === res.missionId)?.phase, 'DONE');
  const low = s.f.requestMission({ type: 'transport', from: 'RK-02', to: 'PACK-1', priority: 3 }, 'test');
  assert.ok(s.f.missions().queued.some(m => m.id === low.missionId));
  assert.ok(s.f.cancelQueued(low.missionId, 'test'));
  assert.equal(s.f.missions().recent[0].phase, 'CANCELLED');
  assert.equal(s.f.cancelQueued(low.missionId, 'test'), null);
});

test('pause: holds a pick in progress', async () => {
  const s = calm();
  s.f.requestMission({ type: 'transport', from: 'RK-03', to: 'PACK-1' }, 'test');
  let r;
  assert.ok(await s.run(900, { until: () => (r = s.f.robots.find(x => x.handling)) }));
  r.paused = true;
  const left = r.handling.left;
  await s.run(120);
  assert.equal(r.handling.left, left);
  r.paused = false;
  assert.ok(await s.run(120, { until: () => r.loads.length }));
});
