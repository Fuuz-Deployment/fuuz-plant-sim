/*
 * failures.ts — failure modes on the P-F curve (contracts/profile.md § Failure modes).
 *
 *   onset ──(onsetToPHours)──▶ P (detectable) ──(pfHours)──▶ F (functional failure) ──(durationMin)──▶ repaired
 *
 * Progress p runs 0 → 1 from onset to F. pP is the progress at which P is reached.
 *  - time-driven: p advances with RUNNING time only (wear is a function of use).
 *    Random onsets: a countdown of running hours drawn from Exp(mtbfHours), consumed at
 *    faultRate × running time — the same Poisson process as a per-step Bernoulli, without the draws.
 *  - usage-driven: p = clamp((c − ½·pAt) / (fAt − ½·pAt), 0, 1) of the usage counter's TRUE value
 *    (a sensor fault on the counter does not un-wear the blade). Onset when c crosses ½·pAt,
 *    P at pAt, F at fAt.
 *  - manual injection: starts at startP and advances time-driven (pfHours override, or the mode's
 *    mean pfHours, or 24 h for usage-driven modes). `hold` freezes progress.
 */
import { compileValue } from './contracts/expr.ts';
import type { Compiled } from './contracts/expr.ts';
import { shapeValue } from './signals.ts';
import type { Effect, SignalRt } from './signals.ts';
import type { NumOrRange, Range, Rng } from './rng.ts';
import type { AlarmRt, Machine, Scope } from './machine.ts';
import type { FailureModeDef } from './types.ts';

/* the mean of a {min, max} range (a plain number gives NaN, as it always did) */
const mean = (r: NumOrRange | undefined, d: number): number => (r ? ((r as Range).min + (r as Range).max) / 2 : d);

/* a sim_truth row (ilp.ts truthLine) */
export interface TruthRow {
  ts: number | null; truth_id: string | null; site: string; area: string; line: string; workunit: string; module: string; failure_mode: string;
  p_ts: number | null; f_ts: number | null; cleared_ts: number | null; affected: string; injected_by: string | null;
}
export interface InjectOptions { startP?: number; pfHours?: number | null; hold?: boolean; injectedBy?: string }

export class FailureRt {
  def: FailureModeDef;
  id: string;
  name: string;
  category: string | undefined;
  machine: Machine;
  scope: Scope;
  moduleCode: string;
  moduleKey: string | null;
  rng: Rng;
  usage: NonNullable<FailureModeDef['usageDriven']> | null;
  usageSignal: SignalRt | null;
  active: boolean;
  failed: boolean;
  hold: boolean;
  p: number;
  pP: number;
  totalH: number;
  timeDriven: boolean;
  truthId: string | null;
  onsetMs: number | null; pMs: number | null; fMs: number | null; clearedMs: number | null;
  injectedBy: string | null;
  effects: Effect[];
  qualityShifts: Array<{ characteristic: string; shape: string; fShift: Compiled }>;
  rPlan: Rng;
  planAt: number | null;
  inMaint: boolean;
  onsetCountdownH: number;
  /* the alarm a failure stop raised (machine.ts onFailure) */
  _alarm: AlarmRt | null | undefined;
  constructor(def: FailureModeDef, machine: Machine, scope: Scope, rng: Rng) {
    this.def = def;
    this.id = def.id;
    this.name = def.name;
    this.category = def.category;
    this.machine = machine;
    this.scope = scope;                 /* machine or module scope (expression context for magnitudes) */
    this.moduleCode = def.moduleCode || '';
    this.moduleKey = def.moduleKey || null;
    this.rng = rng;
    this.usage = def.usageDriven || null;
    this.usageSignal = null;            /* SignalRt, resolved by the machine */
    this.active = false;
    this.failed = false;                /* F reached, in the atFailure period */
    this.hold = false;
    this.p = 0;
    this.pP = 0;
    this.totalH = 1;
    this.timeDriven = !this.usage;
    this.truthId = null;
    this.onsetMs = null; this.pMs = null; this.fMs = null; this.clearedMs = null;
    this.injectedBy = null;
    this.effects = [];                  /* [{ signal: SignalRt, mode, shape, fMag }] */
    this.qualityShifts = (def.quality || []).map(q => ({ characteristic: q.characteristic, shape: q.shape || 'exp', fShift: compileValue(q.shift, { rand: rng.rand, gauss: rng.gauss }) }));
    this.rPlan = rng.fork('plan');   /* own stream: the plan draw must not shift the onset sequence */
    this.planAt = null;
    this.inMaint = false;
    this.onsetCountdownH = this.def.mtbfHours && !this.usage ? rng.exp(this.def.mtbfHours) : Infinity;
  }

  get phase(): string | null { return !this.active ? null : (this.failed || this.p >= 1 ? 'failed' : (this.p >= this.pP ? 'detectable' : 'incipient')); }

  affectedPaths(): string[] { return this.effects.map(e => e.signal.tag.path); }

  /* start a time-driven episode at progress p0 */
  _startTimeDriven(t: number, p0: number, pfOverride: number | null, injectedBy: string): void {
    let onsetToP: number, pf: number;
    if (this.usage) {
      const half = this.usage.pAt * 0.5;
      this.pP = half / (this.usage.fAt - half);
      pf = pfOverride ?? mean(this.def.pfHours, 24);
      this.totalH = pf / Math.max(1e-6, 1 - this.pP);
    } else {
      onsetToP = this.rng.range(this.def.onsetToPHours, 0);
      pf = pfOverride ?? this.rng.range(this.def.pfHours, 24);
      this.totalH = Math.max(1e-6, onsetToP + pf);
      this.pP = onsetToP / this.totalH;
    }
    this.timeDriven = true;
    this._begin(t, p0, injectedBy);
  }

  _begin(t: number, p0: number, injectedBy: string): void {
    this.active = true;
    this.failed = false;
    this.p = Math.max(0, Math.min(1, p0));
    this.onsetMs = t;
    this.pMs = this.p >= this.pP ? t : null;
    this.fMs = null;
    this.clearedMs = null;
    this.injectedBy = injectedBy;
    /* planned (condition-based) repair, v1.2: random / usage episodes are caught at atP of the P→F
       interval with probability planProb. Manual and scenario injections always run to F. */
    const rep = this.def.repair;
    this.inMaint = false;
    this.planAt = injectedBy === 'random' && rep && typeof rep.atP === 'number' && this.rPlan.chance(rep.planProb ?? 1) ? this.pP + rep.atP * (1 - this.pP) : null;
    const m = this.machine;
    this.truthId = m.code + ':' + (this.moduleCode || '-') + ':' + this.id + ':' + t;
    m.engine.emitTruth(this);
  }

  /* manual / scenario injection */
  inject(t: number, { startP = 0, pfHours = null, hold = false, injectedBy = 'manual' }: InjectOptions = {}): string | null {
    if (this.active) { this.hold = !!hold; return this.truthId; }
    this.hold = !!hold;
    this._startTimeDriven(t, startP, pfHours, injectedBy);
    if (this.p >= 1) { this._reachF(t); }
    return this.truthId;
  }

  /* called every step with the running time of the step (hours, 0 when not running) */
  advance(t: number, runH: number, faultRate: number): void {
    if (!this.active) {
      if (this.usage) { this._usageProgress(t); return; }
      if (runH > 0 && this.onsetCountdownH !== Infinity) {
        this.onsetCountdownH -= runH * faultRate;
        if (this.onsetCountdownH <= 0) { this._startTimeDriven(t, 0, null, 'random'); }
      }
      return;
    }
    if (this.failed || this.hold || this.inMaint) { return; }
    if (this.timeDriven) {
      if (runH > 0) { this.p += runH / this.totalH; }
    } else {
      this._usageProgress(t);
      if (!this.active) { return; }
    }
    if (this.pMs === null && this.p >= this.pP) { this.pMs = t; this.machine.engine.emitTruth(this); }
    if (this.planAt !== null && this.p >= this.planAt && this.p < 1) { this.inMaint = true; this.machine.onPlannedRepair(this, t); return; }
    if (this.p >= 1) { this.p = 1; this._reachF(t); }
  }

  _usageProgress(t: number): void {
    const s = this.usageSignal;
    if (!s) { return; }
    const u = this.usage!;
    const half = u.pAt * 0.5;
    const p = (s.x - half) / (u.fAt - half);
    if (!this.active) {
      if (p > 0) {
        this.pP = half / (u.fAt - half);
        this.timeDriven = false;
        this._begin(t, p, 'random');
      }
      return;
    }
    this.p = p < 0 ? 0 : (p > 1 ? 1 : p);
  }

  _reachF(t: number): void {
    if (this.failed) { return; }
    this.failed = true;
    this.fMs = t;
    if (this.pMs === null) { this.pMs = t; }
    this.machine.engine.emitTruth(this);
    this.machine.onFailure(this, t);
  }

  /* repair: effects clear, counters reset, events fire (the machine does the events/stop) */
  clear(t: number): boolean {
    if (!this.active) { return false; }
    this.active = false;
    this.failed = false;
    this.hold = false;
    this.inMaint = false;
    this.planAt = null;
    this.clearedMs = t;
    this.machine.engine.emitTruth(this);
    this.p = 0;
    this.timeDriven = !this.usage;
    if (this.def.mtbfHours && !this.usage) { this.onsetCountdownH = this.rng.exp(this.def.mtbfHours); }
    return true;
  }

  qualityShift(characteristic: string): number {
    if (!this.active) { return 0; }
    let s = 0;
    for (const q of this.qualityShifts) {
      if (q.characteristic === characteristic) {
        const f = shapeValue(q.shape, this.p, this.pP);
        s += Number(q.fShift(this.scope.ctx)) * f;
      }
    }
    return s;
  }

  truthRow(): TruthRow {
    const m = this.machine;
    return {
      ts: this.onsetMs, truth_id: this.truthId, site: m.siteCode, area: m.areaCode, line: m.lineCode,
      workunit: m.code, module: this.moduleCode, failure_mode: this.id,
      p_ts: this.pMs, f_ts: this.fMs, cleared_ts: this.clearedMs,
      affected: JSON.stringify(this.affectedPaths()), injected_by: this.injectedBy
    };
  }
}
