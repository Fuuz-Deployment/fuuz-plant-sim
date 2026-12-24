/*
 * model.ts — the device's state machine.
 *
 * The default model reads config.model:
 *   { initial: 'Running',
 *     states: { Running: { dwellS: { min: 600, max: 1800 }, next: { Idle: 3, Fault: 1 } },
 *               Idle:    { dwellS: 60, next: { Running: 1 } },
 *               Fault:   { dwellS: { min: 30, max: 120 }, next: { Running: 1 }, alarm: 'SERVO_OVERLOAD' } } }
 * A state without `next` (or with auto: false) is held until someone sets another state.
 * `alarm` raises that catalog alarm while the state is current.
 *
 * An app can replace this with its own model: any object with { state, tick(dtS, sim), set(state),
 * states() } (CNC execution, PackML, Logix run/program …). Generators see `state` either way.
 */
import type { Rng } from './rng.ts';
import type { Simulator } from './engine.ts';

type Num = number | string;
export interface StateDef {
  dwellS?: Num | { min?: Num; max?: Num };
  next?: Record<string, Num>;
  auto?: boolean;
  alarm?: string;
  [k: string]: unknown;
}
export interface ModelConfig { initial?: string; states: Record<string, StateDef>; [k: string]: unknown }

/* what the Simulator needs from a device model: StateModel below, or an app's own (opts.modelFactory) */
export interface DeviceModel {
  state: string;
  /* the new state when it changed, else null */
  tick(dtS: number, sim: Simulator): string | null;
  set(state: string, hold?: boolean): string | null;
  states(): string[];
  release?(): void;
  alarmFor?(state: string): string | null;
  auto?: boolean;
  cfg?: ModelConfig;
}

/* the most states one tick steps through (a dwell time of 0 would never end) */
const MAX_STEPS = 1000;
const num = (v: unknown, d = 0): number => (Number.isFinite(+(v as number)) && v !== '' && v !== null && v !== undefined ? +(v as number) : d);

export class StateModel implements DeviceModel {
  cfg: ModelConfig;
  rng: Rng;
  state: string;
  since: number;
  dwell: number;
  auto: boolean;

  constructor(cfg: ModelConfig | null | undefined, rng: Rng) {
    this.cfg = cfg && cfg.states && Object.keys(cfg.states).length ? cfg : { initial: 'Running', states: { Running: {} } };
    this.rng = rng;
    this.state = this.cfg.initial && Object.hasOwn(this.cfg.states, this.cfg.initial) ? this.cfg.initial : Object.keys(this.cfg.states)[0]!;
    this.since = 0;            /* sim seconds in the current state */
    this.dwell = this._dwell(this.state);
    this.auto = true;          /* false while a state is held by hand */
  }

  states(): string[] { return Object.keys(this.cfg.states); }

  _dwell(s: string): number {
    const d = this.cfg.states[s]?.dwellS;
    if (d === undefined) { return Infinity; }
    return typeof d === 'object' ? this.rng.uniform(num(d.min, 60), num(d.max, 600)) : num(d, 60);
  }

  /* Returns the new state when it changed, else null. With time acceleration one tick can span several states: the time
     past a dwell counts in the next state, so each keeps its share of simulated time. */
  tick(dtS: number): string | null {
    const from = this.state;
    this.since += dtS;
    let n = 0;
    for (; n < MAX_STEPS; n++) {
      const def: StateDef = this.cfg.states[this.state] || {};
      if (!this.auto || def.auto === false || !def.next || this.since < this.dwell) { break; }
      const opts = Object.entries(def.next).filter(([s, w]) => Object.hasOwn(this.cfg.states, s) && num(w) > 0).map(([s, w]) => ({ s, weight: num(w) }));
      if (!opts.length) { break; }
      const left = this.since - this.dwell;
      this._enter(this.rng.weighted(opts).s);
      this.since = left;
    }
    if (n === MAX_STEPS) { this.since = 0; }
    return this.state === from ? null : this.state;
  }

  set(state: string, hold = true): string | null {
    if (!Object.hasOwn(this.cfg.states, state)) { throw Object.assign(new Error('unknown state ' + state), { status: 400 }); }
    this.auto = !hold;
    return this._enter(state);
  }

  release(): void { this.auto = true; }

  _enter(s: string): string | null {
    const prev = this.state;
    this.state = s; this.since = 0; this.dwell = this._dwell(s);
    return prev === s ? null : s;
  }

  alarmFor(s: string): string | null { return this.cfg.states[s]?.alarm || null; }
}
