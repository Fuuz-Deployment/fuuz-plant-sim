/*
 * AI data center pod: 4 GB200 NVL72 racks with their liquid cooling, air side, heat rejection and 2N power,
 * as the monitoring systems see it. See ../README.md and ../PROTOCOL.md.
 *
 *   Modbus TCP :502    EPMS / BMS integration gateway (CDUs, UPS, rack PDUs, CRAHs, plant, site totals, PUE)
 *   HTTP :9400         dcgm-exporter (Prometheus text, per GPU)
 *   HTTP :9090         Prometheus query API over the exporters and the Slurm exporter
 *   HTTP :80           Redfish (tray BMCs, rack chassis, CDUs)
 *   HTTP :6820         slurmrestd
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@plant-sim/sim-core';
import { startServer } from './server/modbus.mjs';
import { startHttp } from './server/http.mjs';
import { DataCenterModel, SETTINGS_DEFAULTS } from './model.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const env = (k, d) => process.env[k] || d;
const ADVERTISE = env('ADVERTISE_HOST', 'localhost');
const P = { modbus: +env('PROTOCOL_PORT', 502), dcgm: +env('DCGM_PORT', 9400), prom: +env('PROM_PORT', 9090), redfish: +env('REDFISH_PORT', 80), slurm: +env('SLURM_PORT', 6820) };
const A = { modbus: env('ADVERTISE_MODBUS_PORT', P.modbus), dcgm: env('ADVERTISE_DCGM_PORT', P.dcgm), prom: env('ADVERTISE_PROM_PORT', P.prom), redfish: env('ADVERTISE_REDFISH_PORT', P.redfish), slurm: env('ADVERTISE_SLURM_PORT', P.slurm) };

const FORMATS = ['int16', 'uint16', 'uint32'];
const BOOL_FIELDS = ['cduAPump1Fail', 'cduAPump2Fail', 'cduBPump1Fail', 'cduBPump2Fail', 'cduALeak', 'cduBLeak', 'leakAutoIsolate', 'chillerTrip', 'crah1Fail', 'crah2Fail', 'utilityOutage', 'upsAFault', 'upsBFault', 'slurmRequireToken'];

export const meta = {
  addressFields: [
    { key: 'table', label: 'Table', type: 'select', options: [{ value: 'inputRegister', label: 'Input register (3x, FC4)' }, { value: 'holdingRegister', label: 'Holding register (4x, FC3/6/16)' }, { value: 'internal', label: 'Display only' }] },
    { key: 'address', label: 'Register (0-based, unit 1)', type: 'number', hint: 'Consolidated map address; on the asset\'s own unit id it is rebased to the block start' },
    { key: 'format', label: 'Format', type: 'select', options: FORMATS, hint: 'uint32 = high word first' },
    { key: 'scale', label: 'Scale', type: 'number', hint: 'wire = value × scale' },
    { key: 'unit', label: 'Asset unit id', type: 'number', hint: 'The asset\'s own Modbus unit id (gateway style)' }
  ],
  identityFields: [
    { key: 'site', label: 'Site', type: 'text' },
    { key: 'vendor', label: 'Integrator', type: 'text' },
    { key: 'model', label: 'Pod', type: 'text' },
    { key: 'serial', label: 'Pod id', type: 'text', mono: true },
    { key: 'firmware', label: 'Gateway firmware', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'trainingRacks', label: 'Racks running pre-training', type: 'number', hint: '0..4; the rest serve inference and fine-tunes' },
    { key: 'checkpointEveryMin', label: 'Checkpoint every (min)', type: 'number' },
    { key: 'checkpointS', label: 'Checkpoint duration (s)', type: 'number' },
    { key: 'restartS', label: 'Restart from checkpoint (s)', type: 'number' },
    { key: 'iterationS', label: 'Training iteration (s)', type: 'number', hint: 'Period of the synchronous power ripple' },
    { key: 'startHour', label: 'Hour of day at start', type: 'number' },
    { key: 'outdoorOffsetC', label: 'Outdoor temperature offset (K)', type: 'number', hint: 'Heat wave: +10' },
    { key: 'cduAPump1Fail', label: 'CDU-A pump 1 failed', type: 'bool' },
    { key: 'cduAPump2Fail', label: 'CDU-A pump 2 failed', type: 'bool' },
    { key: 'cduBPump1Fail', label: 'CDU-B pump 1 failed', type: 'bool' },
    { key: 'cduBPump2Fail', label: 'CDU-B pump 2 failed', type: 'bool' },
    { key: 'cduALeak', label: 'CDU-A leak', type: 'bool' },
    { key: 'cduBLeak', label: 'CDU-B leak', type: 'bool' },
    { key: 'leakAutoIsolate', label: 'Isolate a leaking CDU automatically', type: 'bool' },
    { key: 'blockedTray', label: 'Clogged cold plates on tray', type: 'text', hint: 'e.g. r02-ct07 (empty = none)' },
    { key: 'xidGpu', label: 'GPU fallen off the bus', type: 'text', hint: 'e.g. r03-ct11:2 (XID 79; empty = none)' },
    { key: 'chillerTrip', label: 'Trim chiller tripped', type: 'bool' },
    { key: 'crah1Fail', label: 'CRAH-1 failed', type: 'bool' },
    { key: 'crah2Fail', label: 'CRAH-2 failed', type: 'bool' },
    { key: 'utilityOutage', label: 'Utility outage', type: 'bool', hint: 'UPS on battery, generator after 15 s' },
    { key: 'upsAFault', label: 'UPS-A failed', type: 'bool' },
    { key: 'upsBFault', label: 'UPS-B failed', type: 'bool' },
    { key: 'unmapped', label: 'Unmapped Modbus addresses', type: 'select', options: [{ value: 'zero', label: 'Read 0' }, { value: 'exception', label: 'Exception 02' }] },
    { key: 'slurmRequireToken', label: 'slurmrestd needs X-SLURM-USER-TOKEN', type: 'bool' }
  ],
  endpoints: () => [
    { label: 'Modbus TCP (EPMS / BMS gateway)', url: `${ADVERTISE}:${A.modbus}  (unit 1 consolidated; 10 site, 11/12 CDU, 21/22 UPS, 31-34 racks, 41/42 CRAH, 51 plant)` },
    { label: 'dcgm-exporter', url: `http://${ADVERTISE}:${A.dcgm}/metrics` },
    { label: 'Prometheus API', url: `http://${ADVERTISE}:${A.prom}/api/v1/query?query=DCGM_FI_DEV_GPU_TEMP` },
    { label: 'Redfish', url: `http://${ADVERTISE}:${A.redfish}/redfish/v1` },
    { label: 'slurmrestd', url: `http://${ADVERTISE}:${A.slurm}/slurm/v0.0.41/jobs` }
  ],
  notes: 'Modbus: input registers (FC4) are telemetry, holding registers 1000-1008 (FC3/6/16) are setpoints. int16/uint16 scaled (wire = value × scale), uint32 high word first, 0x8000 / 0xFFFF = bad quality. Equipment faults (pump, leak, chiller, utility, XID …) are Protocol settings and scenarios.'
};

export function validateAddress(tag) {
  const a = tag.address || {};
  if (a.table === 'internal' || !a.table) { return []; }
  const e = [];
  if (!['inputRegister', 'holdingRegister'].includes(a.table)) { e.push('table must be inputRegister, holdingRegister or internal'); }
  if (!Number.isInteger(+a.address) || +a.address < 0 || +a.address > 65534) { e.push('address must be 0..65534'); }
  if (a.format && !FORMATS.includes(a.format)) { e.push('format must be ' + FORMATS.join(', ')); }
  if (a.scale !== undefined && !(+a.scale > 0)) { e.push('scale must be > 0'); }
  if (tag.arrayLength) { e.push('array tags are not mapped to Modbus'); }
  return e;
}

export function validateSettings(raw) {
  const s = { ...SETTINGS_DEFAULTS, ...raw };
  const e = [];
  if (!(Number.isInteger(+s.trainingRacks) && +s.trainingRacks >= 0 && +s.trainingRacks <= 4)) { e.push('trainingRacks must be 0..4'); }
  for (const k of ['checkpointEveryMin', 'checkpointS', 'restartS', 'iterationS']) { if (!(+s[k] > 0)) { e.push(k + ' must be > 0'); } }
  for (const k of BOOL_FIELDS) { if (typeof s[k] !== 'boolean') { e.push(k + ' must be true or false'); } }
  if (s.blockedTray && !/^r0[1-4]-ct(0[1-9]|1[0-8])$/.test(s.blockedTray)) { e.push('blockedTray must look like r02-ct07'); }
  if (s.xidGpu && !/^r0[1-4]-ct(0[1-9]|1[0-8]):[0-3]$/.test(s.xidGpu)) { e.push('xidGpu must look like r03-ct11:2'); }
  if (s.unmapped !== undefined && !['zero', 'exception'].includes(s.unmapped)) { e.push('unmapped must be zero or exception'); }
  return e;
}

export async function main(overrides = {}) {
  const ctx = await startSim({
    app: { id: 'ai-datacenter', title: 'AI data center (GB200 NVL72 pod) simulator', protocol: 'Modbus TCP + HTTP (DCGM, Prometheus, Redfish, Slurm)', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'nvidia-gb200-nvl72-pod',
    validateAddress,
    validateSettings,
    modelFactory: (cfg, rng, sim) => new DataCenterModel(sim, rng),
    meta,
    ...overrides
  });
  const ports = overrides.ports || {};
  const server = await startServer(ctx.sim, { port: ports.modbus ?? P.modbus });
  const web = await startHttp(ctx.sim, { dcgm: ports.dcgm ?? P.dcgm, prom: ports.prom ?? P.prom, redfish: ports.redfish ?? P.redfish, slurm: ports.slurm ?? P.slurm });
  const close = async () => { await server.close(); await web.close(); };
  return { ...ctx, server, web, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
