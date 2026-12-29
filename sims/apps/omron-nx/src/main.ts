/*
 * Omron controller simulator: NX102 / NJ501 (Sysmac, built-in OPC UA server + a Modbus TCP server
 * program), NX1P2 and CP2E (Modbus TCP server program / function block only) personas running a
 * flow-wrapper cell. See ../README.md and ../PROTOCOL.md.
 * One controller per process; src/launch.ts runs several (INSTANCES).
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   MODBUS_PORT (502)                       ADVERTISE_HOST / ADVERTISE_MODBUS_PORT  shown on the Device page
 *   OPCUA_PORT (4840)  OPCUA_ADVERTISE_PORT  OPCUA_ALT_HOSTS  OPCUA_ADVERTISED_ENDPOINTS   PKI_DIR
 *   OPCUA_ANONYMOUS=true|false (OPCUA_ANONYMOUS_ROLE)
 * main(overrides) takes overrides.env instead of process.env. The env, settings and tag addresses are
 * decoded by Effect Schemas (src/schemas.ts): a bad env value stops the start with a message.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { ApiMeta, EnvInput, Settings, SimContext, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { OMRON_TYPES, defaultOmronType } from './omron/types.ts';
import { spanOf, areaSizes } from './omron/memory.ts';
import { startModbus, modbusEnabled } from './modbus/server.ts';
import type { ModbusServer } from './modbus/server.ts';
import { startOpcua, opcuaEnabled } from './opcua/index.ts';
import type { NxOpcuaServer } from './opcua/index.ts';
import { FlowWrapper } from './flowwrap.ts';
import { FAMILIES, SETTINGS_DEFAULTS, decodeAt, decodeEnv, flagErrors, settingsErrors, settingsOf, typeError, varErrors } from './schemas.ts';
import type { OmronSettings } from './schemas.ts';
import { equipment } from './equipment.ts';

export { FAMILIES, SETTINGS_DEFAULTS };

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const meta: ApiMeta = {
  addressFields: [
    { key: 'var', label: 'Global variable', type: 'text', mono: true, placeholder: 'FW_PackRate', hint: 'Published to OPC UA as ns=4;s=<name> under GlobalVars' },
    { key: 'type', label: 'Omron data type', type: 'select', options: ['', ...Object.keys(OMRON_TYPES)], hint: 'Empty = from the data type (REAL for float32 …)' },
    { key: 'at', label: 'AT address', type: 'text', mono: true, placeholder: 'D100 / W0.03', hint: 'Memory used for CJ-series Units: D n = holding register n, W w.b = coil 16·w+b. Empty = not on Modbus' },
    { key: 'publish', label: 'Network Publish', type: 'select', options: [{ value: '', label: 'Publish (Input / Output / Publish Only)' }, { value: 'false', label: 'Do not publish' }] },
    { key: 'constant', label: 'Constant', type: 'select', options: [{ value: '', label: 'Off (OPC UA read / write)' }, { value: 'true', label: 'On (OPC UA read only)' }] }
  ],
  identityFields: [
    { key: 'model', label: 'CPU Unit model', type: 'text', mono: true, hint: 'NX102-9000, NJ501-1500, NX1P2-9024DT, CP2E-N30DT-D' },
    { key: 'unitVersion', label: 'Unit version', type: 'text', mono: true, hint: 'e.g. 1.68' },
    { key: 'serial', label: 'Lot / serial number', type: 'text', mono: true },
    { key: 'ip', label: 'Built-in port 1 IP (display)', type: 'text', mono: true },
    { key: 'project', label: 'Project', type: 'text' }
  ],
  settingsFields: [
    { key: 'family', label: 'CPU family', type: 'select', options: FAMILIES.map(f => ({ value: f, label: f })) },
    { key: 'opcua', label: 'OPC UA server', type: 'bool', hint: 'NJ501 / NX102 personas only; NX1P2 and CP2E have none' },
    { key: 'anonymous', label: 'Anonymous login', type: 'bool', hint: 'Prohibit by default from unit 1.43' },
    { key: 'anonymousRole', label: 'Anonymous acts as', type: 'select', options: [{ value: 'Observer', label: 'Observer (read only, unit 1.62+)' }, { value: 'Administrator', label: 'Administrator (older units)' }] },
    { key: 'clientCertificates', label: 'Client certificates', type: 'select', options: [{ value: 'auto', label: 'Trust any (simulator default)' }, { value: 'trusted', label: 'Trusted list only (real CPU)' }] },
    { key: 'expandArrays', label: 'Expand nodes for array elements', type: 'bool' },
    { key: 'maxSessions', label: 'Max OPC UA sessions', type: 'number', hint: '5 on NJ501 / NX102' },
    { key: 'modbus', label: 'Modbus TCP server program', type: 'bool' },
    { key: 'maxConnections', label: 'Modbus server instances', type: 'number', hint: 'Connections beyond are refused' },
    { key: 'unitIdPolicy', label: 'Unit id', type: 'select', options: [{ value: 'any', label: 'Answer any unit id' }, { value: 'strict', label: 'Only the unit id below' }] },
    { key: 'unitId', label: 'Unit id', type: 'number' },
    { key: 'inputTables', label: 'FC02 / FC04', type: 'select', options: [{ value: 'none', label: 'Not served (exception 01)' }, { value: 'mirror', label: 'Mirror W bits / D words' }] },
    { key: 'whenStopped', label: 'Modbus in PROGRAM mode / major fault', type: 'select', options: [{ value: 'silent', label: 'No reply (program not executing)' }, { value: 'serve', label: 'Answer anyway' }] },
    { key: 'dmWords', label: 'DM Area words', type: 'number' },
    { key: 'wrWords', label: 'Work Area words', type: 'number' }
  ],
  notes: 'Omron controller with a flow-wrapper program. OPC UA (NJ/NX): opc.tcp://<ip>:4840/, global variables as ns=4;s=<Name> under Objects > DeviceSet > Configuration > Resources > <Controller> > GlobalVars; user name login (anonymous prohibited by default), Basic256Sha256 / Aes policies. Modbus TCP: holding register n = Dn, coil n = W(n/16).(n%16), 32-bit values lower word first, any unit id. PROGRAM mode and major faults stop the program: OPC UA keeps answering (DeviceStatus), Modbus stops replying.'
};

/*
 * A tag's address: the Omron type (ends the check), the data type it needs, the variable name, the AT address
 * (a bad one ends the check) with its area range and overlaps, then publish / constant. Same messages and order as before.
 */
export function validateAddress(tag: Tag, ctx: { tags?: readonly Tag[]; settings?: Settings } = {}): string[] {
  const a = tag.address || {};
  const e: string[] = [];
  const type = (a['type'] || defaultOmronType(tag.dataType)) as string;
  const bad = typeError(type);
  if (bad) { return [bad]; }
  const core = (OMRON_TYPES[type] as { core: string[] }).core;
  if (!core.includes(tag.dataType)) { e.push(`Omron type ${type} needs dataType ${core.join(' / ')}, not ${tag.dataType}`); }
  e.push(...varErrors(a));
  const at = decodeAt(a);
  if (!at.ok) { return [...e, at.error]; }
  const p = at.value;
  if (p) {
    if (type === 'STRING') { e.push('STRING variables have no AT address here (not on Modbus)'); }
    if (p.bit !== null && type !== 'BOOL') { e.push('a bit address (.bb) is for BOOL only'); }
    if (type === 'BOOL' && p.bit === null) { e.push('BOOL needs a bit address, e.g. W0.03'); }
    const size = areaSizes(ctx.settings || {});
    const sp = spanOf(tag);
    if (sp && sp.to >= size[sp.area]) { e.push(`${a['at']} .. ${sp.area}${sp.to} is beyond ${sp.area}${size[sp.area] - 1}`); }
    if (sp && !e.length) {
      for (const o of ctx.tags || []) {
        const os = spanOf(o);
        if (!os || os.area !== sp.area) { continue; }
        if (sp.type === 'BOOL' && os.type === 'BOOL') { if ((sp.bitFrom as number) <= (os.bitTo as number) && (os.bitFrom as number) <= (sp.bitTo as number)) { e.push(`overlaps ${o.id} (same bits)`); break; } continue; }
        if (sp.type === 'BOOL' || os.type === 'BOOL') { continue; }   /* a BOOL may sit on a bit of a word variable */
        if (sp.from <= os.to && os.from <= sp.to) { e.push(`overlaps ${o.id} (${sp.area}${Math.max(sp.from, os.from)})`); break; }
      }
    }
  }
  e.push(...flagErrors(a));
  return e;
}

/* the settings errors ([] when valid): the saved settings over the defaults, each value checked */
export function validateSettings(raw: Settings | null | undefined): string[] { return settingsErrors(raw); }

export type MainOverrides = Partial<StartSimOptions> & { env?: EnvInput | null | undefined; modbusPort?: number; opcuaPort?: number; protocolHost?: string };
export type MainContext = SimContext & { program: FlowWrapper; modbus: ModbusServer; opcua: NxOpcuaServer; server: ModbusServer };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  const env = decodeEnv(overrides.env || process.env);
  let simRef: SimContext['sim'] | null = null;
  const settings = (): OmronSettings => settingsOf(simRef?.cfg.settings || {});
  const ctx = await startSim({
    app: { id: 'omron-nx', title: 'Omron NJ/NX / CP2E simulator', protocol: 'OPC UA + Modbus TCP', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'omron-nx102-9000',
    validateAddress,
    validateSettings,
    meta: {
      ...meta,
      endpoints: sim => {
        const s = settingsOf(sim.cfg.settings);
        return [
          ...(opcuaEnabled(s) ? [{ label: `OPC UA (${(s.securityPolicies as string[]).join(', ')}; ${s.anonymous ? 'anonymous or user' : 'user name'})`, url: `opc.tcp://${env.advertiseHost}:${env.advertiseOpcuaPort}/` }] : []),
          ...(modbusEnabled(s) ? [{ label: 'Modbus TCP (holding = D, coils = W bits)', url: `${env.advertiseHost}:${env.advertiseModbusPort}  (any unit id)` }] : [])
        ];
      }
    },
    equipment,
    ...overrides
  });
  simRef = ctx.sim;
  /* Anonymous login, set by the deployment: OPCUA_ANONYMOUS=true|false.
     The role stays settings.anonymousRole unless OPCUA_ANONYMOUS_ROLE says otherwise. */
  if (opcuaEnabled(ctx.sim.cfg.settings) && env.anonymous !== null) {
    ctx.sim.setSettings({ anonymous: env.anonymous, ...(env.anonymousRole ? { anonymousRole: env.anonymousRole } : {}) });
  }
  const program = new FlowWrapper(ctx.sim);
  let modbus: ModbusServer | null = null, opcua: NxOpcuaServer | null = null;
  const shutdown = async () => { program.close(); await opcua?.close(); await modbus?.close(); await ctx.shutdown(); };
  const failed = async (e: unknown): Promise<never> => { await shutdown(); throw e; };
  modbus = await startModbus(ctx.sim, settings, { port: overrides.modbusPort ?? env.modbusPort, host: overrides.protocolHost }).catch(failed);
  opcua = await startOpcua(ctx.sim, {
    port: overrides.opcuaPort ?? env.opcuaPort, host: overrides.protocolHost, version: pkg.version, settings,
    controller: () => program.status(),
    altHosts: [...new Set([os.hostname(), 'localhost', '127.0.0.1', 'host.docker.internal', ...env.altHosts])],
    advertised: env.advertised,
    pkiDir: env.pkiDir || path.join(path.dirname(ctx.store.file), 'pki')
  }).catch(failed);
  return { ...ctx, program, modbus, opcua, server: modbus, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => { console.error(e); process.exit(1); });
}
