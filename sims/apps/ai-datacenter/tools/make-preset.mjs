#!/usr/bin/env node
/*
 * make-preset.mjs: write presets/nvidia-gb200-nvl72-pod.json from src/points.mjs (tags) plus the alarm catalog
 * and scenarios below. Run after changing the point map:  node tools/make-preset.mjs
 */
import fs from 'node:fs';
import { allPoints, BLOCKS } from '../src/points.mjs';

const unitOf = Object.fromEntries(BLOCKS.map(b => [b.key, b.unit]));
const tags = allPoints().map(p => {
  const scaled = p.scale > 1;
  const dataType = p.format === 'uint32' ? 'uint32' : scaled ? 'float64' : p.format;
  const t = {
    id: p.id, name: p.id.replace('_', '.'), description: p.label, dataType, unit: p.unit || undefined,
    generator: { type: 'manual', value: p.def ?? 0 },
    address: { table: p.table, address: p.address, format: p.format, scale: p.scale, ...(unitOf[p.block] ? { unit: unitOf[p.block] } : {}) }
  };
  if (scaled) { t.decimals = p.scale >= 1000 ? 3 : p.scale >= 100 ? 2 : 1; }
  if (p.writable) { t.writable = true; t.range = { min: p.min, max: p.max }; }
  return t;
});

const A = (id, code, text, severity, category) => ({ id, code, text, severity, category });
const alarms = [
  A('CDUA_FAULT', 'CDU-A-001', 'CDU-A no pump running (secondary flow lost)', 900, 'cooling'),
  A('CDUB_FAULT', 'CDU-B-001', 'CDU-B no pump running (secondary flow lost)', 900, 'cooling'),
  A('CDUA_PUMP_FAIL', 'CDU-A-010', 'CDU-A pump failure', 700, 'cooling'),
  A('CDUB_PUMP_FAIL', 'CDU-B-010', 'CDU-B pump failure', 700, 'cooling'),
  A('CDU_PUMP_FAILOVER', 'CDU-020', 'CDU standby pump started (duty pump lost)', 500, 'cooling'),
  A('CDUA_LEAK', 'CDU-A-030', 'CDU-A leak detected (drip tray rope sensor)', 1000, 'cooling'),
  A('CDUB_LEAK', 'CDU-B-030', 'CDU-B leak detected (drip tray rope sensor)', 1000, 'cooling'),
  A('TCS_SUPPLY_HIGH', 'TCS-101', 'TCS supply temperature high (> 36 °C)', 800, 'cooling'),
  A('TCS_FLOW_LOW', 'TCS-102', 'TCS loop flow low (< 80 % of design)', 800, 'cooling'),
  A('GPU_THROTTLE', 'GPU-201', 'GPUs throttling (thermal or power cap)', 600, 'compute'),
  A('GPU_XID', 'GPU-279', 'GPU XID 79: GPU has fallen off the bus', 800, 'compute'),
  A('JOB_FAILED', 'SLURM-301', 'Training job failed (NODE_FAIL), requeued from checkpoint', 600, 'compute'),
  A('UPS_ON_BATTERY', 'UPS-401', 'UPS on battery', 900, 'power'),
  A('UPS_FAULT', 'UPS-402', 'UPS failed, load on the other UPS (2N lost)', 900, 'power'),
  A('BATTERY_LOW', 'UPS-403', 'UPS battery state of charge below 40 %', 900, 'power'),
  A('UTILITY_OUTAGE', 'EPMS-501', 'Utility outage', 1000, 'power'),
  A('GENERATOR_RUNNING', 'EPMS-502', 'Generator running, on generator power', 600, 'power'),
  A('CHILLER_TRIP', 'PLANT-601', 'Trim chiller tripped', 800, 'cooling'),
  A('FWS_SUPPLY_HIGH', 'PLANT-602', 'Facility water supply above setpoint + 3 K', 700, 'cooling'),
  A('RACK_INLET_HIGH', 'AIR-701', 'Rack inlet air above 27 °C (ASHRAE recommended limit)', 600, 'cooling'),
  A('RACK_POWER_HIGH', 'PWR-702', 'Rack power above 95 % of its 132 kW budget', 600, 'power'),
  A('CRAH_FAULT', 'AIR-703', 'CRAH failed', 700, 'cooling'),
  A('PUE_HIGH', 'EPMS-504', 'PUE above 1.35', 400, 'efficiency')
];
const set = (atS, settings) => ({ atS, action: 'settings', settings });
const scenarios = [
  { id: 'cdu-pump-failover', name: 'CDU-A duty pump fails', description: 'Pump 1 trips; the standby pump starts after 6 s; CDU-B covers the dip. Repaired after 10 min.', steps: [set(0, { cduAPump1Fail: true }), set(600, { cduAPump1Fail: false })] },
  { id: 'cdu-a-loss', name: 'CDU-A lost (both pumps)', description: 'CDU-A has no pump: CDU-B alone cannot carry the loop, flow drops to ~65 %, GPUs heat up and throttle. Restored after 15 min.', steps: [set(0, { cduAPump1Fail: true }), set(8, { cduAPump2Fail: true }), set(900, { cduAPump1Fail: false, cduAPump2Fail: false })] },
  { id: 'cdu-b-leak', name: 'Leak at CDU-B', description: 'The drip tray sensor trips, CDU-B isolates itself after 5 s and CDU-A carries the loop alone. Cleared after 10 min.', steps: [set(0, { cduBLeak: true }), set(600, { cduBLeak: false })] },
  { id: 'blocked-cold-plate', name: 'Clogged cold plates on r02-ct07', description: 'One tray\'s flow drops to 15 %: its four GPUs climb past 85 °C and throttle while the rest of the rack is normal. Cleared after 15 min.', steps: [set(0, { blockedTray: 'r02-ct07' }), set(900, { blockedTray: '' })] },
  { id: 'gpu-xid-79', name: 'GPU falls off the bus (XID 79)', description: 'r03-ct11 GPU 2 drops out: the training job fails (NODE_FAIL), Slurm requeues it, the cluster idles and restarts from the last checkpoint. The GPU is replaced after 20 min.', steps: [set(0, { xidGpu: 'r03-ct11:2' }), set(1200, { xidGpu: '' })] },
  { id: 'utility-outage', name: 'Utility outage', description: 'UPS on battery, generator on load after 15 s; the trim chiller and dry coolers stop until then. Utility back after 5 min.', steps: [set(0, { utilityOutage: true }), set(300, { utilityOutage: false })] },
  { id: 'heat-wave-chiller-trip', name: 'Heat wave, then the trim chiller trips', description: 'Outdoor +10 K; after a minute the trim chiller trips: facility water warms, CDU supply follows, CRAH supply air rises. Back to normal after 20 min.', steps: [set(0, { outdoorOffsetC: 10 }), set(60, { chillerTrip: true }), set(1200, { chillerTrip: false, outdoorOffsetC: 0 })] },
  { id: 'demand-response-cap', name: 'Grid demand response: cap GPUs at 800 W', description: 'GPU power cap 800 W for 15 min (the EPMS writes holding register 1005): IT power drops ~25 %, GPUs report SW power cap.', steps: [{ atS: 0, action: 'write', tag: 'SP_GpuPowerCapW', value: 800 }, { atS: 900, action: 'write', tag: 'SP_GpuPowerCapW', value: 1200 }] },
  { id: 'crah-1-failure', name: 'CRAH-1 fails', description: 'CRAH-2 ramps to carry the air-side load; rack inlets rise ~1 K. Repaired after 15 min.', steps: [set(0, { crah1Fail: true }), set(900, { crah1Fail: false })] },
  { id: 'ups-a-failure', name: 'UPS-A fails', description: 'Every rack moves to its B feed; UPS-B carries the whole IT load (2N redundancy lost). Restored after 10 min.', steps: [set(0, { upsAFault: true }), set(600, { upsAFault: false })] },
  { id: 'checkpoint-now', name: 'Checkpoint now', description: 'The training job checkpoints: 216 GPUs drop to ~7 % for 90 s, then ramp back together (a 250 kW load step).', steps: [{ atS: 0, action: 'state', state: 'Checkpoint' }, { atS: 1, action: 'releaseState' }] },
  { id: 'network-flap', name: 'Management network flap', description: 'Two minutes of 10 s up / 5 s down on every interface, with 300 ms latency.', steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'flap', params: { upS: 10, downS: 5 }, durationS: 120 } }, { atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 300, jitterMs: 100 }, durationS: 120 } }] }
];

const preset = {
  title: 'NVIDIA GB200 NVL72 AI pod (4 racks, 288 GPUs)',
  description: 'One AI pod as its monitoring sees it: 4 liquid-cooled GB200 NVL72 racks (288 B200 GPUs), 2 CDUs, 2 CRAHs, dry coolers with a trim chiller, 2N UPS. Modbus TCP EPMS / BMS gateway plus dcgm-exporter, Prometheus, Redfish and slurmrestd over HTTP.',
  device: {
    name: 'AIPOD-01',
    description: 'AI pod 1, data hall B',
    identity: { site: 'Columbus DC3, Hall B', vendor: 'Plant Sim Integration', model: 'GB200 NVL72 pod (4 racks)', serial: 'AIPOD-0001', firmware: 'EPMS-GW 4.2.1' },
    updateMs: 1000, timeFactor: 1, seed: '20261129', run: 'run'
  },
  /* states for the Device page and scenario validation; the behaviour is src/model.mjs */
  model: { initial: 'Training', states: { Training: {}, Checkpoint: {}, Restarting: {}, Idle: {}, Drained: {} } },
  settings: {},
  groups: [],
  tags,
  alarms,
  scenarios,
  randomFaults: [
    { target: 'device', type: 'latency', params: { ms: 400, jitterMs: 200 }, mtbfS: 7200, durationS: { min: 20, max: 60 }, enabled: false }
  ]
};
const out = new URL('../presets/nvidia-gb200-nvl72-pod.json', import.meta.url);
fs.writeFileSync(out, JSON.stringify(preset, null, 2) + '\n');
console.log(`presets/nvidia-gb200-nvl72-pod.json: ${tags.length} tags, ${alarms.length} alarms, ${scenarios.length} scenarios`);
