/*
 * scenario-tools.mjs: the MCP tools for Kōjō's Scenarios page. They ask the running Fuuz Kōjō (its hub
 * API on localhost), which runs the scenarios against the simulators it knows.
 */
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const REPLACE = { ...WRITE, destructiveHint: true };
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const ID = { type: 'string', description: 'Scenario id (list_scenarios)' };

export const SCENARIO_INSTRUCTIONS = 'Scenarios: Fuuz Kōjō has ready-made demo scenarios (line stop, quality drift, shift change, power outage, ...) that drive the running simulators over their control APIs: faults, tag writes and ramps, run / stop, held states, alarms, a simulator\'s own scenarios, and failures on the plant engine. list_scenarios shows them with the simulators each needs and whether it can run now; run_scenario starts one; scenario_runs shows the live timeline and log; stop_scenario stops it and restores what it changed. save_scenario adds one (JSON: id, name, steps [{ at, sim, instance?, action, ... }]). These need Fuuz Kōjō running.';

export function scenarioTools({ hub = 'http://localhost:4880', fetch = globalThis.fetch } = {}) {
  const call = async (p, init) => {
    let r;
    try { r = await fetch(hub + '/api/hub/' + p, init); } catch { throw Object.assign(new Error('Fuuz Kōjō is not running at ' + hub + ': ask the user to open it'), { code: 'NOT_RUNNING' }); }
    const b = await r.json();
    if (!r.ok) { throw Object.assign(new Error((b.error || 'HTTP ' + r.status) + (b.details && !b.error?.includes(b.details[0]) ? ': ' + b.details.join('; ') : '')), { code: r.status === 404 ? 'NOT_FOUND' : 'FAILED' }); }
    return b;
  };
  const post = (p, body = {}) => call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const brief = r => ({ runId: r.runId, scenario: r.scenario, name: r.name, state: r.state, startedAt: r.startedAt, endedAt: r.endedAt, elapsedS: r.elapsedS, durationS: r.durationS, errors: r.errors,
    steps: r.steps.map(s => ({ at: s.at, sim: s.sim, instance: s.instance, action: s.action, label: s.label, status: s.status, result: s.result || null, error: s.error || null })), restored: r.restored, log: r.log.slice(-40) });
  return {
    list_scenarios: {
      description: 'The demo scenarios in Fuuz Kōjō (built in and imported): id, name, what they do, how long they take, their steps, the simulators each needs (installed, running) and whether it can run now, and whether one is running. Also the actions a step can take and the fault types for a device and for a tag.',
      inputSchema: obj({}), annotations: READ,
      run: async () => {
        const r = await call('scenarios');
        return {
          actions: r.actions, deviceFaults: r.deviceFaults, tagFaults: r.tagFaults,
          scenarios: r.scenarios.map(s => (s.errors ? { id: s.id, file: s.file, invalid: s.errors } : {
            id: s.id, name: s.name, description: s.description, builtin: s.builtin, durationS: s.durationS, ready: s.ready, running: !!s.activeRun,
            needs: s.needs.map(n => ({ simulator: n.sim, title: n.title, instances: n.instances, installed: n.installed, running: n.up, ok: n.ok, why: n.why })),
            steps: s.steps.map(st => ({ at: st.at, sim: st.sim, instance: st.instance, action: st.action, label: st.label }))
          }))
        };
      }
    },
    run_scenario: {
      description: 'Start a scenario. It refuses when a simulator it needs is not installed or not running (force: run anyway; those steps fail). Returns the run; follow it with scenario_runs.',
      inputSchema: obj({ id: ID, force: { type: 'boolean', description: 'Run even when a simulator it needs is missing' } }, ['id']), annotations: WRITE,
      run: async a => brief(await post('scenarios/' + encodeURIComponent(a.id) + '/run', { force: !!a.force }))
    },
    stop_scenario: {
      description: 'Stop a running scenario and restore what it changed (faults cleared, tags written back, states released, simulators it started stopped).',
      inputSchema: obj({ id: ID }, ['id']), annotations: WRITE,
      run: async a => brief(await post('scenarios/' + encodeURIComponent(a.id) + '/stop'))
    },
    scenario_runs: {
      description: 'The latest scenario runs, newest first: state (running, stopping, stopped, done, done-with-errors, failed), each step\'s status and result, what was restored, and the log.',
      inputSchema: obj({ id: { type: 'string', description: 'Only this scenario\'s runs' }, limit: { type: 'integer', minimum: 1, maximum: 20, description: 'How many (default 5)' } }), annotations: READ,
      run: async a => ({ runs: (await call('scenario-runs')).runs.filter(r => !a.id || r.scenario === a.id).slice(0, a.limit || 5).map(brief) })
    },
    save_scenario: {
      description: 'Add a scenario to Fuuz Kōjō (or replace one of the user\'s own with replace). The JSON: { id, name, description?, restore? (default true), steps: [{ at (seconds), sim (simulator id), instance?, action, label?, ...}] }; list_scenarios gives the actions, their fields and the fault types. Use only tag ids, alarm ids and scenario ids the simulator has (its own page or its /api/tags).',
      inputSchema: obj({ scenario: { type: 'object', description: 'The scenario JSON' }, replace: { type: 'boolean', description: 'Replace the user\'s scenario with this id' } }, ['scenario']), annotations: REPLACE,
      run: async a => post('scenarios', { scenario: a.scenario, replace: !!a.replace })
    }
  };
}
