/*
 * irregular.ts — what makes a simulated machine keep time like a real one.
 *
 * A perfect simulator makes a part every 8.000 s and publishes every 1.000 s for ever. A real machine drifts, waits a
 * few seconds for the next part, and its values reach the gateway late, or not at all for a moment and then together.
 * Two things live here, both drawn from the seed and both off when device.irregularity is 'off':
 *
 *   Pace         a machine's process clock. advance(dt) turns dt simulated seconds into the seconds of work done in
 *                them: cycles run a little long or short, the rate wanders over the shift, and short stops (below what
 *                the machine reports as a stop) do no work at all. Everything of one machine that follows its clock
 *                (cycle position, step, every counter) stays consistent with the rest: only the time between the
 *                counts changes. How it varies depends on the kind of equipment (RHYTHMS).
 *   ScanTiming   when values are read and published: a scan is late by a varying amount, never early, and now and then
 *                a unit's values stop for a moment and then arrive together, caught up.
 *
 * At one setting a pace is a function of (seed, unit, simulated time) alone, for steps up to JUMP_S: how often it
 * is asked, or the time factor, changes nothing.
 */
import type { Rng } from './rng.ts';

/* device.irregularity → how strongly everything here applies */
export const IRREGULARITY = { off: 0, low: 0.5, normal: 1, high: 2 } as const;
export type Irregularity = keyof typeof IRREGULARITY;
export const isIrregularity = (x: unknown): x is Irregularity => typeof x === 'string' && Object.hasOwn(IRREGULARITY, x);
export const irregularityOf = (x: unknown): number => (isIrregularity(x) ? IRREGULARITY[x] : 0);

export interface Rhythm {
  /* cycle to cycle: relative sigma, and for how long one deviation lasts (s) */
  cycle: number; cycleS: number;
  /* the slow wander of the rate (material, tool wear, operator): relative sigma and its time constant (s) */
  drift: number; driftS: number;
  /* short stops: mean running time between them (s, 0 = none), median and longest duration (s) */
  stopEveryS: number; stopS: number; stopMaxS: number;
  /* sine and triangle signals: how far a peak may fall short, as a share of the span */
  swing: number;
}

/*
 * One rhythm per kind of equipment. The short stops are the ones a machine does not report: a gap in the infeed, a
 * chip cleared, an operator who reaches for a part. The reported ones (Fault, Starved, …) are the state models'.
 */
export const RHYTHMS = {
  /* a machine nobody classified */
  machine:   { cycle: 0.03, cycleS: 8, drift: 0.02, driftS: 900, stopEveryS: 600, stopS: 5, stopMaxS: 20, swing: 0.15 },
  /* fast packaging: steady when it runs, many gaps of a few seconds */
  packaging: { cycle: 0.03, cycleS: 4, drift: 0.02, driftS: 1200, stopEveryS: 240, stopS: 4, stopMaxS: 15, swing: 0.15 },
  /* people set the pace: every cycle differs, and they wait */
  manual:    { cycle: 0.18, cycleS: 25, drift: 0.05, driftS: 2400, stopEveryS: 420, stopS: 12, stopMaxS: 60, swing: 0.2 },
  /* automatic assembly and welding cells */
  assembly:  { cycle: 0.05, cycleS: 20, drift: 0.02, driftS: 1800, stopEveryS: 500, stopS: 8, stopMaxS: 40, swing: 0.15 },
  /* presses and injection moulding: the machine controls the cycle, so it hardly varies; stops are rare */
  press:     { cycle: 0.01, cycleS: 30, drift: 0.01, driftS: 3600, stopEveryS: 1500, stopS: 10, stopMaxS: 45, swing: 0.1 },
  /* machine tools: the program is exact, loading, gauging and chips are not */
  machining: { cycle: 0.025, cycleS: 60, drift: 0.02, driftS: 2400, stopEveryS: 900, stopS: 15, stopMaxS: 60, swing: 0.1 },
  /* robots: repeatable moves, short waits for the part or the cell */
  robot:     { cycle: 0.015, cycleS: 10, drift: 0.01, driftS: 1800, stopEveryS: 200, stopS: 2.5, stopMaxS: 12, swing: 0.1 },
  /* continuous process: never stops for seconds; levels and loops swing by different amounts at different speeds */
  process:   { cycle: 0.12, cycleS: 240, drift: 0.08, driftS: 3600, stopEveryS: 0, stopS: 0, stopMaxS: 0, swing: 0.25 },
  /* power and utilities: load cycles as long as the demand makes them */
  energy:    { cycle: 0.25, cycleS: 120, drift: 0.12, driftS: 2400, stopEveryS: 0, stopS: 0, stopMaxS: 0, swing: 0.3 },
  /* coil and web lines, continuous flow: the speed wanders, the strip does not stop for seconds */
  strip:     { cycle: 0.01, cycleS: 45, drift: 0.02, driftS: 2400, stopEveryS: 0, stopS: 0, stopMaxS: 0, swing: 0.1 },
  /* vehicles: slow for traffic, wait at crossings */
  vehicle:   { cycle: 0.1, cycleS: 15, drift: 0.03, driftS: 900, stopEveryS: 180, stopS: 4, stopMaxS: 20, swing: 0.1 }
} as const satisfies Record<string, Rhythm>;
export type RhythmKind = keyof typeof RHYTHMS;

/* the machine a tag belongs to, for its pace; null = a controller clock or heartbeat, which keeps exact time */
export interface Equipment { unit: string; kind: RhythmKind }

const SEGMENT_S = 1;          /* the rate is redrawn once per simulated second */
const MIN_RATE = 0.2, MAX_RATE = 1.8;
const JUMP_S = 3600;          /* longer in one go = the computer slept: worked through evenly, not drawn second by second */

export class Pace {
  readonly rhythm: Rhythm;
  private readonly rng: Rng;
  private readonly level: () => number;
  /* seconds of work done since the start */
  worked = 0;
  private left = 0;           /* of the current segment */
  private rate = 1;
  /* the rate it runs at, also in a short stop */
  runRate = 1;
  private cyc = 0;            /* the two wanders, unit sigma */
  private dri = 0;
  private toStop = Infinity;  /* running seconds until the next short stop at level 1 */

  constructor(rng: Rng, kind: RhythmKind, level: () => number) {
    this.rng = rng; this.rhythm = RHYTHMS[kind]; this.level = level;
    this.cyc = rng.normal(); this.dri = rng.normal();
    if (this.rhythm.stopEveryS) { this.toStop = rng.exp(this.rhythm.stopEveryS); }
  }

  /* dt simulated seconds → the seconds of work done in them (dt itself when irregularity is off) */
  advance(dt: number): number {
    if (!(dt > 0)) { return 0; }
    if (!this.level() || dt > JUMP_S) { this.rate = this.runRate = 1; this.left = 0; this.worked += dt; return dt; }
    let work = 0, rest = dt;
    while (rest > 0) {
      if (this.left <= 1e-9) { this.segment(); }
      const u = Math.min(rest, this.left);
      work += u * this.rate;
      this.left -= u; rest -= u;
    }
    this.worked += work;
    return work;
  }

  /* the share of dt it worked: what a rate over dt is multiplied by */
  share(dt: number): number { return dt > 0 ? this.advance(dt) / dt : 1; }

  private segment(): void {
    const k = this.level(), r = this.rhythm, rng = this.rng;
    if (this.toStop <= 0) {
      this.toStop = rng.exp(r.stopEveryS);
      this.rate = 0;
      this.left = Math.min(r.stopMaxS, r.stopS * Math.exp(0.7 * rng.normal()));   /* many short, few long */
      return;
    }
    this.toStop -= SEGMENT_S * k;
    const step = (x: number, tau: number) => { const a = Math.exp(-SEGMENT_S / tau); return a * x + Math.sqrt(1 - a * a) * rng.normal(); };
    this.cyc = step(this.cyc, r.cycleS);
    this.dri = step(this.dri, r.driftS);
    this.rate = this.runRate = Math.min(MAX_RATE, Math.max(MIN_RATE, 1 + k * (r.cycle * this.cyc + r.drift * this.dri)));
    this.left = SEGMENT_S;
  }
}

/* A duration that is a fixed number in the settings (a cycle, a dwell) as this one turned out: around `s`, skewed to
   the long side, because work overruns more than it finishes early. rel: relative sigma at level 1. */
export function varied(rng: Rng, s: number, level: number, rel = 0.1): number {
  if (!level || !(s > 0)) { return s; }
  const sd = rel * level;
  return s * Math.min(3, Math.max(0.5, Math.exp(sd * rng.normal() - sd * sd / 2)));
}

/* a number in [0, 1) fixed by (key, n) */
export function hash01(key: number, n: number): number {
  let h = Math.imul(key ^ (n | 0), 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/* ── when values arrive (real time) ── */

/* the interval below which a scan is taken as exact (a PLC's fast task) */
const EXACT_MS = 200;
const LATE = 0.12, LATE_MAX = 0.45;             /* of the interval: sigma at level 1, and the most */
const GAP_EVERY_MS = 420_000, GAP_MS = 1400, GAP_MAX_MS = 4000;
const GAP_AHEAD_MS = 50 * GAP_EVERY_MS;         /* further ahead than any draw */

export class ScanTiming {
  private readonly rng: Rng;
  private readonly level: () => number;
  private readonly salt: number;
  private gapAt = 0;
  private gapEnd = 0;

  constructor(rng: Rng, level: () => number) { this.rng = rng; this.level = level; this.salt = Math.floor(rng.next() * 4294967296); }

  /* how late the scan due at `due` is, the same for every value of that scan */
  lateBy(due: number, iv: number): number {
    const k = this.level();
    if (!k || iv < EXACT_MS) { return 0; }
    const u = hash01(this.salt ^ iv, Math.floor(due / iv));
    return Math.min(LATE_MAX, Math.sqrt(-2 * Math.log(1 - u)) * LATE * k) * iv;
  }

  /* no values right now: they come together when it ends */
  gap(now: number): boolean {
    const k = this.level();
    if (!k) { this.gapAt = 0; return false; }
    if (now < this.gapEnd && this.gapEnd - now <= GAP_MAX_MS) { return true; }
    if (!this.gapAt || this.gapAt - now > GAP_AHEAD_MS) { this.gapAt = now + this.rng.exp(GAP_EVERY_MS / k); return false; }   /* first use, or the clock was set back */
    if (now < this.gapAt) { return false; }
    this.gapEnd = now + Math.min(GAP_MAX_MS, GAP_MS * Math.exp(0.5 * this.rng.normal()));
    this.gapAt = this.gapEnd + this.rng.exp(GAP_EVERY_MS / k);
    return true;
  }
}

export interface Repeating { stop(): void; unref(): Repeating }

/*
 * Runs fn about every ms: on time when irregularity is off, else as late as ScanTiming says, on a grid so it does not
 * drift. A gap in the values does not skip a run: a machine's program does not stop when the values do. The work fn does must follow the
 * time that passed, not the calls.
 */
export function repeatEvery(ms: number, fn: () => void, timing: ScanTiming, clock: () => number = Date.now): Repeating {
  let timer: NodeJS.Timeout, stopped = false, idle = false, due = clock() + ms;
  const arm = () => {
    if (stopped) { return; }
    const now = clock();
    if (due <= now || due - now > 2 * ms) { due = now + ms; }        /* it ran long, the computer slept, or the clock was set */
    timer = setTimeout(run, Math.max(1, due + timing.lateBy(due, ms) - now));
    if (idle) { timer.unref(); }
  };
  const run = () => {
    if (stopped) { return; }
    due += ms;
    try { fn(); } finally { arm(); }
  };
  arm();
  const r: Repeating = { stop() { stopped = true; clearTimeout(timer); }, unref() { idle = true; timer.unref(); return r; } };
  return r;
}

/* ── which tags keep exact time ── */

const CLOCK_TAG = /heart ?_?beat|watch ?_?dog|clock(?!wise)|alive/i;
/* running hours, energy and run time follow the clock on the wall, not the parts made */
const TIME_OR_ENERGY = new Set(['ms', 's', 'sec', 'min', 'h', 'hr', 'hrs', 'hours', 'wh', 'kwh', 'mwh', 'gwh', 'kvah', 'kvarh', 'mj', 'gj']);
export const isClockTag = (t: { id: string; name?: string }): boolean => CLOCK_TAG.test(t.id) || CLOCK_TAG.test(t.name ?? '');
export const countsTime = (unit: string | undefined): boolean => TIME_OR_ENERGY.has(String(unit ?? '').trim().toLowerCase());
