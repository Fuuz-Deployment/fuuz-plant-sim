/*
 * modbus-energy — energy equipment on Modbus TCP (README.md, PROTOCOL.md):
 *   preset schneider-link150-pm5560   a Link150 gateway with four PowerLogic PM5560 meters on its RS-485 bus
 *   preset abb-acs880-fena21          an ABB ACS880 drive with an FENA-21 Modbus/TCP adapter
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT   Modbus TCP port (default 502)      ADVERTISE_HOST / ADVERTISE_PORT   shown on the Device page
 * main(overrides) takes overrides.env instead of process.env; src/launch.mjs runs several devices in one process.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import { startServer } from './server/index.mjs';
import { validateAddress, TABLES, NA } from './map.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
/* the Device page endpoint, from one instance's environment (src/launch.mjs runs several in one process) */
const endpointsFor = env => () => [{ label: 'Modbus TCP', url: `tcp://${env.ADVERTISE_HOST || 'localhost'}:${env.ADVERTISE_PORT || env.PROTOCOL_PORT || 502}` }];

export const meta = {
  addressFields: [
    { key: 'unit', label: 'Unit id', type: 'number', hint: 'Serial slave address behind the gateway (1..247)' },
    { key: 'table', label: 'Table', type: 'select', options: [...TABLES, 'internal'].map(t => ({ value: t, label: { holdingRegister: 'Holding register (FC3/6/16)', inputRegister: 'Input register (FC4)', coil: 'Coil (FC1/5/15)', discreteInput: 'Discrete input (FC2)', internal: 'Internal (not on Modbus)' }[t] })) },
    { key: 'address', label: 'Address (0-based)', type: 'number', hint: 'What the client sends; device register lists usually number from 1 (register = address + 1)' },
    { key: 'format', label: 'Format', type: 'select', options: [...Object.keys(NA), 'string'] },
    { key: 'words', label: 'String words', type: 'number' },
    { key: 'scale', label: 'Scale', type: 'number', hint: 'raw = value × scale (integer formats)' }
  ],
  identityFields: [
    { key: 'vendor', label: 'Vendor', type: 'text' },
    { key: 'model', label: 'Model', type: 'text' },
    { key: 'serial', label: 'Serial number', type: 'text', mono: true },
    { key: 'firmware', label: 'Firmware', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'mode', label: 'Mode', type: 'select', options: [{ value: 'gateway', label: 'Ethernet-to-serial gateway (many units)' }, { value: 'device', label: 'Single device' }] },
    { key: 'serialBaud', label: 'RS-485 baud (gateway)', type: 'number', hint: 'Sets the time each request holds the bus' },
    { key: 'serialTimeoutMs', label: 'Serial timeout (ms)', type: 'number', hint: 'How long before 0x0B for a silent unit' },
    { key: 'missingUnit', label: 'Unconfigured unit id', type: 'select', options: [{ value: 'exception0B', label: 'exception 0B after the timeout' }, { value: 'exception0A', label: 'exception 0A at once' }, { value: 'silent', label: 'no reply' }] },
    { key: 'unitIdPolicy', label: 'Unit id (device mode)', type: 'select', options: [{ value: 'any', label: 'answer any unit id' }, { value: 'strict', label: 'only its own (ignore others)' }] },
    { key: 'maxConnections', label: 'Max connections', type: 'number' },
    { key: 'connectionLimit', label: 'When full', type: 'select', options: [{ value: 'refuse', label: 'refuse the new one' }, { value: 'closeOldest', label: 'close the oldest' }] },
    { key: 'idleTimeoutS', label: 'Idle timeout (s, 0 = none)', type: 'number' },
    { key: 'fc43', label: 'FC43 device identification', type: 'bool' }
  ],
  endpoints: endpointsFor(process.env),
  notes: 'Units (meters / drives) are edited in Protocol settings → Edit as JSON (settings.units: unit, name, wordOrder, unmapped, partialWrite, present, identity). Set a unit present: false to unplug it from the RS-485 bus (exception 0B).'
};

export function validateSettings(s) {
  const errs = [];
  const oneOf = (k, list) => { if (s[k] !== undefined && !list.includes(s[k])) { errs.push(`${k} must be one of ${list.join(', ')}`); } };
  oneOf('mode', ['gateway', 'device']);
  oneOf('missingUnit', ['exception0B', 'exception0A', 'silent']);
  oneOf('unitIdPolicy', ['any', 'strict']);
  oneOf('connectionLimit', ['refuse', 'closeOldest']);
  for (const k of ['serialBaud', 'serialTimeoutMs', 'maxConnections']) { if (s[k] !== undefined && !(+s[k] > 0)) { errs.push(`${k} must be > 0`); } }
  const units = s.units;
  if (units !== undefined) {
    if (!Array.isArray(units) || !units.length) { errs.push('units must be a non-empty array'); return errs; }
    const seen = new Set();
    for (const [i, u] of units.entries()) {
      if (!(Number.isInteger(+u?.unit) && +u.unit >= 1 && +u.unit <= 247)) { errs.push(`units[${i}].unit must be 1..247`); continue; }
      if (seen.has(+u.unit)) { errs.push(`units: duplicate unit ${u.unit}`); }
      seen.add(+u.unit);
      if (u.wordOrder !== undefined && !['highFirst', 'lowFirst'].includes(u.wordOrder)) { errs.push(`units[${i}].wordOrder must be highFirst or lowFirst`); }
      if (u.unmapped !== undefined && !['zero', 'ffff', 'exception'].includes(u.unmapped)) { errs.push(`units[${i}].unmapped must be zero, ffff or exception`); }
      if (u.partialWrite !== undefined && !['merge', 'exception'].includes(u.partialWrite)) { errs.push(`units[${i}].partialWrite must be merge or exception`); }
    }
  }
  return errs;
}

export async function main(overrides = {}) {
  const env = overrides.env || process.env;
  const ctx = await startSim({
    app: { id: 'modbus-energy', title: 'Modbus energy simulator', protocol: 'Modbus TCP', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'schneider-link150-pm5560',
    validateAddress,
    validateSettings,
    meta: { ...meta, endpoints: endpointsFor(env) },
    ...overrides
  });
  const server = await startServer(ctx.sim, { port: overrides.protocolPort ?? +(env.PROTOCOL_PORT || 502), host: overrides.protocolHost });
  return { ...ctx, server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
