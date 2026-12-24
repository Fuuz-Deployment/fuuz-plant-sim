/*
 * failures.mjs — failure modes on the P-F curve (contracts/profile.md § Failure modes).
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
import { compileValue } from '../../contracts/lib/expr.mjs';
import { shapeValue } from './signals.mjs';

const mean = (r, d) => (r ? (r.min + r.max) / 2 : d);

export class FailureRt {
  constructor(def, machine, scope, rng) {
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

  get phase() { return !this.active ? null : (this.failed || this.p >= 1 ? 'failed' : (this.p >= this.pP ? 'detectable' : 'incipient')); }

  affectedPaths() { return this.effects.map(e => e.signal.tag.path); }

  /* start a time-driven episode at progress p0 */
  _startTimeDriven(t, p0, pfOverride, injectedBy) {
    let onsetToP, pf;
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

  _begin(t, p0, injectedBy) {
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

  /* manual / scenario injection; an episode that is already running takes over startP (forward only) and pfHours */
  inject(t, { startP = 0, pfHours = null, hold = false, injectedBy = 'manual' } = {}) {
    this.hold = !!hold;
    if (this.active) { this._takeOver(t, startP, pfHours, injectedBy); return this.truthId; }
    this._startTimeDriven(t, startP, pfHours, injectedBy);
    if (this.p >= 1) { this._reachF(t); }
    return this.truthId;
  }

  /* the same episode (truthId, onset) goes on time-driven from here and, like any injected one, runs to F */
  _takeOver(t, startP, pfHours, injectedBy) {
    if (this.failed || this.inMaint || (startP <= this.p && pfHours === null)) { return; }
    if (pfHours !== null || !this.timeDriven) { this.totalH = (pfHours ?? mean(this.def.pfHours, 24)) / Math.max(1e-6, 1 - this.pP); }
    this.timeDriven = true;
    this.planAt = null;
    this.injectedBy = injectedBy;
    this.p = Math.max(this.p, startP);
    if (this.pMs === null && this.p >= this.pP) { this.pMs = t; }
    if (this.p >= 1) { this._reachF(t); } else { this.machine.engine.emitTruth(this); }
  }

  /* called every step with the running time of the step (hours, 0 when not running) */
  advance(t, runH, faultRate) {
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

  _usageProgress(t) {
    const s = this.usageSignal;
    if (!s) { return; }
    const half = this.usage.pAt * 0.5;
    const p = (s.x - half) / (this.usage.fAt - half);
    if (!this.active) {
      if (p > 0) {
        this.pP = half / (this.usage.fAt - half);
        this.timeDriven = false;
        this._begin(t, p, 'random');
      }
      return;
    }
    this.p = p < 0 ? 0 : (p > 1 ? 1 : p);
  }

  _reachF(t) {
    if (this.failed) { return; }
    this.failed = true;
    this.fMs = t;
    if (this.pMs === null) { this.pMs = t; }
    this.machine.engine.emitTruth(this);
    this.machine.onFailure(this, t);
  }

  /* repair: effects clear, counters reset, events fire (the machine does the events/stop) */
  clear(t) {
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

  qualityShift(characteristic) {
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

  truthRow() {
    const m = this.machine;
    return {
      ts: this.onsetMs, truth_id: this.truthId, site: m.siteCode, area: m.areaCode, line: m.lineCode,
      workunit: m.code, module: this.moduleCode, failure_mode: this.id,
      p_ts: this.pMs, f_ts: this.fMs, cleared_ts: this.clearedMs,
      affected: JSON.stringify(this.affectedPaths()), injected_by: this.injectedBy
    };
  }
}
