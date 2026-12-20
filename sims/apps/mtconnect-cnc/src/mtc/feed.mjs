/*
 * feed.mjs — turns the simulator's state into MTConnect observations, the way an adapter does.
 *
 * Both agent back ends consume the same feed: the SHDR adapter (for cppagent) writes the lines
 * to its socket, the Node agent appends them to its ring buffer.
 *
 * Events:
 *   'obs'     { kind: 'value', id, value, ts }
 *             { kind: 'condition', id, level, nativeCode, nativeSeverity, qualifier, text, ts }
 *   'link'    true | false          the adapter link (the machine side) is up / down
 *   'model'   —                     the device model changed (rename, identity, tags, settings)
 *
 * Alarms → Conditions: every active core alarm (catalog or limit) is shown on a CONDITION data
 * item: alarm.condition (catalog entry or tag limit alarm) or settings.defaultCondition. Level is
 * alarm.level (FAULT / WARNING) or FAULT for severity >= 700. nativeCode is the alarm code, or its
 * bare number when settings.nativeCodeFormat = 'bareNumber' (FANUC reference adapter: 'OT0500' → '500').
 */
import { EventEmitter } from 'node:events';
import { buildModel, mtValue } from './devices.mjs';

export function nativeCodeOf(code, format) {
  if (code === undefined || code === null) { return ''; }
  if (format === 'bareNumber') { const m = String(code).match(/(\d+)(?!.*\d)/); return m ? String(+m[1]) : String(code); }
  return String(code);
}

export class Feed extends EventEmitter {
  constructor(sim) {
    super();
    this.sim = sim;
    this.model = buildModel(sim.cfg);
    this.conds = new Map();         /* condition id -> Map(nativeCode -> line) currently asserted */
    this.linkUp = this._linkUp();
    this._timer = null;
    this.handlers = {
      values: batch => this._values(batch),
      alarm: () => this._conditions(),
      link: () => this._link(),
      structure: () => this._modelSoon(),
      settings: () => this._modelSoon(),
      device: e => { if (e.changed.some(k => ['name', 'identity', 'description', '*'].includes(k))) { this._modelSoon(); } }
    };
    for (const [ev, fn] of Object.entries(this.handlers)) { sim.on(ev, fn); }
    this._conditions(true);
  }

  close() { for (const [ev, fn] of Object.entries(this.handlers)) { this.sim.off(ev, fn); } clearTimeout(this._timer); }

  _linkUp() { const l = this.sim.link(); return l.powered && l.up; }

  _link() {
    const up = this._linkUp();
    if (up !== this.linkUp) { this.linkUp = up; this.emit('link', up); }
  }

  _modelSoon() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => { this.model = buildModel(this.sim.cfg); this._conditions(true); this.emit('model'); }, 250);
  }

  _values(batch) {
    for (const v of batch) {
      const di = this.model.byTag.get(v.id);
      if (!di || di.category === 'CONDITION') { continue; }
      this.emit('obs', { kind: 'value', id: di.id, value: mtValue(this.sim.tag(v.id), v.value, v.quality, di), ts: v.ts });
    }
  }

  /* What every CONDITION item should show right now: Map(condId -> Map(code -> line)). */
  desiredConditions() {
    const s = this.sim.cfg.settings || {};
    const out = new Map();
    for (const di of this.model.dataItems) { if (di.category === 'CONDITION') { out.set(di.id, new Map()); } }
    for (const a of this.sim.alarms.list()) {
      if (!a.active) { continue; }
      let def;
      if (a.kind === 'catalog') { def = this.sim.cfg.alarms.find(x => x.id === a.id) || {}; }
      else { const t = this.sim.tag(a.tagId); def = (t?.alarms || []).find(x => (x.id || (t.id + '.' + x.type)) === a.id || x.type === a.limitType) || {}; }
      if (def.condition === false || def.condition === 'none') { continue; }
      const condTag = def.condition || s.defaultCondition;
      const di = this.model.byTag.get(condTag) || this.model.byId.get(condTag);
      if (!di || di.category !== 'CONDITION') { continue; }
      const code = nativeCodeOf(a.code, s.nativeCodeFormat);
      out.get(di.id).set(code, {
        kind: 'condition', id: di.id, level: def.level || (a.severity >= 700 ? 'FAULT' : 'WARNING'),
        nativeCode: code, nativeSeverity: def.nativeSeverity ?? '', qualifier: def.qualifier ?? '', text: a.text || '', ts: a.activeAt || Date.now()
      });
    }
    return out;
  }

  /* Diff the desired condition state against what was asserted and emit the changes. */
  _conditions(silent = false) {
    const want = this.desiredConditions();
    const now = Date.now();
    for (const [id, codes] of want) {
      const had = this.conds.get(id) || new Map();
      if (!silent) {
        for (const [code, line] of codes) {
          const h = had.get(code);
          if (!h || h.level !== line.level || h.text !== line.text) { this.emit('obs', { ...line, ts: now }); }
        }
        if (!codes.size && had.size) { this.emit('obs', { kind: 'condition', id, level: 'NORMAL', nativeCode: '', nativeSeverity: '', qualifier: '', text: '', ts: now }); }
        else { for (const code of had.keys()) { if (!codes.has(code)) { this.emit('obs', { kind: 'condition', id, level: 'NORMAL', nativeCode: code, nativeSeverity: '', qualifier: '', text: '', ts: now }); } } }
      }
      this.conds.set(id, codes);
    }
    for (const id of [...this.conds.keys()]) { if (!want.has(id)) { this.conds.delete(id); } }
  }

  /* Everything an agent needs after (re)connecting: every value, then every condition. */
  snapshot() {
    const out = [];
    const now = Date.now();
    for (const di of this.model.dataItems) {
      if (di.category === 'CONDITION') { continue; }
      const g = this.sim.get(di.tagId);
      if (!g) { continue; }
      out.push({ kind: 'value', id: di.id, value: mtValue(g.tag, g.value, g.quality, di), ts: g.ts || now });
    }
    for (const [id, codes] of this.conds) {
      if (!codes.size) { out.push({ kind: 'condition', id, level: 'NORMAL', nativeCode: '', nativeSeverity: '', qualifier: '', text: '', ts: now }); }
      else { for (const line of codes.values()) { out.push({ ...line }); } }
    }
    return out;
  }
}
