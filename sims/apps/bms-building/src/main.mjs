/*
 * bms-building: ACME Columbus, Building 1 — a building automation controller serving its points over
 * Modbus TCP and OPC UA. See ../README.md.
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT     Modbus TCP port                      (default 502)
 *   OPCUA_PORT        OPC UA port                          (default 4840)
 *   OPCUA_PATH        OPC UA endpoint resource path        (default /UA/BMS)
 *   OPCUA_ALT_HOSTS   extra host names / IPs clients may use, comma list
 *   OPCUA_ADVERTISED_ENDPOINTS  extra endpoint URLs to advertise (Docker port mapping), comma list
 *   ADVERTISE_HOST / ADVERTISE_PORT / ADVERTISE_OPCUA_PORT   what the Device page shows clients to use
 *   PKI_DIR           OPC UA certificate store             (default <dir of STATE_FILE>/pki)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@plant-sim/sim-core';
import { startServer as startModbus } from './modbus/server.mjs';
import { startOpcua } from './opcua/server.mjs';
import { BuildingModel, SETTINGS_DEFAULTS } from './building.mjs';
import { validateAddress as validateModbus, TABLES } from './modbus/map.mjs';
import { REGISTER_TYPES } from './modbus/encoding.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const PATH_RE = /^[^/\s][^/]*(\/[^/]+)*$/;

/* a tag may have a Modbus address (table + address), an OPC UA browse path, or both */
export function validateAddress(tag, ctx = {}) {
  const a = tag.address || {};
  const errs = [];
  if (a.path !== undefined && a.path !== '' && (typeof a.path !== 'string' || !PATH_RE.test(a.path))) { errs.push('path must be segments separated by / (no empty segments)'); }
  if (a.table !== undefined && a.table !== '') {
    const others = (ctx.tags || []).filter(o => o.address?.table);
    errs.push(...validateModbus(tag, { ...ctx, tags: others }));
  }
  return errs;
}

export const meta = {
  addressFields: [
    { key: 'path', label: 'OPC UA browse path', type: 'text', placeholder: 'AHU-1/SupplyAirTemp', hint: 'Under Objects/<enterprise>/<site>; also the string node id ns=1;s=<enterprise>/<site>/<path>' },
    { key: 'table', label: 'Modbus table', type: 'select', options: [{ value: '', label: '(not on Modbus)' }, ...TABLES.map(t => ({ value: t, label: { coil: 'Coil (0x, FC1/5/15)', discrete: 'Discrete input (1x, FC2)', input: 'Input register (3x, FC4)', holding: 'Holding register (4x, FC3/6/16)' }[t] }))] },
    { key: 'address', label: 'Modbus wire address (0-based)', type: 'number', hint: 'Most BMS front ends show 1-based (+1), e.g. input 4 = 300005' },
    { key: 'type', label: 'Register type', type: 'select', options: ['', 'bool', ...REGISTER_TYPES], hint: 'Empty = from the data type. 32-bit types use two registers' },
    { key: 'length', label: 'String length (chars)', type: 'number', hint: 'type string: 2 characters per register, first in the high byte' },
    { key: 'wordOrder', label: '32-bit word order', type: 'select', options: [{ value: '', label: 'Device setting' }, { value: 'highFirst', label: 'High word first (ABCD)' }, { value: 'lowFirst', label: 'Low word first (CDAB)' }] },
    { key: 'scale', label: 'Scale', type: 'number', hint: 'Integer types: value × scale on the wire' }
  ],
  identityFields: [
    { key: 'vendor', label: 'Vendor', type: 'text' },
    { key: 'model', label: 'Controller', type: 'text' },
    { key: 'serial', label: 'Serial number', type: 'text', mono: true },
    { key: 'firmware', label: 'Firmware', type: 'text', mono: true },
    { key: 'project', label: 'Program', type: 'text', mono: true },
    { key: 'manufacturerName', label: 'Manufacturer (OPC UA BuildInfo)', type: 'text' },
    { key: 'softwareVersion', label: 'Software version (OPC UA)', type: 'text', mono: true },
    { key: 'applicationUri', label: 'Application URI (OPC UA namespace 1)', type: 'text', mono: true, hint: 'Changing it changes the namespace URI clients map' }
  ],
  settingsFields: [
    { key: 'clockStart', label: 'Plant clock start (local)', type: 'text', hint: 'e.g. 2026-07-13T05:00 to start on that date and time each load; empty = the real clock' },
    { key: 'utcOffsetH', label: 'Plant clock UTC offset (h)', type: 'number', hint: 'With the real clock: schedule, weather and "today" counters' },
    { key: 'weatherOffsetF', label: 'Weather offset (°F)', type: 'number', hint: 'Added to the outside air temperature (Columbus normals by date)' },
    { key: 'weatherVariability', label: 'Weather variability', type: 'number', hint: '0 = normals only, 1 = typical fronts and clouds, up to 3' },
    { key: 'optimalStart', label: 'Optimal start', type: 'bool', hint: 'Warm up / cool down before the occupied period, 15 min per °F, up to 2 h' },
    { key: 'overrideMin', label: 'Override duration (min)', type: 'number', hint: 'Zone and lighting override buttons' },
    { key: 'chillerLockoutF', label: 'Chiller lockout below (°F OAT)', type: 'number' },
    { key: 'boilerLockoutF', label: 'Boiler lockout above (°F OAT)', type: 'number' },
    { key: 'econHighLimitF', label: 'Economizer high limit (°F OAT)', type: 'number' },
    { key: 'filterLoadingPerDay', label: 'Filter loading per day', type: 'number', hint: 'Growth of the dP multiple at full airflow (1 = clean); 0 = filters never load' },
    { key: 'filterAlarmInWC', label: 'Filter dirty at (inWC)', type: 'number', hint: 'The FilterDirty status bits (the 131 / 132 limit alarms are on the tags)' },
    { key: 'zoneAlarmDevF', label: 'Zone alarm deviation (°F)', type: 'number', hint: 'Beyond the occupied heating / cooling setpoint' },
    { key: 'zoneAlarmDelayMin', label: 'Zone alarm delay (min)', type: 'number' },
    { key: 'autoFaults', label: 'Random equipment faults', type: 'bool' },
    { key: 'equipmentMtbfDays', label: 'Equipment fault MTBF (sim days)', type: 'number' },
    { key: 'wordOrder', label: 'Modbus 32-bit word order', type: 'select', options: [{ value: 'highFirst', label: 'High word first (ABCD, default)' }, { value: 'lowFirst', label: 'Low word first (CDAB)' }], hint: 'Fuuz modbusTCP: swapEndianness for low word first' },
    { key: 'unitIdPolicy', label: 'Modbus unit id', type: 'select', options: [{ value: 'any', label: 'Answer any unit id' }, { value: 'strict', label: 'Only the unit id below (others get no reply)' }] },
    { key: 'unitId', label: 'Unit id', type: 'number' },
    { key: 'unmapped', label: 'Unmapped Modbus addresses', type: 'select', options: [{ value: 'range', label: 'Gaps read 0, beyond the map exception 02' }, { value: 'zero', label: 'Read 0, writes ignored' }, { value: 'exception', label: 'Always exception 02' }] },
    { key: 'maxConnections', label: 'Max Modbus connections', type: 'number', hint: 'When full, the oldest connection is closed' },
    { key: 'idleTimeoutS', label: 'Modbus idle timeout (s)', type: 'number', hint: '0 = none' },
    { key: 'enterprise', label: 'OPC UA enterprise folder', type: 'text' },
    { key: 'site', label: 'OPC UA site folder', type: 'text' },
    { key: 'security', label: 'OPC UA security', type: 'select', options: [{ value: 'none', label: 'None only' }, { value: 'all', label: 'None + Basic256Sha256 Sign / SignAndEncrypt' }] },
    { key: 'allowAnonymous', label: 'OPC UA anonymous', type: 'bool' },
    { key: 'username', label: 'OPC UA user name (optional)', type: 'text' },
    { key: 'password', label: 'OPC UA password', type: 'text' },
    { key: 'alternateHostnames', label: 'OPC UA extra host names', type: 'text', hint: 'Comma list advertised in the endpoints' }
  ],
  endpoints: () => {
    const host = process.env.ADVERTISE_HOST || 'localhost';
    return [
      { label: 'Modbus TCP', url: `${host}:${process.env.ADVERTISE_PORT || process.env.PROTOCOL_PORT || 502}  (unit 1)` },
      { label: 'OPC UA', url: `opc.tcp://${host}:${process.env.ADVERTISE_OPCUA_PORT || process.env.OPCUA_PORT || 4840}${process.env.OPCUA_PATH || '/UA/BMS'}` }
    ];
  },
  notes: 'Building automation controller. Modbus wire addresses are 0-based; 32-bit values high word first. Input registers 0 building + weather, 100 AHU-1, 150 AHU-2, 200 + 20·i zones, 400 central plant, 500 lighting, 600 meters; holding 0+ setpoints and schedule; discrete 0+ status; coils 0+ commands, 10+ zone overrides, 20+ lighting overrides. OPC UA: ns=1;s=<enterprise>/<site>/<path>, security None + anonymous by default.'
};

const NUMS = {
  utcOffsetH: [-12, 14], weatherOffsetF: [-40, 40], weatherVariability: [0, 3], overrideMin: [1, 1440], chillerLockoutF: [-20, 90], boilerLockoutF: [20, 100],
  econHighLimitF: [30, 90], filterLoadingPerDay: [0, 10], filterAlarmInWC: [0.1, 3], zoneAlarmDevF: [0.5, 20], zoneAlarmDelayMin: [0, 240], equipmentMtbfDays: [0.01, 3650]
};

export function validateSettings(raw) {
  const s = { ...SETTINGS_DEFAULTS, ...raw };
  const e = [];
  if (!['lowFirst', 'highFirst'].includes(s.wordOrder)) { e.push('wordOrder must be lowFirst or highFirst'); }
  if (!['any', 'strict'].includes(s.unitIdPolicy)) { e.push('unitIdPolicy must be any or strict'); }
  if (!(Number.isInteger(+s.unitId) && +s.unitId >= 0 && +s.unitId <= 255)) { e.push('unitId must be 0..255'); }
  if (!['range', 'zero', 'exception'].includes(s.unmapped)) { e.push('unmapped must be range, zero or exception'); }
  if (!(Number.isInteger(+s.maxConnections) && +s.maxConnections >= 1 && +s.maxConnections <= 64)) { e.push('maxConnections must be 1..64'); }
  if (!(+s.idleTimeoutS >= 0)) { e.push('idleTimeoutS must be >= 0'); }
  for (const k of ['enterprise', 'site']) { if (typeof s[k] !== 'string' || s[k].includes('/')) { e.push(k + ' must be a name without /'); } }
  if (!['none', 'all'].includes(s.security)) { e.push('security must be "none" or "all"'); }
  if (s.allowAnonymous === false && !s.username) { e.push('set a username when anonymous access is off'); }
  if (s.clockStart && !Number.isFinite(Date.parse(String(s.clockStart).replace(/Z$/, '') + 'Z'))) { e.push('clockStart must be a local date-time like 2026-07-13T05:00, or empty'); }
  for (const [k, [lo, hi]] of Object.entries(NUMS)) { if (!(Number.isFinite(+s[k]) && +s[k] >= lo && +s[k] <= hi)) { e.push(`${k} must be ${lo}..${hi}`); } }
  return e;
}

export async function main(overrides = {}) {
  const env = overrides.env || process.env;
  const ctx = await startSim({
    app: { id: 'bms-building', title: 'Building management system (Modbus TCP + OPC UA) simulator', protocol: 'Modbus TCP + OPC UA', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'acme-columbus-b1',
    validateAddress,
    validateSettings,
    modelFactory: (cfg, rng, sim) => new BuildingModel(cfg, rng, sim),
    meta,
    ...overrides
  });
  const modbus = await startModbus(ctx.sim, { port: overrides.protocolPort ?? +(env.PROTOCOL_PORT || 502), host: overrides.protocolHost });
  const altHosts = ['bms-building', 'localhost', '127.0.0.1', 'host.docker.internal', os.hostname(), ...String(env.OPCUA_ALT_HOSTS || '').split(',').map(x => x.trim()).filter(Boolean)];
  const opcua = await startOpcua(ctx.sim, {
    port: overrides.opcuaPort ?? +(env.OPCUA_PORT || 4840), resourcePath: env.OPCUA_PATH || '/UA/BMS', altHosts, version: pkg.version,
    advertised: [...new Set(String(env.OPCUA_ADVERTISED_ENDPOINTS || '').split(',').map(x => x.trim()).filter(Boolean))],
    pkiDir: env.PKI_DIR || path.join(path.dirname(ctx.store.file), 'pki')
  });
  console.log(`[bms-building] ${opcua.endpointUrl}`);
  const shutdown = async () => { await opcua.close(); await modbus.close(); await ctx.shutdown(); };
  return { ...ctx, server: modbus, modbus, opcua, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
