/*
 * types.ts — the shapes the engine reads: profiles, archetypes and bindings (plant/profiles, plant/hierarchy,
 * contracts/profile.md) and the resolved plant (contracts/lib/resolve.mjs, here contracts/resolve.ts).
 *
 * These files are the simulator's own data (shipped under plant/, or PLANT_ROOT): they are read as they are,
 * without a decode, exactly as before. Fields the engine does not read are not listed; every profile field is
 * optional unless resolve / the engine always needs it.
 */
import type { NumOrRange, Range } from './rng.ts';

/* a number, or an expression string (contracts/expr) */
export type Expr = number | string;
export type UaType = 'Double' | 'Int32' | 'UInt32' | 'Boolean' | 'String';
/* a value in the engine's tag store */
export type EngineValue = number | string | boolean;
export type Params = Record<string, unknown>;

export interface Noise { sigma?: number; sigmaPct?: number; pink?: boolean }
export interface Behavior {
  type: string;
  noise?: Noise;
  value?: Expr; changePerHour?: number; range?: Range; choices?: number[]; step?: number;
  expr?: string;
  target?: Expr; lagSec?: number;
  ambient?: Expr; rise?: Expr; load?: Expr; tauSec?: number;
  on?: string; resetOn?: string; rate?: Expr; increment?: Expr; wrapAt?: number; initial?: NumOrRange;
  start?: Expr; min?: number; max?: number;
  lo?: number; hi?: number; revert?: number;
}

/* a tag definition: a profile signal (with a behaviour) or a standard tag (resolve.ts standardTags) */
export interface TagDef {
  name: string;
  dataType: UaType;
  class: string;
  unit?: string;
  lo?: number; hi?: number;
  states?: string[];
  decimals?: number;
  sampleMs?: number;
  deadband?: number;
  push?: string;
  subscription?: string;
  writable?: boolean;
  standard?: boolean;
  behavior?: Behavior;
}
export interface SignalDef extends TagDef { behavior: Behavior }

export interface EffectDef { signal: string; mode?: string; shape: string; magnitude: Expr; applyTo?: string }
export interface FailureModeSpec {
  id: string; name: string; category?: string;
  mtbfHours?: number;
  onsetToPHours?: NumOrRange; pfHours?: NumOrRange;
  usageDriven?: { signal: string; pAt: number; fAt: number };
  effects: EffectDef[];
  quality?: Array<{ characteristic: string; shape?: string; shift: Expr }>;
  repair?: { atP?: number; planProb?: number; resetsSignals?: string[]; event?: string };
  atFailure?: { state?: string; reason?: string; durationMin?: NumOrRange; alarm?: string };
}
/* a failure mode of a resolved machine (its scope added by resolve) */
export interface FailureModeDef extends FailureModeSpec { scopeKey?: string; moduleKey?: string | null; moduleCode?: string }
export interface AlarmSpec { id: string; code: string; severity: number; text: string; when?: string; trips?: boolean }
export interface AlarmDef extends AlarmSpec { moduleKey: string | null; moduleCode: string }

export interface Archetype {
  id: string; name: string;
  params?: Params; signals?: SignalDef[]; failureModes?: FailureModeSpec[]; alarms?: AlarmSpec[];
  _file?: string;
}

export interface PhaseDef { name: string; durationMin?: NumOrRange; producing?: boolean; state?: string; setpoints?: Record<string, Expr> }
export interface SlittingDef { lanesPerRun?: NumOrRange; maxKnives?: number; minEdgeTrimMm?: number; dropLengthM?: NumOrRange }
export interface ProcessDef {
  type: string;
  rateUnit?: string;
  nominalSpeed?: Expr; nominalCpm?: Expr; nominalRate?: Expr;
  accelSec?: number; threadSpeed?: number;
  pitchM?: number; densityKgM3?: number;
  slitting?: SlittingDef;
  phases?: PhaseDef[];
  setupMin?: NumOrRange; changeoverMin?: NumOrRange; changeoverEveryUow?: NumOrRange;
  turnaroundMin?: NumOrRange; turnaroundState?: string;
  uowWeightKg?: NumOrRange; uowCycles?: NumOrRange; uowDurationMin?: NumOrRange;
  multsPerPass?: NumOrRange; pieceLengthM?: NumOrRange; piecesPerCutLine?: NumOrRange;
  partsPerCycle?: number; batchQty?: NumOrRange;
  bundlePieces?: number; stackParts?: number;
  setupReason?: string; changeoverReason?: string; turnaroundReason?: string;
}
export interface Availability { starvedProb?: number; starvedReason?: string; minorStopMtbfMin?: number; minorStopReasons?: string[]; minorStopDurationMin?: NumOrRange }
export interface CharacteristicDef { name: string; target: Expr; lsl?: Expr; usl?: Expr; sigma: number; per?: string; sampleEvery?: number; everyMin?: number }
export interface QualityDef { scrapRate?: number; startupScrapPieces?: number; characteristics?: CharacteristicDef[] }

/* plc.roofing (contracts/roll-former-hmi.md § Configuration), resolve.ts ROOFING_DEFAULTS */
export interface RoofingCfg {
  watchdogSec: number; watchdogRequired: boolean; maxLines: number; minPanelMm: number; maxPanelMm: number;
  bundlePieces: number; holdDecelMs: number; unholdMs: number; labels: number; gaugeSigmaMm: number; autostartMs: number;
}
export interface PlcCfg { facts: boolean; commands: boolean; countBatchPieces: number; countBatchSec: number; roofing: RoofingCfg | null }

export interface MachineSpec {
  archetype: string;
  process: ProcessDef;
  mode?: string;
  followsShifts?: boolean;
  plc?: { facts?: boolean; commands?: boolean; countBatchPieces?: number; countBatchSec?: number; roofing?: Partial<RoofingCfg> | null };
  availability?: Availability;
  quality?: QualityDef;
  params?: Params; signals?: SignalDef[]; failureModes?: FailureModeSpec[]; alarms?: AlarmSpec[];
  disableSignals?: string[]; disableFailureModes?: string[];
}
export type ModuleSpec = Omit<MachineSpec, 'process'>;
export interface BufferDef { after: string; capacity: number; unit?: string }
export interface ProfileNode {
  key: string; level: string; name: string;
  children?: ProfileNode[];
  line?: { sequence?: string[]; buffers?: BufferDef[] };
  machine?: MachineSpec;
  module?: ModuleSpec;
}

export interface MaterialAttrs { thicknessMm?: number; widthMm?: number; colourCode?: string; coatingClass?: string; grade?: string; [k: string]: unknown }
export interface Material { code: string; weight?: number; attributes: MaterialAttrs }
export interface Product {
  code: string;
  workUnits?: string[]; materialCodes?: string[]; toolingCode?: string;
  attributes?: { slitWidthMm?: number; widthMm?: number; [k: string]: unknown };
}
export interface UnitOfWork { kind?: string; label?: string; idPrefix?: string }
export interface Shifts { timeZone?: string; starts?: string[]; plannedDownMinPerShift?: number; weekendsOff?: boolean }
export interface Ambient { meanC?: number; dailySwingC?: number }

export interface Profile {
  id: string; name: string; version?: string; description?: string; card?: unknown;
  sizes: Record<string, { include: '*' | string[] } | undefined>;
  tree: ProfileNode[];
  unitOfWork?: UnitOfWork; materials?: Material[]; products?: Product[];
  shifts?: Shifts; ambient?: Ambient; reasons?: Record<string, unknown>; reasonRoles?: Record<string, string>;
  _file?: string; _dir?: string;
}
export interface Bound { code: string; status: string }
export interface Binding { plantType: string; enterprise: Bound; site: Bound; nodes: Record<string, Bound | undefined>; _file?: string }

/* ── the resolved plant (resolvePlant) ── */
export interface PlantNode {
  key: string; code: string; status: string; level: string; name: string;
  parentKey: string | null; parentCode: string;
  path: string; pathParts: string[]; depth: number;
}
export interface ResolvedModule extends PlantNode {
  archetype: string; archetypeName: string; params: Params;
  signals: SignalDef[]; failureModes: FailureModeSpec[]; alarms: AlarmSpec[];
}
export interface ResolvedMachine extends PlantNode {
  archetype: string; archetypeName: string;
  siteCode: string; areaCode: string; lineCode: string; lineKey: string | null;
  params: Params;
  process: ProcessDef;
  mode: string;
  followsShifts: boolean;
  plc: PlcCfg;
  availability: Availability;
  quality: QualityDef;
  signals: SignalDef[];
  failureModes: FailureModeDef[];
  alarms: AlarmDef[];
  modules: ResolvedModule[];
}
export interface ResolvedTag {
  path: string; nodeId: string;
  site: string; area: string; line: string; workunit: string; module: string;
  signal: string;
  dataType: UaType; unit: string; lo: number | undefined; hi: number | undefined; class: string;
  states: string[] | undefined; decimals: number | undefined;
  sampleMs: number; deadband: number; push: string; subscription: string;
  writable: boolean; standard: boolean;
}
export interface ResolvedLine { key: string; code: string; path: string; sequence: string[]; buffers: Array<BufferDef & { afterKey: string }> }
export interface PlantCounts {
  nodes: number; machines: number; modules: number; signals: number; standard: number; tags: number;
  subscriptionA: number; subscriptionB: number; push5m: number; estSamplesPerSec: number; proposed: number;
}
export interface ResolvedPlant {
  plantType: string; name: string; version: string | undefined; size: string;
  namespaceUri: string;
  enterprise: Bound; site: Bound;
  nodes: PlantNode[]; machines: ResolvedMachine[]; lines: ResolvedLine[]; tags: ResolvedTag[]; counts: PlantCounts;
  unitOfWork: UnitOfWork | undefined; materials: Material[]; products: Product[];
  shifts: Shifts; ambient: Ambient; reasons: Record<string, unknown>; reasonRoles: Record<string, string>;
}

/* an Error with an HTTP status (the control API answers it) */
export type HttpError = Error & { status: number };
export const httpError = (status: number, msg: string): HttpError => Object.assign(new Error(msg), { status });
/* the status of a thrown value, if it carries one */
export const statusOf = (e: unknown): number | undefined => {
  const s = (e as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
};
/* e.message, as the JS read it (a thrown non-Error gives undefined) */
export const messageOf = (e: unknown): string => (e as { message: string }).message;
