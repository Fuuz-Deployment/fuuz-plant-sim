/*
 * coil-line: the steel service center (slitting, cut-to-length and roll-forming / roofing lines) of
 * plant-sim, on OPC UA, as a modular simulator. The plant-sim engine (src/engine) runs the process;
 * the core holds every published signal as a tag (src/bridge.ts); the OPC UA server serves the same
 * address space plant-sim served (src/server).
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT     OPC UA port (OPCUA_PORT is accepted too)       (default 4862)
 *   OPCUA_PATH        endpoint resource path                         (default /UA/PlantSim)
 *   OPCUA_ALT_HOSTS   extra host names / IPs clients may use, comma list (added to the defaults)
 *   OPCUA_ADVERTISED_ENDPOINTS  extra endpoint URLs to advertise (e.g. behind a port forward), comma list
 *   ADVERTISE_HOST / ADVERTISE_PORT  the endpoint shown on the Device page (default localhost:4862)
 *   PKI_DIR           certificate store                              (default <dir of STATE_FILE>/pki)
 *   CONTROL_PORT      plant-sim control API (console, collector, harness); 0 or off = not served
 *                     (default 4863). The same routes are always on the UI port under /api/plant-sim/.
 *   DEFAULT_PLANT, DEFAULT_SIZE  plant type and size on first boot  (default steel-processing, S)
 *   PLANT_ROOT        profiles/, profiles/_archetypes/, hierarchy/bindings/   (default <app>/plant)
 *   PLANT_STATE_FILE  engine resume state (sim time, fact / event seqs, modes)  (default <dir of STATE_FILE>/plant.json)
 *   QDB_HTTP          QuestDB HTTP (ILP) for live sim_truth / plc_command and POST /backfill (optional)
 *   AUTO_MES=1        drive MES-driven machines with the built-in MES stand-in
 *
 * The environment, settings.plant, tag addresses and the control API bodies are decoded in src/schemas.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startSim, presetStore, apiSecurity, accessCheck } from '@fuuz-sims/sdk';
import type { SimContext, StartSimOptions, Tag, ValidateSettings } from '@fuuz-sims/sdk';
import { PlantBridge } from './bridge.ts';
import type { Selection } from './engine/live.ts';
import { startServer } from './server/index.ts';
import type { PlantSimServer } from './server/index.ts';
import { controlRoutes, createApi } from './engine/api.ts';
import { plantTypes } from './engine/plant.ts';
import { messageOf } from './engine/types.ts';
import { addressErrors, controlPortOf, decodeEnv, makeSettingsErrors, plantSelectionOf } from './schemas.ts';
import type { KnownPlants } from './schemas.ts';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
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
    const env = process.env;
    const port = env['ADVERTISE_PORT'] || env['PROTOCOL_PORT'] || env['OPCUA_PORT'] || 4862;
    const out = [{ label: 'OPC UA', url: `opc.tcp://${env['ADVERTISE_HOST'] || 'localhost'}:${port}${env['OPCUA_PATH'] || '/UA/PlantSim'}` }];
    const cp = controlPort(env);
    if (cp) { out.push({ label: 'plant-sim control API', url: `http://${env['ADVERTISE_HOST'] || 'localhost'}:${env['ADVERTISE_CONTROL_PORT'] || cp}/health` }); }
    return out;
  },
  notes: 'plant-sim on the shared core. The plant (settings.plant: type, size, seed) runs in the plant-sim engine: machines, line coupling, failures, PLC command / fact mailboxes, roofing HMI. Every published OPC UA node is a tag here (ns=1;s=<address.path>); tag and device faults, run / stop and the time factor apply to the whole plant. Machine-level control (failure modes, sensor faults, modes, commands, roofing actions, plant swap, backfill) is the plant-sim control API: /api/plant-sim/* on this port and the same paths on port 4863. Security None + anonymous.'
};

/* address.path: segments separated by / (schemas.ts) */
export function validateAddress(tag: Tag): string[] { return addressErrors(tag.address); }

/* settings.plant { type, size, seed? } (schemas.ts); the plant types are read on first use */
export function makeValidateSettings(plantRoot: string): ValidateSettings {
  let known: KnownPlants | null = null;
  const errors = makeSettingsErrors(() => (known ||= new Map(plantTypes(plantRoot).types.map(t => [t.id, t]))));
  return s => errors(s);
}

/* CONTROL_PORT → the control API port, 0 = not served */
export function controlPort(env: Record<string, string | undefined>): number { return controlPortOf(env['CONTROL_PORT']); }

export interface MainOptions extends Partial<StartSimOptions> {
  env?: Record<string, string | undefined>;
  plantRoot?: string;
  log?: (...a: unknown[]) => void;
  defaultPreset?: string;
  /* the OPC UA port (0 = any free one); else PROTOCOL_PORT */
  protocolPort?: number;
  /* the control API port (0 = any free one) or null (off); else CONTROL_PORT */
  controlPort?: number | null;
}
export type CoilLine = SimContext & { bridge: PlantBridge; server: PlantSimServer; control: http.Server | null; controlPort: number };

export async function main(overrides: MainOptions = {}): Promise<CoilLine> {
  const env = overrides.env || process.env;
  const e = decodeEnv(env);
  const plantRoot = overrides.plantRoot || e.plantRoot || PLANT_ROOT_DEFAULT;
  const appDir = new URL('..', import.meta.url);
  const defaults: Required<Pick<Selection, 'type' | 'size' | 'seed'>> = { type: e.defaultPlant || 'steel-processing', size: e.defaultSize || 'S', seed: e.seed || 20261004 };
  const log = overrides.log || ((...a: unknown[]) => console.log(new Date().toISOString(), ...a));

  /* first boot: the preset for DEFAULT_PLANT / DEFAULT_SIZE when one is shipped */
  const presets = presetStore(appDir);
  let preset = env['PRESET'] || overrides.defaultPreset;
  if (!preset) { const id = defaults.type + '-' + defaults.size; preset = presets.load(id) ? id : 'steel-processing-S'; }

  const bridge = new PlantBridge({ plantRoot, plantStateFile: null, qdbHttp: e.qdbHttp, autoMes: e.autoMes, log, defaults });
  const ctx = await startSim({
    app: { id: 'coil-line', title: 'Coil processing line simulator (plant-sim)', protocol: 'OPC UA', version: pkg.version },
    appDir,
    defaultPreset: preset,
    validateAddress,
    validateSettings: makeValidateSettings(plantRoot),
    modelFactory: (_cfg, _rng, sim) => bridge.modelFactory(sim),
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
  const stateFile = e.plantStateFile || path.join(path.dirname(ctx.store.file), 'plant.json');
  bridge.live.stateFile = stateFile;

  /* first boot with a plant that has no preset (DEFAULT_PLANT=food-beverage …): select it */
  const cur = plantSelectionOf(sim.cfg.settings);
  if ((e.defaultPlant || e.defaultSize) && !fs.existsSync(stateFile) && (cur.type !== defaults.type || cur.size !== defaults.size)) {
    try { sim.setSettings({ plant: { type: defaults.type, size: defaults.size } }); } catch (err) { log('[coil-line] DEFAULT_PLANT ' + defaults.type + '/' + defaults.size + ': ' + messageOf(err)); }
  }

  await bridge.start();

  const port = overrides.protocolPort ?? e.port;
  const altHosts = [...new Set(['coil-line', 'plant-sim', 'localhost', '127.0.0.1', 'host.docker.internal', os.hostname(), ...e.altHosts])];
  const server = await startServer(sim, bridge, {
    port, resourcePath: e.resourcePath, altHosts, version: pkg.version,
    advertised: e.advertised,
    pkiDir: e.pkiDir || path.join(path.dirname(ctx.store.file), 'pki')
  }).catch(async (err: unknown) => { await bridge.stop(); await ctx.shutdown(); throw err; });
  log(`[coil-line] OPC UA ${server.endpointUrl}`);

  /* the plant-sim control API on its own port (console nginx, collector, analytics harness use :4863) */
  let control: http.Server | null = null;
  const shutdown = async (): Promise<void> => {
    if (control) { const c = control; const closed = new Promise<void>(r => c.close(() => r())); c.closeAllConnections(); await closed; }
    await server.close();
    await bridge.stop();
    await ctx.shutdown();
  };
  /* overrides.controlPort: a port (0 = any free one) or null (off); else CONTROL_PORT */
  const cport = overrides.controlPort !== undefined ? overrides.controlPort : (e.controlPort || null);
  if (cport !== null) {
    const security = apiSecurity(env);   /* the same access rules as the UI port's API: SIM_ALLOWED_ORIGINS, SIM_API_TOKEN */
    const c = createApi(bridge.live, { afterWrite: () => bridge.publish(false), access: req => accessCheck(req, security) });
    control = c;
    await new Promise<void>((res, rej) => { c.once('error', rej); c.listen(cport, e.uiHost, res); }).catch(async (err: unknown) => { await shutdown(); throw err; });
    log(`[coil-line] plant-sim control API on :${(c.address() as AddressInfo).port}`);
  }

  return { ...ctx, bridge, server, control, controlPort: control ? (control.address() as AddressInfo).port : 0, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = await main().catch(e => { console.error(e); process.exit(1); });
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => {
      if (stopping) { return; }
      stopping = true;
      try { await app.shutdown(); } catch (e) { console.error('[coil-line] stop: ' + messageOf(e)); }
      process.exit(0);
    });
  }
  process.on('uncaughtException', e => console.error('[coil-line] uncaught: ' + (e.stack || e.message)));
  process.on('unhandledRejection', (e: unknown) => console.error('[coil-line] unhandled rejection: ' + String((e as Error | undefined)?.stack || e)));
}
