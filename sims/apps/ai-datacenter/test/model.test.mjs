/* The pod's behavior on a fake clock: steady state, workload swings, cooling and power faults. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Simulator } from '@fuuz-sims/sdk';
import { DataCenterModel, hostsOf, REASON } from '../src/model.ts';
import { validateAddress, validateSettings } from '../src/main.ts';

const PRESET = JSON.parse(fs.readFileSync(new URL('../presets/nvidia-gb200-nvl72-pod.json', import.meta.url), 'utf8'));
function fakeClock(start = Date.UTC(2026, 10, 29, 10, 0, 0)) { let t = start; const f = () => t; f.advance = ms => { t += ms; }; return f; }

/* a pod advanced in 0.5 s ticks; warm = seconds of simulated time before the test starts */
function pod(settings = {}, warm = 300) {
  const clock = fakeClock();
  const sim = new Simulator({ ...structuredClone(PRESET), settings }, { app: { id: 'ai-datacenter', title: 't', protocol: 't', version: '0' }, clock, validateAddress, validateSettings, modelFactory: (c, rng, s) => new DataCenterModel(s, rng) });
  const run = s => sim.advance(s * 1000, 500);
  const v = id => sim.get(id).value;
  const alarms = () => sim.alarms.list().filter(a => a.active).map(a => a.id);
  run(warm);
  return { sim, run, v, alarms, m: sim.model };
}

test('steady state: plausible power, cooling and PUE, no alarms', () => {
  const { v, alarms, m } = pod();
  assert.ok(v('SITE_ItKw') > 380 && v('SITE_ItKw') < 520, 'IT kW ' + v('SITE_ItKw'));
  assert.ok(v('SITE_PUE') > 1.08 && v('SITE_PUE') < 1.3, 'PUE ' + v('SITE_PUE'));
  assert.ok(Math.abs(v('SITE_FacilityKw') / v('SITE_ItKw') - v('SITE_PUE')) < 0.01, 'PUE = facility / IT');
  for (const r of ['R01', 'R02', 'R03']) {
    assert.ok(v(r + '_Kw') > 95 && v(r + '_Kw') < 132, r + ' kW ' + v(r + '_Kw'));
    assert.ok(v(r + '_GpuTempMax') > 60 && v(r + '_GpuTempMax') < 84, r + ' GPU max ' + v(r + '_GpuTempMax'));
    assert.ok(v(r + '_GpuUtil') > 85, r + ' training utilisation');
  }
  assert.ok(Math.abs(v('CDUA_Flow') + v('CDUB_Flow') - 680) < 15, 'loop at design flow');
  assert.ok(Math.abs(v('CDUA_SupplyTemp') - 30) < 0.6, 'CDU holds its supply setpoint ' + v('CDUA_SupplyTemp'));
  assert.ok(v('CDUA_ReturnTemp') - v('CDUA_SupplyTemp') > 6, 'TCS delta T');
  assert.ok(v('R01_InletTemp') < 27 && v('R01_OutletTemp') > v('R01_InletTemp') + 5, 'air side');
  assert.equal(v('UPSA_Mode'), 1); assert.equal(v('SITE_UtilityState'), 0);
  assert.ok(Math.abs(v('UPSA_OutputKw') + v('UPSB_OutputKw') - v('SITE_ItKw')) < 2, 'A + B = IT');
  assert.equal(v('SITE_GpusTotal'), 288);
  assert.deepEqual(alarms(), []);
  assert.equal(m.gpus.filter(g => g.reasons & REASON.SW_THERMAL).length, 0, 'nobody throttles');
});

test('checkpoint: the training racks drop together, then ramp back (a load step of > 150 kW)', () => {
  const { sim, run, v } = pod();
  const before = v('SITE_ItKw');
  sim.setState('Checkpoint', false);
  run(20);
  assert.equal(v('SITE_Phase'), 2);
  assert.ok(before - v('SITE_ItKw') > 150, `IT ${before} → ${v('SITE_ItKw')}`);
  run(120);
  assert.equal(v('SITE_Phase'), 1, 'back to training after checkpointS');
  assert.ok(v('SITE_ItKw') > before - 20);
});

test('CDU-A duty pump fails: standby pump starts after ~6 s, flow recovers, alarms', () => {
  const { sim, run, v, alarms } = pod();
  sim.setSettings({ cduAPump1Fail: true });
  run(2);
  assert.equal(v('CDUA_Pump1State'), 3, 'pump 1 faulted');
  assert.ok(v('CDUB_Pump1Speed') > 80, 'CDU-B ramps while A has no pump: ' + v('CDUB_Pump1Speed'));
  run(15);
  assert.equal(v('CDUA_Pump2State'), 1, 'standby pump running');
  assert.ok(alarms().includes('CDUA_PUMP_FAIL') && alarms().includes('CDU_PUMP_FAILOVER'));
  run(30);
  assert.ok(Math.abs(v('CDUA_Flow') + v('CDUB_Flow') - 680) < 20, 'loop flow restored');
  sim.setSettings({ cduAPump1Fail: false });
  run(5);
  assert.equal(v('CDUA_Pump1State'), 2, 'repaired pump returns as standby');
});

test('CDU-A lost: flow deficit, GPUs heat up and throttle, alarms', () => {
  const { sim, run, v, alarms, m } = pod();
  const t0 = v('R01_GpuTempMax'), dT0 = v('CDUA_ReturnTemp') - v('CDUA_SupplyTemp');
  sim.setSettings({ cduAPump1Fail: true, cduAPump2Fail: true });
  run(300);
  assert.ok(v('CDUA_Flow') < 1 && v('CDUA_Status') === 4, 'CDU-A has no flow');
  assert.ok(v('CDUB_Flow') > 440, 'CDU-B flat out');
  assert.ok(v('CDUB_Flow') < 0.8 * 680, 'but cannot carry the loop');
  assert.ok(v('R01_GpuTempMax') > t0 + 4, `GPU max ${t0} → ${v('R01_GpuTempMax')}`);
  assert.ok(v('CDUB_ReturnTemp') - v('CDUB_SupplyTemp') > dT0 + 2, `wider TCS delta T: ${dT0} → ${v('CDUB_ReturnTemp') - v('CDUB_SupplyTemp')}`);
  for (const a of ['CDUA_FAULT', 'TCS_FLOW_LOW']) { assert.ok(alarms().includes(a), a); }
  assert.ok(v('SITE_GpusThrottling') > 0 && alarms().includes('GPU_THROTTLE'), 'throttling: ' + v('SITE_GpusThrottling'));
  assert.ok(m.gpus.some(g => g.reasons & REASON.SW_THERMAL));
});

test('clogged cold plates on one tray: only its GPUs throttle', () => {
  const { sim, run, m } = pod();
  sim.setSettings({ blockedTray: 'r02-ct07' });
  run(240);
  const tr = m.trays.find(t => t.host === 'r02-ct07');
  assert.ok(tr.gpus.every(g => g.temp > 85), 'tray GPUs > 85 °C: ' + tr.gpus.map(g => g.temp.toFixed(1)));
  assert.ok(tr.gpus.every(g => g.reasons & REASON.SW_THERMAL), 'SW thermal slowdown');
  assert.ok(tr.gpus.every(g => g.sm < 1965), 'clocks down');
  const others = m.gpus.filter(g => g.host !== 'r02-ct07' && g.rack === 1);
  assert.ok(others.every(g => !(g.reasons & REASON.SW_THERMAL)), 'rest of the rack is fine');
});

test('XID 79: GPU drops out, the job fails and restarts from checkpoint', () => {
  const { sim, run, v, alarms, m } = pod();
  sim.setSettings({ xidGpu: 'r03-ct11:2' });
  run(5);
  const g = m.trays.find(t => t.host === 'r03-ct11').gpus[2];
  assert.equal(g.onBus, false); assert.equal(g.xid, 79);
  assert.equal(v('SITE_Phase'), 3, 'restarting');
  assert.ok(alarms().includes('GPU_XID') && alarms().includes('JOB_FAILED'));
  assert.ok(v('SITE_ItKw') < 250, 'training racks idle while restarting: ' + v('SITE_ItKw'));
  assert.ok(m.jobs.some(j => j.kind === 'training' && j.state === 'REQUEUED'));
  run(260);
  assert.equal(v('SITE_Phase'), 1, 'training again');
});

test('utility outage: UPS on battery, generator after 15 s, back to normal', () => {
  const { sim, run, v, alarms } = pod();
  sim.setSettings({ utilityOutage: true });
  run(5);
  assert.equal(v('UPSA_Mode'), 3); assert.equal(v('SITE_UtilityState'), 1);
  assert.ok(alarms().includes('UTILITY_OUTAGE') && alarms().includes('UPS_ON_BATTERY'));
  const soc = v('UPSA_BatterySoc');
  run(8);
  assert.ok(v('UPSA_BatterySoc') < soc, 'discharging');
  run(5);
  assert.equal(v('SITE_UtilityState'), 2, 'on generator');
  assert.ok(v('SITE_GeneratorKw') > v('SITE_ItKw'));
  assert.equal(v('UPSA_Mode'), 1);
  sim.setSettings({ utilityOutage: false });
  run(3);
  assert.equal(v('SITE_UtilityState'), 0);
});

test('power cap from the EPMS (holding register): GPUs held under the cap', () => {
  const { sim, run, v, m } = pod();
  const before = v('SITE_ItKw');
  sim.write('SP_GpuPowerCapW', 800, 'client');
  run(20);
  const tr = m.gpus.filter(g => g.rack === 0);
  assert.ok(tr.every(g => g.power < 830), 'max ' + Math.max(...tr.map(g => g.power)).toFixed(0));
  assert.ok(tr.every(g => g.reasons & REASON.SW_POWER_CAP));
  assert.ok(before - v('SITE_ItKw') > 60, `IT ${before} → ${v('SITE_ItKw')}`);
});

test('leak at CDU-B: isolates itself, CDU-A carries the loop', () => {
  const { sim, run, v, alarms } = pod();
  sim.setSettings({ cduBLeak: true });
  run(20);
  assert.equal(v('CDUB_Leak'), 1); assert.equal(v('CDUB_Status'), 4);
  assert.ok(v('CDUB_Flow') < 5);
  assert.ok(alarms().includes('CDUB_LEAK'));
  assert.ok(v('CDUA_Pump1Speed') > 95);
});

test('no coolant at all: GPUs shut down instead of heating without limit, and return once cooled', () => {
  const { sim, run, m } = pod();
  const pumps = on => ({ cduAPump1Fail: on, cduAPump2Fail: on, cduBPump1Fail: on, cduBPump2Fail: on });
  sim.setSettings(pumps(true));
  run(600);
  assert.ok(m.gpus.some(g => g.tripped && g.power === 0), 'some are off');
  assert.ok(Math.max(...m.gpus.map(g => g.temp)) < 105, 'hottest ' + Math.max(...m.gpus.map(g => g.temp)));
  sim.setSettings(pumps(false));
  run(600);
  assert.equal(m.gpus.filter(g => g.tripped).length, 0);
});

test('both UPS failed: the racks are dark', () => {
  const { sim, run, v } = pod();
  sim.setSettings({ upsAFault: true, upsBFault: true });
  run(5);
  assert.equal(v('SITE_ItKw'), 0);
  assert.equal(v('SITE_PUE'), 0);
});

test('jobs: every running job has hosts, and no tray runs two', () => {
  for (const trainingRacks of [0, 2, 4]) {
    const { m, sim, run } = pod({ trainingRacks }, 900);
    const check = () => {
      const w = m.snapshot(), jobs = w.jobs.filter(j => j.state === 'RUNNING'), hosts = jobs.flatMap(j => hostsOf(w, j));
      assert.ok(jobs.every(j => hostsOf(w, j).length), `trainingRacks ${trainingRacks}: a running job without hosts`);
      assert.equal(new Set(hosts).size, hosts.length, `trainingRacks ${trainingRacks}: a tray in two jobs`);
    };
    check();
    sim.setState('Drained', false); run(30); check();
  }
});

test('settings are validated', () => {
  assert.deepEqual(validateSettings({ blockedTray: 'r02-ct07', xidGpu: 'r03-ct11:2' }), []);
  assert.ok(validateSettings({ xidGpu: 'r9-x' }).length);
  assert.ok(validateSettings({ trainingRacks: 7 }).length);
});
