/*
 * packml.ts — one PackML state machine per packaging machine (ISA-TR88.00.02 / OPC 30050).
 *
 * The core has one device-level state model (Production / CIP for the plant); packaging machines
 * each need their own PackML state, so this runtime lives in the app. It is independent of the OPC UA
 * server (it keeps running while the server is powered off or restarting) and talks to the rest
 * only through the core:
 *   - it writes the flat mirror tags (<Key>_StateCurrent, _ProdProcessedCount …) with source 'model'
 *   - it reads <Key>_CommandRequest writes (from OPC UA clients, the UI or scenarios) and executes them
 *   - catalog alarms listed in holdAlarms / abortAlarms Hold / Abort the machine with a stop reason
 *   - when the plant leaves Production the machines Stop; with autoRun they Reset and Start again
 * The OPC UA PackML objects (server/packml-nodes.ts) read this runtime and call its commands.
 *
 * Acting states (Starting, Holding, Resetting …) complete by themselves after settings.packml.actingS
 * simulated seconds, as "state complete" (SC) from the machine.
 */
import { EventEmitter } from 'node:events';
import type { AlarmChange, Repeating, Rng, SettingsEvent, Simulator, StructureEvent, ValueChange } from '@fuuz-sims/sdk';
import type { PackMLMachineDef, PackMLSettings } from './schemas.ts';

export const STATES = {
  Clearing: 1, Stopped: 2, Starting: 3, Idle: 4, Suspended: 5, Execute: 6, Stopping: 7, Aborting: 8, Aborted: 9,
  Holding: 10, Held: 11, Unholding: 12, Suspending: 13, Unsuspending: 14, Resetting: 15, Completing: 16, Complete: 17
};
export type StateName = keyof typeof STATES;
export const STATE_NAME: Record<number, StateName | undefined> = Object.fromEntries(Object.entries(STATES).map(([k, v]) => [v, k])) as Record<number, StateName | undefined>;
export const COMMANDS = { Reset: 1, Start: 2, Stop: 3, Hold: 4, Unhold: 5, Suspend: 6, Unsuspend: 7, Abort: 8, Clear: 9, Complete: 10 };
export type CommandName = keyof typeof COMMANDS;
export const COMMAND_NAME: Record<number, CommandName | undefined> = Object.fromEntries(Object.entries(COMMANDS).map(([k, v]) => [v, k])) as Record<number, CommandName | undefined>;

/* acting state → the state it completes into */
const ACTING: Partial<Record<StateName, StateName>> = { Clearing: 'Stopped', Starting: 'Execute', Stopping: 'Stopped', Aborting: 'Aborted', Holding: 'Held', Unholding: 'Execute', Suspending: 'Suspended', Unsuspending: 'Execute', Resetting: 'Idle', Completing: 'Complete' };
const EXECUTE_GROUP = new Set<StateName>(['Idle', 'Starting', 'Execute', 'Completing', 'Complete', 'Resetting', 'Holding', 'Held', 'Unholding', 'Suspending', 'Suspended', 'Unsuspending']);
const RUNNING_GROUP = new Set<StateName>([...EXECUTE_GROUP]);   /* MachineState.Running contains the execute states */

/* command → { from: allowed states, to: target state } */
interface Transition { from: StateName[]; to: StateName }
const TRANSITIONS: Record<CommandName, Transition> = {
  Reset: { from: ['Stopped', 'Complete'], to: 'Resetting' },
  Start: { from: ['Idle'], to: 'Starting' },
  Stop: { from: [...RUNNING_GROUP], to: 'Stopping' },
  Hold: { from: ['Execute', 'Suspended', 'Suspending', 'Unsuspending'], to: 'Holding' },
  Unhold: { from: ['Held'], to: 'Unholding' },
  Suspend: { from: ['Execute'], to: 'Suspending' },
  Unsuspend: { from: ['Suspended'], to: 'Unsuspending' },
  Abort: { from: [...RUNNING_GROUP, 'Stopped', 'Stopping', 'Clearing'], to: 'Aborting' },
  Clear: { from: ['Aborted'], to: 'Clearing' },
  Complete: { from: ['Execute'], to: 'Completing' }
};

export interface NestedStates { base: string; machine: string | null; execute: string | null }
/* The three nested OPC 30050 state machines for a TR88 state. null = that sub-machine is not active. */
export function nestedStates(name: string): NestedStates {
  if (name === 'Aborting' || name === 'Aborted') { return { base: name, machine: null, execute: null }; }
  if (name === 'Clearing' || name === 'Stopped' || name === 'Stopping') { return { base: 'Cleared', machine: name, execute: null }; }
  return { base: 'Cleared', machine: 'Running', execute: name };
}

export interface StopReason { id: number; message: string; at: number | null }

export class PackMLMachine extends EventEmitter {
  def: PackMLMachineDef;
  rt: PackMLRuntime;
  key: string;
  state: StateName = 'Stopped';
  since = 0;
  unitMode = 1;
  processed = 0; accProcessed = 0;
  defective = 0; accDefective = 0;
  acc = 0; accDef = 0;
  resetAt = 0;     /* simulated time of the last Reset */
  curSpeed = 0;
  stopReason: StopReason = { id: 0, message: '', at: null };
  stateRequested = 0;

  constructor(def: PackMLMachineDef, runtime: PackMLRuntime) {
    super();
    this.def = def;
    this.rt = runtime;
    this.key = def.key;
  }

  tag(sig: string): string { return this.key + '_' + sig; }
  get speedSetpoint(): number { const v = this.rt.sim.get(this.tag('MachSpeed')); return v ? +(v.value as number) : this.def.designSpeed; }

  /* Returns null on success, or a reason the command is not allowed in the current state. */
  command(name: string, source = 'client'): string | null {
    const tr = (TRANSITIONS as Partial<Record<string, Transition>>)[name];
    if (!tr) { return 'unknown command ' + name; }
    if (!tr.from.includes(this.state)) { return `${name} is not allowed in ${this.state}`; }
    if ((name === 'Start' || name === 'Unhold') && this.blockingAlarm()) { return `${name} refused: ${this.blockingAlarm()} is active`; }
    this.stateRequested = STATES[tr.to];
    this.rt.sim.log.add({ dir: 'info', summary: `PackML ${this.def.name}: ${name} (${source}) ${this.state} → ${tr.to}` });
    this.enter(tr.to);
    return null;
  }

  blockingAlarm(): string | null {
    const active = new Set(this.rt.sim.alarms.list().filter(a => a.kind === 'catalog' && a.active).map(a => a.id));
    return [...(this.def.holdAlarms || []), ...(this.def.abortAlarms || [])].find(a => active.has(a)) || null;
  }

  enter(name: StateName, reason?: { id: number; message: string }): void {
    if (reason) { this.stopReason = { ...reason, at: Date.now() }; }
    if (name === 'Resetting') { this.resetAt = this.rt.sim.simT; }
    if (name === 'Resetting' || name === 'Starting') { this.stopReason = { id: 0, message: '', at: null }; }
    this.state = name;
    this.since = 0;
    this.emit('state', name);
    this.rt.publish(this);
  }

  setUnitMode(mode: unknown): string | null {
    if (![1, 2, 3].includes(Number(mode))) { return 'unit mode must be 1 Produce, 2 Maintenance or 3 Manual'; }
    if (!['Stopped', 'Aborted', 'Idle'].includes(this.state)) { return 'unit mode can change only in Stopped, Aborted or Idle'; }
    this.unitMode = Number(mode);
    this.rt.publish(this);
    return null;
  }

  tick(dtS: number, plantProducing: boolean, autoRun: boolean, actingS: number, workS = dtS): void {
    this.since += dtS;
    const next = ACTING[this.state];
    if (next && this.since >= actingS) { this.enter(next); return; }
    if (!plantProducing && RUNNING_GROUP.has(this.state) && this.state !== 'Stopping') {
      this.enter('Stopping', { id: 10, message: 'Plant not in production (CIP)' });
      return;
    }
    if (plantProducing && autoRun && this.unitMode === 1 && !this.blockingAlarm()) {
      if (this.state === 'Stopped' && this.since >= actingS) { this.command('Reset', 'auto'); return; }
      if (this.state === 'Idle' && this.since >= actingS) { this.command('Start', 'auto'); return; }
    }
    if (this.state === 'Execute') {
      const sp = this.speedSetpoint;
      this.curSpeed = Math.max(0, sp * (1 + 0.01 * this.rt.rng.normal())) * (dtS > 0 ? workS / dtS : 1);
      this.acc += (this.curSpeed / 60) * dtS;
      const n = Math.floor(this.acc);
      if (n > 0) {
        this.acc -= n;
        this.processed += n; this.accProcessed += n;
        this.accDef += n * (this.def.defectRate || 0);
        const d = Math.floor(this.accDef);
        if (d > 0) { this.accDef -= d; this.defective += d; this.accDefective += d; }
      }
    } else {
      this.curSpeed = this.state === 'Unholding' || this.state === 'Starting' ? this.speedSetpoint * Math.min(1, this.since / Math.max(0.1, actingS)) : 0;
    }
    this.rt.publish(this);
  }

  view() {
    return {
      key: this.key, name: this.def.name, state: this.state, stateNumber: STATES[this.state], unitMode: this.unitMode,
      speedSetpoint: this.speedSetpoint, curSpeed: this.curSpeed, processed: this.processed, defective: this.defective,
      accProcessed: this.accProcessed, accDefective: this.accDefective, stopReason: this.stopReason, stateRequested: this.stateRequested
    };
  }
}

export class PackMLRuntime extends EventEmitter {
  sim: Simulator;
  rng: Rng;
  machines = new Map<string, PackMLMachine>();
  lastSim: number;
  timer: Repeating | null = null;
  lastWork: number;                     /* the packaging line's process clock, the one its tags run on (equipment.ts) */
  _last = new Map<string, unknown>();   /* tagId -> last written value (write only on change) */
  onValues: (batch: ValueChange[]) => void;
  onAlarm: (e: AlarmChange) => void;
  onSettings: (e: SettingsEvent) => void;
  onReload: (e: StructureEvent) => void;

  constructor(sim: Simulator) {
    super();
    this.sim = sim;
    this.rng = sim.rng.fork('packml');
    this.lastSim = sim.simT;
    this.lastWork = sim.worked('line', 'packaging');
    this.load();
    this.onValues = batch => {
      for (const v of batch) {
        if (v.source === 'model') { continue; }
        for (const m of this.machines.values()) {
          if (v.id === m.tag('CommandRequest') && +(v.value as number)) {
            const name = COMMAND_NAME[+(v.value as number)];
            const err = name ? m.command(name, v.source || 'client') : 'unknown command number ' + v.value;
            if (err) { sim.log.add({ dir: 'error', summary: `PackML ${m.def.name}: CommandRequest ${v.value}: ${err}` }); }
            setImmediate(() => this.write(m.tag('CommandRequest'), 0, true));
          }
        }
      }
    };
    this.onAlarm = e => {
      if (e.op !== 'raised' || e.alarm.kind !== 'catalog') { return; }
      for (const m of this.machines.values()) {
        const reason = { id: Number(String(e.alarm.code).replace(/\D/g, '')) || 1, message: e.alarm.text };
        if ((m.def.abortAlarms || []).includes(e.alarm.id) && !['Aborting', 'Aborted'].includes(m.state)) { m.enter('Aborting', reason); }
        else if ((m.def.holdAlarms || []).includes(e.alarm.id) && ['Execute', 'Suspending', 'Suspended', 'Unsuspending', 'Unholding', 'Starting'].includes(m.state)) { m.enter('Holding', reason); }
      }
    };
    this.onSettings = e => { if (JSON.stringify(e.settings['packml']) !== JSON.stringify(e.prev?.['packml'])) { this.load(); } };
    this.onReload = e => { if (e.op === 'reload') { this.load(); } };
    sim.on('values', this.onValues);
    sim.on('alarm', this.onAlarm);
    sim.on('settings', this.onSettings);
    sim.on('structure', this.onReload);
  }

  /* settings.packml as validateSettings let it through (numbers may still be numeric strings, as before) */
  get cfg(): PackMLSettings { return (this.sim.cfg.settings?.['packml'] as PackMLSettings | undefined) || { machines: [] }; }

  load(): void {
    const old = this.machines;
    this.machines = new Map();
    for (const def of this.cfg.machines || []) {
      const m = old.get(def.key);
      if (m) { m.def = def; this.machines.set(def.key, m); } else { this.machines.set(def.key, new PackMLMachine(def, this)); }
    }
    this._last.clear();
    for (const m of this.machines.values()) { this.publish(m); }
    this.emit('reload');
  }

  start(): this { this.lastSim = this.sim.simT; this.timer = this.sim.every(250, () => this.tick()); return this; }
  stop(): void {
    this.timer?.stop(); this.timer = null;
    this.sim.off('values', this.onValues); this.sim.off('alarm', this.onAlarm); this.sim.off('settings', this.onSettings); this.sim.off('structure', this.onReload);
  }

  tick(): void {
    const dt = this.sim.simT - this.lastSim;
    this.lastSim = this.sim.simT;
    const worked = this.sim.worked('line', 'packaging'), work = Math.max(0, worked - this.lastWork);
    this.lastWork = worked;
    if (!this.sim.isRunning() || dt <= 0) { return; }
    const producing = this.sim.model.state === 'Production';
    for (const m of this.machines.values()) { m.tick(dt, producing, this.cfg.autoRun !== false, Math.max(0.1, +(this.cfg.actingS as number) || 3), work); }
  }

  write(id: string, value: unknown, force = false): void {
    if (!this.sim.tag(id)) { return; }
    if (!force && Object.is(this._last.get(id), value)) { return; }
    this._last.set(id, value);
    try { this.sim.write(id, value, 'model'); } catch { /* tag removed or type changed */ }
  }

  /* push a machine's state into its mirror tags */
  publish(m: PackMLMachine): void {
    const active = m.blockingAlarm();
    this.write(m.tag('StateCurrent'), STATES[m.state]);
    this.write(m.tag('StateCurrentText'), m.state);
    this.write(m.tag('UnitModeCurrent'), m.unitMode);
    this.write(m.tag('CurMachSpeed'), Math.round(m.curSpeed * 10) / 10);
    this.write(m.tag('ProdProcessedCount'), m.processed);
    this.write(m.tag('ProdDefectiveCount'), m.defective);
    this.write(m.tag('StopReasonId'), m.stopReason.id);
    this.write(m.tag('StopReasonMessage'), m.stopReason.message);
    this.write(m.tag('AlarmActive'), !!active);
    this.write(m.tag('EquipmentStarved'), m.state === 'Suspended' || m.state === 'Suspending');
    this.emit('update', m);
  }
}
