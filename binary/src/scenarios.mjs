/*
 * scenarios.mjs: ready-made demo scenarios that drive the running simulators over the control API every
 * simulator already has (sims/core/API.md: faults, tag writes, run / stop, model state, alarms, its own
 * scenarios) and the plant engine's control API (sim/src/api.mjs: scenarios/inject, scenarios/clear), plus
 * Kōjō's own start and stop of a simulator. Nothing here adds an API to a simulator.
 *
 * A scenario is a JSON file:
 *   { id, name, description?, restore?: true, steps: [{ at, action, sim?, instance?, label?, ...action fields }] }
 * at is seconds (wall clock) from the start of the run; steps run in time order. sim is a simulator id
 * (install/sim.json id); instance picks one PLC of a simulator that runs several (INSTANCES, e.g. s7-1215c;
 * default the first). The engine's actions (inject, clear) need no sim.
 *
 * Built-in scenarios ship in src/scenarios/*.json; the user's own (imported) are <home>/scenarios/<id>.json.
 * Every change a run makes is remembered with how to undo it; stopping a run, or its end (unless
 * restore: false), undoes what is still in effect: faults it started are cleared, tags it wrote get their
 * old value back, run / stop and held states go back, alarms it raised are cleared, a simulator's own
 * scenario is stopped, simulators it started are stopped (and ones it stopped started), engine failures it
 * injected are cleared.
 */
import fs from 'node:fs';
import path from 'node:path';
import LINE_STOP from './scenarios/line-stop-recovery.json' with { type: 'json' };
import QUALITY_DRIFT from './scenarios/quality-drift.json' with { type: 'json' };
import SHIFT_CHANGE from './scenarios/shift-change.json' with { type: 'json' };
import POWER_OUTAGE from './scenarios/power-outage.json' with { type: 'json' };
import PASTEURIZER from './scenarios/pasteurizer-divert.json' with { type: 'json' };
import ENGINE_FAILURE from './scenarios/engine-failure.json' with { type: 'json' };

export const BUILTIN = [LINE_STOP, QUALITY_DRIFT, SHIFT_CHANGE, POWER_OUTAGE, PASTEURIZER, ENGINE_FAILURE];

/* the fault types of sims/core/src/faults.ts */
export const DEVICE_FAULTS = ['powerOff', 'commLoss', 'refuse', 'latency', 'flap', 'protocolError', 'notRunning'];
export const TAG_FAULTS = ['stuck', 'offset', 'drift', 'spike', 'noise', 'flatline', 'outOfRange', 'quality', 'nan'];

/* action → what it targets: a simulator, the plant engine, or nothing */
export const ACTIONS = {
  fault: 'sim', clearFaults: 'sim', write: 'sim', ramp: 'sim', run: 'sim', stop: 'sim', state: 'sim', releaseState: 'sim',
  alarm: 'sim', clearAlarm: 'sim', simScenario: 'sim', stopSimScenario: 'sim', startSim: 'sim', stopSim: 'sim',
  inject: 'engine', clear: 'engine', note: null
};
export const ACTION_HELP = {
  fault: 'start a fault: fault { target: "device" | <tag id>, type, params?, durationS? }',
  clearFaults: 'clear the faults this run started on the simulator (target? only those on that target)',
  write: 'write a tag: tag, value',
  ramp: 'write a tag in steps: tag, to, from? (default its value now), overS, everyS? (default 2)',
  run: 'the controller to run', stop: 'the controller to stop (STOP)',
  state: 'hold the model state: state, hold? (default true)', releaseState: 'the model state back to automatic',
  alarm: 'raise an alarm from its catalog: id', clearAlarm: 'clear an alarm: id',
  simScenario: 'run one of the simulator\'s own scenarios: id', stopSimScenario: 'stop it: id',
  startSim: 'start the simulator (Kōjō starts its program)', stopSim: 'stop the simulator\'s program (one Kōjō started)',
  inject: 'plant engine: start a failure developing: machine?, failureMode? (default the first not active), startP? (0-1), hold?',
  clear: 'plant engine: clear failures: machine? (default those this run injected), failureMode?',
  note: 'write a line to the run\'s log: message'
};

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const MAX_S = 86400;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const bad = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, ...extra });

/* the scenario checked: { errors: ['where: what'], scenario (normalized, steps in time order) } */
export function validateScenario(x) {
  const errors = [];
  const e = (where, msg) => errors.push(where + ': ' + msg);
  if (!isObj(x)) { return { errors: ['scenario: must be a JSON object'], scenario: null }; }
  if (typeof x.id !== 'string' || !ID.test(x.id)) { e('id', 'lower-case letters, digits and -, up to 63 (e.g. line-stop)'); }
  if (typeof x.name !== 'string' || !x.name.trim() || x.name.length > 120) { e('name', 'a name of 1 to 120 characters'); }
  if (x.description !== undefined && (typeof x.description !== 'string' || x.description.length > 2000)) { e('description', 'text, up to 2000 characters'); }
  if (x.restore !== undefined && typeof x.restore !== 'boolean') { e('restore', 'true or false'); }
  if (!Array.isArray(x.steps) || !x.steps.length) { e('steps', 'a list of at least one step'); }
  else if (x.steps.length > 500) { e('steps', 'at most 500 steps'); }
  const steps = (Array.isArray(x.steps) ? x.steps : []).slice(0, 500).map((s, i) => {
    const w = 'steps[' + i + ']';
    if (!isObj(s)) { e(w, 'must be an object'); return null; }
    const kind = ACTIONS[s.action];
    if (!Object.hasOwn(ACTIONS, s.action ?? '')) { e(w + '.action', 'one of ' + Object.keys(ACTIONS).join(', ') + (s.action !== undefined ? ' (not ' + JSON.stringify(s.action) + ')' : '')); return null; }
    if (!isNum(s.at) || s.at < 0 || s.at > MAX_S) { e(w + '.at', 'seconds from the start, 0 to ' + MAX_S); }
    if (s.label !== undefined && (typeof s.label !== 'string' || s.label.length > 200)) { e(w + '.label', 'text, up to 200 characters'); }
    const str = (k, re = null) => { if (typeof s[k] !== 'string' || !s[k] || s[k].length > 200 || (re && !re.test(s[k]))) { e(w + '.' + k, 'required text' + (re ? ' (letters, digits, . _ -)' : '')); } };
    const optNum = (k, lo, hi) => { if (s[k] !== undefined && (!isNum(s[k]) || s[k] < lo || s[k] > hi)) { e(w + '.' + k, 'a number from ' + lo + ' to ' + hi); } };
    if (kind === 'sim') {
      if (typeof s.sim !== 'string' || !NAME.test(s.sim) || s.sim === 'engine') { e(w + '.sim', 'the simulator id (install/sim.json id, e.g. s7-siemens)'); }
      if (s.instance !== undefined && (typeof s.instance !== 'string' || !NAME.test(s.instance))) { e(w + '.instance', 'an instance id from the simulator\'s INSTANCES (e.g. s7-1215c)'); }
    } else if (kind === 'engine') {
      if (s.sim !== undefined && s.sim !== 'engine') { e(w + '.sim', 'leave it out, or "engine": ' + s.action + ' is a plant engine action'); }
    }
    switch (s.action) {
      case 'fault': {
        const f = s.fault;
        if (!isObj(f)) { e(w + '.fault', '{ target: "device" | <tag id>, type, params?, durationS? }'); break; }
        const target = f.target === undefined ? 'device' : f.target;
        if (typeof target !== 'string' || !target) { e(w + '.fault.target', '"device" or a tag id'); }
        const types = target === 'device' ? DEVICE_FAULTS : TAG_FAULTS;
        if (!types.includes(f.type)) { e(w + '.fault.type', (target === 'device' ? 'a device fault: ' : 'a tag fault: ') + types.join(', ')); }
        if (f.params !== undefined && !isObj(f.params)) { e(w + '.fault.params', 'an object'); }
        if (f.durationS !== undefined && (!isNum(f.durationS) || f.durationS <= 0)) { e(w + '.fault.durationS', 'a number of seconds above 0'); }
        break;
      }
      case 'clearFaults': if (s.target !== undefined && (typeof s.target !== 'string' || !s.target)) { e(w + '.target', '"device" or a tag id'); } break;
      case 'write':
        str('tag', NAME);
        if (!['number', 'string', 'boolean'].includes(typeof s.value) || (typeof s.value === 'number' && !Number.isFinite(s.value))) { e(w + '.value', 'a number, text or true / false'); }
        break;
      case 'ramp':
        str('tag', NAME);
        if (!isNum(s.to)) { e(w + '.to', 'the number to end at'); }
        if (s.from !== undefined && !isNum(s.from)) { e(w + '.from', 'a number (default: the tag\'s value when the ramp starts)'); }
        if (!isNum(s.overS) || s.overS <= 0 || s.overS > MAX_S) { e(w + '.overS', 'seconds above 0'); }
        optNum('everyS', 0.05, 3600);
        break;
      case 'state': str('state'); if (s.hold !== undefined && typeof s.hold !== 'boolean') { e(w + '.hold', 'true or false'); } break;
      case 'alarm': case 'clearAlarm': case 'simScenario': case 'stopSimScenario': str('id'); break;
      case 'inject':
        if (s.machine !== undefined) { str('machine'); }
        if (s.failureMode !== undefined) { str('failureMode'); }
        optNum('startP', 0, 1); optNum('pfHours', 0, 1e6);
        if (s.hold !== undefined && typeof s.hold !== 'boolean') { e(w + '.hold', 'true or false'); }
        break;
      case 'clear': if (s.machine !== undefined) { str('machine'); } if (s.failureMode !== undefined) { str('failureMode'); } break;
      case 'note': str('message'); break;
      default: break;
    }
    return { ...s, i, ...(kind === 'engine' ? { sim: 'engine' } : {}) };
  });
  if (errors.length) { return { errors, scenario: null }; }
  const sorted = steps.map((s, i) => [s, i]).sort((a, b) => a[0].at - b[0].at || a[1] - b[1]).map(([s]) => s);
  return { errors: [], scenario: { id: x.id, name: x.name.trim(), description: x.description || '', restore: x.restore !== false, steps: sorted } };
}

/* how long a run takes: the last step, a ramp to its end */
export const durationOf = scn => Math.max(0, ...scn.steps.map(s => s.at + (s.action === 'ramp' ? s.overS : 0)));

/*
 * what a scenario needs: [{ sim, instances, running }], sim 'engine' for the plant engine. A simulator only
 * started by the scenario (its first step is startSim) needs to be installed, not running.
 */
export function scenarioNeeds(scn) {
  const by = new Map();
  for (const s of scn.steps) {
    if (!s.sim) { continue; }
    const n = by.get(s.sim) || { sim: s.sim, instances: [], running: s.action !== 'startSim' };
    if (s.instance && !n.instances.includes(s.instance)) { n.instances.push(s.instance); }
    by.set(s.sim, n);
  }
  return [...by.values()];
}

/* the instance ids of a simulator that runs several (INSTANCES), the first on its ui port */
export const instancesOf = sim => String(sim.env?.INSTANCES || '').split(',').map(x => x.trim()).filter(Boolean);
const prefixOf = id => id.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_';
/* the control API port of a simulator's instance: the first instance is on the simulator's ui port, the others on <ID>_UI_PORT */
export function instancePort(sim, instance = null) {
  const ids = instancesOf(sim);
  if (!instance || instance === ids[0]) { return sim.ui; }
  if (!ids.includes(instance)) { throw bad(sim.id + ' has no instance ' + instance + (ids.length ? ' (it has ' + ids.join(', ') + ')' : ' (it runs one)'), 409); }
  const p = Number(sim.env?.[prefixOf(instance) + 'UI_PORT']);
  if (!p) { throw bad(sim.id + ': no ' + prefixOf(instance) + 'UI_PORT for instance ' + instance, 409); }
  return p;
}

/*
 * can it run now: needs with { title, installed, running, ok, why }, from the simulator list
 * (SimManager.list: state) and whether the engine runs
 */
export function readiness(scn, list, engineUp) {
  const needs = scenarioNeeds(scn).map(n => {
    if (n.sim === 'engine') { return { ...n, title: 'Plant engine', installed: true, up: !!engineUp, ok: !!engineUp, why: engineUp ? null : 'the plant engine is not running' }; }
    const s = list.find(x => x.id === n.sim);
    if (!s) { return { ...n, title: n.sim, installed: false, up: false, ok: false, why: n.sim + ' is not installed' }; }
    const up = s.state === 'running' || s.state === 'running-elsewhere';
    const ids = instancesOf(s);
    const missing = n.instances.filter(i => ids.length ? !ids.includes(i) : true);
    const why = s.error ? s.title + ': ' + s.error : missing.length ? s.title + ' has no instance ' + missing.join(', ') : n.running && !up ? s.title + ' is not running' : null;
    return { ...n, title: s.title, installed: true, up, ok: !why, why };
  });
  return { ready: needs.every(n => n.ok), needs };
}

/* the built-in scenarios and the user's own, in <home>/scenarios/<id>.json */
export function scenarioStore({ home, builtin = BUILTIN }) {
  const dir = path.join(home, 'scenarios');
  const built = new Map(builtin.map(b => { const v = validateScenario(b); if (v.errors.length) { throw new Error('built-in scenario ' + b.id + ': ' + v.errors.join('; ')); } return [b.id, v.scenario]; }));
  const file = id => path.join(dir, id + '.json');
  const readUser = () => {
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')); } catch { return []; }
    return names.map(n => {
      const id = n.slice(0, -5);
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
        const v = validateScenario(raw);
        if (v.errors.length) { return { id, name: id, file: path.join(dir, n), errors: v.errors }; }
        if (v.scenario.id !== id) { return { id, name: v.scenario.name, file: path.join(dir, n), errors: ['id: the file ' + n + ' holds the id ' + v.scenario.id] }; }
        return { ...v.scenario, file: path.join(dir, n) };
      } catch (e) { return { id, name: id, file: path.join(dir, n), errors: ['JSON: ' + e.message] }; }
    });
  };
  return {
    dir,
    list() { return [...[...built.values()].map(s => ({ ...s, builtin: true })), ...readUser().filter(u => !built.has(u.id)).map(u => ({ ...u, builtin: false }))]; },
    get(id) { const s = this.list().find(x => x.id === id); if (!s) { throw bad('no scenario ' + id, 404); } return s; },
    /* the JSON as a file holds it (export) */
    source(id) { const s = this.get(id); if (s.errors) { return fs.readFileSync(s.file, 'utf8'); } const { builtin: _b, file: _f, ...rest } = s; return JSON.stringify({ ...rest, steps: rest.steps.map(({ i: _i, ...st }) => (ACTIONS[st.action] === 'engine' ? (({ sim: _s, ...o }) => o)(st) : st)) }, null, 2) + '\n'; },
    save(raw, { replace = false } = {}) {
      const v = validateScenario(raw);
      if (v.errors.length) { throw bad('the scenario is not valid: ' + v.errors.join('; '), 400, { details: v.errors }); }
      const id = v.scenario.id;
      if (built.has(id)) { throw bad('a built-in scenario is called ' + id + ': give yours another id', 409); }
      if (fs.existsSync(file(id)) && !replace) { throw bad('a scenario ' + id + ' exists: replace it, or give this one another id', 409); }
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file(id), JSON.stringify(raw, null, 2) + '\n');
      return { ...v.scenario, builtin: false, file: file(id) };
    },
    remove(id) {
      const s = this.get(id);   /* only what is listed: an id with .. in it names another file */
      if (s.builtin) { throw bad(id + ' is built in and cannot be removed', 400); }
      fs.rmSync(s.file);
      return { removed: id };
    }
  };
}

/* a JSON call to a simulator or the engine; errors carry the status and the API's error text. When the connection itself
   fails (this computer can be out of ports for a moment), nothing was sent yet, so it is safe to try once more. Refused: nothing runs there */
async function call(fetchFn, base, method, p, body) {
  const send = () => fetchFn(base + p, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) });
  let r;
  try {
    r = await send().catch(async e => { if (e.cause?.syscall !== 'connect' || e.cause.code === 'ECONNREFUSED') { throw e; } await sleep(1000); return send(); });
  } catch (e) { throw bad(method + ' ' + base + p + ': not reachable (' + (e.cause?.code || e.name || e.message) + ')', 502); }
  const text = await r.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch { j = text; }
  if (!r.ok) { throw bad(method + ' ' + p + ': ' + (j?.error || 'HTTP ' + r.status) + (j?.details ? ' ' + JSON.stringify(j.details) : ''), r.status); }
  return j;
}

const sleep = (ms, signal) => new Promise(res => {
  if (signal?.aborted || ms <= 0) { res(); return; }
  const t = setTimeout(() => { signal?.removeEventListener('abort', done); res(); }, ms);
  const done = () => { clearTimeout(t); res(); };
  signal?.addEventListener('abort', done, { once: true });
});
const round = v => Math.round(v * 1000) / 1000;

/*
 * runs scenarios: manager (SimManager: sims(), list(), start(), stop(), procs), engine { base, up() } (the
 * engine's control API), store (scenarioStore). runs() are the last 20, newest first.
 */
export class ScenarioRunner {
  constructor({ store, manager, engine = { base: null, up: () => false }, fetch = globalThis.fetch, log = () => {}, keep = 20, startWaitMs = 60000 }) {
    Object.assign(this, { store, manager, engine, fetch, logFn: log, keep, startWaitMs });
    this.all = [];
    this.seq = 0;
  }

  runs() { return this.all.map(r => this.view(r)); }
  run(runId) { const r = this.all.find(x => x.runId === runId); if (!r) { throw bad('no scenario run ' + runId, 404); } return this.view(r); }
  active(id) { return this.all.find(r => r.scenario === id && (r.state === 'running' || r.state === 'stopping')) || null; }
  view(r) {
    const { ctl: _c, ctx: _x, done: _d, ...v } = r;
    return { ...v, elapsedS: round(((r.endedAt ? Date.parse(r.endedAt) : Date.now()) - Date.parse(r.startedAt)) / 1000), steps: r.steps.map(s => ({ ...s })), log: r.log.slice() };
  }

  /* the simulators with their state (list) and their env (sims: the instances) */
  async simList() {
    const sims = this.manager.sims();
    return (await this.manager.list()).map(x => ({ ...x, env: x.env || sims.find(s => s.id === x.id)?.env || {} }));
  }

  async readiness(scn) { return readiness(scn, await this.simList(), this.engine.up()); }

  /* start a run: 409 when it runs already, or a simulator it needs is not there (force runs it anyway) */
  async start(id, { force = false } = {}) {
    const scn = this.store.get(id);
    if (scn.errors) { throw bad(id + ' is not valid: ' + scn.errors.join('; '), 400); }
    const once = () => { if (this.active(id)) { throw bad(scn.name + ' is running already', 409); } };
    once();
    const rd = await this.readiness(scn);
    once(); /* another start may have come meanwhile */
    if (!rd.ready && !force) { throw bad('cannot run ' + scn.name + ': ' + rd.needs.filter(n => !n.ok).map(n => n.why).join('; '), 409, { needs: rd.needs }); }
    const r = {
      runId: Date.now().toString(36) + '-' + (++this.seq), scenario: scn.id, name: scn.name, state: 'running', startedAt: new Date().toISOString(), endedAt: null,
      durationS: durationOf(scn), restore: scn.restore, errors: 0, restored: [],
      steps: scn.steps.map(s => ({ i: s.i, at: s.at, action: s.action, sim: s.sim || null, instance: s.instance || null, label: s.label || describe(s), status: 'pending' })),
      log: [], ctl: new AbortController(), ctx: { undo: [], orig: new Map(), tasks: [], injected: [] }
    };
    this.all.unshift(r);
    while (this.all.length > this.keep) { const old = this.all.findLastIndex(x => x.state !== 'running' && x.state !== 'stopping'); if (old < 0) { break; } this.all.splice(old, 1); }
    this.note(r, 'started ' + scn.name + ' (' + scn.steps.length + ' steps, ' + r.durationS + ' s)' + (rd.ready ? '' : ', forced: ' + rd.needs.filter(n => !n.ok).map(n => n.why).join('; ')));
    r.done = this.loop(r, scn).catch(e => { r.state = 'failed'; this.note(r, 'failed: ' + e.message); r.endedAt = new Date().toISOString(); });
    return this.view(r);
  }

  /* stop a run and undo what it changed; waits for the undo */
  async stop(id) {
    const r = this.active(id) || this.all.find(x => x.runId === id && (x.state === 'running' || x.state === 'stopping'));
    if (!r) { throw bad('no run of ' + id + ' is going', 404); }
    if (!r.ctl.signal.aborted) { this.note(r, 'stop asked: restoring'); r.ctl.abort(); }
    await r.done;
    return this.view(r);
  }

  async stopAll() { await Promise.all(this.all.filter(r => r.state === 'running').map(r => this.stop(r.runId).catch(() => {}))); }

  note(r, msg) {
    const line = new Date().toISOString() + ' ' + msg;
    r.log.push(line);
    if (r.log.length > 1000) { r.log.shift(); }
    this.logFn('[scenario ' + r.scenario + '] ' + msg);
  }

  async loop(r, scn) {
    const t0 = Date.parse(r.startedAt), sig = r.ctl.signal;
    for (const s of scn.steps) {
      await sleep(t0 + s.at * 1000 - Date.now(), sig);
      if (sig.aborted) { break; }
      const st = r.steps.find(x => x.i === s.i);
      st.status = 'running'; st.startedAt = new Date().toISOString();
      try {
        const out = await this.exec(r, s, st);
        if (st.status === 'running' && !out?.background) { st.status = 'done'; }
        if (out?.text) { st.result = out.text; }
        this.note(r, '+' + round((Date.now() - t0) / 1000) + ' s ' + (s.sim ? s.sim + (s.instance ? '/' + s.instance : '') + ' ' : '') + st.label + (out?.text ? ': ' + out.text : ''));
      } catch (e) {
        st.status = 'failed'; st.error = e.message; r.errors++;
        this.note(r, '+' + round((Date.now() - t0) / 1000) + ' s FAILED ' + st.label + ': ' + e.message);
      }
    }
    /* ramps still going */
    await Promise.allSettled(r.ctx.tasks);
    for (const st of r.steps) { if (st.status === 'pending') { st.status = 'skipped'; } }
    if (sig.aborted || r.restore) {
      r.state = sig.aborted ? 'stopping' : r.state;
      await this.undoAll(r);
    }
    r.state = sig.aborted ? 'stopped' : r.errors ? 'done-with-errors' : 'done';
    r.endedAt = new Date().toISOString();
    this.note(r, r.state === 'stopped' ? 'stopped; ' + (r.restored.length ? 'restored ' + r.restored.length + ' change' + (r.restored.length === 1 ? '' : 's') : 'nothing to restore') : 'finished' + (r.errors ? ' with ' + r.errors + ' failed step' + (r.errors === 1 ? '' : 's') : '') + (r.restore ? '; restored ' + r.restored.length : ''));
  }

  async undoAll(r) {
    const list = r.ctx.undo.splice(0).reverse();
    for (const u of list) {
      try { await u.fn(); r.restored.push(u.label); this.note(r, 'restored: ' + u.label); } catch (e) { this.note(r, 'could not restore ' + u.label + ': ' + e.message); }
    }
  }

  /* undo entries of one kind on one simulator / instance (and a ref), run and dropped: what a clear step does.
     One that fails stays, for the end of the run */
  async undoMatching(r, pred) {
    const done = [];
    let failed = null;
    for (const u of r.ctx.undo.filter(pred).reverse()) {
      try { await u.fn(); } catch (e) { failed ||= e; continue; }
      r.ctx.undo = r.ctx.undo.filter(x => x !== u);
      done.push(u.label);
    }
    if (failed) { throw failed; }
    return done;
  }

  target(s) {
    const sim = this.manager.sims().find(x => x.id === s.sim);
    if (!sim) { throw bad(s.sim + ' is not installed', 409); }
    return { sim, base: 'http://127.0.0.1:' + instancePort(sim, s.instance) };
  }

  async exec(r, s, st) {
    const ctx = r.ctx, at = { sim: s.sim, inst: s.instance || null };
    const same = u => u.sim === at.sim && u.inst === at.inst;
    const push = (kind, ref, label, fn) => ctx.undo.push({ kind, ref, label, fn, ...at });
    if (s.action === 'note') { return { text: s.message }; }
    if (ACTIONS[s.action] === 'engine') { return this.execEngine(r, s); }
    const { sim, base } = this.target(s);
    const api = (m, p, b) => call(this.fetch, base, m, p, b);
    const where = sim.id + (s.instance ? '/' + s.instance : '');
    switch (s.action) {
      case 'fault': {
        const f = await api('POST', '/api/faults', { target: 'device', ...s.fault, source: 'kojo-scenario' });
        push('fault', f.target || s.fault.target || 'device', 'clear ' + (f.type || s.fault.type) + ' on ' + where + (f.target && f.target !== 'device' ? ' ' + f.target : ''), async () => {
          try { await api('DELETE', '/api/faults/' + encodeURIComponent(f.id)); } catch (e) { if (e.status !== 404) { throw e; } /* it ended on its own (durationS) */ }
        });
        return { text: (f.type || s.fault.type) + ' on ' + (f.target || 'device') + ' (fault ' + f.id + ')' };
      }
      case 'clearFaults': {
        const done = await this.undoMatching(r, u => u.kind === 'fault' && same(u) && (!s.target || u.ref === s.target));
        return { text: done.length ? 'cleared ' + done.length + ' fault' + (done.length === 1 ? '' : 's') : 'no fault of this run was active' };
      }
      case 'write': {
        await this.remember(r, api, where, s.tag, at);
        await api('POST', '/api/tags/' + encodeURIComponent(s.tag) + '/write', { value: s.value });
        return { text: s.tag + ' = ' + JSON.stringify(s.value) };
      }
      case 'ramp': {
        const was = await this.remember(r, api, where, s.tag, at);
        const from = s.from ?? Number(was);
        if (!Number.isFinite(from)) { throw bad(s.tag + ' is not a number (' + JSON.stringify(was) + '): give the ramp a from', 409); }
        const every = s.everyS ?? 2, n = Math.max(1, Math.ceil(s.overS / every)), sig = r.ctl.signal, t1 = Date.now();
        const task = (async () => {
          for (let k = 1; k <= n && !sig.aborted; k++) {
            await sleep(t1 + (s.overS * 1000 * k) / n - Date.now(), sig);
            if (sig.aborted) { break; }
            try { await api('POST', '/api/tags/' + encodeURIComponent(s.tag) + '/write', { value: round(from + ((s.to - from) * k) / n) }); } catch (e) { st.status = 'failed'; st.error = e.message; r.errors++; this.note(r, 'ramp ' + s.tag + ' FAILED: ' + e.message); return; }
            st.progress = round(k / n);
          }
          if (st.status === 'running') { st.status = sig.aborted ? 'skipped' : 'done'; }
          this.note(r, 'ramp ' + where + ' ' + s.tag + (sig.aborted ? ' stopped' : ' reached ' + s.to));
        })();
        ctx.tasks.push(task);
        return { text: s.tag + ' ' + from + ' → ' + s.to + ' over ' + s.overS + ' s', background: true };
      }
      case 'run': case 'stop': {
        const dev = await api('GET', '/api/device');
        if (!ctx.undo.some(u => u.kind === 'run' && same(u))) { push('run', null, where + ' controller back to ' + dev.run, () => api('PUT', '/api/device', { run: dev.run })); }
        await api('PUT', '/api/device', { run: s.action });
        return { text: 'controller ' + s.action + ' (was ' + dev.run + ')' };
      }
      case 'state': {
        const dev = await api('GET', '/api/device');
        if (!ctx.undo.some(u => u.kind === 'state' && same(u))) {
          push('state', null, where + (dev.stateHeld ? ' state back to ' + dev.state : ' state back to automatic'), () => (dev.stateHeld ? api('POST', '/api/device/state', { state: dev.state, hold: true }) : api('POST', '/api/device/state', { release: true })));
        }
        await api('POST', '/api/device/state', { state: s.state, hold: s.hold !== false });
        return { text: 'state ' + s.state + (s.hold === false ? '' : ' (held)') + ', was ' + dev.state };
      }
      case 'releaseState': {
        await api('POST', '/api/device/state', { release: true });
        ctx.undo = ctx.undo.filter(u => !(u.kind === 'state' && same(u)));
        return { text: 'state automatic' };
      }
      case 'alarm': {
        await api('POST', '/api/alarms/' + encodeURIComponent(s.id) + '/raise', {});
        push('alarm', s.id, 'clear alarm ' + s.id + ' on ' + where, () => api('POST', '/api/alarms/' + encodeURIComponent(s.id) + '/clear', {}));
        return { text: 'alarm ' + s.id };
      }
      case 'clearAlarm': {
        await api('POST', '/api/alarms/' + encodeURIComponent(s.id) + '/clear', {});
        ctx.undo = ctx.undo.filter(u => !(u.kind === 'alarm' && same(u) && u.ref === s.id));
        return { text: 'alarm ' + s.id + ' cleared' };
      }
      case 'simScenario': {
        await api('POST', '/api/scenarios/' + encodeURIComponent(s.id) + '/run', {});
        push('simScenario', s.id, 'stop ' + where + '\'s scenario ' + s.id, async () => { try { await api('POST', '/api/scenarios/' + encodeURIComponent(s.id) + '/stop', {}); } catch (e) { if (e.status !== 404) { throw e; } } });
        return { text: 'its scenario ' + s.id };
      }
      case 'stopSimScenario': {
        const done = await this.undoMatching(r, u => u.kind === 'simScenario' && same(u) && u.ref === s.id);
        if (!done.length) { await api('POST', '/api/scenarios/' + encodeURIComponent(s.id) + '/stop', {}); }
        return { text: 'its scenario ' + s.id + ' stopped' };
      }
      case 'startSim': {
        if (await this.manager.uiUp(sim)) { return { text: 'running already' }; }
        const r0 = await this.manager.start(sim.id);
        /* one that was coming up already is not this run's to stop */
        if (r0.started || r0.preparing) { push('startSim', null, 'stop ' + sim.id, () => this.manager.stop(sim.id)); }
        for (const end = Date.now() + this.startWaitMs; Date.now() < end && !(await this.manager.uiUp(sim));) { await sleep(250, r.ctl.signal); if (r.ctl.signal.aborted) { break; } }
        if (!(await this.manager.uiUp(sim))) { throw bad(sim.id + ' did not come up in ' + this.startWaitMs / 1000 + ' s (its log)', 504); }
        return { text: 'started' };
      }
      case 'stopSim': {
        if (!(await this.manager.uiUp(sim))) { return { text: 'not running' }; }
        const r0 = await this.manager.stop(sim.id);
        if (!r0.stopped) { throw bad(sim.id + ' was not started by Kōjō, so Kōjō cannot stop it', 409); }
        push('stopSim', null, 'start ' + sim.id + ' again', () => this.manager.start(sim.id));
        return { text: 'stopped' };
      }
      default: throw bad('unknown action ' + s.action);
    }
  }

  /* a tag's value before this run first changed it, with its undo */
  async remember(r, api, where, tag, at) {
    const key = at.sim + '/' + (at.inst || '') + '/' + tag;
    if (r.ctx.orig.has(key)) { return (await api('GET', '/api/tags/' + encodeURIComponent(tag))).value; }
    const t = await api('GET', '/api/tags/' + encodeURIComponent(tag));
    r.ctx.orig.set(key, t.value);
    r.ctx.undo.push({ kind: 'write', ref: tag, label: where + ' ' + tag + ' back to ' + JSON.stringify(t.value), fn: () => api('POST', '/api/tags/' + encodeURIComponent(tag) + '/write', { value: t.value }), ...at });
    return t.value;
  }

  async execEngine(r, s) {
    if (!this.engine.base || !this.engine.up()) { throw bad('the plant engine is not running', 409); }
    const api = (m, p, b) => call(this.fetch, this.engine.base, m, p, b);
    if (s.action === 'inject') {
      let { machine, failureMode } = s;
      if (!machine || !failureMode) {
        const all = await api('GET', '/scenarios');
        const pick = all.find(f => !f.active && (!machine || f.machine === machine) && (!failureMode || f.failureMode === failureMode));
        if (!pick) { throw bad('no failure mode to inject' + (machine ? ' on ' + machine : '') + ' (the plant has none, or all are active)', 409); }
        machine = pick.machine; failureMode = pick.failureMode;
      }
      const out = await api('POST', '/scenarios/inject', { machine, failureMode, ...(s.startP !== undefined ? { startP: s.startP } : {}), ...(s.pfHours !== undefined ? { pfHours: s.pfHours } : {}), hold: !!s.hold });
      r.ctx.injected.push({ machine, failureMode });
      r.ctx.undo.push({ kind: 'inject', ref: machine, sim: 'engine', inst: null, label: 'clear ' + failureMode + ' on ' + machine, fn: () => api('POST', '/scenarios/clear', { machine, failureMode }) });
      return { text: failureMode + ' on ' + machine + (out?.truthId ? ' (' + out.truthId + ')' : '') };
    }
    /* clear: the named machine, else every failure this run injected */
    const targets = s.machine ? [{ machine: s.machine, failureMode: s.failureMode }] : r.ctx.injected.slice();
    if (!targets.length) { return { text: 'nothing this run injected' }; }
    for (const t of targets) {
      await api('POST', '/scenarios/clear', { machine: t.machine, ...(t.failureMode ? { failureMode: t.failureMode } : {}) });
      r.ctx.undo = r.ctx.undo.filter(u => !(u.kind === 'inject' && u.ref === t.machine && (!t.failureMode || u.label.startsWith('clear ' + t.failureMode + ' '))));
      r.ctx.injected = r.ctx.injected.filter(x => x !== t);
    }
    return { text: 'cleared ' + targets.map(t => (t.failureMode ? t.failureMode + ' on ' : '') + t.machine).join(', ') };
  }
}

/* a step in words, when it has no label */
export function describe(s) {
  switch (s.action) {
    case 'fault': return (s.fault.type) + ' on ' + (s.fault.target || 'device');
    case 'write': return s.tag + ' = ' + JSON.stringify(s.value);
    case 'ramp': return 'ramp ' + s.tag + ' to ' + s.to + ' over ' + s.overS + ' s';
    case 'state': return 'state ' + s.state;
    case 'alarm': case 'clearAlarm': case 'simScenario': case 'stopSimScenario': return s.action + ' ' + s.id;
    case 'inject': return 'inject ' + (s.failureMode || 'a failure') + (s.machine ? ' on ' + s.machine : '');
    case 'clear': return 'clear ' + (s.machine || 'the injected failures');
    case 'note': return s.message;
    default: return s.action;
  }
}

/*
 * /api/hub/scenarios…: GET scenarios (each with what it needs and whether it can run, and the runs),
 * GET scenarios/<id> (its JSON, ?download=1 as a file), POST scenarios (import: the scenario, or
 * { scenario, replace }), POST scenarios/<id>/run ({ force }), POST scenarios/<id>/stop, POST
 * scenarios/<id>/delete; GET scenario-runs, GET scenario-runs/<runId>, POST scenario-runs/<runId>/stop.
 * Returns undefined when the call is not one of these.
 */
export function scenarioApi({ store, runner }) {
  return async (req, res, parts, url, send, readBody) => {
    const id = parts[1] ? decodeURIComponent(parts[1]) : null;
    if (parts[0] === 'scenario-runs') {
      if (req.method === 'GET' && !id) { return send(res, 200, { runs: runner.runs() }); }
      if (req.method === 'GET' && parts.length === 2) { return send(res, 200, runner.run(id)); }
      if (req.method === 'POST' && parts[2] === 'stop') { return send(res, 200, await runner.stop(id)); }
      return undefined;
    }
    if (req.method === 'GET' && !id) {
      const list = await runner.simList();
      const engineUp = runner.engine.up();
      const runs = runner.runs();
      return send(res, 200, {
        dir: store.dir, actions: ACTION_HELP, deviceFaults: DEVICE_FAULTS, tagFaults: TAG_FAULTS, runs,
        scenarios: store.list().map(s => {
          if (s.errors) { return { id: s.id, name: s.name, builtin: false, file: s.file, errors: s.errors, ready: false, needs: [] }; }
          const rd = readiness(s, list, engineUp), act = runs.find(r => r.scenario === s.id && (r.state === 'running' || r.state === 'stopping'));
          return { id: s.id, name: s.name, description: s.description, builtin: s.builtin, file: s.file || null, restore: s.restore, durationS: durationOf(s), steps: s.steps.map(({ i: _i, ...st }) => ({ ...st, label: st.label || describe(st) })), ...rd, activeRun: act?.runId || null };
        })
      });
    }
    if (req.method === 'GET' && parts.length === 2) {
      const text = store.source(id);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(url.searchParams.has('download') ? { 'content-disposition': 'attachment; filename="' + id + '.json"' } : {}) });
      return res.end(text);
    }
    if (req.method === 'POST' && !id) {
      const body = await readBody(req);
      const raw = isObj(body.scenario) ? body.scenario : body;
      return send(res, 200, { saved: store.save(raw, { replace: body.replace === true }) });
    }
    if (req.method === 'POST' && parts[2] === 'run') { const body = await readBody(req); return send(res, 202, await runner.start(id, { force: body.force === true })); }
    if (req.method === 'POST' && parts[2] === 'stop') { return send(res, 200, await runner.stop(id)); }
    if (req.method === 'POST' && parts[2] === 'delete') {
      if (runner.active(id)) { throw bad('stop the run of ' + id + ' first', 409); }
      return send(res, 200, store.remove(id));
    }
    return undefined;
  };
}
