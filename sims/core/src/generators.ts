/*
 * generators.ts — how a tag's value evolves.
 *
 * A generator is compiled once from its spec into { next(ctx), set(v) }:
 *   next(ctx)  the new value; ctx = { t, dt, state, tags, index }
 *              t     simulated seconds since start (time acceleration applies), on the machine's own process clock:
 *                    with device.irregularity on it runs a little fast or slow and waits in short stops (irregular.ts)
 *              dt    simulated seconds since this tag last updated (exact: integrate a power or a flow with it)
 *              work  the part of dt the machine worked: counters count with it
 *              clock simulated seconds since start, exact; signals with a period of CALENDAR_S or more (a shift, a
 *                    day) follow it
 *              (work, clock and level are the Simulator's; without them everything is exact)
 *              level how irregular (0 = off): sine and triangle peaks then differ from cycle to cycle
 *              state the device model's current state (string)
 *              tags  { <tagId>: value } — current values of every tag
 *              index element index for array tags
 *   set(v)     a client or the UI wrote v: stateful generators continue from it (a counter write
 *              resets the count, a walk continues from the written value), stateless ones are
 *              overwritten at their next update.
 *
 * Generators are deterministic for a given seed: all randomness comes from the tag's forked Rng.
 */
import { compile } from './expr.ts';
import { hash01 } from './irregular.ts';
import type { Rng } from './rng.ts';

export interface GeneratorSpec {
  type?: string;
  value?: unknown;
  tag?: string;
  expr?: string;
  when?: string;
  values?: unknown;
  default?: unknown;
  [k: string]: unknown;
}
export interface GenContext { t: number; dt: number; work?: number; clock?: number; level?: number; state: string; tags: Record<string, unknown>; index?: number }
export interface Generator { next(ctx: GenContext): unknown; set(v: unknown): void }
export interface GeneratorType { label: string; fields: string[] }

const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : (v === undefined || v === null || v === '' ? d : (Number.isFinite(+(v as number)) ? +(v as number) : d)));
const range = (spec: GeneratorSpec, dmin = 0, dmax = 100) => ({ min: num(spec['min'], dmin), max: num(spec['max'], dmax) });
const truthy = (v: unknown): boolean => (typeof v === 'string' ? v.length > 0 : !!num(v));

/* a period this long is the calendar's (shift, order, day), not the machine's */
const CALENDAR_S = 4 * 3600;
const timeFor = (ctx: GenContext, periodS: number): number => (periodS >= CALENDAR_S ? ctx.clock ?? ctx.t : ctx.t);

/* The share (0..1) of a swinging signal's span, as a machine makes it: every peak and valley falls short of the range by
   its own amount. half: the count of half cycles since a valley (0 = valley, 1 = peak, 2 = valley); curve: 0..1 → 0..1.
   u: a number in [0, 1) for each half cycle. short 0 gives the plain curve. */
function swing(half: number, short: number, u: (n: number) => number, curve: (f: number) => number): number {
  const n = Math.floor(half);
  const end = (i: number) => (i % 2 ? 1 - short * u(i) : short * u(i));
  const a = end(n), b = end(n + 1);
  return a + (b - a) * curve(half - n);
}
/* u() for swing(): fixed per (seed, tag, half cycle) */
function perHalfCycle(rng: Rng): (n: number) => number {
  const salt = Math.floor(rng.fork('swing').next() * 4294967296);
  return n => hash01(salt, n);
}
/* how far this cycle's peaks may fall short: under half the span, so a peak stays above a valley; the calendar's are exact */
const shortOf = (ctx: GenContext, periodS: number, short: number): number => (periodS >= CALENDAR_S ? 0 : Math.min(0.45, short * (ctx.level ?? 0)));

/* Expression context: t, dt, state, index, and every tag id as a name. */
function exprCtx(ctx: GenContext): Record<string, unknown> {
  return Object.assign(Object.create(null) as Record<string, unknown>, ctx.tags, { t: ctx.t, dt: ctx.dt, state: ctx.state, index: ctx.index ?? 0 });
}

export const GENERATOR_TYPES: Record<string, GeneratorType> = {
  constant: { label: 'Constant', fields: ['value'] },
  manual:   { label: 'Manual (writes only)', fields: ['value'] },
  sine:     { label: 'Sine', fields: ['min', 'max', 'periodS', 'phaseDeg'] },
  ramp:     { label: 'Ramp (sawtooth)', fields: ['min', 'max', 'periodS'] },
  triangle: { label: 'Triangle', fields: ['min', 'max', 'periodS'] },
  square:   { label: 'Square / toggle', fields: ['low', 'high', 'periodS', 'duty'] },
  random:   { label: 'Random (uniform)', fields: ['min', 'max'] },
  walk:     { label: 'Random walk', fields: ['min', 'max', 'start', 'stepSigma', 'revert', 'mean'] },
  counter:  { label: 'Counter', fields: ['start', 'ratePerS', 'increment', 'when', 'rollover'] },
  steps:    { label: 'Step sequence', fields: ['values', 'dwellS'] },
  expr:     { label: 'Expression', fields: ['expr'] },
  follow:   { label: 'Follow another tag', fields: ['tag', 'gain', 'offset', 'tauS'] },
  state:    { label: 'By device state', fields: ['values', 'default'] }
};

/* a value of a `state` generator is a literal, or an object with a type: a nested generator */
const isSpec = (v: unknown): v is GeneratorSpec => !!v && typeof v === 'object' && !Array.isArray(v) && !!(v as GeneratorSpec).type;

export function validateGenerator(spec: unknown, tagIds: Set<string> | null = null): string[] {
  const errs: string[] = [];
  if (!spec || typeof spec !== 'object') { return ['generator must be an object']; }
  const g = spec as GeneratorSpec;
  if (!Object.hasOwn(GENERATOR_TYPES, g.type as string)) { return ['unknown generator type ' + JSON.stringify(g.type)]; }
  const posNum = (k: string) => { if (g[k] !== undefined && !(num(g[k], NaN) > 0)) { errs.push(k + ' must be a positive number'); } };
  ['periodS', 'dwellS', 'tauS'].forEach(posNum);
  if (['sine', 'ramp', 'triangle', 'random', 'walk'].includes(g.type as string)) {
    const r = range(g);
    if (r.max < r.min) { errs.push('max must be >= min'); }
  }
  if (g.type === 'steps' && !(Array.isArray(g.values) && g.values.length)) { errs.push('steps needs a non-empty values array'); }
  if (g.type === 'state' && (!g.values || typeof g.values !== 'object')) { errs.push('state needs a values map { <state>: value }'); }
  if (g.type === 'state') {
    for (const [k, v] of [...Object.entries(g.values || {}).map(([s, x]) => ['values.' + s, x] as const), ['default', g.default] as const]) {
      if (isSpec(v)) { errs.push(...validateGenerator(v, tagIds).map(e => k + ': ' + e)); }
    }
  }
  if (g.type === 'follow') {
    if (!g.tag) { errs.push('follow needs tag'); } else if (tagIds && !tagIds.has(g.tag)) { errs.push('follow: unknown tag ' + g.tag); }
  }
  for (const k of ['expr', 'when']) {
    if (g[k] !== undefined && g[k] !== '') { try { compile(g[k], { rand: () => 0, gauss: () => 0 }); } catch (e) { errs.push(k + ': ' + (e as Error).message); } }
  }
  return errs;
}

/* short: how far a sine or triangle peak may fall short of its range at level 1 (irregular.ts, Rhythm.swing) */
export function makeGenerator(spec: GeneratorSpec | null | undefined, rng: Rng, short = 0): Generator {
  const g: GeneratorSpec = spec || { type: 'manual' };
  const seeded = { rand: () => rng.next(), gauss: (mu = 0, sd = 1) => mu + sd * rng.normal() };
  switch (g.type) {
    case 'constant':
    case 'manual': {
      let v: unknown = g.value ?? 0;
      return { next: () => v, set: x => { v = x; } };
    }
    case 'sine': {
      const { min, max } = range(g); const p = num(g['periodS'], 60); const ph = num(g['phaseDeg']) * Math.PI / 180;
      const u = perHalfCycle(rng);
      return {
        next: ctx => {
          const t = timeFor(ctx, p), amp = shortOf(ctx, p, short);
          if (!amp) { return min + (max - min) * (0.5 + 0.5 * Math.sin(2 * Math.PI * t / p + ph)); }
          return min + (max - min) * swing(2 * (t / p + ph / (2 * Math.PI)) + 0.5, amp, u, f => (1 - Math.cos(Math.PI * f)) / 2);
        },
        set() {}
      };
    }
    case 'ramp': {
      const { min, max } = range(g); const p = num(g['periodS'], 60);
      return { next: ctx => { const t = timeFor(ctx, p); return min + (max - min) * (((t % p) + p) % p) / p; }, set() {} };
    }
    case 'triangle': {
      const { min, max } = range(g); const p = num(g['periodS'], 60);
      const u = perHalfCycle(rng);
      return {
        next: ctx => {
          const t = timeFor(ctx, p), amp = shortOf(ctx, p, short);
          if (amp) { return min + (max - min) * swing(2 * t / p, amp, u, x => x); }
          const f = (((t % p) + p) % p) / p;
          return min + (max - min) * (f < 0.5 ? 2 * f : 2 - 2 * f);
        },
        set() {}
      };
    }
    case 'square': {
      const p = num(g['periodS'], 10); const duty = Math.min(1, Math.max(0, num(g['duty'], 0.5)));
      const lo = g['low'] ?? 0, hi = g['high'] ?? 1;
      return { next: ctx => { const t = timeFor(ctx, p); return (((t % p) + p) % p) / p < duty ? hi : lo; }, set() {} };
    }
    case 'random': {
      const { min, max } = range(g);
      return { next: () => rng.uniform(min, max), set() {} };
    }
    case 'walk': {
      const { min, max } = range(g);
      const mean = num(g['mean'], (min + max) / 2);
      const sigma = num(g['stepSigma'], (max - min) / 50);
      const revert = Math.min(1, Math.max(0, num(g['revert'], 0.05)));
      let v = num(g['start'], mean);
      return {
        next: ctx => {
          const steps = Math.max(1, ctx.dt || 1);              /* sigma is per simulated second */
          v += revert * (mean - v) * Math.min(1, steps) + sigma * Math.sqrt(steps) * rng.normal();
          v = v < min ? min + (min - v) * 0.5 : (v > max ? max - (v - max) * 0.5 : v);
          v = Math.min(max, Math.max(min, v));
          return v;
        },
        set: x => { v = num(x, v); }
      };
    }
    case 'counter': {
      let v = num(g['start'], 0);
      let acc = 0;
      const rate = num(g['ratePerS'], 1);
      const inc = num(g['increment'], 1);
      const when = g.when ? compile(g.when, seeded) : null;
      const roll = g['rollover'] !== undefined ? num(g['rollover'], 0) : 0;
      return {
        next: ctx => {
          if (!when || truthy(when(exprCtx(ctx)))) {
            acc += rate * (ctx.work ?? ctx.dt ?? 0);
            const n = Math.floor(acc);
            if (n > 0) { acc -= n; v += n * inc; }
          }
          if (roll > 0 && v >= roll) { v = v % roll; }
          return v;
        },
        set: x => { v = num(x, 0); acc = 0; }
      };
    }
    case 'steps': {
      const vals: readonly unknown[] = Array.isArray(g.values) && g.values.length ? g.values : [0];
      const d = num(g['dwellS'], 10);
      return { next: ctx => vals[Math.floor(Math.max(0, timeFor(ctx, d)) / d) % vals.length], set() {} };
    }
    case 'expr': {
      const f = compile(g.expr ?? '0', seeded);
      return { next: ctx => f(exprCtx(ctx)), set() {} };
    }
    case 'follow': {
      const gain = num(g['gain'], 1), off = num(g['offset'], 0), tau = num(g['tauS'], 0);
      let v: number | null = null;
      return {
        next: ctx => {
          const target = num(ctx.tags[g.tag as string]) * gain + off;
          if (v === null || tau <= 0) { v = target; } else { v += (target - v) * (1 - Math.exp(-(ctx.dt || 0) / tau)); }
          return v;
        },
        set: x => { v = num(x, v ?? 0); }
      };
    }
    case 'state': {
      /* each value may be a literal or a nested generator spec */
      const subs = Object.create(null) as Record<string, Generator>;
      let i = 0;
      for (const [k, sv] of Object.entries((g.values || {}) as Record<string, unknown>)) {
        subs[k] = isSpec(sv) ? makeGenerator(sv, rng.fork('state/' + (i++)), short) : { next: () => sv, set() {} };
      }
      const dflt: Generator = isSpec(g.default) ? makeGenerator(g.default, rng.fork('state/default'), short) : { next: () => g.default ?? 0, set() {} };
      return { next: ctx => (subs[ctx.state] || dflt).next(ctx), set: x => { for (const s of Object.values(subs)) { s.set(x); } dflt.set(x); } };
    }
  }
  throw new Error('unknown generator type ' + g.type);
}
