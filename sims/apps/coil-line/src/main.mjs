/*
 * coil-line: the steel service center (slitting, cut-to-length and roll-forming / roofing lines) of
 * plant-sim, on OPC UA, as a modular simulator. The plant-sim engine (src/engine) runs the process;
 * the core holds every published signal as a tag (src/bridge.mjs); the OPC UA server serves the same
 * address space plant-sim served (src/server).
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT     OPC UA port (OPCUA_PORT is accepted too)       (default 4860)
 *   OPCUA_PATH        endpoint resource path                         (default /UA/PlantSim)
 *   OPCUA_ALT_HOSTS   extra host names / IPs clients may use, comma list (added to the defaults)
 *   OPCUA_ADVERTISED_ENDPOINTS  extra endpoint URLs to advertise (e.g. behind a port forward), comma list
 *   ADVERTISE_HOST / ADVERTISE_PORT  the endpoint shown on the Device page (default localhost:4860)
 *   PKI_DIR           certificate store                              (default <dir of STATE_FILE>/pki)
 *   CONTROL_PORT      plant-sim control API (console, collector, harness); 0 or off = not served
 *                     (default 4861). The same routes are always on the UI port under /api/plant-sim/.
 *   DEFAULT_PLANT, DEFAULT_SIZE  plant type and size on first boot  (default steel-processing, S)
 *   PLANT_ROOT        profiles/, profiles/_archetypes/, hierarchy/bindings/   (default <app>/plant)
 *   PLANT_STATE_FILE  engine resume state (sim time, fact / event seqs, modes)  (default <dir of STATE_FILE>/plant.json)
 *   QDB_HTTP          QuestDB HTTP (ILP) for live sim_truth / plc_command and POST /backfill (optional)
 *   AUTO_MES=1        drive MES-driven machines with the built-in MES stand-in
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startSim, presetStore, apiSecurity, accessCheck } from '@fuuz-sims/sdk';
import { PlantBridge } from './bridge.mjs';
import { startServer } from './server/index.mjs';
import { controlRoutes, createApi } from './engine/api.mjs';
import { plantTypes } from './engine/plant.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PLANT_ROOT_DEFAULT = path.join(APP_DIR, 'plant');

export const meta = {
  addressFields: [
    { key: 'path', label: 'OPC UA path', type: 'text', placeholder: 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/PLC/Heartbeat', hint: 'Full path from the enterprise; the node id is ns=1;s=<path>. Engine tags are joined on it: do not edit it on plant tags.' }
  ],
  identityFields: [
    { key: 'manufacturerName', label: 'Manufacturer (BuildInfo)', type: 'text' },
    { key: 'softwareVersion', label: 'Software version', type: 'text', mono: true },
    { key: 'buildNumber', label: 'Build number', type: 'text', mono: true },
    { key: 'productUri', label: 'Product URI', type: 'text', mono: true },
    { key: 'applicationUri', label: 'Application URI (namespace 1)', type: 'text', mono: true, hint: 'urn:plant-sim: the collector and the Fuuz gateway expect it' }
  ],
  endpoints: () => {
    const port = process.env.ADVERTISE_PORT || process.env.PROTOCOL_PORT || process.env.OPCUA_PORT || 4860;
    const out = [{ label: 'OPC UA', url: `opc.tcp://${process.env.ADVERTISE_HOST || 'localhost'}:${port}${process.env.OPCUA_PATH || '/UA/PlantSim'}` }];
    const cp = controlPort(process.env);
    if (cp) { out.push({ label: 'plant-sim control API', url: `http://${process.env.ADVERTISE_HOST || 'localhost'}:${process.env.ADVERTISE_CONTROL_PORT || cp}/health` }); }
    return out;
  },
  notes: 'plant-sim on the shared core. The plant (settings.plant: type, size, seed) runs in the plant-sim engine: machines, line coupling, failures, PLC command / fact mailboxes, roofing HMI. Every published OPC UA node is a tag here (ns=1;s=<address.path>); tag and device faults, run / stop and the time factor apply to the whole plant. Machine-level control (failure modes, sensor faults, modes, commands, roofing actions, plant swap, backfill) is the plant-sim control API: /api/plant-sim/* on this port and the same paths on port 4861. Security None + anonymous.'
};

const PATH_RE = /^[^/\s][^/]*(\/[^/]+)*$/;
export function validateAddress(tag) {
  const a = tag.address || {};
  if (a.path !== undefined && a.path !== '' && (typeof a.path !== 'string' || !PATH_RE.test(a.path))) { return ['path must be segments separated by / (no empty segments)']; }
  return [];
}

export function makeValidateSettings(plantRoot) {
  let known = null;
  return s => {
    const errs = [];
    if (s.plant === undefined) { return errs; }
    const p = s.plant;
    if (!p || typeof p !== 'object' || Array.isArray(p)) { return ['plant must be an object { type, size, seed? }']; }
    for (const k of Object.keys(p)) { if (!['type', 'size', 'seed'].includes(k)) { errs.push('plant.' + k + ' is not a plant setting (type, size, seed)'); } }
    if (!['S', 'M', 'L'].includes(p.size)) { errs.push('plant.size must be S, M or L'); }
    known ||= new Map(plantTypes(plantRoot).types.map(t => [t.id, t]));
    const t = known.get(p.type);
    if (!t) { errs.push('plant.type must be one of ' + [...known.keys()].join(', ')); }
    else if (p.size && !t.sizes[p.size]) { errs.push('plant type ' + p.type + ' has no size ' + p.size); }
    if (p.seed !== undefined && !(typeof p.seed === 'number' || (typeof p.seed === 'string' && p.seed !== ''))) { errs.push('plant.seed must be a number or a string'); }
    return errs;
  };
}

export function controlPort(env) {
  const v = String(env.CONTROL_PORT ?? '4861').trim().toLowerCase();
  return v === '' || v === '0' || v === 'off' || v === 'false' ? 0 : +v;
}

export async function main(overrides = {}) {
  const env = overrides.env || process.env;
  const plantRoot = overrides.plantRoot || env.PLANT_ROOT || PLANT_ROOT_DEFAULT;
  const appDir = new URL('..', import.meta.url);
  const defaults = { type: env.DEFAULT_PLANT || 'steel-processing', size: env.DEFAULT_SIZE || 'S', seed: env.SEED || 20261004 };
  const log = overrides.log || ((...a) => console.log(new Date().toISOString(), ...a));

  /* first boot: the preset for DEFAULT_PLANT / DEFAULT_SIZE when one is shipped */
  const presets = presetStore(appDir);
  let preset = env.PRESET || overrides.defaultPreset;
  if (!preset) { const id = defaults.type + '-' + defaults.size; preset = presets.load(id) ? id : 'steel-processing-S'; }

  const bridge = new PlantBridge({ plantRoot, plantStateFile: null, qdbHttp: env.QDB_HTTP || null, autoMes: env.AUTO_MES === '1', log, defaults });
  const ctx = await startSim({
    app: { id: 'coil-line', title: 'Coil processing line simulator (plant-sim)', protocol: 'OPC UA', version: pkg.version },
    appDir,
    defaultPreset: preset,
    validateAddress,
    validateSettings: makeValidateSettings(plantRoot),
    modelFactory: (cfg, rng, sim) => bridge.modelFactory(sim),
    meta,
    routes: route => {
      for (const r of controlRoutes(bridge.live, { afterWrite: () => bridge.publish(false) })) {
        route(r.method, '/api/plant-sim' + (r.pattern === '/' ? '' : r.pattern), r.fn);
      }
    },
    handleSignals: false,
    ...overrides,
    env
  });
  const sim = ctx.sim;
  bridge.live.stateFile = env.PLANT_STATE_FILE || path.join(path.dirname(ctx.store.file), 'plant.json');

  /* first boot with a plant that has no preset (DEFAULT_PLANT=food-beverage …): select it */
  const cur = sim.cfg.settings?.plant || {};
  if ((env.DEFAULT_PLANT || env.DEFAULT_SIZE) && !fs.existsSync(bridge.live.stateFile) && (cur.type !== defaults.type || cur.size !== defaults.size)) {
    try { sim.setSettings({ plant: { type: defaults.type, size: defaults.size } }); } catch (e) { log('[coil-line] DEFAULT_PLANT ' + defaults.type + '/' + defaults.size + ': ' + e.message); }
  }

  await bridge.start();

  const port = overrides.protocolPort ?? +(env.PROTOCOL_PORT || env.OPCUA_PORT || 4860);
  const altHosts = [...new Set(['coil-line', 'plant-sim', 'localhost', '127.0.0.1', 'host.docker.internal', os.hostname(), ...String(env.OPCUA_ALT_HOSTS || '').split(',').map(x => x.trim()).filter(Boolean)])];
  const server = await startServer(sim, bridge, {
    port, resourcePath: env.OPCUA_PATH || '/UA/PlantSim', altHosts, version: pkg.version,
    advertised: [...new Set(String(env.OPCUA_ADVERTISED_ENDPOINTS || '').split(',').map(x => x.trim()).filter(Boolean))],
    pkiDir: env.PKI_DIR || path.join(path.dirname(ctx.store.file), 'pki')
  });
  log(`[coil-line] OPC UA ${server.endpointUrl}`);

  /* the plant-sim control API on its own port (console nginx, collector, analytics harness use :4861) */
  let control = null;
  /* overrides.controlPort: a port (0 = any free one) or null (off); else CONTROL_PORT */
  const cport = overrides.controlPort !== undefined ? overrides.controlPort : (controlPort(env) || null);
  if (cport !== null) {
    const security = apiSecurity(env);   /* the same access rules as the UI port's API: SIM_ALLOWED_ORIGINS, SIM_API_TOKEN */
    control = createApi(bridge.live, { afterWrite: () => bridge.publish(false), access: req => accessCheck(req, security) });
    await new Promise((res, rej) => { control.once('error', rej); control.listen(cport, env.UI_HOST || '0.0.0.0', res); });
    log(`[coil-line] plant-sim control API on :${control.address().port}`);
  }

  const shutdown = async () => {
    if (control) { await new Promise(r => control.close(() => r())); control.closeAllConnections?.(); }
    await server.close();
    await bridge.stop();
    await ctx.shutdown();
  };
  return { ...ctx, bridge, server, control, controlPort: control ? control.address().port : 0, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = await main().catch(e => { console.error(e); process.exit(1); });
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => {
      if (stopping) { return; }
      stopping = true;
      try { await app.shutdown(); } catch (e) { console.error('[coil-line] stop: ' + e.message); }
      process.exit(0);
    });
  }
  process.on('uncaughtException', e => console.error('[coil-line] uncaught: ' + (e.stack || e.message)));
  process.on('unhandledRejection', e => console.error('[coil-line] unhandled rejection: ' + (e?.stack || e)));
}
