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
 * (decoded by src/schemas.ts when main() starts: a bad value stops the start with a message)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { SimContext, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { startServer as startModbus } from './modbus/server.ts';
import type { ModbusServer } from './modbus/server.ts';
import { startOpcua } from './opcua/server.ts';
import type { BmsOpcuaServer } from './opcua/server.ts';
import { BuildingModel } from './building.ts';
import { validateAddress as validateModbus, TABLES } from './modbus/map.ts';
import { REGISTER_TYPES } from './modbus/encoding.ts';
import { decodeEnv, pathErrors, settingsErrors } from './schemas.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const TABLE_LABELS = { coil: 'Coil (0x, FC1/5/15)', discrete: 'Discrete input (1x, FC2)', input: 'Input register (3x, FC4)', holding: 'Holding register (4x, FC3/6/16)' };

/* a tag may have a Modbus address (table + address), an OPC UA browse path, or both */
export function validateAddress(tag: Tag, ctx: { tags?: readonly Tag[] } = {}): string[] {
  const a = tag.address || {};
  const errs = pathErrors(a);
  if (a['table'] !== undefined && a['table'] !== '') {
    const others = (ctx.tags || []).filter(o => o.address?.['table']);
    errs.push(...validateModbus(tag, { ...ctx, tags: others }));
  }
  return errs;
}

export const meta = {
  addressFields: [
    { key: 'path', label: 'OPC UA browse path', type: 'text', placeholder: 'AHU-1/SupplyAirTemp', hint: 'Under Objects/<enterprise>/<site>; also the string node id ns=1;s=<enterprise>/<site>/<path>' },
    { key: 'table', label: 'Modbus table', type: 'select', options: [{ value: '', label: '(not on Modbus)' }, ...TABLES.map(t => ({ value: t, label: TABLE_LABELS[t] }))] },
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
  /* read when the Device page asks, from the process environment (as before) */
  endpoints: () => {
    const e = decodeEnv(process.env);
    return [
      { label: 'Modbus TCP', url: `${e.advertiseHost}:${e.advertisePort}  (unit 1)` },
      { label: 'OPC UA', url: `opc.tcp://${e.advertiseHost}:${e.advertiseOpcuaPort}${e.resourcePath}` }
    ];
  },
  notes: 'Building automation controller. Modbus wire addresses are 0-based; 32-bit values high word first. Input registers 0 building + weather, 100 AHU-1, 150 AHU-2, 200 + 20·i zones, 400 central plant, 500 lighting, 600 meters; holding 0+ setpoints and schedule; discrete 0+ status; coils 0+ commands, 10+ zone overrides, 20+ lighting overrides. OPC UA: ns=1;s=<enterprise>/<site>/<path>, security None + anonymous by default.'
};

/* the settings errors ([] when valid): the saved settings over the defaults, each value checked */
export function validateSettings(raw: Record<string, unknown> | null | undefined): string[] { return settingsErrors(raw); }

export type MainOverrides = Partial<StartSimOptions> & { protocolPort?: number; protocolHost?: string; opcuaPort?: number };
export type MainContext = SimContext & { server: ModbusServer; modbus: ModbusServer; opcua: BmsOpcuaServer };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  const env = decodeEnv(overrides.env || process.env);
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
  const modbus = await startModbus(ctx.sim, { port: overrides.protocolPort ?? env.protocolPort, host: overrides.protocolHost });
  const altHosts = ['bms-building', 'localhost', '127.0.0.1', 'host.docker.internal', os.hostname(), ...env.altHosts];
  const opcua = await startOpcua(ctx.sim, {
    port: overrides.opcuaPort ?? env.opcuaPort, resourcePath: env.resourcePath, altHosts, version: pkg.version,
    advertised: env.advertised,
    pkiDir: env.pkiDir || path.join(path.dirname(ctx.store.file), 'pki')
  });
  console.log(`[bms-building] ${opcua.endpointUrl}`);
  const shutdown = async () => { await opcua.close(); await modbus.close(); await ctx.shutdown(); };
  return { ...ctx, server: modbus, modbus, opcua, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => { console.error(e); process.exit(1); });
}
