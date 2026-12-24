/*
 * Plant behavior on the shipped preset, on a fake clock with time acceleration (no broker):
 * flow and counts, breaks, shifts, die change, andon line stop, robot fault, limit alarms that trip
 * from the process and clear, scenarios, VINs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Simulator } from '@fuuz-sims/sdk';
import { PlantRuntime } from '../src/plant.ts';
import { validateAddress, validateSettings } from '../src/server/index.ts';
import { validVin } from '../src/vin.ts';

const PRESET = JSON.parse(fs.readFileSync(new URL('../presets/acme-spartanburg.json', import.meta.url), 'utf8'));
/* 08:30 local (EST) on a Monday: shift A, 1.5 h before the lunch break at 10:00 */
const START = '2026-11-30T13:30:00Z';
const QUIET = { pressMtbfS: 1e9, robotMtbfS: 1e9, paintMtbfS: 1e9, gaMtbfS: 1e9, andonMtbfS: 1e9 };

function make(plant = {}, tf = 50) {
  const cfg = structuredClone(PRESET);
  cfg.device.timeFactor = tf;
  cfg.randomFaults = [];
  cfg.settings.plant = { startTime: START, ...plant };
  let t = 1_800_000_000_000;
  const clock = Object.assign(() => t, { advance: ms => { t += ms; } });
  const sim = new Simulator(cfg, { app: { id: 'mqtt-auto-plant', title: 't', protocol: 'MQTT', version: '0' }, clock, validateAddress, validateSettings });
  const plant_ = new PlantRuntime(sim);
  const v = id => sim.get(id).value;
  /* run `simS` simulated seconds: the core ticks every 50 ms (fake), the plant every 250 ms */
  const run = async (simS, until) => {
    const steps = Math.ceil((simS / tf) * 4);
    for (let i = 0; i < steps; i++) {
      sim.advance(250);
      plant_.tick();
      if (i % 20 === 0) { await new Promise(r => setImmediate(r)); }
      if (until && until()) { return true; }
    }
    return false;
  };
  const alarm = idOrCode => sim.alarms.list().find(a => a.active && (a.id === idOrCode || a.code === idOrCode));
  return { sim, plant: plant_, v, run, alarm };
}

test('the preset is valid: 23 devices, 240 tags, unique UNS paths, every device on its shop edge node', () => {
  const s = make();
  assert.equal(s.sim.tags().length, 240);
  const devs = new Set(s.sim.tags().map(t => t.address.device).filter(Boolean));
  assert.equal(devs.size, 23);
  const paths = Object.values(PRESET.settings.devices).map(d => d.unsPath);
  assert.equal(new Set(paths).size, paths.length);
  assert.ok(paths.every(p => p.split('/').length === 2), 'area/device');
  assert.deepEqual([...new Set(Object.values(PRESET.settings.devices).map(d => d.edgeNode))].sort(), ['Assembly-GW', 'Body-GW', 'EOL-GW', 'Paint-GW', 'Plant-GW', 'Press-GW']);
});

test('flow: bodies and VINs move BIW → paint → GA → EOL; counts only go up; plan vs actual tracks', async () => {
  const s = make(QUIET);
  const vin0 = s.v('GA_LINE_Station1_VIN');
  assert.ok(validVin(vin0), 'valid VIN with check digit: ' + vin0);
  assert.match(vin0, /^5AC[RC][57C][SCE][1-4]A[\dX]VS\d{6}$/);
  const c0 = s.v('GA_LINE_VehiclesCompleted'), w0 = s.v('BIW_UB_WeldCount'), e0 = s.v('EOL_Tested'), st0 = s.v('PL1_Strokes');
  const seen = new Set();
  for (let i = 0; i < 60; i++) { await s.run(60); seen.add(s.v('GA_LINE_Station1_VIN')); }   /* 1 h */
  const done = s.v('GA_LINE_VehiclesCompleted') - c0;
  assert.ok(done >= 45 && done <= 62, 'about 60 jobs in an hour at 60 s takt, got ' + done);
  assert.ok(seen.size >= 40, 'station 1 VIN changes every takt: ' + seen.size);
  assert.ok([...seen].every(x => x === '' || validVin(x)));
  assert.ok(s.v('BIW_UB_WeldCount') > w0 + 40 * 1350, 'underbody welded ~60 bodies');
  assert.ok(s.v('EOL_Tested') > e0 + 40, 'EOL tested the vehicles coming off GA');
  assert.ok(s.v('PL1_Strokes') > st0 + 300, 'press stroked');
  const jph = s.v('GA_LINE_JPH');
  assert.ok(jph > 45 && jph < 62, 'JPH ' + jph);
  assert.ok(Math.abs(s.v('SHIFT_Variance')) < 30, 'actual close to plan: ' + s.v('SHIFT_Variance'));
  assert.equal(s.v('SHIFT_ShiftId'), 'A');
  const oee = s.v('OEE_Plant_OEE');
  assert.ok(oee > 55 && oee < 95, 'plant OEE ' + oee);
  assert.ok(s.v('EOL_FTT') > 85 && s.v('EOL_FTT') <= 100);
  assert.ok(s.v('PAINT_LINE_FTT') > 80 && s.v('PAINT_LINE_FTT') <= 100);
  const bph = s.v('BIW_LINE_BodiesPerHour');
  assert.ok(Math.abs(s.v('BIW_LINE_WeldsPerHour') - bph * 4600) < bph * 4600 * 0.25, 'welds/hour ≈ bodies/hour × 4600');
});

test('lunch break 10:00-10:30: BIW, GA and press stop and their counts freeze; paint keeps running', async () => {
  const s = make(QUIET);
  await s.run(5400 + 120);   /* 10:02 */
  assert.equal(s.v('SHIFT_Break'), true);
  assert.equal(s.v('GA_LINE_StateText'), 'BREAK');
  assert.equal(s.v('PL1_State'), 7);
  assert.equal(s.v('PL1_SPM'), 0);
  const ga = s.v('GA_LINE_VehiclesCompleted'), pr = s.v('PL2_Strokes'), paint = s.v('PAINT_LINE_BodiesPainted');
  await s.run(900);
  assert.equal(s.v('GA_LINE_VehiclesCompleted'), ga);
  assert.equal(s.v('PL2_Strokes'), pr);
  assert.ok(s.v('PAINT_LINE_BodiesPainted') > paint, 'paint runs through the break');
  await s.run(1200);   /* 10:37 */
  assert.equal(s.v('SHIFT_Break'), false);
  assert.ok(s.v('GA_LINE_VehiclesCompleted') > ga);
});

test('shift change at 14:00 local: shift B, shift counters reset', async () => {
  const s = make(QUIET, 100);
  await s.run(5.5 * 3600 - 300);
  assert.equal(s.v('SHIFT_ShiftId'), 'A');
  assert.ok(s.v('SHIFT_Actual') > 300);
  await s.run(400);
  assert.equal(s.v('SHIFT_ShiftId'), 'B');
  assert.ok(s.v('SHIFT_Actual') < 10, 'reset: ' + s.v('SHIFT_Actual'));
  assert.ok(s.v('PL1_Panels_Good') < 200);
  assert.equal(s.v('SHIFT_Plan'), 430, '(8 h - 50 min breaks) / 60 s');
});

test('press: a die change (SMED) changes the die and starts a new run; panels only count while running', async () => {
  const s = make(QUIET);
  const die = s.v('PL1_Die_Id'), runId = s.v('PL1_Run_Id');
  s.sim.write('Sim_PressDieChange', 1, 'ui');
  await s.run(1);
  assert.equal(s.v('PL1_StateText'), 'CHANGEOVER');
  assert.equal(s.v('PL1_DieChange_Active'), true);
  const good = s.v('PL1_Panels_Good');
  await s.run(60);
  assert.equal(s.v('PL1_Panels_Good'), good, 'no panels during the die change');
  assert.ok(await s.run(1800, () => !s.v('PL1_DieChange_Active')), 'die change finished');
  assert.notEqual(s.v('PL1_Die_Id'), die);
  assert.notEqual(s.v('PL1_Run_Id'), runId);
  const last = s.v('PL1_DieChange_LastMin');
  assert.ok(last >= 2 && last <= 20, 'SMED minutes ' + last);
  await s.run(120);
  assert.equal(s.v('PL1_StateText'), 'RUNNING');
  assert.ok(s.v('PL1_Run_Count') > 0 && s.v('PL1_SPM') > 5);
  assert.equal(s.v('Sim_PressDieChange'), 0, 'one-shot control resets');
});

test('andon: pull at CH-14 held 5 min → acknowledged, GA stops at the end of the takt, alarm, then clears', async () => {
  const s = make(QUIET);
  s.sim.write('Sim_AndonReason', 'Missing / short part', 'ui');
  s.sim.write('Sim_AndonHoldS', 300, 'ui');
  s.sim.write('Sim_AndonPull', 14, 'ui');
  await s.run(1);
  assert.equal(s.v('ANDON_Latest_Station'), 'CH-14');
  assert.equal(s.v('ANDON_Latest_Reason'), 'Missing / short part');
  assert.match(s.v('ANDON_Latest_State'), /^(ACTIVE|ACKNOWLEDGED)$/);
  assert.equal(s.v('ANDON_ActiveCount'), 1);
  assert.ok(await s.run(70, () => s.v('GA_LINE_State') === 5), 'line stops (ANDON STOP)');
  assert.equal(s.v('GA_LINE_StateText'), 'ANDON STOP');
  assert.equal(s.v('ANDON_LineStop'), true);
  assert.equal(s.v('ANDON_Latest_State'), 'ACKNOWLEDGED');
  assert.ok(s.alarm('GA_ANDON_STOP'), 'line stop alarm');
  assert.match(s.alarm('GA_ANDON_STOP').text, /CH-14/);
  const done = s.v('GA_LINE_VehiclesCompleted');
  await s.run(120);
  assert.equal(s.v('GA_LINE_VehiclesCompleted'), done, 'no vehicles off while stopped');
  assert.ok(await s.run(300, () => s.v('ANDON_ActiveCount') === 0), 'cleared');
  await s.run(5);
  assert.equal(s.v('ANDON_Latest_State'), 'CLEARED');
  assert.ok(!s.alarm('GA_ANDON_STOP'), 'alarm cleared');
  assert.ok(s.v('GA_LINE_LineStopMinutes') >= 3, 'line stop minutes ' + s.v('GA_LINE_LineStopMinutes'));
  await s.run(120);
  assert.ok(s.v('GA_LINE_VehiclesCompleted') > done);
});

test('random andon pulls and equipment faults happen on their MTBF clocks', async () => {
  const s = make({ andonMtbfS: 120, robotMtbfS: 300, pressMtbfS: 600 }, 100);
  const pulls = s.v('ANDON_PullsShift'), rf = ['BIW_UB', 'BIW_FR', 'BIW_RS'].reduce((a, c) => a + s.v(c + '_RobotFaults'), 0);
  let pressFault = false;
  await s.run(3600, () => { if (s.v('PL1_State') === 4 || s.v('PL2_State') === 4) { pressFault = true; } return false; });
  assert.ok(s.v('ANDON_PullsShift') - pulls >= 10, 'pulls');
  assert.ok(['BIW_UB', 'BIW_FR', 'BIW_RS'].reduce((a, c) => a + s.v(c + '_RobotFaults'), 0) > rf, 'robot faults');
  assert.ok(pressFault, 'a press faulted');
});

test('robot fault: BIW line FAULT with the robot in the alarm text, clears by itself', async () => {
  const s = make(QUIET);
  s.sim.write('Sim_RobotFault', 2, 'ui');
  await s.run(1);
  assert.equal(s.v('BIW_LINE_StateText'), 'FAULT');
  assert.equal(s.v('BIW_FR_State'), 4);
  assert.match(s.alarm('BIW_FR_FAULT').text, /^Framing cell robot R\d\d: /);
  assert.equal(s.v('BIW_FR_RobotFaults'), 1);
  assert.ok(await s.run(600, () => s.v('BIW_LINE_StateText') !== 'FAULT'));
  assert.ok(!s.alarm('BIW_FR_FAULT'));
});

test('paint HVAC failure scenario: humidity high alarm trips from the process, FTT drops, alarm clears', async () => {
  const s = make(QUIET);
  await s.run(1800);
  const ftt0 = s.v('PAINT_LINE_FTT'), p0 = s.v('PAINT_LINE_BodiesPainted'), r0 = s.v('PAINT_LINE_Repairs');
  s.sim.runScenario('paint-hvac-failure');
  assert.ok(await s.run(900, () => !!s.alarm('BOOTH-BC-RH-HI')), 'RH high alarm');
  assert.ok(s.v('BOOTH_BC_Humidity') > 72);
  await s.run(2100);   /* the bodies sprayed in the upset reach inspection ~14 positions later */
  const share = (s.v('PAINT_LINE_Repairs') - r0) / (s.v('PAINT_LINE_BodiesPainted') - p0);
  assert.ok(share > 0.15, 'repair share during the upset ' + share.toFixed(2) + ' of ' + (s.v('PAINT_LINE_BodiesPainted') - p0));
  assert.ok(s.v('PAINT_LINE_FTT') < ftt0 - 2, `FTT fell: ${ftt0} → ${s.v('PAINT_LINE_FTT')}`);
  assert.ok(await s.run(300, () => !s.alarm('BOOTH-BC-RH-HI')), 'cleared after the fault ends');
  assert.ok(s.v('BOOTH_BC_Humidity') < 72);
});

test('weld current drop: low current alarm, weld defects counted, recovers', async () => {
  const s = make(QUIET);
  const d0 = s.v('BIW_LINE_WeldDefects');
  s.sim.runScenario('weld-current-drop');
  assert.ok(await s.run(300, () => !!s.alarm('BIW-UB-KA-LO')), 'low current alarm');
  await s.run(400);
  assert.ok(s.v('BIW_LINE_WeldDefects') > d0, 'defective bodies');
  assert.ok(await s.run(400, () => !s.alarm('BIW-UB-KA-LO')), 'clears after the setpoint is restored');
  assert.ok(s.v('BIW_UB_WeldCurrent') > 9);
});

test('paint conveyor down: PBS drains, GA runs starved, alarms; water leaks drop EOL FTT below 90 %', async () => {
  const s = make({ ...QUIET, initialPbs: 8 });
  s.sim.runScenario('paint-conveyor-stop');
  await s.run(1);
  assert.equal(s.v('PAINT_LINE_StateText'), 'FAULT');
  assert.ok(s.alarm('PAINT_CONVEYOR_FAULT'));
  assert.ok(await s.run(1500, () => s.v('GA_LINE_StateText') === 'STARVED'), 'GA starved');
  assert.ok(s.alarm('GA_STARVED'));
  assert.ok(s.alarm('PBS-LO'), 'PBS low limit alarm');
  assert.equal(s.v('ALARMS_ActiveCount'), s.sim.alarms.list().filter(a => a.active).length);
  assert.notEqual(s.v('ALARMS_Latest_Text'), 'No active alarms');

  const t = make(QUIET);
  t.sim.runScenario('eol-water-leaks');
  assert.ok(await t.run(1800, () => t.v('EOL_FTT') < 90), 'EOL FTT below 90: ' + t.v('EOL_FTT'));
  assert.ok(t.alarm('EOL-FTT-LO'));
  assert.ok(t.v('EOL_InRepair') > 0);
});

test('GA takt is writable: 55 s takt raises JPH and the shift plan', async () => {
  const s = make(QUIET);
  s.sim.write('GA_LINE_TaktTime', 55, 'client');
  await s.run(1800);
  assert.equal(s.v('SHIFT_Plan'), Math.floor((8 * 3600 - 3000) / 55));
  assert.ok(s.v('GA_LINE_JPH') > 58, 'JPH ' + s.v('GA_LINE_JPH'));
  assert.throws(() => s.sim.write('GA_LINE_JPH', 1, 'client'), /read-only/);
});

test('a takt outside its range takes the limit; a plant settings change clears the faults of the old plant', async () => {
  const { sim, plant, v, run } = make(QUIET);
  await run(60);
  const { min, max } = sim.tag('GA_LINE_TaktTime').range;
  for (const [ask, get] of [[1e6, max], [0, min], [55, 55]]) {
    sim.write('GA_LINE_TaktTime', ask, 'client');
    await new Promise(r => setImmediate(() => setImmediate(r)));
    assert.equal(v('GA_LINE_TaktTime'), get);
  }
  plant.raise('PAINT_CONVEYOR_FAULT');
  assert.ok(sim.alarms.list().some(a => a.active && a.id === 'PAINT_CONVEYOR_FAULT'));
  plant.reset();
  assert.ok(!sim.alarms.list().some(a => a.active && a.id === 'PAINT_CONVEYOR_FAULT'));
});

test('settings.plant is validated', () => {
  assert.deepEqual(validateSettings({ plant: { bodyCycleS: 50 } }), []);
  assert.ok(validateSettings({ plant: { bodyCycleS: -1 } }).length);
  assert.ok(validateSettings({ plant: { nope: 1 } }).length);
  assert.ok(validateSettings({ plant: { startTime: 'yesterday' } }).length);
  assert.deepEqual(validateAddress({ address: { plantControl: 'AndonPull' } }), []);
  assert.ok(validateAddress({ address: { plantControl: 'Nope' } }).length);
});
