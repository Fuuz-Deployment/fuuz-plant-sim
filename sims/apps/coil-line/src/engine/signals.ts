/*
 * signals.ts — signal behaviours (contracts/profile.md § Behaviours).
 *
 * A profile signal compiles ONCE into a SignalRt: every expression is precompiled with
 * contracts/lib/expr.mjs against the engine's seeded rng, and every per-update constant (decay
 * factors, noise sigma) is computed up front, so the tick loop does no parsing and no allocation.
 *
 * Pipeline per update:  behaviour → failure-mode effects (add / mul / noise) → noise → decimals → type.
 * perCycle signals run that pipeline when they LATCH (on their event), not on every update.
 * Sensor faults are applied later by the engine (they are a data-quality layer over the true value).
 */
import { compileValue, compile } from './contracts/expr.ts';
import type { Compiled } from './contracts/expr.ts';
import { Pink } from './rng.ts';
import type { Range, Rng } from './rng.ts';
import type { FailureRt } from './failures.ts';
import type { Machine, Scope } from './machine.ts';
import type { EngineValue, ResolvedTag, SignalDef } from './types.ts';

/* a failure-mode effect on a signal: mode 0 add, 1 mul, 2 noise */
export interface Effect { fm: FailureRt; mode: number; shape: string; fMag: Compiled | null; signal: SignalRt }
/* an active sensor fault (engine.ts) */
export interface SensorFault { type: string; since: number; until: number; dir: number; by: string; frozen?: EngineValue; drift?: number }

export const K = { constant: 0, setpoint: 1, expr: 2, follow: 3, thermal: 4, counter: 5, perCycle: 6, integrate: 7, walk: 8 };

/* P-F curve shapes: f(p) for p in [0, 1]. pP = progress at which P (detectable) is reached. */
const E4 = Math.exp(4) - 1;
type Shape = (p: number, pP: number) => number;
export const SHAPES: Record<string, Shape> = {
  linear: p => p,
  exp: p => (Math.exp(4 * p) - 1) / E4,
  step: (p, pP) => (p >= pP ? 1 : 0),
  noise: p => p
};
const LINEAR: Shape = SHAPES['linear']!;
export const shapeValue = (shape: string | undefined, p: number, pP = 0): number => ((shape !== undefined && SHAPES[shape]) || LINEAR)(p < 0 ? 0 : (p > 1 ? 1 : p), pP);

const num = (v: unknown): number => (v === undefined || v === null || v === '' ? 0 : (typeof v === 'boolean' ? (v ? 1 : 0) : (typeof v === 'number' ? v : (Number.isFinite(+(v as number)) ? +(v as number) : 0))));

export class SignalRt {
  def: SignalDef;
  name: string;
  scope: Scope;
  ctx: Scope['ctx'];
  tag: ResolvedTag;
  i: number;
  rng: Rng;
  machine!: Machine;
  kind: number;
  isBool: boolean; isString: boolean; isInt: boolean; isUnsigned: boolean; isCounter: boolean;
  lo: number; hi: number; span: number; clampLo: boolean; clampHi: boolean;
  sampleMs: number; sampleSteps: number; dt: number;
  decimals: number | null; quant: number;
  sigma: number; pink: Pink | null;
  fValue: Compiled | null | undefined;
  pChange: number | undefined; range: Range | null | undefined; choices: number[] | null | undefined; step: number | undefined;
  fExpr: Compiled | undefined;
  fTarget: Compiled | null | undefined; alpha: number | undefined;
  fAmbient: Compiled | null | undefined; fRise: Compiled | null | undefined; fLoad: Compiled | null | undefined;
  on: string | null | undefined; resetOn: string | null | undefined;
  fRate: Compiled | null | undefined; fInc: Compiled | null | undefined; wrapAt: number | undefined;
  fStart: Compiled | null | undefined; min: number | undefined; max: number | undefined;
  wLo: number | undefined; wHi: number | undefined; wStep: number | undefined; revert: number | undefined; mid: number | undefined;
  effects: Effect[];
  targetEffects: Effect[];
  x: number;
  out: EngineValue;
  counterOffset: number;
  fault: SensorFault | null;
  /*
   * def: the signal (archetype/profile shape); scope: { ctx, sig, machine, key }; tag: resolved tag;
   * rng: this signal's forked Rng; stepMs: engine step
   */
  constructor(def: SignalDef, scope: Scope, tag: ResolvedTag, tagIndex: number, rng: Rng, stepMs: number) {
    this.def = def;
    this.name = def.name;
    this.scope = scope;
    this.ctx = scope.ctx;
    this.tag = tag;
    this.i = tagIndex;
    this.rng = rng;
    const b = def.behavior;
    this.kind = (K as Record<string, number | undefined>)[b.type] as number;
    if (this.kind === undefined) { throw new Error('signal ' + def.name + ': unknown behaviour ' + b.type); }
    this.isBool = def.dataType === 'Boolean';
    this.isString = def.dataType === 'String';
    this.isInt = def.dataType === 'Int32' || def.dataType === 'UInt32';
    this.isUnsigned = def.dataType === 'UInt32';
    this.isCounter = def.class === 'COUNTER';
    this.lo = typeof def.lo === 'number' ? def.lo : 0;
    this.hi = typeof def.hi === 'number' ? def.hi : (typeof def.lo === 'number' ? def.lo + 100 : 100);
    this.span = this.hi - this.lo || 1;
    this.clampLo = typeof def.lo === 'number' && def.class !== 'COUNTER';
    this.clampHi = typeof def.hi === 'number' && def.class !== 'COUNTER';
    this.sampleMs = Math.max(stepMs, Math.round((def.sampleMs || 1000) / stepMs) * stepMs);
    this.sampleSteps = this.sampleMs / stepMs;
    this.dt = this.sampleMs / 1000;
    this.decimals = Number.isInteger(def.decimals) ? def.decimals! : null;
    this.quant = this.decimals === null ? 0 : Math.pow(10, this.decimals);
    const rngFns = { rand: rng.rand, gauss: rng.gauss };
    const cv = (v: unknown): Compiled | null => (v === undefined ? null : compileValue(v, rngFns));
    /* noise */
    const nz = b.noise || {};
    this.sigma = nz.sigma ?? (nz.sigmaPct ? nz.sigmaPct / 100 * this.span : 0);
    this.pink = nz.pink ? new Pink(rng) : null;
    /* behaviour fields */
    switch (this.kind) {
      case K.constant: this.fValue = cv(b.value); break;
      case K.setpoint:
        this.fValue = cv(b.value);
        this.pChange = b.changePerHour ? 1 - Math.exp(-b.changePerHour * this.dt / 3600) : 0;
        this.range = b.range || null; this.choices = b.choices || null; this.step = b.step || 0;
        break;
      case K.expr: this.fExpr = compile(b.expr, rngFns); break;
      case K.follow:
        this.fTarget = cv(b.target);
        this.alpha = b.lagSec! > 0 ? 1 - Math.exp(-this.dt / b.lagSec!) : 1;
        break;
      case K.thermal:
        this.fAmbient = cv(b.ambient); this.fRise = cv(b.rise); this.fLoad = cv(b.load);
        this.alpha = 1 - Math.exp(-this.dt / b.tauSec!);
        break;
      case K.counter:
        this.on = b.on || null; this.resetOn = b.resetOn || null;
        this.fRate = cv(b.rate); this.fInc = b.increment === undefined ? null : cv(b.increment);
        this.wrapAt = b.wrapAt || 0;
        break;
      case K.perCycle: this.on = b.on; this.fValue = cv(b.value); break;
      case K.integrate:
        this.fStart = cv(b.start); this.fRate = cv(b.rate); this.resetOn = b.resetOn || null;
        this.min = b.min ?? -Infinity; this.max = b.max ?? Infinity;
        break;
      case K.walk:
        this.wLo = b.lo; this.wHi = b.hi; this.wStep = b.step; this.revert = b.revert ?? 0.05;
        this.mid = (b.lo! + b.hi!) / 2;
        break;
    }
    this.effects = [];      /* applyTo value: [{ fm, mode: 0 add | 1 mul | 2 noise, shape, fMag }] — filled by the machine */
    this.targetEffects = []; /* applyTo target (follow/thermal/integrate): applied to the target (integrate: its rate) */
    this.x = 0;             /* behaviour state (true, pre-noise) */
    this.out = 0;           /* last computed (true) output */
    this.counterOffset = 0; /* COUNTER_RESET sensor fault: published = x - offset */
    this.fault = null;      /* active sensor fault { type, until, frozen, drift } */
  }

  /* initial state; called once after the scope context is populated */
  init(): void {
    const c = this.ctx;
    switch (this.kind) {
      case K.constant: this.x = num(this.fValue!(c)); break;
      case K.setpoint: this.x = num(this.fValue!(c)); break;
      case K.follow: this.x = num(this.fTarget!(c)); break;
      case K.thermal: {
        const amb = this.fAmbient ? num(this.fAmbient(c)) : c.ambient;
        this.x = amb + num(this.fRise!(c)) * num(this.fLoad!(c));
        break;
      }
      case K.counter: { const ini = this.def.behavior.initial; this.x = ini === undefined ? 0 : (typeof ini === "number" ? ini : Math.round(this.rng.range(ini))); break; }
      case K.perCycle: this.x = num(this.fValue!(c)); this.out = this.finish(this.x, false); break;
      case K.integrate: this.x = num(this.fStart!(c)); break;
      case K.walk: this.x = this.mid! + (this.rng.next() - 0.5) * (this.wHi! - this.wLo!) * 0.2; break;
    }
    if (this.kind === K.expr && this.isString) { this.out = ''; }
    else if (this.kind !== K.perCycle) { this.out = this.isString ? '' : this.finish(this.x, false); }
  }

  /* one sample (every sampleMs of sim time). Returns the true value (sensor faults come later). */
  sample(): EngineValue {
    const c = this.ctx;
    let v: number | undefined;
    switch (this.kind) {
      case K.constant: v = num(this.fValue!(c)); break;
      case K.setpoint:
        if (this.pChange && this.rng.next() < this.pChange) {
          if (this.choices && this.choices.length) { this.x = this.rng.pick(this.choices); }
          else if (this.range) {
            let nv = this.rng.uniform(this.range.min, this.range.max);
            if (this.step) { nv = Math.round(nv / this.step) * this.step; }
            this.x = nv;
          }
        }
        v = this.x; break;
      case K.expr: {
        const r = this.fExpr!(c);
        if (this.isString) { this.out = r === undefined || r === null ? '' : String(r); return this.out; }
        v = num(r); break;
      }
      case K.follow: this.x += (this._tgt(num(this.fTarget!(c))) - this.x) * this.alpha!; v = this.x; break;
      case K.thermal: {
        const amb = this.fAmbient ? num(this.fAmbient(c)) : c.ambient;
        this.x += (this._tgt(amb + num(this.fRise!(c)) * num(this.fLoad!(c))) - this.x) * this.alpha!;
        v = this.x; break;
      }
      case K.counter:
        if (this.fRate) { this.x += num(this.fRate(c)) * this.dt; if (this.wrapAt) { this.x %= this.wrapAt; } }
        v = this.x; break;
      case K.perCycle: return this.out;
      case K.integrate: {
        let x = this.x + this._tgt(num(this.fRate!(c))) * this.dt;
        if (x < this.min!) { x = this.min!; } else if (x > this.max!) { x = this.max!; }
        this.x = x; v = x; break;
      }
      case K.walk: {
        let x = this.x + this.rng.normal() * this.wStep! - this.revert! * (this.x - this.mid!);
        if (x < this.wLo!) { x = this.wLo!; } else if (x > this.wHi!) { x = this.wHi!; }
        this.x = x; v = x; break;
      }
    }
    this.out = this.finish(v, this.kind !== K.counter);
    return this.out;
  }

  /* applyTo:'target' effects (add / mul) on a behaviour target, so they rise and decay with its dynamics */
  _tgt(v: number): number {
    const eff = this.targetEffects;
    for (let k = 0; k < eff.length; k++) {
      const e = eff[k]!;
      const fm = e.fm;
      if (!fm.active) { continue; }
      const f = (SHAPES[e.shape] || LINEAR)(fm.p > 1 ? 1 : fm.p, fm.pP);
      const m = e.fMag ? num(e.fMag(fm.scope.ctx)) : 0;
      if (e.mode === 1) { v *= 1 + m * f; } else { v += m * f; }
    }
    return v;
  }

  /* effects → noise → decimals → data type */
  /* v is the behaviour's number (undefined only for an unknown kind, as before) */
  finish(v: number | undefined, withNoise: boolean): EngineValue {
    if (this.isString) { return v === undefined || v === null ? '' : String(v); }
    let noiseMul = 1, noiseAdd = 0;
    const eff = this.effects;
    for (let k = 0; k < eff.length; k++) {
      const e = eff[k]!;
      const fm = e.fm;
      if (!fm.active) { continue; }
      const f = (SHAPES[e.shape] || LINEAR)(fm.p > 1 ? 1 : fm.p, fm.pP);
      const m = e.fMag ? num(e.fMag(fm.scope.ctx)) : 0;
      if (e.mode === 0) { v = v! + m * f; }
      else if (e.mode === 1) { v = v! * (1 + m * f); }
      else { if (this.sigma > 0) { noiseMul *= 1 + m * f; } else { noiseAdd += Math.abs(m) * f; } }
    }
    if (withNoise && !this.isBool) {
      const sd = (this.sigma * noiseMul + noiseAdd) * this.scope.engine.tun.noise;
      if (sd > 0) { v = v! + sd * (this.pink ? this.pink.next() : this.rng.normal()); }
    }
    if (this.isBool) { return v !== 0 && v === v; }
    v = v as number;
    /* instrument range: a transmitter saturates at its EURange (sensor faults are applied after this) */
    if (this.clampLo && v < this.lo) { v = this.lo; } else if (this.clampHi && v > this.hi) { v = this.hi; }
    if (this.quant) { v = Math.round(v * this.quant) / this.quant; }
    else if (this.decimals === 0) { v = Math.round(v); }
    if (this.isInt) { v = Math.round(v); if (this.isUnsigned && v < 0) { v = 0; } }
    if (v !== v) { this.scope.engine.nanCount++; v = 0; }
    return v;
  }

  /* engine events */
  onEvent(n: number): void {
    if (this.kind === K.counter) {
      this.x += (this.fInc ? num(this.fInc(this.ctx)) : 1) * n;
      if (this.wrapAt) { this.x %= this.wrapAt; }
    } else if (this.kind === K.perCycle) {
      this.x = num(this.fValue!(this.ctx));
      this.out = this.finish(this.x, true);
    }
  }
  onReset(): void {
    if (this.kind === K.integrate) { this.x = num(this.fStart!(this.ctx)); }
    else { this.x = 0; }
    this.counterOffset = 0;
  }
}
