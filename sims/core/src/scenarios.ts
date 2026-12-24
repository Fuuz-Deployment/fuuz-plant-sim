/*
 * scenarios.ts — named, timed scripts of faults, alarms, writes and state changes.
 *
 * scenario = { id, name, description, steps: [
 *   { atS: 0,  action: 'fault', fault: { target: 'device'|<tagId>, type, params, durationS } },
 *   { atS: 5,  action: 'clearFaults', target?: 'device'|<tagId> },   // only faults this run started
 *   { atS: 5,  action: 'alarm', id: '<catalog id>' },
 *   { atS: 20, action: 'clearAlarm', id: '<catalog id>' },
 *   { atS: 2,  action: 'write', tag: '<tagId>', value: 42 },
 *   { atS: 0,  action: 'state', state: 'Fault' },                     // hold a model state
 *   { atS: 30, action: 'releaseState' },                              // back to automatic
 *   { atS: 0,  action: 'run' | 'stop' }                               // controller run / stop
 *   { atS: 0,  action: 'settings', settings: { putGet: false } }        // merge into the app settings
 * ] }
 * atS is simulated seconds from the start of the run. Stopping a scenario clears the faults it started, also after its
 * last step: a fault without durationS stays on when the run finishes. Running it again replaces them.
 */
import { validateFault } from './faults.ts';
import type { FaultSpec } from './faults.ts';

export type StepAction = 'fault' | 'clearFaults' | 'alarm' | 'clearAlarm' | 'write' | 'state' | 'releaseState' | 'run' | 'stop' | 'settings';
export const STEP_ACTIONS: readonly string[] = ['fault', 'clearFaults', 'alarm', 'clearAlarm', 'write', 'state', 'releaseState', 'run', 'stop', 'settings'];

export interface ScenarioStep {
  atS: number | string;
  action: StepAction;
  fault?: FaultSpec;
  target?: string;
  id?: string;
  tag?: string;
  value?: unknown;
  state?: string;
  settings?: Record<string, unknown>;
  [k: string]: unknown;
}
export interface Scenario { id: string; name?: string; description?: string; steps: ScenarioStep[]; [k: string]: unknown }
export interface ScenarioRun { id: string; name: string; startSim: number; pending: ScenarioStep[]; faults: Set<string>; total: number }
export interface ScenarioRunView { id: string; name: string; elapsedS: number; remaining: number; total: number }

/* the tag a step works on, if any */
export function stepTag(s: ScenarioStep): string | undefined {
  const t = s.action === 'fault' ? s.fault?.target : s.action === 'write' ? s.tag : s.action === 'clearFaults' ? s.target : undefined;
  return t && t !== 'device' ? t : undefined;
}

export function validateSteps(steps: unknown, { tagIds, alarmIds, states }: { tagIds: Set<string>; alarmIds: Set<unknown>; states: Set<string> }): string[] {
  const errs: string[] = [];
  if (!Array.isArray(steps)) { return ['steps must be an array']; }
  (steps as Array<Partial<ScenarioStep> | null | undefined>).forEach((s, i) => {
    const p = `steps[${i}]: `;
    if (!STEP_ACTIONS.includes(s?.action as string)) { errs.push(p + 'unknown action ' + JSON.stringify(s?.action)); return; }
    const st = s as Partial<ScenarioStep>;
    if (!(+(st.atS as number) >= 0)) { errs.push(p + 'atS must be >= 0'); }
    if (st.action === 'fault') { errs.push(...validateFault(st.fault, tagIds).map(e => p + e)); }
    if ((st.action === 'alarm' || st.action === 'clearAlarm') && !alarmIds.has(st.id)) { errs.push(p + 'unknown alarm ' + st.id); }
    if (st.action === 'write' && !tagIds.has(st.tag as string)) { errs.push(p + 'unknown tag ' + st.tag); }
    if (st.action === 'state' && !states.has(st.state as string)) { errs.push(p + 'unknown state ' + st.state); }
    if (st.action === 'settings' && (!st.settings || typeof st.settings !== 'object' || Array.isArray(st.settings))) { errs.push(p + 'settings must be an object'); }
  });
  return errs;
}

export class ScenarioRunner {
  runs: Map<string, ScenarioRun>;
  constructor() { this.runs = new Map(); }   /* scenarioId -> { startSim, pending: [steps], faults: Set } */

  start(scn: Scenario, simT: number): ScenarioRun {
    const steps = [...(scn.steps || [])].sort((a, b) => (+a.atS) - (+b.atS));
    const run: ScenarioRun = { id: scn.id, name: scn.name || scn.id, startSim: simT, pending: steps, faults: new Set(), total: steps.length };
    this.runs.set(scn.id, run);
    return run;
  }

  /* Steps due now, removed from the pending list. */
  due(simT: number): Array<{ run: ScenarioRun; step: ScenarioStep }> {
    const out: Array<{ run: ScenarioRun; step: ScenarioStep }> = [];
    for (const run of this.runs.values()) {
      while (run.pending.length && simT - run.startSim >= +run.pending[0]!.atS) { out.push({ run, step: run.pending.shift()! }); }
    }
    return out;
  }

  finished(): ScenarioRun[] { const done: ScenarioRun[] = []; for (const [id, r] of this.runs) { if (!r.pending.length) { done.push(r); this.runs.delete(id); } } return done; }

  stop(id: string): ScenarioRun | null { const r = this.runs.get(id); this.runs.delete(id); return r || null; }

  list(simT: number): ScenarioRunView[] { return [...this.runs.values()].map(r => ({ id: r.id, name: r.name, elapsedS: simT - r.startSim, remaining: r.pending.length, total: r.total })); }
}
