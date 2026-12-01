/*
 * Open Protocol torque controller simulator: a fastening station (one nutrunner spindle) that pushes
 * a tightening result (MID 0061) to subscribed clients after every rundown. See src/server/index.mjs.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@plant-sim/sim-core';
import { startServer, SETTINGS_DEFAULTS } from './server/index.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const PROTOCOL_PORT = +(process.env.PROTOCOL_PORT || 4545);
const ADVERTISE = process.env.ADVERTISE_HOST || 'localhost';

export const meta = {
  addressFields: [
    { key: 'mid', label: 'MID', type: 'text', mono: true, placeholder: '0061', hint: 'The Open Protocol message that carries this value (0061 tightening result, 0018/0019 parameter set and batch, 0042/0043 tool)' },
    { key: 'param', label: 'Parameter id', type: 'text', mono: true, placeholder: '15', hint: 'Two-digit parameter id inside the message data (MID 0061 rev 1: 15 torque, 19 angle, 23 tightening id …)' }
  ],
  identityFields: [
    { key: 'controllerName', label: 'Controller name (MID 0002, 25 chars)', type: 'text', mono: true },
    { key: 'vendor', label: 'Vendor', type: 'text' },
    { key: 'model', label: 'Model', type: 'text' },
    { key: 'serial', label: 'Serial number', type: 'text', mono: true },
    { key: 'firmware', label: 'Firmware', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'keepAliveTimeoutS', label: 'Keep-alive timeout (s)', type: 'number', hint: `Close a client that sends nothing for this long (the spec's 15 s; 0 = never). Default ${SETTINGS_DEFAULTS.keepAliveTimeoutS}` },
    { key: 'maxClients', label: 'Max clients', type: 'number', hint: `Connections beyond this are refused. Default ${SETTINGS_DEFAULTS.maxClients}` },
    { key: 'cellId', label: 'Cell id (MID 0002 / 0061)', type: 'number' },
    { key: 'channelId', label: 'Channel id (MID 0002 / 0061)', type: 'number' }
  ],
  endpoints: () => [{ label: 'Open Protocol', url: `tcp://${ADVERTISE}:${PROTOCOL_PORT}` }],
  notes: 'Open Protocol (ASCII, NUL-terminated, 20-character header). Send MID 0001 to start, MID 0060 to subscribe to tightening results (MID 0061, acknowledge each with MID 0062) and MID 9999 at least every 15 s. Tightenings run while the device is Running and ToolEnabled is true, one every CycleTimeS.'
};

export function validateAddress(tag) {
  const a = tag.address || {};
  const errs = [];
  if (a.mid !== undefined && a.mid !== '' && !/^\d{4}$/.test(String(a.mid))) { errs.push('mid must be 4 digits, e.g. 0061'); }
  if (a.param !== undefined && a.param !== '' && !/^\d{2}$/.test(String(a.param))) { errs.push('param must be 2 digits, e.g. 15'); }
  return errs;
}

export async function main(overrides = {}) {
  const ctx = await startSim({
    app: { id: 'openprotocol-torque', title: 'Open Protocol torque controller simulator', protocol: 'Open Protocol', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'fastening-station',
    validateAddress,
    meta,
    ...overrides
  });
  const server = await startServer(ctx.sim, { port: overrides.protocolPort ?? PROTOCOL_PORT });
  return { ...ctx, server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
