/*
 * line.ts — the PLC program's bits a generator cannot express, written as source 'model':
 *   - HMI command bits Cmd_Start / Cmd_Stop / Cmd_Reset (client or UI writes) drive the device
 *     state and are reset after they are taken, as a PLC rung would;
 *   - ESTOP and GUARD_OPEN stop the line and block the start while they are active;
 *   - the pack counters follow Speed (a counter generator has a fixed rate);
 *   - AlarmWords (DB40) carry one bit per active catalog alarm (catalog entry field `bit`);
 *   - LastStopReason follows the state; ShiftStart is set at start-up.
 * Everything else continuous (speeds, times, temperatures) is a core generator in the preset.
 */
import type { AlarmChange, Repeating, Simulator, StateEvent, ValueChange } from '@fuuz-sims/sdk';

const STOP_REASON: Record<string, number> = { Idle: 1, Starved: 2, Blocked: 3, Fault: 4, Stopped: 5 };
const INTERLOCKS = ['ESTOP', 'GUARD_OPEN'];
/* what one pack adds to each counter: 2 % rejects, 10 packs a case, 40 cases a pallet; an S7-300 counter holds 0..999 */
const PER_PACK: Record<string, { n: number; wrap?: number }> = {
  GoodCount: { n: 0.98 }, RejectCount: { n: 0.02 }, ItemsTotal: { n: 1 }, C_Cases: { n: 0.1, wrap: 1000 }, C_Pallets: { n: 0.0025, wrap: 1000 }
};

export class LineModel {
  sim: Simulator;
  onValues: (batch: ValueChange[]) => void;
  onAlarm: (e: AlarmChange) => void;
  onState: (e: StateEvent) => void;
  onStructure: () => void;
  lastT: number;
  parts = new Map<string, number>();   /* counter id → the part of a count not yet whole */
  timer: Repeating;

  constructor(sim: Simulator) {
    this.sim = sim;
    this.lastT = this.worked();
    this.onValues = batch => {
      for (const v of batch) {
        if (!v.source || v.source === 'model' || !v.value) { continue; }
        if (v.id === 'Cmd_Start') { this.cmd(v.id, () => this.start()); }
        if (v.id === 'Cmd_Stop') { this.cmd(v.id, () => sim.setState('Stopped', true)); }
        if (v.id === 'Cmd_Reset' || v.id === 'AlarmAck') { this.cmd(v.id, () => this.reset()); }
      }
    };
    this.onAlarm = e => {
      if (e.op === 'raised' && INTERLOCKS.includes(e.alarm.id) && sim.model.state !== 'Stopped') { sim.setState('Stopped', true); }
      this.alarmWords();
    };
    this.onState = e => { if (STOP_REASON[e.state] && this.has('LastStopReason')) { sim.write('LastStopReason', STOP_REASON[e.state], 'model'); } };
    this.onStructure = () => this.init();
    sim.on('values', this.onValues);
    sim.on('alarm', this.onAlarm);
    sim.on('state', this.onState);
    sim.on('structure', this.onStructure);
    this.init();
    this.timer = sim.every(250, () => this.count()).unref();
  }

  /* the line's process clock, the one its tags run on (equipment.ts) */
  worked(): number { return this.sim.worked('line', 'packaging'); }

  has(id: string): boolean { return !!this.sim.tag(id); }

  init(): void {
    if (this.has('ShiftStart')) {
      const d = new Date(); d.setUTCHours(6, 0, 0, 0); if (d.getTime() > Date.now()) { d.setUTCDate(d.getUTCDate() - 1); }
      this.sim.write('ShiftStart', d.getTime(), 'model');
    }
    this.alarmWords();
  }

  /* take a command bit, then reset it like the PLC program does */
  cmd(id: string, fn: () => unknown): void {
    setImmediate(() => {
      if (!this.sim.isRunning()) { return; }   /* the CPU does not execute the program: the bit stays set */
      try { fn(); } catch (e) { this.sim.log.add({ dir: 'error', summary: `${id} failed: ${(e as Error).message}` }); }
      if (this.has(id)) { this.sim.write(id, false, 'model'); }
    });
  }

  interlocked(): boolean { return this.sim.alarms.list().some(a => a.kind === 'catalog' && a.active && INTERLOCKS.includes(a.id)); }

  start(): void {
    if (this.interlocked()) { this.sim.log.add({ dir: 'info', summary: 'Start refused: E-stop / safety door interlock' }); return; }
    if (['Stopped', 'Fault'].includes(this.sim.model.state)) { this.sim.setState('Running', false); } else { this.sim.releaseState(); }
  }

  reset(): void {
    const locked = this.interlocked();   /* before the alarms are cleared: a reset must not start the line through one */
    for (const a of this.sim.alarms.list()) { if (a.kind === 'catalog' && a.active && a.id !== 'ESTOP') { this.sim.clearAlarm(a.id); } }
    this.sim.ackAllAlarms();
    if (this.sim.model.state === 'Fault' && !locked) { this.sim.setState('Running', false); }
  }

  count(): void {
    const now = this.worked(), dt = now - this.lastT;
    this.lastT = now;
    const speed = Number(this.sim.get('Speed')?.value);
    if (!this.sim.isRunning() || this.sim.model.state !== 'Running' || !(dt > 0) || !(speed > 1)) { return; }   /* 1 ppm: the noise of a zero setpoint */
    for (const [id, { n, wrap }] of Object.entries(PER_PACK)) {
      if (this.sim.tag(id)?.generator?.type !== 'manual') { continue; }   /* a saved config may still count with its own generator */
      const part = (this.parts.get(id) ?? 0) + n * speed / 60 * dt, whole = Math.floor(part);
      this.parts.set(id, part - whole);
      if (!whole) { continue; }
      const v = Number(this.sim.get(id)!.value) + whole;
      this.sim.write(id, wrap ? v % wrap : v, 'model');
    }
  }

  alarmWords(): void {
    const t = this.sim.tag('AlarmWords');
    if (!t) { return; }
    const words: number[] = new Array<number>(t.arrayLength || 1).fill(0);
    const bits = new Map<string, number>(this.sim.cfg.alarms.filter(a => Number.isInteger(a['bit'])).map(a => [a.id, a['bit'] as number]));
    for (const a of this.sim.alarms.list()) {
      const b = bits.get(a.id);
      if (a.kind === 'catalog' && a.active && b !== undefined && (b >> 4) < words.length) { words[b >> 4] = words[b >> 4]! | (1 << (b & 15)); }
    }
    const cur = this.sim.get('AlarmWords')!.value;
    if (JSON.stringify(cur) !== JSON.stringify(t.arrayLength ? words : words[0])) { this.sim.write('AlarmWords', t.arrayLength ? words : words[0], 'model'); }
  }

  close(): void {
    this.timer.stop();
    this.sim.off('values', this.onValues); this.sim.off('alarm', this.onAlarm); this.sim.off('state', this.onState); this.sim.off('structure', this.onStructure);
  }
}
