/*
 * sensor.mjs — the sensor-quality layer: a per-tag CHAIN of effects between a signal's true value and what the tag
 * store (and so OPC UA, backfill, the control API) publishes. contracts/profile.md § Sensor faults.
 *
 * Each signal holds `fx`, a list of active effects (null when clean: the hot path then skips this module). An effect
 * is plain data { type, since, until, by, dir, …params, …state }; its behaviour lives in EFFECTS[type]. The chain
 * always runs in STAGE order whatever order effects were added in:
 *
 *   0 true value   COUNTER_RESET                         (the counter offset itself is applied before the chain)
 *   1 value        DRIFT, NOISE, OUTLIER, SPIKE          the sensor reads wrong
 *   2 hold         FLATLINE, STUCK                       the sensor stops following the process
 *   3 transmitter  QUANTIZE, DEADBAND                    resolution / report-by-exception
 *   4 transport    STALE, COMMS                          the value cannot be refreshed
 *   5 transport    GAP                                   a dropped sample: nothing is published at all
 *
 * Quality: the worst of every effect wins (Good < Uncertain < UncertainLastUsableValue < BadOutOfRange <
 * BadNotConnected). Timestamps (contracts/timestamps.md): STALE and COMMS freeze the source timestamp at the last good
 * sample; GAP and a DEADBAND-suppressed sample publish nothing (value, quality and timestamp all stay); everything
 * else keeps the timestamp moving: STUCK is the silent failure (frozen value, Good, fresh timestamps).
 *
 * Randomness: SPIKE draws from the engine's sensor stream exactly as before (the run of an existing seed does not
 * change); NOISE, OUTLIER and GAP draw from their own stream forked by (tag path, type, start time), so they are
 * deterministic and adding one never shifts another tag's random sequence.
 */
import { Q } from './util.mjs';

/* worst-of ranking */
const RANK = new Map([[Q.Good >>> 0, 0], [Q.Uncertain >>> 0, 1], [Q.UncertainLastUsableValue >>> 0, 2], [Q.BadOutOfRange >>> 0, 3], [Q.BadNotConnected >>> 0, 4]]);
const rank = q => { const u = q >>> 0; const r = RANK.get(u); return r !== undefined ? r : ((u >>> 31) ? 3.5 : ((u >>> 30) === 1 ? 1.5 : 0)); };
export const worstQ = (a, b) => (rank(b) > rank(a) ? b : a);

const round = (s, v) => {
  if (s.quant) { v = Math.round(v * s.quant) / s.quant; }
  if (s.isInt) { v = Math.round(v); if (s.isUnsigned && v < 0) { v = 0; } }
  return v;
};
const wild = (s, dir, r) => (dir > 0 ? s.hi + s.span * (0.2 + 0.8 * r) : s.lo - s.span * (0.2 + 0.8 * r));
const num = (x, dflt, { min = 0, max = Infinity } = {}) => {
  if (x === undefined || x === null) { return dflt; }
  const n = Number(x);
  if (!Number.isFinite(n) || n < min || n > max) { throw Object.assign(new Error('sensor effect parameter must be a number in [' + min + ', ' + max + ']: ' + x), { status: 400 }); }
  return n;
};

/*
 * type → { stage, numeric (numbers only), oneShot (removed after one sample), counterOnly, params(p, s) → stored
 * params, apply(fx, st, s, eng) }. st = { v, q, holdTs, skip } for this sample; eng.val/q/ts[s.i] are the previous
 * published sample.
 */
export const EFFECTS = {
  COUNTER_RESET: {
    stage: 0, numeric: true, oneShot: true, counterOnly: false,
    apply(fx, st, s) { if (typeof st.v === 'number') { const raw = st.v + s.counterOffset; s.counterOffset = s.out; st.v = raw - s.counterOffset; } }
  },
  DRIFT: {
    stage: 1, numeric: true,
    params: p => ({ pctPerMin: num(p.pctPerMin, 1, { max: 100 }) }),
    apply(fx, st, s) {
      fx.drift = (fx.drift || 0) + s.span * ((fx.pctPerMin ?? 1) / 100) * (s.dt / 60) * (fx.dir || 1);
      let v = st.v + fx.drift;
      if (s.quant) { v = Math.round(v * s.quant) / s.quant; }
      st.v = v;
      if (v < s.lo || v > s.hi) { st.q = worstQ(st.q, Q.BadOutOfRange | 0); }
    }
  },
  NOISE: {
    stage: 1, numeric: true,
    params: (p, s) => ({ sigma: p.sigma !== undefined ? num(p.sigma, 0) : s.span * num(p.sigmaPct, 1, { max: 100 }) / 100 }),
    apply(fx, st, s, eng) { st.v = round(s, st.v + fx.rng.normal() * fx.sigma * eng.tun.noise); }
  },
  OUTLIER: {
    stage: 1, numeric: true,
    params: p => ({ p: num(p.p, 0.01, { max: 1 }) }),
    apply(fx, st, s) { if (fx.rng.next() < fx.p) { st.v = round(s, wild(s, fx.rng.next() < 0.5 ? -1 : 1, fx.rng.next())); } }
  },
  SPIKE: {
    stage: 1, numeric: true, oneShot: true,
    apply(fx, st, s, eng) { st.v = round(s, wild(s, fx.dir || 1, eng.rSensor.next())); if (s.isInt) { st.v = Math.max(0, st.v); } }
  },
  FLATLINE: {
    stage: 2,
    apply(fx, st, s, eng) { if (fx.frozen === undefined) { fx.frozen = eng.val[s.i]; } st.v = fx.frozen; st.q = worstQ(st.q, Q.Uncertain | 0); }
  },
  STUCK: {
    stage: 2,
    apply(fx, st, s, eng) { if (fx.frozen === undefined) { fx.frozen = eng.val[s.i]; } st.v = fx.frozen; }
  },
  QUANTIZE: {
    stage: 3, numeric: true,
    params: (p, s) => ({ step: num(p.step, s.span / 100, { min: 1e-12 }) }),
    apply(fx, st) { st.v = Number((Math.round(st.v / fx.step) * fx.step).toPrecision(12)); }
  },
  DEADBAND: {
    stage: 3, numeric: true,
    params: (p, s) => ({ abs: p.abs !== undefined ? num(p.abs, 0) : s.span * num(p.pct, 1, { max: 100 }) / 100 }),
    apply(fx, st, s, eng) {
      const prev = eng.val[s.i];
      if (typeof prev === 'number' && Math.abs(st.v - prev) <= fx.abs && st.q === eng.q[s.i]) { st.skip = true; }
    }
  },
  STALE: {
    stage: 4,
    apply(fx, st, s, eng) { if (fx.frozen === undefined) { fx.frozen = eng.val[s.i]; } st.v = fx.frozen; st.q = worstQ(st.q, Q.UncertainLastUsableValue | 0); st.holdTs = true; }
  },
  COMMS: {
    stage: 4,
    apply(fx, st, s, eng) { if (fx.frozen === undefined) { fx.frozen = eng.val[s.i]; } st.v = fx.frozen; st.q = worstQ(st.q, Q.BadNotConnected | 0); st.holdTs = true; }
  },
  GAP: {
    stage: 5,
    params: p => ({ p: num(p.p, 0.3, { max: 1 }) }),
    apply(fx, st) { if (fx.rng.next() < fx.p) { st.skip = true; } }
  }
};
export const EFFECT_TYPES = Object.keys(EFFECTS);
/* the effects a profile may configure permanently on a signal (the instrument model); the rest are faults */
export const PROFILE_EFFECTS = ['NOISE', 'QUANTIZE', 'DEADBAND', 'GAP', 'OUTLIER'];
const RANDOM = new Set(['NOISE', 'OUTLIER', 'GAP']);

/* can this effect run on this signal? */
export function applicable(type, s) {
  const d = EFFECTS[type];
  if (!d) { return false; }
  return !(d.numeric && (s.isString || s.isBool));
}

/*
 * A new effect (plain data). dir is drawn from the engine's sensor stream for every injected effect, exactly as
 * the single-fault engine did, so existing seeds keep their random-fault sequence.
 */
export function makeEffect(eng, s, type, { holdMs = 0, t = eng.now, by = 'manual', params = {} } = {}) {
  const d = EFFECTS[type];
  /* profile effects are installed at construction and draw nothing from the sensor stream */
  const dir = by === 'profile' ? 1 : (eng.rSensor.next() < 0.5 ? -1 : 1);
  const fx = { type, since: t, until: d.oneShot || by === 'profile' ? Infinity : t + Math.max(holdMs, eng.stepMs), dir, by };
  if (d.params) { Object.assign(fx, d.params(params || {}, s)); }
  if (RANDOM.has(type)) { Object.defineProperty(fx, 'rng', { value: eng.rng.fork('fx:' + s.tag.path + ':' + type + ':' + (by === 'profile' ? 'profile' : t)), enumerable: false, writable: true }); }
  return fx;
}

/* add to the chain (one effect per type: a new one replaces the old) and keep it in stage order */
export function addEffect(s, fx) {
  const list = (s.fx || []).filter(x => x.type !== fx.type || (x.by === 'profile') !== (fx.by === 'profile'));
  list.push(fx);
  list.sort((a, b) => EFFECTS[a.type].stage - EFFECTS[b.type].stage);
  s.fx = list;
}

/* drop every injected effect (profile effects stay: they are the instrument, not a fault) */
export function clearEffects(s) {
  if (!s.fx) { return; }
  const keep = s.fx.filter(x => x.by === 'profile');
  s.fx = keep.length ? keep : null;
}

/*
 * Run the chain over one sample. st is the engine's scratch object { v, q, holdTs, skip }, filled with the true
 * value on entry. Expired effects are removed before they apply; one-shots after.
 */
export function runChain(eng, s, st, t) {
  let list = s.fx, changed = false;
  for (let k = 0; k < list.length; k++) {
    const fx = list[k];
    if (t >= fx.until) { changed = true; continue; }
    const d = EFFECTS[fx.type];
    if (d.numeric && typeof st.v !== 'number') { fx.until = t; changed = true; continue; }
    d.apply(fx, st, s, eng);
    if (d.oneShot) { fx.until = t; changed = true; }
  }
  if (changed) {
    list = list.filter(fx => t < fx.until);
    s.fx = list.length ? list : null;
  }
}
