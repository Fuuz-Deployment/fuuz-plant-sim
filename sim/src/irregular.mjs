/*
 * irregular.mjs — what makes a machine of the plant keep time like a real one. All of it is drawn from the seed, and off
 * when the `irregularity` tunable is 0 (1 = normal, 2 = strong).
 *
 *   Pace     a machine's process clock: advance(dt) turns dt seconds into the seconds of work done in them. The rate
 *            wanders from cycle to cycle and over the shift, and a cyclic machine now and then waits a few seconds for the
 *            next part, too short for it to report a stop. At one setting it is a function of (seed, machine, sim time), for steps up to JUMP_S.
 *   ScanTiming   when a machine's signals are sampled: up to nearly half a step before the step ends, and now and then
 *            nothing for a moment; the next sample carries on where the process is by then.
 *
 * Both are also in sims/core/src/irregular.ts, with more kinds of equipment: change both (unit.irregular.test.mjs compares them).
 */

/* cycle to cycle: relative sigma and how long a deviation lasts (s); the slow drift of the rate, the same way; the short
   stops: mean running time between them (0 = none), median and longest duration (s) */
const RHYTHMS = {
  machine: { cycle: 0.03, cycleS: 8, drift: 0.02, driftS: 900, stopEveryS: 600, stopS: 5, stopMaxS: 20 },
  /* strip and flow lines do not stop for seconds: their speed wanders */
  strip: { cycle: 0.01, cycleS: 45, drift: 0.02, driftS: 2400, stopEveryS: 0, stopS: 0, stopMaxS: 0 }
};
const SEGMENT_S = 1;          /* the rate is redrawn once per simulated second */
const MIN_RATE = 0.2, MAX_RATE = 1.8;
const JUMP_S = 3600;          /* longer in one go is worked through evenly, not drawn second by second */

export class Pace {
  constructor(rng, kind, level) {
    this.rng = rng; this.rhythm = RHYTHMS[kind]; this.level = level;
    this.left = 0;            /* of the current segment */
    this.rate = 1;
    this.runRate = 1;         /* the rate it runs at, also in a short stop */
    this.cyc = rng.normal(); this.dri = rng.normal();   /* the two wanders, unit sigma */
    this.toStop = this.rhythm.stopEveryS ? rng.exp(this.rhythm.stopEveryS) : Infinity;
  }

  /* dt simulated seconds → the seconds of work done in them (dt itself when irregularity is off) */
  advance(dt) {
    if (!this.level() || dt > JUMP_S) { this.rate = this.runRate = 1; this.left = 0; return dt; }
    let work = 0, rest = dt;
    while (rest > 0) {
      if (this.left <= 1e-9) { this._segment(); }
      const u = Math.min(rest, this.left);
      work += u * this.rate;
      this.left -= u; rest -= u;
    }
    return work;
  }

  _segment() {
    const k = this.level(), r = this.rhythm, rng = this.rng;
    if (this.toStop <= 0) {
      this.toStop = rng.exp(r.stopEveryS);
      this.rate = 0;
      this.left = Math.min(r.stopMaxS, r.stopS * Math.exp(0.7 * rng.normal()));   /* many short, few long */
      return;
    }
    this.toStop -= SEGMENT_S * k;
    const step = (x, tau) => { const a = Math.exp(-SEGMENT_S / tau); return a * x + Math.sqrt(1 - a * a) * rng.normal(); };
    this.cyc = step(this.cyc, r.cycleS);
    this.dri = step(this.dri, r.driftS);
    this.rate = this.runRate = Math.min(MAX_RATE, Math.max(MIN_RATE, 1 + k * (r.cycle * this.cyc + r.drift * this.dri)));
    this.left = SEGMENT_S;
  }
}

/* a number in [0, 1) fixed by (key, n) */
function hash01(key, n) {
  let h = Math.imul(key ^ (n | 0), 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const EXACT_MS = 200;                           /* a faster scan is taken as exact */
const LATE = 0.12, LATE_MAX = 0.45;             /* of the interval: sigma at level 1, and the most */
const GAP_EVERY_MS = 420000, GAP_MS = 1400, GAP_MAX_MS = 4000;
const GAP_AHEAD_MS = 50 * GAP_EVERY_MS;         /* further ahead than any draw */

export class ScanTiming {
  constructor(rng, level) { this.rng = rng; this.level = level; this.salt = Math.floor(rng.next() * 4294967296); this.gapAt = 0; this.gapEnd = 0; }

  /* how far (ms) the scan due at `due` is off, the same for every value of that scan */
  lateBy(due, iv) {
    const k = this.level();
    if (!k || iv < EXACT_MS) { return 0; }
    const u = hash01(this.salt ^ iv, Math.floor(due / iv));
    return Math.min(LATE_MAX, Math.sqrt(-2 * Math.log(1 - u)) * LATE * k) * iv;
  }

  /* no values right now: they come together when it ends */
  gap(now) {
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
