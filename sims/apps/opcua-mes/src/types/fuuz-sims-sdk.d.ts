/*
 * Types for @fuuz-sims/sdk 1.1.1 (plain JS, no bundled types), the parts the simulators use.
 * Written from the SDK's core/src (engine, clients, api, rng, types, model, faults). Widen it here when the code
 * needs more; keep it the same in every simulator repo.
 */
declare module '@fuuz-sims/sdk' {
  import type { IncomingMessage, Server, ServerResponse } from 'node:http';

  export type Quality = 'good' | 'bad' | 'uncertain';
  export type Range = { min: number; max: number };

  export interface TagAddress { [k: string]: unknown }
  export interface Tag {
    id: string;
    name?: string;
    description?: string;
    dataType: string;
    arrayLength?: number;
    maxLength?: number;
    unit?: string;
    access?: 'read' | 'readwrite' | string;
    group?: string;
    range?: { min?: number | string; max?: number | string };
    address: TagAddress;
    [k: string]: unknown;
  }
  /* sim.get(id) */
  export interface TagValue { value: unknown; quality: Quality; ts: number; tag: Tag }
  /* a 'values' event entry */
  export interface ValueChange { id: string; value: unknown; quality: Quality; ts: number }

  /* device faults as the protocol layer sees them (Simulator.link()) */
  export interface Link { powered: boolean; up: boolean; accept: boolean; latencyMs: number; error: boolean; running: boolean }

  export interface LogEntry { seq: number; at: number; dir: string; client: string | null; summary: string; detail: string | null }
  export interface SimLog {
    on: boolean;
    seq: number;
    entries: LogEntry[];
    add(e: { dir?: string; client?: string | null; summary: string; detail?: unknown }): void;
    since(seq?: number): LogEntry[];
    clear(): void;
  }

  export interface ClientHandle {
    id: string;
    request(n?: number): void;
    error(msg: unknown): void;
    update(patch?: { info?: Record<string, unknown> }): void;
    close(): void;
  }
  export interface ClientView { id: string; protocol: string; remote: string; ip: string | null; host: string | null; gateway: boolean; info: Record<string, unknown>; connectedAt: number; requests: number; errors: number; ratePerS: number; [k: string]: unknown }
  export interface Clients {
    add(c: { protocol: string; remote: string; info?: Record<string, unknown>; kick?: (() => void) | null }): ClientHandle;
    list(): ClientView[];
    kick(id: string): boolean;
    kickAll(): void;
  }

  export interface Alarm { key: string; id: string; code: string | number; text: string; severity: number; category?: string; active: boolean; acked: boolean; [k: string]: unknown }
  export interface Alarms { list(): Alarm[]; history: unknown[]; [k: string]: unknown }

  export interface Fault { id: string; target: string; type: string; params: Record<string, unknown>; startedAt: number; [k: string]: unknown }
  export interface Faults { list(): Fault[]; device(type: string): Fault | null; forTarget(target: string): Fault[]; [k: string]: unknown }

  export interface StateModel { state: string; auto: boolean; cfg: { initial?: string; states: Record<string, unknown> }; states(): string[]; set(state: string, hold?: boolean): unknown; release(): void; [k: string]: unknown }

  export class Rng {
    constructor(seed: unknown, label?: string);
    seed: string;
    label: string;
    rand: () => number;
    gauss: (mu?: number, sd?: number) => number;
    next(): number;
    normal(): number;
    uniform(min: number, max: number): number;
    range(r: number | Range | null | undefined, dflt?: number): number;
    int(min: number, max: number): number;
    intRange(r: number | Range | null | undefined, dflt?: number): number;
    chance(p: number): boolean;
    exp(mean: number): number;
    pick<T>(list: readonly T[]): T;
    weighted<T>(list: readonly T[], w?: (x: T) => number): T;
    fork(label: string): Rng;
  }
  export class Pink { constructor(rng: Rng); next(): number }

  export interface DeviceConfig {
    name: string;
    description?: string;
    identity?: Record<string, unknown>;
    updateMs?: number;
    timeFactor?: number;
    run?: 'run' | 'stop';
    seed?: unknown;
    [k: string]: unknown;
  }
  export interface SimConfig {
    preset?: string | null;
    device: DeviceConfig;
    settings?: Record<string, unknown>;
    tags: Tag[];
    model?: unknown;
    groups?: unknown[];
    alarms?: unknown[];
    scenarios?: unknown[];
    postings?: unknown[];
    randomFaults?: unknown[];
    [k: string]: unknown;
  }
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

  export interface Simulator {
    app: { id: string; title: string; protocol: string; version: string };
    cfg: SimConfig;
    opts: Record<string, unknown>;
    clock: () => number;
    clients: Clients;
    log: SimLog;
    alarms: Alarms;
    faults: Faults;
    model: StateModel;
    rng: Rng;
    startedAt: number;
    /* simulated seconds since start */
    simT: number;
    rts: Map<string, { tag: Tag; value: unknown; quality: Quality; ts: number; [k: string]: unknown }>;
    scenarios: { list(simT: number): unknown[] };
    isRunning(): boolean;
    link(): Link;
    deviceView(): DeviceView;
    tagView(id: string): (Tag & { value: unknown; quality: Quality; ts: number; intervalMs: number }) | null;
    tagsView(): Array<Tag & { value: unknown; quality: Quality; ts: number; intervalMs: number }>;
    get(id: string): TagValue | null;
    tag(id: string): Tag | null;
    tags(): Tag[];
    snapshot(): Record<string, unknown>;
    write(id: string, value: unknown, source?: string): unknown;
    setDevice(patch?: Partial<DeviceConfig>): DeviceView;
    setSettings(patch: Record<string, unknown>, replace?: boolean): Record<string, unknown>;
    setState(state: string, hold?: boolean): DeviceView;
    releaseState(): DeviceView;
    setParams?(...a: unknown[]): unknown;
    addTag(t: Partial<Tag>): Tag;
    updateTag(id: string, patch: Partial<Tag>): Tag;
    removeTag(id: string): unknown;
    injectFault(f: { target: string; type: string; params?: Record<string, unknown>; durationS?: number }, source?: string): Fault;
    clearFault(id: string): unknown;
    clearFaults(target?: string | null): unknown;
    raiseAlarm(id: string, overrides?: Record<string, unknown>): Alarm[];
    clearAlarm(id: string): Alarm[];
    ackAlarm(key: string): Alarm[];
    ackAllAlarms(): Alarm[];
    exportConfig(): SimConfig;
    importConfig(cfg: unknown): SimConfig;
    advance(ms: number, step?: number): void;
    start(): void;
    stop(): void;
    on(ev: string, fn: (e: never) => void): this;
    once(ev: string, fn: (e: never) => void): this;
    off(ev: string, fn: (e: never) => void): this;
    emit(ev: string, ...a: unknown[]): boolean;
    [k: string]: unknown;
  }
  export type Sim = Simulator;

  /* an app route handler: return a value (200 JSON), [status, body] or [status, body, contentType, headers] */
  export interface RouteContext { req: IncomingMessage; res: ServerResponse; body: unknown; q: URLSearchParams; params: Record<string, string>; [k: string]: unknown }
  export type Route = (method: string, path: string, fn: (c: RouteContext) => unknown) => void;

  export interface MetaField { key: string; label: string; type: string; [k: string]: unknown }
  export interface StartSimOptions {
    app: { id: string; title: string; protocol: string; version: string };
    appDir: URL | string;
    defaultPreset: string;
    validateAddress?: (tag: Tag, ctx: { tags: Tag[]; settings: Record<string, unknown> }) => string[];
    validateSettings?: (s: Record<string, unknown>, cfg: SimConfig) => string[];
    validateIdentity?: (identity: Record<string, unknown>) => string[];
    modelFactory?: (cfg: unknown, rng: Rng, sim: Simulator) => unknown;
    meta?: unknown;
    routes?: (route: Route, sim: Simulator) => void;
    env?: Record<string, string | undefined>;
    stateFile?: string;
    uiPort?: number;
    uiDir?: string;
    clock?: (() => number) & { advance?: (ms: number) => void };
    handleSignals?: boolean;
    [k: string]: unknown;
  }

  export interface PresetStore { dir: string; list(): Array<{ id: string; title: string; description: string; device: string | null; tags: number }>; load(id: string): SimConfig | null }
  export interface SimContext {
    sim: Simulator;
    api: { server: Server; close(): Promise<void>; [k: string]: unknown };
    port: number;
    store: { file: string; load(): unknown; saveSoon(get: () => unknown): void; saveNow(cfg: unknown): void };
    presets: PresetStore;
    shutdown(): Promise<void>;
  }

  export interface ApiSecurity { origins: string[]; any: boolean; token: string | null; [k: string]: unknown }

  export function startSim(opts: StartSimOptions): Promise<SimContext>;
  export function presetStore(appDir: URL | string): PresetStore;
  export function apiSecurity(env?: Record<string, string | undefined>): ApiSecurity;
  export function accessCheck(req: IncomingMessage, security?: ApiSecurity): { ok: boolean; status?: number; code?: string; [k: string]: unknown };
  export function originAllowed(origin: string, host: string, origins?: string[]): boolean;
  export function coerce(tag: Pick<Tag, 'dataType'> & Partial<Tag>, v: unknown): unknown;
  export function coerceScalar(dataType: string, v: unknown, maxLength?: number): unknown;
  export function jsonValue(tag: Pick<Tag, 'dataType'> & Partial<Tag>, v: unknown): unknown;
  export function isNumericType(t: string): boolean;
  export const DATA_TYPES: Record<string, { kind: string; [k: string]: unknown }>;
}
