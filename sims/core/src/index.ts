/*
 * @fuuz-sims/sdk — the shared engine every equipment simulator is built on.
 *
 * An app's src/main.ts:
 *
 *   import { startSim } from '@fuuz-sims/sdk';
 *   import { startServer } from './server/index.ts';
 *
 *   const { sim } = await startSim({
 *     app: { id: 's7-siemens', title: 'Siemens S7 simulator', protocol: 'S7comm', version },
 *     appDir: new URL('..', import.meta.url),            // presets/ live here
 *     defaultPreset: 'siemens-1516-3pn',
 *     validateAddress: tag => [],                          // the protocol's address rules
 *     meta: { addressFields: [...], identityFields: [...], endpoints: sim => [...] }
 *   });
 *   await startServer(sim);                              // the protocol listener
 *
 * Environment (all optional):
 *   PRESET        preset id used on first boot (no saved config yet)
 *   STATE_FILE    where the live config is saved     (default /data/config.json, else <app>/.data/config.json)
 *   UI_PORT       control API + UI port              (default 8080)
 *   UI_HOST       bind address                       (default 0.0.0.0, every address; the fuuz-sim app sets 127.0.0.1)
 *   DEVICE_NAME   device name on first boot
 *   SEED          random seed on first boot
 *   TIME_FACTOR   time acceleration on first boot
 *   IRREGULARITY  off, low, normal (the default) or high: how unevenly the machines run and their values arrive
 *                 (irregular.ts), on first boot and for a saved config from before the setting
 *   SIM_ALLOWED_ORIGINS  extra browser origins allowed to call the API ('*' = any); see api.ts apiSecurity
 *   SIM_API_TOKEN        when set, API writes need this token (x-sim-token or Authorization: Bearer)
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Simulator } from './engine.ts';
import type { AppInfo, SimulatorOptions } from './engine.ts';
import { createApi, fuuzSetup, apiSecurity } from './api.ts';
import type { Api, ApiMeta, Route } from './api.ts';
import type { SimConfig } from './config.ts';
import { IRREGULARITY, isIrregularity } from './irregular.ts';
import { decodeEnv } from './schemas.ts';
import type { EnvInput } from './schemas.ts';

export { Simulator } from './engine.ts';
export { createApi, fuuzSetup, apiSecurity, originAllowed, hostAllowed, accessCheck, sameSecret } from './api.ts';
export { DATA_TYPES, coerce, coerceScalar, jsonValue, isNumericType } from './types.ts';
export { GENERATOR_TYPES, makeGenerator } from './generators.ts';
export { TAG_FAULTS, DEVICE_FAULTS } from './faults.ts';
export { StateModel } from './model.ts';
export { normalizePosting, validatePostings, postingTags } from './postings.ts';
export { normalizeConfig, validateConfig, tagsToCsv, csvToTags, TAG_ID } from './config.ts';
export { Rng, Pink } from './rng.ts';
export { IRREGULARITY, RHYTHMS, Pace, ScanTiming, isIrregularity, irregularityOf, repeatEvery, varied } from './irregular.ts';
export type { Equipment, Irregularity, Repeating, Rhythm, RhythmKind } from './irregular.ts';
export { trustAnyClientCertificate, trustAnyVerdict, ACCEPTED_UNKNOWN } from './opcua-pki.ts';
export type { ClientCertificateStore } from './opcua-pki.ts';

/* the types a simulator uses (sim.d.ts no longer needed) */
export type { Simulator as Sim, AppInfo, Clock, SimulatorOptions, Link, DeviceView, TagValue, ValueChange, TagView, TagRuntime, Snapshot, PostingsView, StructureEvent, DeviceEvent, SettingsEvent, StateEvent, RunEvent, FaultEvent, ScenarioEvent, HttpError } from './engine.ts';
export type { Api, ApiError, ApiMeta, ApiOptions, ApiSecurity, AccessResult, Endpoint, FuuzSetup, FuuzDevice, HostInfo, MetaField, PresetSource, Route, RouteContext, RouteHandler } from './api.ts';
export type { Quality, Scalar, Value, DataTypeDef, DataTypeKind, TypedTag } from './types.ts';
export type { Range } from './rng.ts';
export type { Tag, TagInput, TagAddress, Group, DeviceConfig, AlarmAck, Settings, SimConfig, ConfigError, ValidateAddress, ValidateIdentity, ValidateSettings } from './config.ts';
export type { Generator, GeneratorSpec, GenContext, GeneratorType } from './generators.ts';
export type { Fault, FaultSpec, FaultKind, Duration } from './faults.ts';
export type { Alarm, AlarmChange, AlarmEvent, AlarmOp, CatalogAlarm, LimitAlarm, LimitType } from './alarms.ts';
export { Alarms } from './alarms.ts';
export { Faults } from './faults.ts';
export type { DeviceModel, ModelConfig, StateDef } from './model.ts';
export type { Scenario, ScenarioStep, ScenarioRun, ScenarioRunView, StepAction } from './scenarios.ts';
export type { Posting, PostingDef, PostingField, PostingMessage, PostingStatus, PostingEvent, PostingHistoryEntry, PostingState } from './postings.ts';
export { keepAlive, requestQueue, followLink, KEEP_ALIVE_MS } from './net.ts';
export type { QueueOptions } from './net.ts';
export { Clients, ProtocolLog } from './clients.ts';
export type { ProtocolLog as SimLog, ClientHandle, ClientView, ClientSpec, ClientInfo, ClientEvent, LogEntry, LogInput } from './clients.ts';
export type { SimEnv, EnvInput } from './schemas.ts';

/* what a simulator starts with; Simulator itself keeps exact time unless its config says otherwise */
const DEFAULT_IRREGULARITY = 'normal';

const toPath = (p: URL | string): string => (p instanceof URL ? fileURLToPath(p) : p);

/* a preset file as presets/<id>.json holds it: a full config, plus optional title / description */
export type PresetConfig = Partial<SimConfig> & { title?: string; description?: string; preset: string };
export interface PresetSummary { id: string; title: string; description: string; device: string | null; tags: number }
export interface PresetStore { dir: string; list(): PresetSummary[]; load(id: string | null | undefined): PresetConfig | null }

/* presets/<id>.json in the app folder; each file is a full config (plus optional title/description). */
export function presetStore(appDir: URL | string): PresetStore {
  const dir = path.join(toPath(appDir), 'presets');
  const read = (f: string): Partial<PresetConfig> => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Partial<PresetConfig>;
  return {
    dir,
    list() {
      if (!fs.existsSync(dir)) { return []; }
      return fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().map(f => {
        const c = read(f);
        return { id: f.slice(0, -5), title: c.title || f.slice(0, -5), description: c.description || '', device: c.device?.name || null, tags: (c.tags || []).length };
      });
    },
    load(id) {
      if (!/^[A-Za-z0-9._-]+$/.test(id || '')) { return null; }
      const f = id + '.json';
      if (!fs.existsSync(path.join(dir, f))) { return null; }
      return { ...read(f), preset: id as string };
    }
  };
}

/* reject(reason): moves a config that cannot be used to <file>.rejected-<time>, so starting from the preset does not overwrite it */
export interface ConfigFile { file: string; load(): unknown; reject(reason: string): void; saveSoon(getCfg: () => unknown): void; saveNow(cfg: unknown): void }

const KEEP_REJECTED = 5;

/* Debounced atomic save of the live config. */
export function configFile(file: string): ConfigFile {
  let timer: NodeJS.Timeout | undefined;
  const save = (cfg: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
    fs.renameSync(tmp, file);
  };
  const reject = (reason: string) => {
    const kept = `${file}.rejected-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.renameSync(file, kept);
    console.error(`[sim] saved config not used: ${reason}. Kept as ${kept}; starting from the preset`);
    const dir = path.dirname(file), old = fs.readdirSync(dir).filter(f => f.startsWith(path.basename(file) + '.rejected-')).sort().slice(0, -KEEP_REJECTED);
    for (const f of old) { fs.rmSync(path.join(dir, f), { force: true }); }
  };
  return {
    file, reject,
    load() {
      if (!fs.existsSync(file)) { return null; }
      const text = fs.readFileSync(file, 'utf8');
      try { return JSON.parse(text) as unknown; } catch (e) { reject('not valid JSON (' + (e as Error).message + ')'); return null; }
    },
    saveSoon(getCfg) { clearTimeout(timer); timer = setTimeout(() => { try { save(getCfg()); } catch (e) { console.error('[sim] save failed: ' + (e as Error).message); } }, 300); },
    saveNow(cfg) { clearTimeout(timer); save(cfg); }
  };
}

function defaultStateFile(appDir: URL | string): string {
  if (fs.existsSync('/data')) { return '/data/config.json'; }
  return path.join(toPath(appDir), '.data', 'config.json');
}

export interface StartSimOptions extends SimulatorOptions {
  app: AppInfo;
  /* the app folder (presets/ live here) */
  appDir: URL | string;
  defaultPreset: string;
  meta?: ApiMeta | undefined;
  routes?: ((route: Route, sim: Simulator) => void) | null | undefined;
  /* default process.env */
  env?: EnvInput | null | undefined;
  stateFile?: string | undefined;
  uiPort?: number | string | undefined;
  uiDir?: string | undefined;
  handleSignals?: boolean | undefined;
}
export interface SimContext { sim: Simulator; api: Api; port: number; store: ConfigFile; presets: PresetStore; shutdown(): Promise<void> }

export async function startSim(opts: StartSimOptions): Promise<SimContext> {
  const env = decodeEnv(opts.env || process.env);
  const presets = presetStore(opts.appDir);
  const store = configFile(env.STATE_FILE || opts.stateFile || defaultStateFile(opts.appDir));

  const preset = env.PRESET || opts.defaultPreset;
  const firstBoot = () => {
    const cfg = presets.load(preset);
    if (!cfg) { throw new Error(`preset "${preset}" not found in ${presets.dir}`); }
    const device: Record<string, unknown> = { ...(cfg.device || {}) };
    if (env.DEVICE_NAME) { device['name'] = env.DEVICE_NAME; }
    if (env.SEED) { device['seed'] = env.SEED; }
    if (env.TIME_FACTOR) { device['timeFactor'] = +env.TIME_FACTOR; }
    return new Simulator(withIrregularity({ ...cfg, device }), opts);
  };

  const irregularity = env.IRREGULARITY || DEFAULT_IRREGULARITY;
  if (!isIrregularity(irregularity)) { throw new Error('IRREGULARITY must be one of ' + Object.keys(IRREGULARITY).join(', ')); }
  const withIrregularity = (cfg: unknown): unknown => {
    const c = cfg as { device?: Record<string, unknown> } | null;
    return c && typeof c === 'object' && c.device && typeof c.device === 'object' && c.device['irregularity'] === undefined ? { ...c, device: { ...c.device, irregularity } } : cfg;
  };

  const saved = store.load();
  let restored: Simulator | null = null;
  if (saved) { try { restored = new Simulator(withIrregularity(saved), opts); } catch (e) { store.reject((e as Error).message); } }
  const from = restored ? 'saved config ' + store.file : 'preset ' + preset;
  const sim = restored ?? firstBoot();
  store.saveNow(sim.exportConfig());
  sim.on('config', () => store.saveSoon(() => sim.exportConfig()));
  sim.start();

  const api = createApi(sim, { meta: opts.meta, presets, uiDir: opts.uiDir, fuuz: fuuzSetup(env), routes: opts.routes, security: apiSecurity(env) });
  const port = +(env.UI_PORT || opts.uiPort || 8080);
  const host = env.UI_HOST || '0.0.0.0';
  try { await new Promise<void>((res, rej) => { api.server.once('error', rej); api.server.listen(port, host, res); }); } catch (e) { sim.stop(); await api.close(); throw e; }
  const actual = (api.server.address() as AddressInfo).port;
  console.log(`[${sim.app.id}] ${sim.cfg.device.name} from ${from}; config UI + API on http://${host === '0.0.0.0' ? 'localhost' : host}:${actual}`);

  const shutdown = async () => { sim.stop(); await api.close(); store.saveNow(sim.exportConfig()); };
  if (opts.handleSignals !== false) {
    for (const s of ['SIGINT', 'SIGTERM']) { process.once(s, () => { shutdown().finally(() => process.exit(0)); }); }
    /* backstop: a bug in one connection's handler is logged, and the simulator keeps serving the others */
    process.on('uncaughtException', e => console.error(`[${sim.app.id}] uncaught: ` + (e?.stack || e)));
    process.on('unhandledRejection', (e: unknown) => console.error(`[${sim.app.id}] unhandled rejection: ` + ((e as Error | null | undefined)?.stack || e)));
  }
  return { sim, api, port: actual, store, presets, shutdown };
}
