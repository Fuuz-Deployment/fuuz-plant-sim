/*
 * engine.ts — the Simulator: one device's tags, state model, faults, alarms and scenarios.
 *
 * Clocks. Update cadence is REAL time (a client polling every second sees a new value every
 * second, whatever the time factor). Process dynamics run on SIMULATED time: simT advances by
 * realDt × timeFactor, and generators, the state model, fault durations, random-fault clocks and
 * scenario steps all use simT.
 *
 * Irregularity. With device.irregularity on, each machine's generators and counters run on its own process clock (Pace:
 * uneven cycles, short stops) and its values arrive like a real gateway sees them (ScanTiming: late scans, short gaps
 * that end with everything at once). See irregular.ts. opts.equipment says which machine a tag belongs to.
 *
 * Run state. When the controller is not running (device.run = 'stop', or a notRunning or powerOff
 * fault), values freeze: generators and the model do not advance, as on a PLC in STOP. Writes are
 * still accepted (a Logix in PROGRAM mode takes writes); faults, alarms and scenarios keep going.
 *
 * Events (protocol servers and the API listen):
 *   'values'    [{ id, value, quality, ts }]           changed tags, one batch per tick
 *   'structure' { op: 'add'|'update'|'remove'|'reload', tag? }
 *   'device'    { device, changed: [keys] }             rename, identity, rates, run state
 *   'state'     { state, prev }                         model state change
 *   'run'       { running }                             controller running or not
 *   'link'      link()                                  power / connectivity changed (close sockets!)
 *   'alarm'     { op, alarm }   'fault' { op, fault }   'scenario' { op, run }
 *   'posting'   { op: 'posted'|'waiting'|'acked'|'dropped'|'defined', posting, topic?, message }   (postings.ts)
 *   'client'    { op, client }  'log' entry             (clients.ts)
 *   'config'    —                                       anything persisted changed (save it)
 */
import { EventEmitter } from 'node:events';
import { Rng } from './rng.ts';
import { coerce, jsonValue, defaultValue, isNumber, isNumericType, DATA_TYPES } from './types.ts';
import type { Quality, Value } from './types.ts';
import { makeGenerator } from './generators.ts';
import type { Generator, GenContext } from './generators.ts';
import { Pace, ScanTiming, RHYTHMS, countsTime, irregularityOf, isClockTag, repeatEvery } from './irregular.ts';
import type { Equipment, Repeating, RhythmKind } from './irregular.ts';
import { Faults, validateFault, TAG_FAULTS, DEVICE_FAULTS } from './faults.ts';
import type { Fault, FaultSpec } from './faults.ts';
import { Alarms } from './alarms.ts';
import type { Alarm, AlarmChange, CatalogAlarm } from './alarms.ts';
import { StateModel } from './model.ts';
import type { DeviceModel, ModelConfig } from './model.ts';
import { ScenarioRunner, stepTag, validateSteps } from './scenarios.ts';
import type { Scenario, ScenarioRun, ScenarioRunView, ScenarioStep } from './scenarios.ts';
import { Clients, ProtocolLog } from './clients.ts';
import type { ClientView } from './clients.ts';
import { normalizeConfig, normalizeTag, validateConfig, validateTag, alarmAckTags, validateAlarmAck, MIN_UPDATE_MS } from './config.ts';
import type { AlarmAck, ConfigError, DeviceConfig, Group, Settings, SimConfig, Tag, TagContext, TagInput, ValidateAddress, ValidateIdentity, ValidateSettings } from './config.ts';
import { Postings, validatePostings, postingTags } from './postings.ts';
import type { PostingDef, PostingHistoryEntry, PostingMessage, PostingStatus } from './postings.ts';

export const BASE_TICK_MS = 50;
const WANDER_S = 420;   /* how long a sensor's slow wander lasts: minutes, as temperature and supply voltage change */

export interface AppInfo { id: string; title: string; protocol: string; version: string }
/* a settable fake clock (tests): advance() moves it */
export type Clock = (() => number) & { advance?: (ms: number) => void };
export interface SimulatorOptions {
  app?: AppInfo | undefined;
  validateAddress?: ValidateAddress | undefined;
  validateIdentity?: ValidateIdentity | undefined;
  validateSettings?: ValidateSettings | undefined;
  modelFactory?: ((cfg: ModelConfig, rng: Rng, sim: Simulator) => DeviceModel) | undefined;
  clock?: Clock | undefined;
  /* the machine a tag belongs to and what kind it is (irregular.ts RHYTHMS); null = a controller clock, kept exact.
     One Equipment: every tag's. Undefined: one machine nobody classified. */
  equipment?: Equipment | ((tag: Tag) => Equipment | null | undefined) | undefined;
  [k: string]: unknown;
}

/* device faults as the protocol layer sees them (Simulator.link()) */
export interface Link { powered: boolean; accept: boolean; up: boolean; latencyMs: number; error: boolean; running: boolean }
export interface DeviceView extends DeviceConfig {
  preset: string | null;
  state: string;
  states: string[];
  stateHeld: boolean;
  running: boolean;
  simTimeS: number;
  uptimeS: number;
  link: Link;
}
/* one tag's live state */
export interface TagRuntime { tag: Tag; gens: Generator[]; rng: Rng; value: Value; trueValue: unknown; quality: Quality; ts: number; nextDue: number; lastSimT: number;
  /* its machine's process clock (null = exact time), and where that was at the last update */
  pace: Pace | null; lastWork: number; scan: ScanTiming | null; wander: number }
/* sim.get(id) */
export interface TagValue { value: Value; quality: Quality; ts: number; tag: Tag }
/* a 'values' event entry */
export interface ValueChange { id: string; value: Value; quality: Quality; ts: number; source?: string }
export type TagView = Tag & { value: unknown; quality: Quality; ts: number; intervalMs: number };
export interface StructureEvent { op: 'add' | 'update' | 'remove' | 'reload'; tag?: Tag; prev?: Tag }
export interface DeviceEvent { device: DeviceView; changed: string[] }
export interface SettingsEvent { settings: Settings; prev: Settings }
export interface StateEvent { state: string; prev: string }
export interface RunEvent { running: boolean }
export interface FaultEvent { op: 'started' | 'ended' | 'cleared'; fault: Fault }
export interface ScenarioEvent { op: 'started' | 'stopped' | 'finished'; run: { id: string; name: string } }
export interface PostingsView { defined: PostingDef[]; status: Array<PostingStatus | null>; history: PostingHistoryEntry[] }
export interface Snapshot {
  app: AppInfo;
  device: DeviceView;
  tags: Array<TagView | null>;
  groups: Group[];
  alarms: { active: Alarm[]; catalog: CatalogAlarm[]; ackTags: AlarmAck };
  faults: { active: Fault[]; random: FaultSpec[] };
  scenarios: { defined: Scenario[]; running: ScenarioRunView[] };
  model: ModelConfig;
  settings: Settings;
  clients: ClientView[];
  postings: PostingsView;
}

export type HttpError = Error & { status: number; details?: unknown };
const httpError = (status: number, message: string, details?: unknown): HttpError => Object.assign(new Error(message), { status, details });
const num = (v: unknown, d = 0): number => (Number.isFinite(+(v as number)) && v !== '' && v !== null && v !== undefined ? +(v as number) : d);
const sameValue = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) && Array.isArray(b)) { if (a.length !== b.length) { return false; } for (let i = 0; i < a.length; i++) { if (!Object.is(a[i], b[i])) { return false; } } return true; }
  return Object.is(a, b);
};

export class Simulator extends EventEmitter {
  app: AppInfo;
  opts: SimulatorOptions;
  clock: Clock;
  clients: Clients;
  log: ProtocolLog;
  startedAt: number;
  timer: NodeJS.Timeout | null;
  /* set by load() */
  cfg!: SimConfig;
  rng!: Rng;
  simT!: number;
  lastReal!: number;
  values!: Record<string, Value>;
  rts!: Map<string, TagRuntime>;
  model!: DeviceModel;
  faults!: Faults;
  alarms!: Alarms;
  scenarios!: ScenarioRunner;
  postings!: Postings;
  _running!: boolean;
  _link!: string;
  _tickError: string | null = null;
  _paces!: Map<string, Pace>;
  _scans!: Map<string, ScanTiming>;

  /*
   * opts: { app: { id, title, protocol, version }, validateAddress?, validateIdentity?,
   *         modelFactory?: (cfg.model, rng, sim) => model, clock?: () => ms, presets?: { id: config } }
   */
  constructor(config: unknown, opts: SimulatorOptions = {}) {
    super();
    this.setMaxListeners(100);
    this.app = opts.app || { id: 'sim', title: 'Simulator', protocol: '', version: '0.0.0' };
    /* an image built by the release workflow knows its release (SIM_VERSION); a dev run keeps the app's own */
    if (process.env['SIM_VERSION']) { this.app = { ...this.app, version: process.env['SIM_VERSION'] }; }
    this.opts = opts;
    this.clock = opts.clock || Date.now;
    this.clients = new Clients((e, d) => this.emit(e, d));
    this.log = new ProtocolLog((e, d) => this.emit(e, d));
    this.startedAt = this.clock();
    this.timer = null;
    this.load(config, true);
  }

  /* ── loading ─────────────────────────────────────────────────────────────────────────── */

  validate(cfg: Partial<SimConfig>): ConfigError[] {
    return validateConfig(cfg, { validateAddress: this.opts.validateAddress, validateIdentity: this.opts.validateIdentity, validateSettings: this.opts.validateSettings });
  }

  /* App-defined settings (payload style, word order, security…). Emits 'settings' { settings, prev }. */
  setSettings(patch: unknown, replace = false): Settings {
    const p = (patch || {}) as Settings;
    const next = replace ? { ...p } : { ...this.cfg.settings, ...p };
    const errs = this.validate({ ...this.cfg, settings: next });
    if (errs.length) { throw httpError(400, errs.map(e => e.path + ': ' + e.message).join('; '), errs); }
    const prev = this.cfg.settings;
    this.cfg.settings = next;
    this.emit('settings', { settings: next, prev });
    this._changed();
    return next;
  }

  load(config: unknown, first = false): void {
    const cfg = normalizeConfig(config);
    /* a preset or an older export does not say: the running simulator keeps its setting */
    if (!first && cfg.device.irregularity === undefined && this.cfg.device.irregularity !== undefined) { cfg.device.irregularity = this.cfg.device.irregularity; }
    const errs = this.validate(cfg);
    if (errs.length) { throw httpError(400, 'invalid config: ' + errs.slice(0, 5).map(e => e.path + ': ' + e.message).join('; '), errs); }
    const before = { ...this };
    try { this._build(cfg); } catch (e) { Object.assign(this, before); throw e; }   /* an app's model may still refuse the config: keep the running one */
    if (first) { this._running = this.isRunning(); this._link = this._linkKey(); return; }
    this.emit('structure', { op: 'reload' });
    this.emit('device', { device: this.deviceView(), changed: ['*'] });
    this._checkRunAndLink();   /* the faults are gone: a port closed by powerOff opens again */
    this._changed();
  }

  _build(cfg: SimConfig): void {
    this.cfg = cfg;
    this.rng = new Rng(cfg.device.seed, 'device');
    this.simT = 0;
    this.lastReal = this.clock();
    this.values = Object.create(null) as Record<string, Value>;
    this._paces = new Map();
    this._scans = new Map();
    this.rts = new Map();
    for (const t of cfg.tags) { this._addRuntime(t); }
    this.model = this._makeModel(cfg.model);
    this.faults = new Faults(this.rng.fork('faults'));
    this.faults.setRandom(cfg.randomFaults, 0);
    this.alarms = new Alarms();
    this.alarms.setCatalog(cfg.alarms, this.clock());
    this.scenarios = new ScenarioRunner();
    this.postings = new Postings(this);
    const a = this.model.alarmFor?.(this.model.state);
    if (a) { this.alarms.raise(a, this.clock()); }
  }

  _makeModel(m: ModelConfig): DeviceModel {
    const rng = this.rng.fork('model');
    return this.opts.modelFactory ? this.opts.modelFactory(m, rng, this) : new StateModel(m, rng);
  }

  /* ── irregularity ────────────────────────────────────────────────────────────────────── */

  /* 0 = off; what everything in irregular.ts is scaled by. It can change while the simulator runs. */
  irregularity(): number { return irregularityOf(this.cfg.device.irregularity); }

  /* The process clock of one machine, for an app's own model: advance() it by the simulated time that passed and work
     with what it returns. The same (seed, unit) gives the same clock; a config that is loaded starts new ones. */
  pace(unit: string, kind: RhythmKind): Pace { return new Pace(this.rng.fork('pace/' + unit), kind, () => this.irregularity()); }

  /* Runs an app's own loop about every ms, each time a little late, as the device's scans are (irregular.ts repeatEvery). */
  every(ms: number, fn: () => void, unit = 'model'): Repeating { return repeatEvery(ms, fn, new ScanTiming(this.rng.fork('scan/' + unit), () => this.irregularity()), this.clock); }

  /* Seconds of work the tags of one machine have been given so far. A model that counts by the difference keeps step with
     them. It starts again at 0 with a loaded config. */
  worked(unit: string, kind: RhythmKind): number { return this._tagPace({ unit, kind }).worked; }

  _equipment(t: Tag): Equipment | null {
    if (isClockTag(t)) { return null; }
    const e = typeof this.opts.equipment === 'function' ? this.opts.equipment(t) : this.opts.equipment;
    return e === undefined ? { unit: 'device', kind: 'machine' } : e;
  }
  /* the clock its machine's tags share */
  _tagPace(e: Equipment): Pace {
    let p = this._paces.get(e.unit);
    if (!p) { p = this.pace(e.unit, e.kind); this._paces.set(e.unit, p); if (this.simT) { p.advance(this.simT); } }
    return p;
  }
  _tagScan(unit: string): ScanTiming {
    let s = this._scans.get(unit);
    if (!s) { s = new ScanTiming(this.rng.fork('scan/' + unit), () => this.irregularity()); this._scans.set(unit, s); }
    return s;
  }

  _addRuntime(t: Tag): TagRuntime {
    const rng = this.rng.fork('tag/' + t.id);
    const eq = this._equipment(t);
    const short = eq ? RHYTHMS[eq.kind].swing : 0;
    const pace = eq ? this._tagPace(eq) : null;
    const n = t.arrayLength || 0;
    /* array tags: one generator per element; a literal array value seeds each element with its own entry */
    const elSpec = (i: number) => {
      const v = t.generator?.value;
      return Array.isArray(v) ? { ...t.generator, value: v[i] ?? v[v.length - 1] } : t.generator;
    };
    const gens = n ? Array.from({ length: n }, (_, i) => makeGenerator(elSpec(i), rng.fork('el/' + i), short)) : [makeGenerator(t.generator, rng, short)];
    const init = t.generator?.value !== undefined ? coerce(t, t.generator.value) : defaultValue(t);
    const rt: TagRuntime = { tag: t, gens, rng, value: init, trueValue: init, quality: 'good', ts: this.clock(), nextDue: 0, lastSimT: this.simT ?? 0,
      pace, lastWork: pace?.worked ?? 0, scan: eq ? this._tagScan(eq.unit) : null, wander: 0 };
    this.rts.set(t.id, rt);
    this.values[t.id] = init;
    return rt;
  }

  /* ── clock ───────────────────────────────────────────────────────────────────────────── */

  start(): this {
    if (this.timer) { return this; }
    this.lastReal = this.clock();
    this.timer = setInterval(() => this._safeTick(), BASE_TICK_MS);
    return this;
  }

  /* a failing tick is logged once, not 20 times a second (that would push every other entry out of the trace) */
  _safeTick(): void {
    try { this.tick(); this._tickError = null; } catch (e) {
      const m = (e as Error).message;
      if (m !== this._tickError) { this._tickError = m; this.log.add({ dir: 'error', summary: 'tick failed: ' + m }); }
    }
  }

  stop(): void { if (this.timer) { clearInterval(this.timer); this.timer = null; } this.clients.kickAll(); }

  /* Test helper: advance a fake clock in base ticks. `clock` must be a settable fake. */
  advance(ms: number, step = BASE_TICK_MS): void { for (let t = 0; t < ms; t += step) { this.opts.clock!.advance!(step); this.tick(); } }

  intervalOf(t: Tag): number {
    if (t.updateMs) { return Math.max(MIN_UPDATE_MS, +t.updateMs); }
    if (t.group) { const g = this.cfg.groups.find(x => x.id === t.group); if (g) { return Math.max(MIN_UPDATE_MS, +g.updateMs); } }
    return Math.max(MIN_UPDATE_MS, +this.cfg.device.updateMs);
  }

  tick(): void {
    const now = this.clock();
    const dtReal = Math.max(0, now - this.lastReal);
    if (now < this.lastReal) { for (const rt of this.rts.values()) { rt.nextDue = 0; } }   /* the clock was set back */
    this.lastReal = now;
    const dtSim = (dtReal / 1000) * num(this.cfg.device.timeFactor, 1);
    this.simT += dtSim;

    /* faults (expire / random onsets) */
    const fx = this.faults.tick(this.simT, now, new Set(this.rts.keys()));
    for (const f of fx.ended) { this.emit('fault', { op: 'ended', fault: f }); }
    for (const f of fx.started) { this.emit('fault', { op: 'started', fault: f }); }

    /* scenario steps */
    for (const { run, step } of this.scenarios.due(this.simT)) { this._runStep(run, step); }
    for (const r of this.scenarios.finished()) { this.emit('scenario', { op: 'finished', run: { id: r.id, name: r.name } }); }

    this._checkRunAndLink();
    const running = this._running;

    /* model */
    if (running) {
      const prev = this.model.state;
      const ns = this.model.tick(dtSim, this);
      if (ns) { this._stateChanged(prev, ns); }
    }

    for (const p of this._paces.values()) { p.advance(dtSim); }

    /* tags */
    const batch: ValueChange[] = [];
    const irregular = this.irregularity() > 0;
    const silent = new Set<ScanTiming>();
    if (irregular) { for (const s of this._scans.values()) { if (s.gap(now)) { silent.add(s); } } }
    for (const rt of this.rts.values()) {
      if (now < rt.nextDue) { continue; }
      const iv = this.intervalOf(rt.tag);
      if (irregular && rt.scan && rt.nextDue && (silent.has(rt.scan) || now < rt.nextDue + rt.scan.lateBy(rt.nextDue, iv))) { continue; }
      rt.nextDue = rt.nextDue && now - rt.nextDue < iv ? rt.nextDue + iv : now + iv;
      const ch = this._update(rt, now, running);
      if (ch) { batch.push(ch); }
    }
    if (batch.length) { this.emit('values', batch); }

    /* production postings (after the counters moved; the handshake also runs while stopped) */
    this.postings.tick();
  }

  _update(rt: TagRuntime, now: number, running: boolean): ValueChange | null {
    const t = rt.tag;
    const dt = this.simT - rt.lastSimT;
    rt.lastSimT = this.simT;
    const worked = rt.pace ? rt.pace.worked : this.simT;
    const work = rt.pace && !countsTime(t.unit) ? worked - rt.lastWork : dt;
    rt.lastWork = worked;
    const numeric = isNumericType(t.dataType);
    let raw = rt.trueValue;
    if (running) {
      const level = rt.pace ? this.irregularity() : 0;
      if (level && t.noise) {
        const a = Math.exp(-dt / WANDER_S);
        rt.wander = a * rt.wander + Math.sqrt(1 - a * a) * rt.rng.normal();
      }
      const ctx: GenContext = { t: worked, dt, work, clock: this.simT, level, state: this.model.state, tags: this.values, index: 0 };
      raw = rt.gens.length > 1 || t.arrayLength
        ? rt.gens.map((g, i) => { ctx.index = i; return this._post(rt, g.next(ctx), numeric, level); })
        : this._post(rt, rt.gens[0]!.next(ctx), numeric, level);
      rt.trueValue = raw;
    }
    const p = numeric && t.decimals !== undefined ? 10 ** (+t.decimals) : 0;
    const round = (x: unknown) => (p && Number.isFinite(x) ? Math.round((x as number) * p) / p : x);
    const { value, quality } = this._faulted(rt, raw, dt);
    const v = coerce(t, Array.isArray(value) ? value.map(round) : round(value));
    const changed = !sameValue(v, rt.value) || quality !== rt.quality;
    rt.value = v; rt.quality = quality;
    this.values[t.id] = v;
    for (const c of this.alarms.evaluate(t, v, this.simT, now, this.values)) { this.emit('alarm', c); }
    if (!changed) { return null; }
    rt.ts = now;
    return { id: t.id, value: v, quality, ts: now };
  }

  /* The value to publish: the true one with the tag's faults on it. They apply even when frozen (stuck / quality /
     flatline are visible on a stopped PLC too). dt: simulated seconds since the last update, 0 for a write. */
  _faulted(rt: TagRuntime, raw: unknown, dt: number): { value: unknown; quality: Quality } {
    const t = rt.tag, numeric = isNumericType(t.dataType);
    let quality: Quality = 'good';
    const one = (v: unknown, prev: unknown, i: number) => {
      const r = this.faults.apply(t.id, v, prev, dt, numeric, i);
      if (r.quality) { quality = r.quality; }
      return r.value;
    };
    const value = Array.isArray(raw) ? (raw as unknown[]).map((v, i) => one(v, Array.isArray(rt.value) ? rt.value[i] : v, i)) : one(raw, rt.value, 0);
    return { value, quality };
  }

  _post(rt: TagRuntime, v: unknown, numeric: boolean, level: number): unknown {
    const t = rt.tag;
    if (!numeric) { return v; }
    let x = num(v, NaN);
    if (Number.isNaN(x) && typeof v === 'boolean') { x = v ? 1 : 0; }
    const sigma = num(t.noise?.sigma, 0);
    if (sigma > 0 && Number.isFinite(x)) {
      /* noise never carries a value across the tag's range: a stopped line (speed 0, range 0..400) reads 0, not -1.2.
         A generator value already outside the range is left as it is (faults such as outOfRange apply after this). */
      const lo = num(t.range?.min, -Infinity), hi = num(t.range?.max, Infinity);
      let y = x + sigma * rt.rng.normal();
      /* a real sensor also wanders over minutes: as much as its noise, and not on a value resting at the end of its range */
      if (level && x > lo && x < hi) { y += level * sigma * rt.wander; }
      x = x >= lo && y < lo ? lo : x <= hi && y > hi ? hi : y;
    }
    return x;
  }

  /* ── run state and link ──────────────────────────────────────────────────────────────── */

  /* (an app's modelFactory may ask before load() has made the faults) */
  isRunning(): boolean { return this.cfg.device.run === 'run' && !this.faults?.device('notRunning') && !this.faults?.device('powerOff'); }

  /*
   * What the protocol server should do right now. Call per connection attempt / per request:
   *   powered   false → close the listener / refuse at TCP level (device is off)
   *   accept    false → refuse NEW connections
   *   up        false → drop existing connections, answer nothing (comm loss / flap down)
   *   latencyMs delay this reply by that much (sampled per call)
   *   error     true  → answer this request with the protocol's error reply (sampled per call)
   *   running   the controller is running (RUN vs STOP / PROGRAM / E-stop)
   */
  link(): Link {
    const f = this.faults;
    const powered = !f.device('powerOff');
    const lat = f.device('latency');
    const pe = f.device('protocolError');
    const up = powered && !f.device('commLoss') && this._flapUp();
    return {
      powered,
      accept: powered && up && !f.device('refuse'),
      up,
      latencyMs: lat ? Math.max(0, num(lat.params['ms'], 500) + num(lat.params['jitterMs'], 0) * (this.rng.next() * 2 - 1)) : 0,
      error: pe ? this.rng.chance(num(pe.params['rate'], 0.2)) : false,
      running: this.isRunning()
    };
  }

  _flapUp(): boolean {
    const fl = this.faults.device('flap');
    if (!fl) { return true; }
    const upS = Math.max(0.1, num(fl.params['upS'], 10)), downS = Math.max(0.1, num(fl.params['downS'], 5));
    const ph = ((this.clock() - fl.startedAt) / 1000) % (upS + downS);
    return ph < upS;
  }

  _linkKey(): string { const f = this.faults; return [!f.device('powerOff'), !f.device('commLoss') && this._flapUp(), !f.device('refuse')].join(); }

  _checkRunAndLink(): void {
    const r = this.isRunning();
    if (r !== this._running) { this._running = r; this.emit('run', { running: r }); }
    const k = this._linkKey();
    if (k !== this._link) { this._link = k; this.emit('link', this.link()); }
  }

  /* pa: the alarm of the state it leaves */
  _stateChanged(prev: string, ns: string, pa = this.model.alarmFor?.(prev)): void {
    const now = this.clock();
    const na = this.model.alarmFor?.(ns);
    if (pa && pa !== na) { this._emitAlarms(this.alarms.clear(pa, now)); }
    if (na) { this._emitAlarms(this.alarms.raise(na, now) || []); }
    if (ns !== prev) { this.emit('state', { state: ns, prev }); }
  }

  _emitAlarms(changes: AlarmChange[]): void { for (const c of changes) { this.emit('alarm', c); } }

  /* ── views ───────────────────────────────────────────────────────────────────────────── */

  deviceView(): DeviceView {
    return {
      ...this.cfg.device,
      preset: this.cfg.preset || null,
      state: this.model.state,
      states: this.model.states(),
      stateHeld: this.model.auto === false,
      running: this.isRunning(),
      simTimeS: this.simT,
      uptimeS: (this.clock() - this.startedAt) / 1000,
      link: this.link()
    };
  }

  tagView(id: string): TagView | null {
    const rt = this.rts.get(id);
    if (!rt) { return null; }
    return { ...rt.tag, value: jsonValue(rt.tag, rt.value), quality: rt.quality, ts: rt.ts, intervalMs: this.intervalOf(rt.tag) };
  }

  tagsView(): Array<TagView | null> { return [...this.rts.keys()].map(id => this.tagView(id)); }

  /* Raw (non-JSON) access for protocol servers. */
  get(id: string): TagValue | null { const rt = this.rts.get(id); return rt ? { value: rt.value, quality: rt.quality, ts: rt.ts, tag: rt.tag } : null; }
  tag(id: string): Tag | null { return this.rts.get(id)?.tag || null; }
  tags(): Tag[] { return [...this.rts.values()].map(r => r.tag); }

  snapshot(): Snapshot {
    return {
      app: this.app, device: this.deviceView(), tags: this.tagsView(), groups: this.cfg.groups,
      alarms: { active: this.alarms.list(), catalog: this.cfg.alarms, ackTags: this.cfg.alarmAck || {} },
      faults: { active: this.faults.list(), random: this.cfg.randomFaults },
      scenarios: { defined: this.cfg.scenarios, running: this.scenarios.list(this.simT) },
      model: this.cfg.model, settings: this.cfg.settings, clients: this.clients.list(),
      postings: this.postingsView()
    };
  }

  /* ── mutations (all persisted ones end in _changed) ──────────────────────────────────── */

  _changed(): void { this.emit('config'); }

  setDevice(patch: Partial<DeviceConfig> = {}): DeviceView {
    const allowed = ['name', 'description', 'identity', 'updateMs', 'timeFactor', 'run', 'seed', 'irregularity'];
    const p = patch as Record<string, unknown>;
    const next: DeviceConfig = { ...this.cfg.device };
    const changed: string[] = [];
    for (const k of allowed) {
      if (p[k] === undefined) { continue; }
      next[k] = k === 'identity' ? { ...next.identity, ...(p['identity'] as Record<string, unknown>) } : (k === 'updateMs' || k === 'timeFactor' ? +(p[k] as number) : p[k]);
      changed.push(k);
    }
    const errs = this.validate({ ...this.cfg, device: next });
    if (errs.length) { throw httpError(400, errs.map(e => e.path + ': ' + e.message).join('; '), errs); }
    this.cfg.device = next;
    if (changed.includes('seed')) { this.load(this.cfg); return this.deviceView(); }
    if (changed.includes('updateMs')) { for (const rt of this.rts.values()) { rt.nextDue = 0; } }
    this._checkRunAndLink();
    this.emit('device', { device: this.deviceView(), changed });
    this._changed();
    return this.deviceView();
  }

  setState(state: string, hold = true): DeviceView {
    const prev = this.model.state;
    const ns = this.model.set(state, hold);
    if (ns) { this._stateChanged(prev, ns); }
    this.emit('device', { device: this.deviceView(), changed: ['state'] });
    return this.deviceView();
  }

  releaseState(): DeviceView { this.model.release?.(); this.emit('device', { device: this.deviceView(), changed: ['state'] }); return this.deviceView(); }

  /* any value: validateConfig decides (the API hands its body on as it came) */
  setModel(model: unknown): ModelConfig {
    const m = model as ModelConfig;
    const errs = this.validate({ ...this.cfg, model: m });
    if (errs.length) { throw httpError(400, errs.map(e => e.path + ': ' + e.message).join('; '), errs); }
    const prev = this.model.state, pa = this.model.alarmFor?.(prev) ?? null;
    this.model = this._makeModel(m);
    this.cfg.model = m;
    this._stateChanged(prev, this.model.state, pa);
    this.emit('device', { device: this.deviceView(), changed: ['model'] });
    this._changed();
    return this.cfg.model;
  }

  setGroups(groups: Group[]): Group[] {
    const errs = this.validate({ ...this.cfg, groups });
    if (errs.length) { throw httpError(400, errs.map(e => e.path + ': ' + e.message).join('; '), errs); }
    this.cfg.groups = groups;
    for (const rt of this.rts.values()) { rt.nextDue = 0; }
    this._changed();
    return groups;
  }

  _tagCtx(extraIds: string[] = []): TagContext {
    return { tagIds: new Set([...this.rts.keys(), ...extraIds]), groups: new Set(this.cfg.groups.map(g => g.id)), validateAddress: this.opts.validateAddress, tags: this.cfg.tags, settings: this.cfg.settings };
  }

  addTag(t: TagInput | null | undefined): TagView | null {
    const tag = normalizeTag(t || {});
    if (this.rts.has(tag.id)) { throw httpError(409, 'tag ' + tag.id + ' already exists'); }
    const errs = validateTag(tag, this._tagCtx([tag.id]));
    if (errs.length) { throw httpError(400, errs.join('; '), errs); }
    this._addRuntime(tag);
    this.cfg.tags.push(tag);
    this.emit('structure', { op: 'add', tag });
    this._changed();
    return this.tagView(tag.id);
  }

  /* patch: the fields to change (the API hands its body on as it came; validateTag decides) */
  updateTag(id: string, patch: unknown): TagView | null {
    const rt = this.rts.get(id);
    if (!rt) { throw httpError(404, 'no tag ' + id); }
    const p = patch as TagInput;
    if (p.id && p.id !== id) { throw httpError(400, 'tag id cannot change (delete and add instead)'); }
    const tag = normalizeTag({ ...rt.tag, ...p, id });
    const errs = validateTag(tag, this._tagCtx());
    if (errs.length) { throw httpError(400, errs.join('; '), errs); }
    const perr = validatePostings(this.cfg.postings, new Map([...this.rts].map(([k, r]) => [k, k === id ? tag : r.tag])));
    if (perr.length) { throw httpError(400, 'this change breaks a production posting: ' + perr.map(e => e.path + ': ' + e.message).join('; '), perr); }
    const aerr = validateAlarmAck(this.cfg.alarmAck, new Map([...this.rts].map(([k, r]) => [k, k === id ? tag : r.tag])));
    if (aerr.length) { throw httpError(400, 'this change breaks alarm acknowledgment: ' + aerr.join('; '), aerr); }
    const prev = rt.value;
    const fresh = this._addRuntime(tag);
    this.cfg.tags[this.cfg.tags.findIndex(x => x.id === id)] = tag;
    /* keep the current value when the type still fits, so an edit does not reset a counter */
    if (rt.tag.dataType === tag.dataType && !!rt.tag.arrayLength === !!tag.arrayLength) {
      const tv = coerce(tag, rt.trueValue);   /* not the shown value: that may have a fault on it */
      fresh.trueValue = tv; fresh.gens.forEach((g, i) => g.set(Array.isArray(tv) ? tv[i] : tv));
      this.values[id] = fresh.value = coerce(tag, prev);
    }
    /* an edit elsewhere in the tag leaves its alarms (and their acknowledgment) as they are */
    if (tag.arrayLength || JSON.stringify(tag.alarms) !== JSON.stringify(rt.tag.alarms)) { this._emitAlarms(this.alarms.dropTag(id, this.clock())); }
    this.emit('structure', { op: 'update', tag, prev: rt.tag });
    this._changed();
    return this.tagView(id);
  }

  removeTag(id: string): { removed: string } {
    if (!this.rts.has(id)) { throw httpError(404, 'no tag ' + id); }
    const users = this.cfg.tags.filter(t => t.id !== id && t.generator?.type === 'follow' && t.generator.tag === id).map(t => t.id);
    if (users.length) { throw httpError(409, 'tag ' + id + ' is followed by ' + users.join(', ')); }
    const posts = this.cfg.postings.filter(p => postingTags(p).includes(id)).map(p => p.id);
    if (posts.length) { throw httpError(409, 'tag ' + id + ' is used by production posting ' + posts.join(', ')); }
    if (alarmAckTags(this.cfg.alarmAck).includes(id)) { throw httpError(409, 'tag ' + id + ' is used for alarm acknowledgment (Alarms tab)'); }
    const scns = this.cfg.scenarios.filter(s => s.steps.some(x => stepTag(x) === id)).map(s => s.id);
    if (scns.length) { throw httpError(409, 'tag ' + id + ' is used by scenario ' + scns.join(', ')); }
    const rnd = this.cfg.randomFaults.filter(f => f.target === id).map(f => f.type);
    if (rnd.length) { throw httpError(409, 'tag ' + id + ' is the target of random fault ' + rnd.join(', ')); }
    const tag = this.rts.get(id)!.tag;
    this.rts.delete(id);
    delete this.values[id];
    this.cfg.tags = this.cfg.tags.filter(t => t.id !== id);
    for (const f of this.faults.forTarget(id)) { this.faults.clear(f.id); this.emit('fault', { op: 'cleared', fault: f }); }
    this._emitAlarms(this.alarms.dropTag(id, this.clock()));
    this.emit('structure', { op: 'remove', tag });
    this._changed();
    return { removed: id };
  }

  /*
   * mode 'merge': add new ids, replace existing; 'replace': the list becomes the whole tag set.
   * Scenario steps and random faults that point at tags no longer present are dropped (and counted).
   */
  importTags(list: readonly TagInput[] | null | undefined, mode: unknown = 'merge'): { tags: number; droppedReferences: number } {
    const incoming = (list || []).map(normalizeTag);
    const tags = mode === 'replace' ? incoming : [...this.cfg.tags.filter(t => !incoming.some(n => n.id === t.id)), ...incoming];
    const ids = new Set(tags.map(t => t.id));
    const keepStep = (s: ScenarioStep) => { const t = stepTag(s); return t === undefined || ids.has(t); };
    let dropped = 0;
    const scenarios = this.cfg.scenarios.map(s => { const steps = (s.steps || []).filter(keepStep); dropped += (s.steps || []).length - steps.length; return { ...s, steps }; });
    const randomFaults = this.cfg.randomFaults.filter(f => { const ok = f.target === 'device' || ids.has(f.target as string); if (!ok) { dropped++; } return ok; });
    const postings = this.cfg.postings.filter(p => { const ok = postingTags(p).every(id => ids.has(id)); if (!ok) { dropped++; } return ok; });
    const alarmAck = Object.fromEntries(Object.entries(this.cfg.alarmAck || {}).filter(([, t]) => { const ok = ids.has(t as string); if (!ok) { dropped++; } return ok; }));
    this.load({ ...this.cfg, tags, scenarios, randomFaults, postings, alarmAck });
    return { tags: tags.length, droppedReferences: dropped };
  }

  /* source: 'client' (a protocol client: writable tags only) and 'ui' (the API) are checked; anything else is the simulator itself */
  write(id: string, value: unknown, source = 'client'): { id: string; value: unknown } {
    const rt = this.rts.get(id);
    if (!rt) { throw httpError(404, 'no tag ' + id); }
    if (source === 'client' && !rt.tag.writable) { throw httpError(403, 'tag ' + id + ' is read-only'); }
    const v = coerce(rt.tag, value);
    if ((source === 'client' || source === 'ui') && isNumericType(rt.tag.dataType)) {
      const given = [value].flat();
      /* v: a finite number can still be too large for a float32 */
      if (!given.length || !given.every(isNumber) || ![v].flat().every(Number.isFinite)) { throw httpError(400, 'tag ' + id + ' takes ' + (rt.tag.arrayLength ? 'finite numbers' : 'a finite number')); }
    }
    if (Array.isArray(v)) { rt.gens.forEach((g, i) => g.set(v[i])); } else { rt.gens[0]!.set(v); }
    rt.trueValue = v;
    const f = this._faulted(rt, v, 0), shown = coerce(rt.tag, f.value);
    rt.value = shown; rt.quality = f.quality;
    rt.ts = this.clock();
    this.values[id] = shown;
    this._emitAlarms(this.alarms.evaluate(rt.tag, shown, this.simT, rt.ts, this.values));
    this.emit('values', [{ id, value: shown, quality: f.quality, ts: rt.ts, source }]);
    if (source !== 'alarmAck') { this._alarmAckWrite(id, v); }
    return { id, value: jsonValue(rt.tag, v) };
  }

  /* A client (Fuuz, through the gateway) acknowledges over the device's own protocol: it writes an alarm
   * key, id or code to alarmAck.tag, or true to alarmAck.allTag. The simulator acks and resets the tag. */
  _alarmAckWrite(id: string, v: Value): void {
    const a: AlarmAck = this.cfg.alarmAck || {};
    if (id === a.tag && v !== '' && v !== 0) {
      const ch = this.alarms.ackRef(v, this.clock());
      for (const x of ch) { this.emit('alarm', x); }
      this.log.add({ dir: ch.length ? 'in' : 'error', summary: ch.length ? `alarm ack ${v} via ${id}` : `alarm ack ${v} via ${id}: no unacknowledged alarm matches` });
      this.write(id, typeof v === 'string' ? '' : 0, 'alarmAck');
    } else if (id === a.allTag && v === true) {
      for (const x of this.alarms.ackAll(this.clock())) { this.emit('alarm', x); }
      this.log.add({ dir: 'in', summary: `alarm ack all via ${id}` });
      this.write(id, false, 'alarmAck');
    }
  }

  /* faults */
  injectFault(f: FaultSpec, source = 'manual'): Fault {
    const fault = { ...f, target: f.target ?? 'device' };
    const errs = validateFault(fault, new Set(this.rts.keys()));
    if (errs.length) { throw httpError(400, errs.join('; '), errs); }
    const started = this.faults.start({ ...fault, source }, this.simT, this.clock());
    this.emit('fault', { op: 'started', fault: started });
    this._checkRunAndLink();
    return started;
  }

  clearFault(id: string): Fault {
    const f = this.faults.clear(id);
    if (!f) { throw httpError(404, 'no fault ' + id); }
    this.emit('fault', { op: 'cleared', fault: f });
    this._checkRunAndLink();
    return f;
  }

  clearFaults(target: string | null = null): Fault[] {
    const out: Fault[] = [];
    for (const f of this.faults.list()) { if (!target || f.target === target) { this.faults.clear(f.id); out.push(f); this.emit('fault', { op: 'cleared', fault: f }); } }
    this._checkRunAndLink();
    return out;
  }

  setRandomFaults(defs: FaultSpec[] | null | undefined): FaultSpec[] {
    const errs = (defs || []).flatMap((d, i) => validateFault(d, new Set(this.rts.keys())).map(e => `[${i}] ` + e));
    if (errs.length) { throw httpError(400, errs.join('; '), errs); }
    this.cfg.randomFaults = defs || [];
    this.faults.setRandom(this.cfg.randomFaults, this.simT);
    this._changed();
    return this.cfg.randomFaults;
  }

  /* alarms; overrides: { text? } (the API hands its body on as it came) */
  raiseAlarm(id: string, overrides?: unknown): Alarm[] {
    const c = this.alarms.raise(id, this.clock(), overrides as { text?: string } | undefined);
    if (c === null) { throw httpError(404, 'no alarm ' + id + ' in the catalog'); }
    for (const x of c) { this.emit('alarm', x); }
    return this.alarms.list();
  }

  clearAlarm(id: string): Alarm[] { for (const x of this.alarms.clear(id, this.clock())) { this.emit('alarm', x); } return this.alarms.list(); }
  ackAlarm(key: string): Alarm[] { for (const x of this.alarms.ack(key, this.clock())) { this.emit('alarm', x); } return this.alarms.list(); }
  ackAllAlarms(): Alarm[] { for (const x of this.alarms.ackAll(this.clock())) { this.emit('alarm', x); } return this.alarms.list(); }

  setAlarmCatalog(defs: CatalogAlarm[]): CatalogAlarm[] {
    const errs = this.validate({ ...this.cfg, alarms: defs });
    if (errs.length) { throw httpError(400, errs.map(e => e.path + ': ' + e.message).join('; '), errs); }
    this.cfg.alarms = defs;
    this._emitAlarms(this.alarms.setCatalog(defs, this.clock()));
    this._changed();
    return defs;
  }

  /* scenarios */
  setScenarios(list: Scenario[] | null | undefined): Scenario[] {
    const ctx = { tagIds: new Set(this.rts.keys()), alarmIds: new Set<unknown>(this.cfg.alarms.map(a => a.id)), states: new Set(this.model.states()) };
    const errs = (list || []).flatMap(s => (s?.id ? validateSteps(s.steps, ctx) : ['id is required']).map(e => (s?.id || '?') + ': ' + e));
    if (errs.length) { throw httpError(400, errs.join('; '), errs); }
    this.cfg.scenarios = list || [];
    this._changed();
    return this.cfg.scenarios;
  }

  runScenario(id: string): ScenarioRunView[] {
    const s = this.cfg.scenarios.find(x => x.id === id);
    if (!s) { throw httpError(404, 'no scenario ' + id); }
    if (this.scenarios.runs.has(id) || this._scenarioFaults(id).length) { this.stopScenario(id); }
    const run = this.scenarios.start(s, this.simT);
    this.emit('scenario', { op: 'started', run: { id, name: run.name } });
    for (const { run: r, step } of this.scenarios.due(this.simT)) { this._runStep(r, step); }
    return this.scenarios.list(this.simT);
  }

  /* the active faults a scenario started: they outlive its last step unless they have a duration */
  _scenarioFaults(id: string): Fault[] { return this.faults.list().filter(f => f.source === 'scenario:' + id); }

  /* also for a finished scenario that left faults behind */
  stopScenario(id: string): ScenarioRunView[] {
    const r = this.scenarios.stop(id), left = this._scenarioFaults(id);
    if (!r && !left.length) { throw httpError(404, 'scenario ' + id + ' is not running'); }
    for (const f of left) { this.faults.clear(f.id); this.emit('fault', { op: 'cleared', fault: f }); }
    this._checkRunAndLink();
    this.emit('scenario', { op: 'stopped', run: { id, name: r?.name ?? this.cfg.scenarios.find(s => s.id === id)?.name ?? id } });
    return this.scenarios.list(this.simT);
  }

  /* a step's fields were checked by validateSteps; a step that still fails is logged */
  _runStep(run: ScenarioRun, s: ScenarioStep): void {
    try {
      switch (s.action) {
        case 'fault': run.faults.add(this.injectFault(s.fault as FaultSpec, 'scenario:' + run.id).id); break;
        case 'clearFaults': for (const fid of [...run.faults]) { const f = this.faults.list().find(x => x.id === fid); if (f && (!s.target || f.target === s.target)) { this.clearFault(fid); run.faults.delete(fid); } } break;
        case 'alarm': this.raiseAlarm(s.id as string); break;
        case 'clearAlarm': this.clearAlarm(s.id as string); break;
        case 'write': this.write(s.tag as string, s.value, 'scenario'); break;
        case 'state': this.setState(s.state as string, true); break;
        case 'releaseState': this.releaseState(); break;
        case 'run': this.setDevice({ run: 'run' }); break;
        case 'stop': this.setDevice({ run: 'stop' }); break;
        case 'settings': this.setSettings(s.settings); break;
      }
      this.log.add({ dir: 'info', summary: `scenario ${run.id}: ${s.action}` });
    } catch (e) {
      this.log.add({ dir: 'error', summary: `scenario ${run.id}: ${s.action} failed: ${(e as Error).message}` });
    }
  }

  /* production postings */
  postingsView(): PostingsView { return { defined: this.cfg.postings, status: this.postings.list(), history: this.postings.history }; }

  setPostings(list: PostingDef[] | null | undefined): PostingsView {
    const errs = validatePostings(list, this.rts.size ? new Map([...this.rts].map(([id, r]) => [id, r.tag])) : new Map());
    if (errs.length) { throw httpError(400, errs.map(e => e.path + ': ' + e.message).join('; '), errs); }
    this.cfg.postings = list || [];
    this.postings.set(this.cfg.postings);
    this.emit('posting', { op: 'defined' });
    this._changed();
    return this.postingsView();
  }

  postNow(id: string): PostingMessage { return this.postings.postNow(id); }

  /* alarm acknowledgment tags */
  setAlarmAck(a: AlarmAck | null | undefined): AlarmAck {
    const v: AlarmAck = { ...(a?.tag ? { tag: a.tag } : {}), ...(a?.allTag ? { allTag: a.allTag } : {}) };
    const errs = validateAlarmAck(v, new Map([...this.rts].map(([id, r]) => [id, r.tag])));
    if (errs.length) { throw httpError(400, errs.join('; '), errs); }
    this.cfg.alarmAck = v;
    this._changed();
    return v;
  }
  ackPosting(id: string): PostingStatus | null { return this.postings.ack(id); }

  /* config */
  exportConfig(): SimConfig { return structuredClone(this.cfg); }
  importConfig(cfg: unknown): SimConfig { this.load(cfg); return this.exportConfig(); }
}

export { TAG_FAULTS, DEVICE_FAULTS, DATA_TYPES };
