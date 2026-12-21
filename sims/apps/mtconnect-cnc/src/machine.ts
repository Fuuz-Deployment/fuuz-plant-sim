/*
 * machine.ts — the parts of the CNC that the core's generators cannot express, driven as tags
 * with an address.role (written with sim.write(id, v, 'model')):
 *
 *   availability  AVAILABLE while the machine is powered (the agent itself shows UNAVAILABLE when
 *                 the adapter link drops)
 *   estop         TRIGGERED while a notRunning fault or an E-stop catalog alarm (estop: true) is
 *                 active, else ARMED
 *   execution     forced to settings.executionWhenStopped (STOPPED) while the controller is not
 *                 running or the E-stop is triggered; otherwise the tag's own generator (by state)
 *   alarmText     the active alarms as "<code> <text>" (joined by "; "), or settings.alarmTextIdle
 *                 (Haas aalarms shows "OK")
 *   CONDITION items get their summary level (NORMAL / WARNING / FAULT) as the tag value.
 *
 * A FAULT-level alarm (or the E-stop) holds the device model in settings.alarmState ('Alarm');
 * when the last one clears the model goes to settings.recoverState ('Idle') and runs on.
 */
import type { Simulator } from '@fuuz-sims/sdk';
import type { Feed } from './mtc/feed.ts';

export class Machine {
  sim: Simulator;
  feed: Feed;
  held: boolean;
  events: string[];
  timer: NodeJS.Timeout;
  _busy = false;

  constructor(sim: Simulator, feed: Feed) {
    this.sim = sim;
    this.feed = feed;
    this.held = false;
    this.update = this.update.bind(this);
    this.events = ['alarm', 'run', 'link', 'fault', 'state', 'structure', 'settings'];
    for (const e of this.events) { sim.on(e, this.update); }
    this.timer = setInterval(this.update, 1000);    /* keeps role tags right after edits and reloads */
    this.update();
  }

  close(): void { for (const e of this.events) { this.sim.off(e, this.update); } clearInterval(this.timer); }

  set(id: string, v: unknown): void {
    const g = this.sim.get(id);
    if (!g) { return; }
    const cur = Array.isArray(g.value) ? JSON.stringify(g.value) : g.value;
    if (cur !== v) { try { this.sim.write(id, v, 'model'); } catch { /* tag removed meanwhile */ } }
  }

  update(): void {
    if (this._busy) { return; }
    this._busy = true;
    try {
      const sim = this.sim;
      const s = sim.cfg.settings || {};
      const link = sim.link();
      const active = sim.alarms.list().filter(a => a.active);
      const catalog = new Map(sim.cfg.alarms.map(a => [a.id, a]));
      const estop = !!sim.faults.device('notRunning') || active.some(a => a.kind === 'catalog' && catalog.get(a.id)?.['estop']);
      const want = this.feed.desiredConditions();
      const anyFault = estop || [...want.values()].some(m => [...m.values()].some(l => l.level === 'FAULT'));
      const stoppedValue = s['executionWhenStopped'] || 'STOPPED';

      for (const t of sim.tags()) {
        const a = t.address || {};
        if (a['category'] === 'CONDITION') {
          const lines = [...(want.get(a['dataItemId'] as string)?.values() || [])];
          this.set(t.id, lines.some(l => l.level === 'FAULT') ? 'FAULT' : lines.some(l => l.level === 'WARNING') ? 'WARNING' : 'NORMAL');
          continue;
        }
        switch (a['role']) {
          case 'availability': this.set(t.id, link.powered ? 'AVAILABLE' : 'UNAVAILABLE'); break;
          case 'estop': this.set(t.id, estop ? 'TRIGGERED' : 'ARMED'); break;
          case 'execution': if (!sim.isRunning() || estop) { this.set(t.id, stoppedValue); } break;
          case 'alarmText': {
            const text = active.map(x => `${x.code} ${x.text}`.trim()).join('; ');
            this.set(t.id, text || (s['alarmTextIdle'] ?? ''));
            break;
          }
        }
      }

      /* hold the model in the alarm state while a fault is active */
      const alarmState = (s['alarmState'] || 'Alarm') as string;
      const recoverState = s['recoverState'] as string | undefined;
      const states = sim.model.states();
      if (states.includes(alarmState)) {
        if (anyFault && (sim.model.state !== alarmState || !this.held)) { this.held = true; if (sim.model.state !== alarmState) { sim.setState(alarmState, true); } }
        else if (!anyFault && this.held) {
          this.held = false;
          const back = recoverState && states.includes(recoverState) ? recoverState : states[0];
          if (back !== undefined) { sim.setState(back, false); }
        }
      }
    } finally { this._busy = false; }
  }
}
