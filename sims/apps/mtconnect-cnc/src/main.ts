/*
 * mtconnect-cnc — one CNC machine per process, as an MTConnect agent; src/launch.ts runs several.
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT   agent HTTP port (default: the preset's settings.port, 5000 FANUC / Mori, 8082 Haas)
 *   AGENT_BACKEND   auto (preset decides) | node | cppagent
 *   MTCAGENT_BIN    cppagent binary (default /usr/bin/mtcagent; absent → Node agent fallback)
 *   AGENT_DIR       where agent.cfg / Devices.xml are written (default /data/agent, else a temp dir)
 *   SHDR_PORT       adapter port on 127.0.0.1 (default 7878)   CPPAGENT_PORT internal agent port (default 5099)
 *   ADVERTISE_HOST / ADVERTISE_PORT   what the Device page shows clients
 * main(overrides) takes overrides.env instead of process.env. The env, settings, tag addresses and the agent's
 * query parameters are decoded by Effect Schemas (src/schemas.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { ApiMeta, Endpoint, EnvInput, Settings, SimConfig, SimContext, Simulator, StartSimOptions } from '@fuuz-sims/sdk';
import { startServer } from './server/index.ts';
import type { CncServer } from './server/index.ts';
import { validateAddress, validateModel, ROLES } from './mtc/devices.ts';
import { decodeEnv, settingsErrors, SCHEMAS } from './schemas.ts';
import type { CncEnv } from './schemas.ts';
import { equipment } from './equipment.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const meta: ApiMeta = {
  addressFields: [
    { key: 'dataItemId', label: 'DataItem id', type: 'text', placeholder: 'Xact', hint: 'Unique in the device; also the SHDR key' },
    { key: 'component', label: 'Component id', type: 'text', placeholder: 'x', hint: "From settings.components, or 'device'" },
    { key: 'category', label: 'Category', type: 'select', options: ['SAMPLE', 'EVENT', 'CONDITION'] },
    { key: 'type', label: 'Type', type: 'text', placeholder: 'POSITION', hint: 'MTConnect type, e.g. EXECUTION, PATH_FEEDRATE, x:COOLANT' },
    { key: 'subType', label: 'Sub type', type: 'text', placeholder: 'ACTUAL' },
    { key: 'name', label: 'Name', type: 'text', mono: false },
    { key: 'units', label: 'Units', type: 'text', placeholder: 'MILLIMETER' },
    { key: 'nativeUnits', label: 'Native units', type: 'text' },
    { key: 'source', label: 'Source text', type: 'text', mono: false, hint: 'Haas puts a description in <Source>' },
    { key: 'role', label: 'Role', type: 'select', options: ROLES.map(r => ({ value: r, label: r || '(none: generator drives it)' })), hint: 'Values the machine model drives' },
    { key: 'unavailable', label: 'Always UNAVAILABLE', type: 'select', options: [{ value: '', label: 'no' }, { value: 'true', label: 'yes' }] }
  ],
  identityFields: [
    { key: 'deviceId', label: 'Device id', type: 'text', mono: true },
    { key: 'uuid', label: 'UUID', type: 'text', mono: true, hint: 'Haas uses 000 on every machine' },
    { key: 'manufacturer', label: 'Manufacturer', type: 'text' },
    { key: 'model', label: 'Model', type: 'text' },
    { key: 'serialNumber', label: 'Serial number', type: 'text', mono: true },
    { key: 'station', label: 'Station', type: 'text' },
    { key: 'softwareVersion', label: 'Software version (Haas)', type: 'text', mono: true },
    { key: 'machineType', label: 'Machine type (Haas)', type: 'text' },
    { key: 'netshareHostname', label: 'Netshare host name (Haas)', type: 'text', mono: true },
    { key: 'sampleInterval', label: 'Sample interval (ms)', type: 'number' }
  ],
  settingsFields: [
    { key: 'agentBackend', label: 'Agent', type: 'select', options: [{ value: 'cppagent', label: 'cppagent 2.8 (FANUC / Mori)' }, { value: 'node', label: 'Node agent (Haas-style)' }], hint: 'Applies on restart' },
    { key: 'port', label: 'Agent port', type: 'number', hint: '5000 FANUC / Mori, 8082 Haas (PROTOCOL_PORT overrides)' },
    { key: 'schemaVersion', label: 'Schema version', type: 'select', options: SCHEMAS },
    { key: 'sender', label: 'Header sender', type: 'text', mono: true },
    { key: 'headerVersion', label: 'Header version (Node agent)', type: 'text', mono: true, hint: 'Haas: 1.2.0.1.2' },
    { key: 'bufferSize', label: 'Buffer size', type: 'number', hint: 'Haas: 333; cppagent rounds up to 2^n' },
    { key: 'streaming', label: 'interval= streams (Node agent)', type: 'select', options: [{ value: 'allow', label: 'allow' }, { value: 'refuse', label: 'refuse (close the connection)' }] },
    { key: 'disableAgentDevice', label: 'Hide the Agent device (cppagent)', type: 'bool' },
    { key: 'nativeCodeFormat', label: 'Condition nativeCode', type: 'select', options: [{ value: 'asIs', label: 'alarm code as is' }, { value: 'bareNumber', label: 'bare number (FANUC reference adapter: 500)' }] },
    { key: 'defaultCondition', label: 'Default condition tag', type: 'text', mono: true },
    { key: 'alarmTextIdle', label: 'Alarm text when clear', type: 'text', hint: 'Haas aalarms: OK' },
    { key: 'alarmState', label: 'Device state held during a fault', type: 'text' },
    { key: 'recoverState', label: 'State after the fault clears', type: 'text' },
    { key: 'executionWhenStopped', label: 'Execution when stopped', type: 'text', mono: true }
  ],
  /* process.env's endpoints; main() puts in the ones of the machine it starts */
  endpoints: sim => endpointsFor(decodeEnv(process.env), sim),
  notes: 'One machine per simulator. Haas presets are served by a Haas-style Node agent (schema 1.2, sender NGC, buffer 333); FANUC and Mori presets by cppagent 2.8 behind the same port, or the Node agent where cppagent is not installed. Components are edited in Protocol settings → Edit as JSON (settings.components).'
};

/* the Device page's agent URLs, from this machine's environment (src/launch.ts gives each machine its own) */
function endpointsFor(e: CncEnv, sim: Simulator): Endpoint[] {
  const s = sim.cfg.settings || {};
  const p = e.advertisePort || s['port'] || 5000;
  const base = `http://${e.advertiseHost || decodeEnv({ ADVERTISE_HOST: process.env['ADVERTISE_HOST'] }).advertiseHost || 'localhost'}:${String(p)}`;
  return [
    { label: 'Probe', url: `${base}/probe` },
    { label: 'Current', url: `${base}/current` },
    { label: 'Sample', url: `${base}/sample?count=100` },
    { label: 'Device path', url: `${base}/${sim.cfg.device.name}/current` }
  ];
}

/* the protocol settings and the components: the messages of every bad value, [] when valid */
export function validateSettings(s: Settings, cfg?: Partial<SimConfig>): string[] {
  return [...settingsErrors(s), ...validateModel(s, cfg)];
}

export type MainOverrides = Partial<StartSimOptions> & {
  env?: EnvInput | null | undefined;
  protocolPort?: number;
  protocolHost?: string;
  backend?: string;
  shdrPort?: number;
};
export type MainContext = SimContext & { server: CncServer };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  const e = decodeEnv(overrides.env || process.env);
  const ctx = await startSim({
    app: { id: 'mtconnect-cnc', title: 'MTConnect CNC simulator', protocol: 'MTConnect', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'fanuc-0i-tf-lathe',
    validateAddress,
    validateSettings,
    meta: { ...meta, endpoints: sim => endpointsFor(e, sim) },
    equipment,
    ...overrides
  });
  const dataDir = e.agentDir || (fs.existsSync('/data') ? '/data/agent' : path.join(os.tmpdir(), `mtconnect-cnc-${process.pid}`));
  const server = await startServer(ctx.sim, {
    port: overrides.protocolPort ?? e.protocolPort,
    host: overrides.protocolHost,
    backend: overrides.backend || e.backend,
    bin: e.bin,
    dataDir,
    shdrPort: e.shdrPort ?? overrides.shdrPort,
    cppagentPort: e.cppagentPort
  });
  return { ...ctx, server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => { console.error(err); process.exit(1); });
}
