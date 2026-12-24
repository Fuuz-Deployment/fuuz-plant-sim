/*
 * generators.ts — how a tag's value evolves.
 *
 * A generator is compiled once from its spec into { next(ctx), set(v) }:
 *   next(ctx)  the new value; ctx = { t, dt, state, tags, index }
 *              t     simulated seconds since start (time acceleration applies)
 *              dt    simulated seconds since this tag last updated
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
export interface GenContext { t: number; dt: number; state: string; tags: Record<string, unknown>; index?: number }
export interface Generator { next(ctx: GenContext): unknown; set(v: unknown): void }
export interface GeneratorType { label: string; fields: string[] }

const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : (v === undefined || v === null || v === '' ? d : (Number.isFinite(+(v as number)) ? +(v as number) : d)));
const range = (spec: GeneratorSpec, dmin = 0, dmax = 100) => ({ min: num(spec['min'], dmin), max: num(spec['max'], dmax) });
const truthy = (v: unknown): boolean => (typeof v === 'string' ? v.length > 0 : !!num(v));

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

export function makeGenerator(spec: GeneratorSpec | null | undefined, rng: Rng): Generator {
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
      return { next: ctx => min + (max - min) * (0.5 + 0.5 * Math.sin(2 * Math.PI * ctx.t / p + ph)), set() {} };
    }
    case 'ramp': {
      const { min, max } = range(g); const p = num(g['periodS'], 60);
      return { next: ctx => min + (max - min) * (((ctx.t % p) + p) % p) / p, set() {} };
    }
    case 'triangle': {
      const { min, max } = range(g); const p = num(g['periodS'], 60);
      return { next: ctx => { const f = (((ctx.t % p) + p) % p) / p; return min + (max - min) * (f < 0.5 ? 2 * f : 2 - 2 * f); }, set() {} };
    }
    case 'square': {
      const p = num(g['periodS'], 10); const duty = Math.min(1, Math.max(0, num(g['duty'], 0.5)));
      const lo = g['low'] ?? 0, hi = g['high'] ?? 1;
      return { next: ctx => ((((ctx.t % p) + p) % p) / p < duty ? hi : lo), set() {} };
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
            acc += rate * (ctx.dt || 0);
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
      return { next: ctx => vals[Math.floor(Math.max(0, ctx.t) / d) % vals.length], set() {} };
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
        subs[k] = isSpec(sv) ? makeGenerator(sv, rng.fork('state/' + (i++))) : { next: () => sv, set() {} };
      }
      const dflt: Generator = isSpec(g.default) ? makeGenerator(g.default, rng.fork('state/default')) : { next: () => g.default ?? 0, set() {} };
      return { next: ctx => (subs[ctx.state] || dflt).next(ctx), set: x => { for (const s of Object.values(subs)) { s.set(x); } dflt.set(x); } };
    }
  }
  throw new Error('unknown generator type ' + g.type);
}
