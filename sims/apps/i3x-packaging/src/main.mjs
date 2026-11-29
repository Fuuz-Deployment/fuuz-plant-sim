/*
 * i3x-packaging — a CESMII i3X 1.0 server over a simulated packaging line (README.md, PROTOCOL.md).
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT     i3X HTTP port (default: settings.port, 8000)
 *   I3X_AUTH_TOKEN    require "Authorization: Bearer <token>" on everything but /info (overrides settings.authToken)
 *   ADVERTISE_HOST / ADVERTISE_PORT   what the Device page shows clients
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@plant-sim/sim-core';
import { startServer } from './server/index.mjs';
import { validateAddress, validateModel } from './i3x/space.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const env = process.env;
const ADVERTISE = env.ADVERTISE_HOST || 'localhost';

export const meta = {
  addressFields: [
    { key: 'elementId', label: 'elementId', type: 'text', placeholder: 'cbus-l3-filler-speed', hint: 'Unique, persistent; default: the tag id' },
    { key: 'parentId', label: 'Parent (composition)', type: 'text', placeholder: 'cbus-l3-filler', hint: 'An object in settings.objects with isComposition true' },
    { key: 'attribute', label: 'Attribute', type: 'text', placeholder: 'speed', hint: "Property name in the parent's composed value" },
    { key: 'typeElementId', label: 'Type', type: 'text', placeholder: 'analog-value-type', hint: 'A scalar object type; default by data type' }
  ],
  identityFields: [
    { key: 'serverName', label: 'Server name (/info)', type: 'text' },
    { key: 'serverVersion', label: 'Server version (/info)', type: 'text', mono: true },
    { key: 'vendor', label: 'Vendor', type: 'text' },
    { key: 'product', label: 'Product', type: 'text' }
  ],
  settingsFields: [
    { key: 'port', label: 'i3X port', type: 'number', hint: 'PROTOCOL_PORT overrides' },
    { key: 'basePath', label: 'Base path', type: 'text', mono: true, hint: 'The spec requires /v1' },
    { key: 'authToken', label: 'Bearer token', type: 'text', mono: true, hint: 'Empty = no auth (I3X_AUTH_TOKEN overrides)' },
    { key: 'writeMode', label: 'PUT /objects/value', type: 'select', options: [{ value: 'override', label: 'override: any value (simulated ones move on)' }, { value: 'writable', label: 'writable only (others 403)' }] },
    { key: 'historyWrites', label: 'PUT /objects/history', type: 'select', options: [{ value: 'on', label: 'on: into its own in-memory history' }, { value: 'off', label: 'off (501)' }] },
    { key: 'stream', label: 'SSE streaming', type: 'select', options: [{ value: 'allow', label: 'allow' }, { value: 'refuse', label: 'refuse (501, clients must sync)' }] },
    { key: 'historyMinutes', label: 'History kept (min)', type: 'number' },
    { key: 'historyMaxPoints', label: 'History points per element', type: 'number' },
    { key: 'queueLimit', label: 'Subscription queue limit', type: 'number', hint: 'Updates; overflow drops the oldest and sync answers 206' },
    { key: 'subscriptionTtlS', label: 'Subscription TTL (s)', type: 'number' }
  ],
  endpoints: sim => {
    const s = sim.cfg.settings || {};
    const p = env.ADVERTISE_PORT || env.PROTOCOL_PORT || s.port || 8000;
    const base = `http://${ADVERTISE}:${p}${s.basePath || '/v1'}`;
    return [
      { label: 'Info', url: `${base}/info` },
      { label: 'Root objects', url: `${base}/objects?root=true` },
      { label: 'All objects (metadata)', url: `${base}/objects?includeMetadata=true` },
      { label: 'Object types', url: `${base}/objecttypes` }
    ];
  },
  notes: 'CESMII i3X 1.0 (tag 1.0.0). Leaf tags are the data points; namespaces, object types, relationship types and the equipment hierarchy are edited in Protocol settings → Edit as JSON (settings.objects, settings.objectTypes …).'
};

export function validateSettings(s, cfg) {
  const errs = [];
  if (s.port !== undefined && !(Number.isInteger(+s.port) && +s.port > 0 && +s.port < 65536)) { errs.push('port must be 1..65535'); }
  if (s.stream !== undefined && !['allow', 'refuse'].includes(s.stream)) { errs.push('stream must be allow or refuse'); }
  if (s.historyWrites !== undefined && !['on', 'off'].includes(s.historyWrites)) { errs.push('historyWrites must be on or off'); }
  if (s.writeMode !== undefined && !['override', 'writable'].includes(s.writeMode)) { errs.push('writeMode must be override or writable'); }
  if (s.basePath !== undefined && !/^\/[A-Za-z0-9/_-]*$/.test(String(s.basePath))) { errs.push('basePath must start with /'); }
  for (const k of ['historyMinutes', 'historyMaxPoints', 'queueLimit', 'subscriptionTtlS']) { if (s[k] !== undefined && !(+s[k] > 0)) { errs.push(`${k} must be > 0`); } }
  if (s.authToken !== undefined && typeof s.authToken !== 'string') { errs.push('authToken must be a string'); }
  errs.push(...validateModel(s, cfg));
  return errs;
}

export async function main(overrides = {}) {
  const ctx = await startSim({
    app: { id: 'i3x-packaging', title: 'i3X packaging line simulator', protocol: 'CESMII i3X 1.0', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'packaging-line-3',
    validateAddress,
    validateSettings,
    meta,
    ...overrides
  });
  const e = overrides.env || env;
  const server = await startServer(ctx.sim, {
    port: overrides.protocolPort ?? (e.PROTOCOL_PORT ? +e.PROTOCOL_PORT : undefined),
    host: overrides.protocolHost,
    env: e
  });
  return { ...ctx, server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err); process.exit(1); });
}
