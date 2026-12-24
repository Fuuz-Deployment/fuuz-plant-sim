/*
 * faults.ts — tag faults (a data-quality layer over the true value) and device faults (what the
 * protocol server does to its clients).
 *
 * A fault: { id, target: 'device' | <tagId>, type, params, durationS?, source, startedAt, endsAt }.
 * Tag faults are applied in apply() to every update of the target tag. Device faults are read by
 * the protocol server through link() (see engine.ts), which turns them into one answer per
 * request: refuse the connection, drop it, delay the reply, send an error, or answer normally.
 *
 * Random faults ({ type, target, params, mtbfS, durationS: {min,max} }) start on an exponential
 * clock (mean mtbfS of simulated time) and clear themselves after their duration.
 */
import type { Rng } from './rng.ts';
import type { Quality } from './types.ts';

export interface FaultKind { label: string; params: string[] }

export const TAG_FAULTS: Record<string, FaultKind> = {
  stuck:      { label: 'Stuck at current value', params: [] },
  offset:     { label: 'Offset', params: ['value'] },
  drift:      { label: 'Drift', params: ['ratePerS'] },
  spike:      { label: 'Spikes', params: ['probability', 'magnitude'] },
  noise:      { label: 'Noise burst', params: ['sigma'] },
  flatline:   { label: 'Flatline', params: ['value'] },
  outOfRange: { label: 'Out of range', params: ['value'] },
  quality:    { label: 'Bad / uncertain quality', params: ['quality'] },
  nan:        { label: 'NaN', params: [] }
};

export const DEVICE_FAULTS: Record<string, FaultKind> = {
  powerOff:      { label: 'Power off (port closed)', params: [] },
  commLoss:      { label: 'Communication loss (accept, then drop)', params: [] },
  refuse:        { label: 'Refuse new connections', params: [] },
  latency:       { label: 'Latency / jitter', params: ['ms', 'jitterMs'] },
  flap:          { label: 'Intermittent disconnects', params: ['upS', 'downS'] },
  protocolError: { label: 'Protocol error replies', params: ['rate'] },
  notRunning:    { label: 'Controller not running (STOP / PROGRAM / E-stop)', params: [] }
};

type Num = number | string;
export type Duration = Num | { min?: Num; max?: Num };
/* a fault to start (API, scenario step) or a random fault definition (config.randomFaults) */
export interface FaultSpec {
  id?: string;
  target?: string;
  type: string;
  params?: Record<string, unknown>;
  durationS?: Duration | null;
  source?: string;
  mtbfS?: Num;
  enabled?: boolean;
  [k: string]: unknown;
}
/* an active fault */
export interface Fault {
  id: string;
  target: string;
  type: string;
  params: Record<string, unknown>;
  durationS: number | null;
  source: string;
  startedAt: number;
  simStart: number;
  endsAtSim: number | null;
}

const num = (v: unknown, d = 0): number => (Number.isFinite(+(v as number)) && v !== '' && v !== null && v !== undefined ? +(v as number) : d);

export function validateFault(f: unknown, tagIds: Set<string>): string[] {
  const errs: string[] = [];
  if (!f || typeof f !== 'object') { return ['fault must be an object']; }
  const x = f as Partial<FaultSpec>;
  if (x.target === 'device') {
    if (!Object.hasOwn(DEVICE_FAULTS, x.type as string)) { errs.push('unknown device fault ' + JSON.stringify(x.type)); }
  } else {
    if (!tagIds.has(x.target as string)) { errs.push('unknown fault target ' + JSON.stringify(x.target)); }
    if (!Object.hasOwn(TAG_FAULTS, x.type as string)) { errs.push('unknown tag fault ' + JSON.stringify(x.type)); }
  }
  const d = x.durationS;
  if (d !== undefined && d !== null) {
    const ok = typeof d === 'object' ? num(d.min, NaN) > 0 && num(d.max, NaN) >= num(d.min, NaN) : num(d, NaN) > 0;
    if (!ok) { errs.push('durationS must be > 0 (or { min, max } with 0 < min <= max)'); }
  }
  if (x.mtbfS !== undefined && !(num(x.mtbfS, NaN) > 0)) { errs.push('mtbfS must be > 0'); }
  return errs;
}

export class Faults {
  rng: Rng;
  active: Map<string, Fault>;
  seq: number;
  random: FaultSpec[];
  _randomNext: number[];
  _tagState: Map<string, unknown[]>;

  constructor(rng: Rng) {
    this.rng = rng;
    this.active = new Map();     /* id -> fault */
    this.seq = 0;
    this.random = [];            /* config: random fault definitions */
    this._randomNext = [];       /* sim time of next onset per definition */
    this._tagState = new Map();  /* faultId -> per array element: the stuck value or the drift so far */
  }

  start(f: FaultSpec, simT: number, now: number): Fault {
    const id = f.id || ('F' + (++this.seq));
    const fault: Fault = {
      id, target: f.target as string, type: f.type, params: { ...(f.params || {}) },
      durationS: f.durationS ? num(f.durationS) : null, source: f.source || 'manual',
      startedAt: now, simStart: simT, endsAtSim: f.durationS ? simT + num(f.durationS) : null
    };
    this.active.set(id, fault);
    return fault;
  }

  clear(id: string): Fault | null { const f = this.active.get(id); if (f) { this.active.delete(id); this._tagState.delete(id); } return f || null; }

  list(): Fault[] { return [...this.active.values()]; }

  forTarget(target: string): Fault[] { const out: Fault[] = []; for (const f of this.active.values()) { if (f.target === target) { out.push(f); } } return out; }

  device(type: string): Fault | null { for (const f of this.active.values()) { if (f.target === 'device' && f.type === type) { return f; } } return null; }

  setRandom(defs: unknown, simT: number): void {
    this.random = Array.isArray(defs) ? defs as FaultSpec[] : [];
    this._randomNext = this.random.map(d => simT + this.rng.exp(Math.max(1, num(d.mtbfS, 3600))));
  }

  /* Expire timed faults and start random ones. Returns { started: [], ended: [] }. */
  tick(simT: number, now: number, tagIds: Set<string>): { started: Fault[]; ended: Fault[] } {
    const started: Fault[] = [], ended: Fault[] = [];
    for (const f of [...this.active.values()]) {
      if (f.endsAtSim !== null && simT >= f.endsAtSim) { this.clear(f.id); ended.push(f); }
    }
    for (let i = 0; i < this.random.length; i++) {
      const d = this.random[i]!;
      if (d.enabled === false) { continue; }
      if (simT >= this._randomNext[i]!) {
        const dur = d.durationS && typeof d.durationS === 'object' ? this.rng.uniform(num(d.durationS.min, 10), num(d.durationS.max, 60)) : num(d.durationS, 30);
        const ok = d.target === 'device' ? !!DEVICE_FAULTS[d.type] : (tagIds.has(d.target as string) && !!TAG_FAULTS[d.type]);
        const spec: FaultSpec = { target: d.target as string, type: d.type, durationS: dur, source: 'random' };
        if (d.params !== undefined) { spec.params = d.params; }
        if (ok) { started.push(this.start(spec, simT, now)); }
        this._randomNext[i] = simT + dur + this.rng.exp(Math.max(1, num(d.mtbfS, 3600)));
      }
    }
    return { started, ended };
  }

  _stateOf(id: string): unknown[] { let s = this._tagState.get(id); if (!s) { this._tagState.set(id, s = []); } return s; }

  /*
   * Apply the tag's faults to a freshly generated value.
   * Returns { value, quality } (quality null = unchanged). Numbers only; non-numeric tags get
   * stuck / quality / flatline (as their literal value). index: the element of an array tag.
   */
  apply(tagId: string, value: unknown, prevValue: unknown, dt: number, numeric: boolean, index = 0): { value: unknown; quality: Quality | null } {
    let quality: Quality | null = null;
    for (const f of this.active.values()) {
      if (f.target !== tagId) { continue; }
      const p = f.params;
      /* on a numeric tag the value is a number here (Simulator._post) */
      switch (f.type) {
        case 'stuck': {
          const st = this._stateOf(f.id);
          if (!(index in st)) { st[index] = prevValue; }
          value = st[index];
          break;
        }
        case 'quality': quality = p['quality'] === 'uncertain' ? 'uncertain' : 'bad'; break;
        case 'flatline': value = numeric ? num(p['value'], 0) : (p['value'] ?? value); break;
        case 'outOfRange': if (numeric) { value = num(p['value'], 1e6); } break;
        case 'nan': if (numeric) { value = NaN; } break;
        case 'offset': if (numeric) { value = (value as number) + num(p['value'], 0); } break;
        case 'drift': {
          if (!numeric) { break; }
          const st = this._stateOf(f.id) as number[];
          const acc = st[index] = (st[index] || 0) + num(p['ratePerS'], 0.1) * (dt || 0);
          value = (value as number) + acc;
          break;
        }
        case 'spike': if (numeric && this.rng.chance(num(p['probability'], 0.1))) { value = (value as number) + (this.rng.chance(0.5) ? 1 : -1) * num(p['magnitude'], 100); } break;
        case 'noise': if (numeric) { value = (value as number) + num(p['sigma'], 1) * this.rng.normal(); } break;
      }
    }
    return { value, quality };
  }
}
