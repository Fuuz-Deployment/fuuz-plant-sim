/*
 * mtconnect-cnc — one CNC machine per process, as an MTConnect agent (PLAN.md §4.3); src/launch.mjs runs several.
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT   agent HTTP port (default: the preset's settings.port, 5000 FANUC / Mori, 8082 Haas)
 *   AGENT_BACKEND   auto (preset decides) | node | cppagent
 *   MTCAGENT_BIN    cppagent binary (default /usr/bin/mtcagent; absent → Node agent fallback)
 *   AGENT_DIR       where agent.cfg / Devices.xml are written (default /data/agent, else a temp dir)
 *   SHDR_PORT       adapter port on 127.0.0.1 (default 7878)   CPPAGENT_PORT internal agent port (default 5099)
 *   ADVERTISE_HOST / ADVERTISE_PORT   what the Device page shows clients
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import { startServer } from './server/index.mjs';
import { validateAddress, validateModel, ROLES } from './mtc/devices.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const env = process.env;
const ADVERTISE = env.ADVERTISE_HOST || 'localhost';

const SCHEMAS = ['1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.7', '1.8', '2.0', '2.1', '2.2', '2.3', '2.4', '2.5'];

export const meta = {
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
  endpoints: sim => endpointsFor(env, sim),
  notes: 'One machine per simulator. Haas presets are served by a Haas-style Node agent (schema 1.2, sender NGC, buffer 333); FANUC and Mori presets by cppagent 2.8 behind the same port, or the Node agent where cppagent is not installed. Components are edited in Protocol settings → Edit as JSON (settings.components).'
};

/* the Device page's agent URLs, from this machine's environment (src/launch.mjs gives each machine its own) */
function endpointsFor(e, sim) {
  const s = sim.cfg.settings || {};
  const p = e.ADVERTISE_PORT || e.PROTOCOL_PORT || s.port || 5000;
  const base = `http://${e.ADVERTISE_HOST || ADVERTISE}:${p}`;
  return [
    { label: 'Probe', url: `${base}/probe` },
    { label: 'Current', url: `${base}/current` },
    { label: 'Sample', url: `${base}/sample?count=100` },
    { label: 'Device path', url: `${base}/${sim.cfg.device.name}/current` }
  ];
}

export function validateSettings(s, cfg) {
  const errs = [];
  const oneOf = (k, list) => { if (s[k] !== undefined && s[k] !== '' && !list.includes(s[k])) { errs.push(`${k} must be one of ${list.join(', ')}`); } };
  oneOf('agentBackend', ['cppagent', 'node']);
  oneOf('streaming', ['allow', 'refuse']);
  oneOf('nativeCodeFormat', ['asIs', 'bareNumber']);
  if (s.schemaVersion !== undefined && !SCHEMAS.includes(String(s.schemaVersion))) { errs.push('schemaVersion must be one of ' + SCHEMAS.join(', ')); }
  if (s.port !== undefined && !(Number.isInteger(+s.port) && +s.port > 0 && +s.port < 65536)) { errs.push('port must be 1..65535'); }
  if (s.bufferSize !== undefined && !(+s.bufferSize >= 8 && +s.bufferSize <= 1 << 20)) { errs.push('bufferSize must be 8..1048576'); }
  errs.push(...validateModel(s, cfg));
  return errs;
}

export async function main(overrides = {}) {
  const e = overrides.env || env;
  const ctx = await startSim({
    app: { id: 'mtconnect-cnc', title: 'MTConnect CNC simulator', protocol: 'MTConnect', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'fanuc-0i-tf-lathe',
    validateAddress,
    validateSettings,
    meta: { ...meta, endpoints: sim => endpointsFor(e, sim) },
    ...overrides
  });
  const dataDir = e.AGENT_DIR || (fs.existsSync('/data') ? '/data/agent' : path.join(os.tmpdir(), `mtconnect-cnc-${process.pid}`));
  const server = await startServer(ctx.sim, {
    port: overrides.protocolPort ?? (e.PROTOCOL_PORT ? +e.PROTOCOL_PORT : undefined),
    host: overrides.protocolHost,
    backend: overrides.backend || e.AGENT_BACKEND || 'auto',
    bin: e.MTCAGENT_BIN,
    dataDir,
    shdrPort: e.SHDR_PORT ? +e.SHDR_PORT : (overrides.shdrPort ?? undefined),
    cppagentPort: e.CPPAGENT_PORT ? +e.CPPAGENT_PORT : undefined
  });
  return { ...ctx, server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err); process.exit(1); });
}
