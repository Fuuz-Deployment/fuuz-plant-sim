/*
 * line.mjs — the PLC program's bits a generator cannot express, written as source 'model':
 *   - HMI command bits Cmd_Start / Cmd_Stop / Cmd_Reset (client or UI writes) drive the device
 *     state and are reset after they are taken, as a PLC rung would;
 *   - AlarmWords (DB40) carry one bit per active catalog alarm (catalog entry field `bit`);
 *   - LastStopReason follows the state; ShiftStart is set at start-up.
 * Everything continuous (speeds, counts, temperatures) is a core generator in the preset.
 */

const STOP_REASON = { Idle: 1, Starved: 2, Blocked: 3, Fault: 4, Stopped: 5 };

export class LineModel {
  constructor(sim) {
    this.sim = sim;
    this.onValues = batch => {
      for (const v of batch) {
        if (!v.source || v.source === 'model' || !v.value) { continue; }
        if (v.id === 'Cmd_Start') { this.cmd(v.id, () => { if (sim.model.state === 'Stopped' || sim.model.state === 'Fault') { sim.setState('Running', false); } else { sim.releaseState(); } }); }
        if (v.id === 'Cmd_Stop') { this.cmd(v.id, () => sim.setState('Stopped', true)); }
        if (v.id === 'Cmd_Reset' || v.id === 'AlarmAck') { this.cmd(v.id, () => this.reset()); }
      }
    };
    this.onAlarm = () => this.alarmWords();
    this.onState = e => { if (STOP_REASON[e.state] && this.has('LastStopReason')) { sim.write('LastStopReason', STOP_REASON[e.state], 'model'); } };
    this.onStructure = () => this.init();
    sim.on('values', this.onValues);
    sim.on('alarm', this.onAlarm);
    sim.on('state', this.onState);
    sim.on('structure', this.onStructure);
    this.init();
  }

  has(id) { return !!this.sim.tag(id); }

  init() {
    if (this.has('ShiftStart')) {
      const d = new Date(); d.setUTCHours(6, 0, 0, 0); if (d.getTime() > Date.now()) { d.setUTCDate(d.getUTCDate() - 1); }
      this.sim.write('ShiftStart', d.getTime(), 'model');
    }
    this.alarmWords();
  }

  /* take a command bit, then reset it like the PLC program does */
  cmd(id, fn) {
    setImmediate(() => {
      try { fn(); } catch (e) { this.sim.log.add({ dir: 'error', summary: `${id} failed: ${e.message}` }); }
      if (this.has(id)) { this.sim.write(id, false, 'model'); }
    });
  }

  reset() {
    for (const a of this.sim.alarms.list()) { if (a.kind === 'catalog' && a.active && a.id !== 'ESTOP') { this.sim.clearAlarm(a.id); } }
    this.sim.ackAllAlarms();
    if (this.sim.model.state === 'Fault') { this.sim.setState('Running', false); }
  }

  alarmWords() {
    const t = this.sim.tag('AlarmWords');
    if (!t) { return; }
    const words = new Array(t.arrayLength || 1).fill(0);
    const bits = new Map(this.sim.cfg.alarms.filter(a => Number.isInteger(a.bit)).map(a => [a.id, a.bit]));
    for (const a of this.sim.alarms.list()) {
      const b = bits.get(a.id);
      if (a.kind === 'catalog' && a.active && b !== undefined && (b >> 4) < words.length) { words[b >> 4] |= 1 << (b & 15); }
    }
    const cur = this.sim.get('AlarmWords').value;
    if (JSON.stringify(cur) !== JSON.stringify(t.arrayLength ? words : words[0])) { this.sim.write('AlarmWords', t.arrayLength ? words : words[0], 'model'); }
  }

  close() {
    this.sim.off('values', this.onValues); this.sim.off('alarm', this.onAlarm); this.sim.off('state', this.onState); this.sim.off('structure', this.onStructure);
  }
}
