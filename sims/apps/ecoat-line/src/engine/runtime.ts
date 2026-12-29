/*
 * runtime.ts — the bridge between the original e-coat process (line.ts / world.ts) and the core.
 *
 * The process stays the source of truth: every value is a pure function of the line's simulated clock,
 * exactly as in the original module. What changes is who owns that clock and where the values go:
 *
 *   clock      processMs advances with the line's pace (core irregular.ts) over simulated time (sim.simT, which carries the
 *              device time factor) but only while the controller runs (sim.isRunning()): run / stop,
 *              the notRunning and powerOff faults freeze the line as they freeze every other simulator.
 *   SimSpeed   is the core's device time factor. A write to the SimSpeed tag (OPC UA client, UI, scenario)
 *              is clamped to 0.1..600 and applied with sim.setDevice({ timeFactor }); a time factor set on
 *              the Device page is mirrored back into SimSpeed. One knob, two views.
 *   ScenarioFilmLow  a write (client, UI, scenario) switches the low-film story in the world; the tag keeps
 *              the value, and a config reset re-reads it.
 *   SimClock   2026-11-11T11:00Z plus the exact simulated time the line ran (elapsedMs).
 *   values     every 250 ms of real time the runtime takes one world snapshot and writes each bound tag
 *              with sim.write(id, v, 'model') when it changed (the pattern of the other model-driven apps).
 *              A tag is bound by its address.path: the tag whose path is a process signal's path gets that
 *              signal. Rename or clone a tag in the UI and it keeps being driven; a tag with any other path
 *              is left to its core generator. A tag under an active tag fault (stuck, drift, quality …) is
 *              fed through its generator instead of written directly, so the fault applies on the core's
 *              next update and the faulted value does not flicker back to the truth in between.
 *   reload     a config reset / import (structure 'reload') restarts the line at its time zero.
 */
import { coerce } from '@fuuz-sims/sdk';
import type { DeviceEvent, Pace, Repeating, Simulator, StructureEvent, ValueChange } from '@fuuz-sims/sdk';
import { createLine, SIGNAL_BY_PATH, BASE, SIM_SPEED } from './line.ts';
import type { Line, LineView, SignalValue } from './line.ts';

export const PUBLISH_MS = 250;
const SPEED_PATH = BASE + '/Sim/SimSpeed';
const FILM_PATH = BASE + '/Sim/ScenarioFilmLow';
const CLOCK_PATH = BASE + '/Sim/SimClock';

/* a tag driven by a process signal */
interface Bound { id: string; read: (v: LineView) => SignalValue }

export class LineRuntime {
  sim: Simulator;
  publishMs: number;
  timer: Repeating | null = null;
  _last = new Map<string, unknown>();
  /* set by bind() and reset(), which the constructor calls */
  paths!: Map<string, string>;
  bound!: Bound[];
  speedIds!: string[];
  filmIds!: string[];
  clockIds!: string[];
  line!: Line;
  elapsedMs!: number;                /* exact simulated time, which SimClock shows */
  pace!: Pace;
  lastSimT!: number;
  onValues: (batch: ValueChange[]) => void;
  onDevice: (e: DeviceEvent) => void;
  onStructure: (e: StructureEvent) => void;

  constructor(sim: Simulator, { publishMs = PUBLISH_MS }: { publishMs?: number } = {}) {
    this.sim = sim;
    this.publishMs = publishMs;
    this.onValues = batch => {
      for (const v of batch) {
        if (!v.source || v.source === 'model') { continue; }
        this._last.delete(v.id);                        /* someone else wrote it: the model overwrites it on its next publish */
        const p = this.pathOf(v.id);
        if (p === SPEED_PATH) { this.applySpeed(v.id, v.value); }
        else if (p === FILM_PATH) { this.line.filmLow = !!v.value; this.sim.log.add({ dir: 'info', summary: 'e-coat: low-film scenario ' + (v.value ? 'on' : 'off') + ' (' + v.source + ')' }); }
      }
    };
    this.onDevice = e => { if (e.changed.includes('timeFactor') || e.changed.includes('*')) { this.mirrorSpeed(); } };
    this.onStructure = e => { this.bind(); if (e.op === 'reload') { this.reset(); } };
    sim.on('values', this.onValues);
    sim.on('device', this.onDevice);
    sim.on('structure', this.onStructure);
    this.bind();
    this.reset();
  }

  /* tag id → path, and the tags each process signal drives */
  bind(): void {
    this.paths = new Map();
    this.bound = [];
    for (const t of this.sim.tags()) {
      const p = t.address?.['path'];
      if (!p || typeof p !== 'string') { continue; }   /* validateAddress allows only a string path */
      this.paths.set(t.id, p);
      const read = SIGNAL_BY_PATH.get(p)?.read;
      if (read) { this.bound.push({ id: t.id, read }); }
    }
    this.speedIds = this.idsAt(SPEED_PATH);
    this.filmIds = this.idsAt(FILM_PATH);
    this.clockIds = this.idsAt(CLOCK_PATH);
  }

  idsAt(path: string): string[] { return [...this.paths].filter(([, p]) => p === path).map(([id]) => id); }
  pathOf(id: string): string | undefined { return this.paths.get(id); }

  /* the line's own time: it runs a little fast or slow */
  get processMs(): number { return this.pace.worked * 1000; }

  reset(): void {
    this.line = createLine();
    this.elapsedMs = 0;
    this.pace = this.sim.pace('line', 'process');
    this.lastSimT = this.sim.simT;
    this._last.clear();
    const film = this.filmIds.map(id => this.sim.get(id)).find(Boolean);
    this.line.filmLow = !!film?.value;
    this.mirrorSpeed();
    this.publish();
  }

  start(): this { if (!this.timer) { this.lastSimT = this.sim.simT; this.timer = this.sim.every(this.publishMs, () => { try { this.tick(); } catch (e) { this.sim.log.add({ dir: 'error', summary: 'e-coat runtime: ' + (e as Error).message }); } }); } return this; }

  stop(): void {
    this.timer?.stop();
    this.timer = null;
    this.sim.off('values', this.onValues); this.sim.off('device', this.onDevice); this.sim.off('structure', this.onStructure);
  }

  tick(): void {
    const dt = this.sim.simT - this.lastSimT;
    this.lastSimT = this.sim.simT;
    if (!this.sim.isRunning() || !(dt > 0)) { return; }   /* stopped: the line freezes with the rest of the device */
    this.pace.advance(dt);
    this.elapsedMs += dt * 1000;
    this.publish();
  }

  publish(): void {
    const v = this.line.view(this.processMs);
    for (const b of this.bound) { this.write(b.id, b.read(v)); }
    const clock = this.line.clock(this.elapsedMs);
    for (const id of this.clockIds) { this.write(id, clock); }
  }

  /* SimSpeed written by a client / the UI / a scenario: becomes the device time factor */
  applySpeed(_id: string, value: unknown): void {
    const want = Math.max(SIM_SPEED.min, Math.min(SIM_SPEED.max, Number(value)));
    setImmediate(() => {
      try {
        if (+this.sim.cfg.device.timeFactor !== want) { this.sim.setDevice({ timeFactor: want }); } else { this.mirrorSpeed(); }
        this.sim.log.add({ dir: 'info', summary: `e-coat: simulated speed x${want}` });
      } catch (e) { this.sim.log.add({ dir: 'error', summary: 'e-coat: SimSpeed ' + (e as Error).message }); }
    });
  }

  mirrorSpeed(): void { const f = +this.sim.cfg.device.timeFactor; for (const id of this.speedIds || []) { this.write(id, f, true); } }

  write(id: string, value: unknown, force = false): void {
    if (!force && Object.is(this._last.get(id), value)) { return; }
    this._last.set(id, value);
    try {
      const rt = this.sim.rts?.get(id);
      if (this.sim.faults.forTarget(id).length && rt) {
        /* under a tag fault: feed the generator, the core applies the fault on the tag's next update */
        const v = coerce(rt.tag, value);
        rt.gens.forEach(g => g.set(v));
        rt.trueValue = v;
        return;
      }
      this.sim.write(id, value, 'model');
    } catch { /* tag removed or retyped */ }
  }

  /* for the /api/ecoat/line route and the tests */
  view() {
    const c = this.line.world.cycle;
    const w = this.line.view(this.processMs).w;
    return {
      simClock: this.line.clock(this.elapsedMs), processS: this.processMs / 1000, simSpeed: +this.sim.cfg.device.timeFactor,
      filmLow: this.line.filmLow, running: this.sim.isRunning(),
      cycle: { periodMin: c.period, carriers: c.planned, makespanMin: c.plan.makespan, minuteInCycle: w.t, round: w.round },
      carriersInLine: w.carriersInLine, carriersInOven: w.carriersInOven,
      tanks: Object.fromEntries(Object.entries(w.tanks).map(([k, q]) => [k, q.carrier])),
      hoists: w.cranes.map(x => ({ state: x.state, position: x.pos, carrier: x.carrier }))
    };
  }
}
export type LineState = ReturnType<LineRuntime['view']>;
