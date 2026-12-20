/*
 * ecoat-line: the e-coat paint line (pretreatment and electrocoat dip tanks on a hoist schedule, cure
 * oven) on OPC UA, ported from the original e-coat module onto the shared core.
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT     OPC UA port                        (default 4870, what the MES device ecoatSimOpcua uses)
 *   OPCUA_PATH        endpoint resource path             (default /UA/PlantSim)
 *   OPCUA_ALT_HOSTS   extra host names / IPs clients may use, comma list (added to the defaults)
 *   OPCUA_ADVERTISED_ENDPOINTS  extra endpoint URLs to advertise (e.g. behind a port forward), comma list
 *   ADVERTISE_HOST / ADVERTISE_PORT  the endpoint shown on the Device page (default localhost:4870)
 *   PKI_DIR           certificate store                  (default <dir of STATE_FILE>/pki)
 * TIME_FACTOR on first boot is the original's --speed (it is also the SimSpeed node).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import { startServer } from './server/index.mjs';
import { LineRuntime } from './engine/runtime.mjs';
import { BASE, CORE_TO_UA } from './engine/line.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const DEFAULT_PORT = 4870;
export const DEFAULT_PATH = '/UA/PlantSim';
const SIGNAL_TYPES = ['Measurement', 'State', 'Text', 'Alarm', 'Speed', 'CountTotal', 'CountGood'];

export const meta = {
  addressFields: [
    { key: 'path', label: 'Browse path / node id', type: 'text', placeholder: BASE + '/MOCK-ECOAT-DIP/<module>/<Signal>', hint: 'Under Objects; also the string node id ns=1;s=<path>. A process signal\'s path makes the line drive the tag.' },
    { key: 'signalType', label: 'Platform signal type', type: 'select', options: SIGNAL_TYPES.map(v => ({ value: v, label: v })), hint: 'Published in the tag spec (/api/ecoat/spec) for the MES edge mapping' }
  ],
  identityFields: [
    { key: 'productName', label: 'Product name (BuildInfo)', type: 'text' },
    { key: 'manufacturerName', label: 'Manufacturer (BuildInfo)', type: 'text' },
    { key: 'softwareVersion', label: 'Software version', type: 'text', mono: true },
    { key: 'buildNumber', label: 'Build number', type: 'text', mono: true },
    { key: 'productUri', label: 'Product URI', type: 'text', mono: true },
    { key: 'applicationUri', label: 'Application URI (namespace 1)', type: 'text', mono: true, hint: 'Node ids use the index ns=1, so changing the URI does not move them' }
  ],
  settingsFields: [
    { key: 'security', label: 'Security', type: 'select', options: [{ value: 'none', label: 'None only' }, { value: 'all', label: 'None + Basic256Sha256 Sign / SignAndEncrypt' }] },
    { key: 'allowAnonymous', label: 'Allow anonymous', type: 'bool' },
    { key: 'username', label: 'User name (optional)', type: 'text' },
    { key: 'password', label: 'Password', type: 'text' },
    { key: 'alternateHostnames', label: 'Extra host names', type: 'text', hint: 'Comma list advertised in the endpoints (e.g. PC name, Tailscale name)' }
  ],
  endpoints: () => [{ label: 'OPC UA', url: `opc.tcp://${process.env.ADVERTISE_HOST || 'localhost'}:${process.env.ADVERTISE_PORT || process.env.PROTOCOL_PORT || DEFAULT_PORT}${process.env.OPCUA_PATH || DEFAULT_PATH}` }],
  notes: 'Security None + anonymous by default (what the Fuuz gateway device ecoatSimOpcua uses). Nodes are ns=1;s=' + BASE + '/<unit>/<module>/<Signal>. The process runs on the hoist plan; SimSpeed is the device time factor, ScenarioFilmLow switches the low-film (paint drum B) story. Renaming the device or changing settings restarts the OPC UA server (sessions reconnect). /api/ecoat/spec gives the tag spec (tags.json) for the MES wiring, /api/ecoat/line the process state.'
};

const PATH_RE = /^[^/\s][^/]*(\/[^/]+)*$/;
export function validateAddress(tag) {
  const a = tag.address || {};
  const errs = [];
  if (a.path !== undefined && a.path !== '' && (typeof a.path !== 'string' || !PATH_RE.test(a.path))) { errs.push('path must be segments separated by / (no empty segments)'); }
  if (a.signalType !== undefined && a.signalType !== '' && !SIGNAL_TYPES.includes(a.signalType)) { errs.push('signalType must be one of ' + SIGNAL_TYPES.join(', ')); }
  return errs;
}

export function validateSettings(s) {
  const errs = [];
  if (s.security !== undefined && !['none', 'all'].includes(s.security)) { errs.push('security must be "none" or "all"'); }
  if (s.allowAnonymous === false && !s.username) { errs.push('set a username when anonymous access is off'); }
  return errs;
}

/* the published tag spec (tags.json shape) from the live config */
export function specOf(sim) {
  return sim.tags().map(t => {
    const p = t.address?.path || `${BASE}/Tags/${t.id}`;
    const rest = p.startsWith(BASE + '/') ? p.slice(BASE.length + 1).split('/') : p.split('/');
    const name = rest[rest.length - 1], unit = rest.length > 1 ? rest[0] : null, module = rest.length > 2 ? rest[rest.length - 2] : null;
    return {
      nodeId: 'ns=1;s=' + p, path: p, equipmentCode: unit === 'Sim' ? null : (module || unit), unit, module, name,
      dataType: CORE_TO_UA[t.dataType] || t.dataType, unitText: t.unit || '', min: t.range?.min ?? null, max: t.range?.max ?? null,
      signalType: t.address?.signalType || 'Measurement', writable: !!t.writable
    };
  });
}

export async function main(overrides = {}) {
  const env = overrides.env || process.env;
  let runtime = null;
  const ctx = await startSim({
    app: { id: 'ecoat-line', title: 'E-coat line simulator', protocol: 'OPC UA', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'ecoat-line',
    validateAddress,
    validateSettings,
    meta,
    routes: (route, sim) => {
      route('GET', '/api/ecoat/spec', () => specOf(sim));
      route('GET', '/api/ecoat/line', () => runtime?.view() || null);
    },
    ...overrides
  });
  runtime = new LineRuntime(ctx.sim).start();
  const port = overrides.protocolPort ?? +(env.PROTOCOL_PORT || DEFAULT_PORT);
  /* ecoat-sim is the host name the MES device endpoint uses (opc.tcp://ecoat-sim:4870/UA/PlantSim) */
  const altHosts = ['ecoat-line', 'ecoat-sim', 'localhost', '127.0.0.1', 'host.docker.internal', os.hostname(), ...String(env.OPCUA_ALT_HOSTS || '').split(',').map(x => x.trim()).filter(Boolean)];
  const server = await startServer(ctx.sim, {
    port, resourcePath: env.OPCUA_PATH || DEFAULT_PATH, altHosts, version: pkg.version,
    advertised: [...new Set(String(env.OPCUA_ADVERTISED_ENDPOINTS || '').split(',').map(x => x.trim()).filter(Boolean))],
    pkiDir: env.PKI_DIR || path.join(path.dirname(ctx.store.file), 'pki')
  });
  console.log(`[ecoat-line] ${server.endpointUrl} with ${ctx.sim.tags().length} tags, cycle ${runtime.line.world.cycle.period} simulated minutes (${runtime.line.world.cycle.planned} carriers), speed x${ctx.sim.cfg.device.timeFactor}`);
  const shutdown = async () => { await server.close(); runtime.stop(); await ctx.shutdown(); };
  return { ...ctx, runtime, server, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
