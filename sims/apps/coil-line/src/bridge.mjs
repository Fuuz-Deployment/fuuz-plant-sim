/*
 * bridge.mjs — the plant-sim engine (src/engine, ported unchanged in behaviour) on the shared core.
 *
 * The engine stays the source of truth for the process; the core holds every published signal as a
 * tag, so the config UI, tag faults, device faults, run / stop, clients and the protocol log work as
 * in every other app. The OPC UA server reads values ONLY from the core (sim.get).
 *
 *   clock      PlantModel is the core's device model (modelFactory). The core ticks it every 50 ms
 *              with the simulated time that passed (real dt × device.timeFactor), and not at all while
 *              the device is stopped (device.run = stop, a notRunning or powerOff fault): the engine
 *              freezes exactly like a PLC in STOP. LiveSim.advance() steps the engine by that time.
 *   values     after each advance, publish() pushes every engine value that changed into its core tag
 *              (joined on address.path, see tags.mjs). Normally sim.write(id, v, 'model') (the pattern
 *              of the other model-driven apps). While a core tag fault is active on the tag, the value
 *              is fed to the tag's manual generator instead and the tag is updated in the same core
 *              tick, so the fault layer (stuck, drift, flatline, quality …) is applied before any
 *              client can read it. Ring strings (Events/Ring, PLC/Facts/Ring) are serialized only when
 *              a new record arrived.
 *   quality    the core's tag quality when a core tag fault sets one, else the engine's own OPC UA
 *              StatusCode (its random / injected sensor faults: BadNotConnected, Uncertain… ).
 *   timestamp  the engine's sample time (SIM time, as plant-sim served it), or the core's when a core
 *              tag fault is active on the tag.
 *   writes     OPC UA client → clientWrite(): the engine processes it (command mailbox / watchdog, same
 *              result codes as plant-sim), then sim.write(id, v, 'client') records it in the core.
 *              UI / scenario writes to the two writable tags → the 'values' event → the engine.
 *              Writes to engine-driven read-only tags from the UI are overwritten at the next sample.
 *   plant      settings.plant { type, size, seed? } selects the plant (seed defaults to device.seed).
 *              POST /plant, a preset reset, an import or a seed change re-applies it; the core tag list
 *              is replaced by the new plant's (tags a user added that are not engine tags are kept).
 */
import { EventEmitter } from 'node:events';
import { LiveSim } from './engine/live.mjs';
import { coreTagsFor } from './tags.mjs';

const RING = { events: 'Events/Ring', facts: 'PLC/Facts/Ring' };

export class PlantModel {
  constructor(bridge) { this.bridge = bridge; this.state = 'Running'; this.auto = true; }
  states() { return ['Running']; }
  alarmFor() { return null; }
  set(state) { if (state !== 'Running') { throw Object.assign(new Error('unknown state ' + state + ' (the plant has one device state; machines have their own)'), { status: 400 }); } return null; }
  release() { this.auto = true; }
  tick(dtS) { this.bridge.advance(dtS * 1000); return null; }
}

export class PlantBridge extends EventEmitter {
  constructor({ plantRoot, plantStateFile, qdbHttp = null, autoMes = false, log = console.log, defaults = {} }) {
    super();
    this.sim = null;
    this.log = log;
    this.defaults = defaults;
    this.applying = false;
    this.started = false;
    this.endpointUrl = () => null;
    this.live = new LiveSim({
      plantRoot, stateFile: plantStateFile, qdbHttp, autoMes, log, defaults,
      clock: {
        timeFactor: () => +(this.sim?.cfg.device.timeFactor ?? 1),
        setTimeFactor: x => this.sim.setDevice({ timeFactor: x }),
        paused: () => this.sim ? this.sim.cfg.device.run !== 'run' : false,
        setPaused: b => this.sim.setDevice({ run: b ? 'stop' : 'run' })
      },
      hooks: { onApply: (engine, prev) => this._onApply(engine, prev), endpointUrl: () => this.endpointUrl() }
    });
    this.map = { ids: [], rings: [], last: [] };
    this._onValues = batch => this._coreWrites(batch);
    /* a tag fault starts or ends: update that tag in the next core tick, not at its next interval */
    this._onFault = e => { const rt = e.fault?.target !== 'device' && this.sim?.rts.get(e.fault?.target); if (rt) { rt.nextDue = 0; } };
  }

  get engine() { return this.live.engine; }

  /* modelFactory: called on every core load (start, reset, import, seed change) */
  modelFactory(sim) {
    this.sim = sim;
    this._remap();
    /* a reload starts every tag from its preset value: re-send the engine's values (also while stopped) */
    setImmediate(() => { if (this.sim === sim) { this.publish(true); } });
    if (this.started && !this.applying) { setImmediate(() => this._reconcile()); }
    return new PlantModel(this);
  }

  /* the selection the core config asks for */
  desired() {
    const s = this.sim.cfg.settings?.plant || {};
    return { type: s.type || this.defaults.type || 'steel-processing', size: s.size || this.defaults.size || 'S', seed: s.seed ?? this.sim.cfg.device.seed ?? this.defaults.seed ?? 1 };
  }

  async start() {
    this.sim.on('values', this._onValues);
    this.sim.on('fault', this._onFault);
    this.sim.on('structure', e => { if (e.op !== 'reload') { this._remap(); } });
    await this.live.startup(this.desired());
    this.live.start();
    this.started = true;
  }

  async stop() {
    this.sim?.off('values', this._onValues);
    this.sim?.off('fault', this._onFault);
    await this.live.shutdown();
  }

  /* a core load changed settings.plant or the seed: apply that plant */
  async _reconcile() {
    const d = this.desired();
    if (this.live.sameSelection(d.type, d.size, d.seed)) {
      this.applying = true;
      try { this._syncTags(this.engine); } finally { this.applying = false; }
      this._remap();
      this.publish(true);
      this.emit('plant', { engine: this.engine, rebuild: false });
      return;
    }
    try { await this.live.apply({ type: d.type, size: d.size, seed: d.seed }); }
    catch (e) { this.sim.log.add({ dir: 'error', summary: `plant ${d.type}/${d.size}: ${e.message}` }); }
  }

  /* LiveSim hook: a plant was built. Make the core tags match, then let the OPC UA server rebuild. */
  _onApply(engine, prev) {
    if (!this.sim) { return; }
    const sel = this.live.sel;
    const cur = this.sim.cfg.settings?.plant || {};
    this.applying = true;
    try {
      if (cur.type !== sel.type || cur.size !== sel.size || (cur.seed !== undefined ? String(cur.seed) : String(this.sim.cfg.device.seed)) !== String(sel.seed)) {
        const plant = { type: sel.type, size: sel.size };
        if (String(this.sim.cfg.device.seed) !== String(sel.seed)) { plant.seed = sel.seed; }
        this.sim.setSettings({ plant });
      }
      this._syncTags(engine, prev);
    } finally { this.applying = false; }
    this._remap();
    this.publish(true);
    this.emit('plant', { engine, rebuild: engine !== prev });
  }

  /* replace the core tag list when it does not hold this plant's tags (keep user-added tags) */
  _syncTags(engine, prev = null) {
    if (!engine) { return; }
    const want = coreTagsFor(engine.plant);
    const have = new Map(this.sim.tags().map(t => [t.address?.path, t]));
    if (want.every(t => have.has(t.address.path))) { return; }
    const enginePaths = new Set([...want, ...(prev ? coreTagsFor(prev.plant) : [])].map(t => t.address.path));
    const extra = this.sim.cfg.tags.filter(t => !enginePaths.has(t.address?.path) && !want.some(w => w.id === t.id));
    this.sim.importTags([...want, ...extra], 'replace');
  }

  /* core tag id per engine tag index (join on address.path) */
  _remap() {
    const e = this.engine;
    const byPath = new Map();
    if (this.sim) { for (const t of this.sim.tags()) { if (t.address?.path) { byPath.set(t.address.path, t.id); } } }
    this.idByPath = byPath;
    if (!e || !this.sim) { this.map = { ids: [], rings: [], last: [] }; this.idx = new Map(); return; }
    const ringOf = new Map();
    for (const m of e.machines) {
      if (m.std.EventsRing !== undefined) { ringOf.set(m.std.EventsRing, { m, ring: 'events' }); }
      if (m.std.FactsRing !== undefined) { ringOf.set(m.std.FactsRing, { m, ring: 'facts' }); }
    }
    const n = e.tags.length;
    this.map = {
      ids: e.tags.map(t => byPath.get(t.path) || null),
      rings: e.tags.map((t, i) => ringOf.get(i) || null),
      last: new Array(n).fill(undefined)
    };
    this.idx = new Map();
    this.map.ids.forEach((id, i) => { if (id) { this.idx.set(id, i); } });
  }

  advance(dtMs) {
    this.live.advance(dtMs);
    this.publish(false);
  }

  /* engine → core tags (changed values only) */
  publish(force = false) {
    const e = this.engine, sim = this.sim;
    if (!e || !sim) { return; }
    const { ids, rings, last } = this.map;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!id) { continue; }
      const r = rings[i];
      /* ring JSON is cached by the machine until a record arrives, so this is a pointer compare */
      const v = r ? (r.ring === 'events' ? r.m.eventsJson() : r.m.factsJson()) : e.val[i];
      if (!force && Object.is(v, last[i])) { continue; }
      last[i] = v;
      this._set(id, v);
    }
  }

  _set(id, v) {
    const sim = this.sim;
    try {
      if (sim.faults.forTarget(id).length) {
        /* feed the generator and update the tag in this core tick, so the fault applies before a read */
        const rt = sim.rts.get(id);
        if (!rt) { return; }
        rt.gens[0].set(v);
        rt.nextDue = 0;
      } else {
        sim.write(id, v, 'model');
      }
    } catch { /* tag edited to an incompatible type */ }
  }

  /* ── reads for the OPC UA server ── */
  engineIndex(id) { return this.idx?.get(id) ?? -1; }
  engineQuality(i) { return i >= 0 && this.engine ? this.engine.q[i] >>> 0 : 0; }
  engineTs(i) {
    const e = this.engine;
    if (i < 0 || !e) { return null; }
    const r = this.map.rings[i];
    if (r) { const list = r.ring === 'events' ? r.m.eventRing : r.m.factRing; return list.length ? list[list.length - 1]._t : e.startMs; }
    return e.ts[i] || e.startMs;
  }

  /* ── writes ── */
  /* an OPC UA client wrote a writable engine tag. Returns { ok, status: 'Good'|'BadTypeMismatch'|'BadInvalidArgument'|… } */
  clientWrite(id, value, uaType) {
    const e = this.engine;
    const i = this.engineIndex(id);
    if (!e || i < 0) { return this._plainWrite(id, value); }
    const tag = e.tags[i];
    let r;
    if (tag.signal === 'PLC/Cmd/MesWatchdog') {
      if (typeof value !== 'number') { return { ok: false, status: 'BadTypeMismatch' }; }
      r = e.writeWatchdogByPath(tag.path, value);
      r = r.ok ? { ok: true, status: 'Good' } : { ok: false, status: 'BadInvalidArgument', error: r.error };
    } else if (tag.signal === 'PLC/Cmd/Request') {
      if (uaType !== 'String') { return { ok: false, status: 'BadTypeMismatch' }; }
      const x = e.writeRequestByPath(tag.path, value);
      r = x.error ? { ok: false, status: 'BadInvalidArgument', error: x.error } : { ok: true, status: 'Good' };
    } else {
      return this._plainWrite(id, value);
    }
    /* record the write in the core (client log, value) with the engine's view of the tag */
    try { this.sim.write(id, tag.signal === 'PLC/Cmd/Request' ? e.val[i] : value, 'client'); } catch { /* not writable in the core */ }
    this.publish(false);
    return r;
  }

  _plainWrite(id, value) {
    try { this.sim.write(id, value, 'client'); return { ok: true, status: 'Good' }; }
    catch (e) { return { ok: false, status: e.status === 403 ? 'BadNotWritable' : e.status === 404 ? 'BadNodeIdUnknown' : 'BadTypeMismatch', error: e.message }; }
  }

  /* UI / scenario / API writes to the engine's writable tags reach the engine */
  _coreWrites(batch) {
    const e = this.engine;
    if (!e) { return; }
    let any = false;
    for (const w of batch) {
      if (!w.source || w.source === 'model' || w.source === 'client' || w.source === 'alarmAck') { continue; }
      const i = this.engineIndex(w.id);
      if (i < 0) { continue; }
      const tag = e.tags[i];
      if (tag.signal === 'PLC/Cmd/Request') {
        const r = e.writeRequestByPath(tag.path, String(w.value));
        this.sim.log.add({ dir: r.error ? 'error' : 'in', summary: `${w.source} write ${tag.path}: ${r.error || 'accepted'}` });
        any = true;
      } else if (tag.signal === 'PLC/Cmd/MesWatchdog') {
        e.writeWatchdogByPath(tag.path, Number(w.value));
        any = true;
      }
      /* the next publish overwrites any other engine-driven tag: force it to be re-sent */
      this.map.last[i] = undefined;
    }
    if (any) { this.publish(false); }
  }
}
