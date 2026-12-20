/* Copied from apps/opcua-food-plant/src/server (same tag and alarm mapping). Keep in step by hand.
 *
 * alarms.mjs — the core's alarms on OPC UA, two ways.
 *
 * Mirror (always): Objects/<enterprise>/<site>/Alarms/<name>/
 *     Active, Acked (Boolean), Severity (UInt16), Message, Code (String), LastChange (DateTime),
 *     Acknowledge (Boolean, writable: write true to acknowledge)
 *   <name> is the catalog id, or <tagId>_<limitType> for a tag's limit alarm. Most gateways
 *   (Ignition, Kepware, probably the Fuuz driver) read only variables, so this is the main path.
 *
 * Alarms & Conditions (settings.alarmsAndConditions, default on): an AlarmConditionType instance
 *   per alarm (component "Condition" of the mirror folder), condition source = the tag's area folder
 *   or the site folder for catalog alarms, events reach the Server object (subscribe to i=2253).
 *   Raise / clear / acknowledge follow the core; Acknowledge from a client acknowledges in the core.
 *   The core decides activation (limits, deadband, delay), so these are plain AlarmConditionType,
 *   not ExclusiveLimitAlarmType (which would re-evaluate the limits itself).
 */
import * as opcua from 'node-opcua';

const { DataType, Variant, StatusCodes, DataValue } = opcua;

export function alarmDefs(sim) {
  const out = [];
  for (const a of sim.cfg.alarms) { out.push({ key: 'cat:' + a.id, name: a.id, code: a.code ?? a.id, text: a.text ?? a.id, severity: +a.severity || 500, tag: null }); }
  for (const t of sim.tags()) {
    (t.alarms || []).forEach((a, i) => out.push({
      key: 'lim:' + t.id + ':' + (a.id || a.type + i), name: (t.id + '_' + (a.id || a.type)).replace(/[^A-Za-z0-9_]/g, '_'),
      code: a.code ?? (t.id + '_' + a.type.toUpperCase()), text: a.text ?? `${t.name || t.id} ${a.type.toUpperCase()}`, severity: +a.severity || 500, tag: t
    }));
  }
  return out;
}

export class AlarmNodes {
  constructor(sim, tagNodes, { conditions = true } = {}) {
    this.sim = sim;
    this.tn = tagNodes;
    this.ns = tagNodes.ns;
    this.as = tagNodes.as;
    this.conditions = conditions;
    this.folder = null;
    this.byKey = new Map();   /* key → { def, folder, cond } */
    this.sig = '';
    this.onAlarm = e => this.apply(e);
    sim.on('alarm', this.onAlarm);
  }

  signature() { return JSON.stringify(alarmDefs(this.sim).map(d => [d.key, d.code, d.text, d.severity])); }

  rec(key) { return this.sim.alarms.records.get(key) || null; }

  build() {
    this.clear();
    this.sig = this.signature();
    const site = this.tn.folder(this.tn.sitePath());
    this.folder = this.ns.addObject({ browseName: 'Alarms', nodeId: 's=' + this.tn.sitePath() + '/Alarms', typeDefinition: 'FolderType', organizedBy: site });
    for (const def of alarmDefs(this.sim)) { this.addOne(def); }
    /* catch up with alarms already active in the core */
    for (const r of this.sim.alarms.list()) { if (r.active) { this.apply({ op: 'raised', alarm: r }); } if (r.acked) { this.apply({ op: 'acked', alarm: r }); } }
  }

  addOne(def) {
    const base = this.tn.sitePath() + '/Alarms/' + def.name;
    const f = this.ns.addObject({ browseName: def.name, nodeId: 's=' + base, typeDefinition: 'FolderType', organizedBy: this.folder, description: def.text });
    const v = (name, dataType, get, set) => this.ns.addVariable({
      componentOf: f, browseName: name, nodeId: `s=${base}/${name}`, dataType, minimumSamplingInterval: 100,
      accessLevel: set ? 'CurrentRead | CurrentWrite' : 'CurrentRead', userAccessLevel: set ? 'CurrentRead | CurrentWrite' : 'CurrentRead',
      value: { timestamped_get: () => new DataValue({ value: new Variant({ dataType, value: get() }), statusCode: StatusCodes.Good, sourceTimestamp: new Date(this.rec(def.key)?.activeAt || this.sim.startedAt), serverTimestamp: new Date() }),
        timestamped_set: set ? (dv, cb) => { set(dv.value.value); cb(null, StatusCodes.Good); } : undefined }
    });
    const activeVar = v('Active', DataType.Boolean, () => !!this.rec(def.key)?.active);
    v('Acked', DataType.Boolean, () => { const r = this.rec(def.key); return r ? !!r.acked : true; });
    v('Severity', DataType.UInt16, () => def.severity);
    v('Message', DataType.String, () => def.text);
    v('Code', DataType.String, () => String(def.code));
    v('LastChange', DataType.DateTime, () => { const r = this.rec(def.key); return new Date(r ? Math.max(r.activeAt || 0, r.clearedAt || 0, r.ackedAt || 0) : this.sim.startedAt); });
    v('Acknowledge', DataType.Boolean, () => false, val => { if (val) { this.sim.ackAlarm(def.key); } });

    let cond = null;
    if (this.conditions) {
      const source = def.tag ? this.tn.areaOf(def.tag) : this.tn.folder(this.tn.sitePath());
      const input = def.tag ? this.tn.vars.get(def.tag.id) : undefined;
      cond = this.ns.instantiateAlarmCondition('AlarmConditionType', {
        componentOf: f, browseName: 'Condition', nodeId: `s=${base}/Condition`, conditionSource: source, conditionName: def.name,
        inputNode: input || activeVar, optionals: ['ConfirmedState', 'Confirm']
      });
      cond.sourceName.setValueFromSource({ dataType: DataType.String, value: source.browseName.name });
      cond.setEnabledState(true);
      const ackFromClient = () => { const r = this.rec(def.key); if (r && !r.acked) { this.sim.ackAlarm(def.key); } };
      cond.on('acknowledged', ackFromClient);
    }
    this.byKey.set(def.key, { def, folder: f, cond });
  }

  apply(e) {
    const entry = this.byKey.get(e.alarm.key);
    if (!entry?.cond) { return; }
    const c = entry.cond;
    try {
      if (e.op === 'raised') {
        c.activateAlarm();
        c.raiseNewCondition({ message: e.alarm.text, severity: entry.def.severity, quality: StatusCodes.Good, retain: true });
      } else if (e.op === 'cleared') {
        c.deactivateAlarm(!e.alarm.acked);
      } else if (e.op === 'acked') {
        const branch = c.currentBranch();
        if (!branch.getAckedState()) { c.acknowledgeAndAutoConfirmBranch(branch, 'Acknowledged in the simulator'); }
      }
    } catch (err) {
      this.sim.log.add({ dir: 'error', summary: `A&C ${entry.def.name} ${e.op}: ${err.message}` });
    }
  }

  /* re-create when the set of alarms (catalog or tag limits) changed */
  refreshIfChanged() { if (this.signature() !== this.sig) { this.build(); } }

  clear() {
    /* per-alarm folders are Organized (not components), so deleteNode does not reach them: delete each */
    for (const e of this.byKey.values()) { try { this.ns.deleteNode(e.folder); } catch { /* gone */ } }
    if (this.folder) { try { this.ns.deleteNode(this.folder); } catch { /* gone */ } }
    this.folder = null;
    this.byKey.clear();
  }

  dispose() { this.sim.off('alarm', this.onAlarm); }
}
