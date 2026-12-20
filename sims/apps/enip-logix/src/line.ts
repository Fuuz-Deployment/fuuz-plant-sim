/*
 * line.ts — the bits of the packaging-line "program" the core generators cannot express.
 *
 * Core tags with an address `role` are driven here (sim.write(id, v, 'model')):
 *   role 'alarmBits'  BOOL array: bit n = catalog alarm with { bit: n } is active
 *   role 'alarmCode'  DINT: numCode of the most severe active catalog alarm (0 = none)
 *   role 'alarmCount' DINT: active catalog alarms
 *   role 'start' | 'stop' | 'reset'  momentary HMI commands: a true write from a client, the UI or
 *                     a scenario acts on the line and the bit drops back to 0 (one scan later)
 *     start → automatic state model resumes in Running
 *     stop  → line held in Stopped
 *     reset → clears and acknowledges active catalog alarms (not safety ones still asserted by a
 *             scenario), then Running
 */
import type { CatalogAlarm, Simulator, Tag, ValueChange } from '@fuuz-sims/sdk';

const ROLES = ['alarmBits', 'alarmCode', 'alarmCount', 'start', 'stop', 'reset'] as const;
export type Role = typeof ROLES[number];
type Command = 'start' | 'stop' | 'reset';

export class LineModel {
  sim: Simulator;
  timers: Set<NodeJS.Timeout>;
  onAlarm: () => void;
  onValues: (batch: ValueChange[]) => void;
  onStructure: () => void;

  constructor(sim: Simulator) {
    this.sim = sim;
    this.timers = new Set();
    this.onAlarm = () => this.refreshAlarms();
    this.onValues = batch => {
      for (const v of batch) {
        if (!v.source || v.source === 'model' || !v.value) { continue; }
        const t = this.sim.tag(v.id);
        const role = t?.address?.['role'];
        if (role === 'start' || role === 'stop' || role === 'reset') { this.command(role, v.id); }
      }
    };
    this.onStructure = () => this.refreshAlarms();
    sim.on('alarm', this.onAlarm);
    sim.on('values', this.onValues);
    sim.on('structure', this.onStructure);
    this.refreshAlarms();
  }

  detach(): void {
    this.sim.off('alarm', this.onAlarm); this.sim.off('values', this.onValues); this.sim.off('structure', this.onStructure);
    for (const t of this.timers) { clearTimeout(t); }
  }

  byRole(role: Role): Tag[] { return this.sim.tags().filter(t => t.address?.['role'] === role); }

  refreshAlarms(): void {
    const active = this.sim.alarms.list().filter(a => a.active && a.kind === 'catalog');
    const defs = new Map<string, CatalogAlarm>(this.sim.cfg.alarms.map(d => [d.id, d]));
    for (const t of this.byRole('alarmBits')) {
      const n = t.arrayLength || 1;
      const bits: boolean[] = new Array<boolean>(n).fill(false);
      for (const a of active) { const b = defs.get(a.id)?.['bit']; if (Number.isInteger(b) && (b as number) >= 0 && (b as number) < n) { bits[b as number] = true; } }
      this.sim.write(t.id, t.arrayLength ? bits : bits[0], 'model');
    }
    const top = [...active].sort((a, b) => b.severity - a.severity)[0];
    for (const t of this.byRole('alarmCode')) { this.sim.write(t.id, top ? Number(defs.get(top.id)?.['numCode'] ?? 0) : 0, 'model'); }
    for (const t of this.byRole('alarmCount')) { this.sim.write(t.id, active.length, 'model'); }
  }

  command(role: Command, id: string): void {
    const s = this.sim;
    try {
      if (role === 'start') { s.releaseState(); if (s.model.state !== 'Running') { s.setState('Running', false); } }
      if (role === 'stop') { s.setState('Stopped', true); }
      if (role === 'reset') {
        for (const a of s.alarms.list()) {
          if (a.kind !== 'catalog') { continue; }
          if (a.active && a.category !== 'safety') { s.clearAlarm(a.id); }
          if (!a.acked) { s.ackAlarm(a.key); }
        }
        s.releaseState();
        if (s.model.state === 'Faulted') { s.setState('Running', false); }
      }
      s.log.add({ dir: 'info', summary: `line: ${role} command (${id})` });
    } catch (e) {
      s.log.add({ dir: 'error', summary: `line: ${role} failed: ${(e as Error).message}` });
    }
    const t = setTimeout(() => { this.timers.delete(t); try { s.write(id, false, 'model'); } catch { /* tag removed */ } }, 300);
    this.timers.add(t);
  }
}

export { ROLES };
