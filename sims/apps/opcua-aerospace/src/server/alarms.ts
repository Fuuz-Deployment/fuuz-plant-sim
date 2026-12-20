/* Copied from apps/opcua-food-plant/src/server (same tag and alarm mapping). Keep in step by hand.
 *
 * alarms.ts — the core's alarms on OPC UA, two ways.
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
import type { AddressSpace, Namespace, UAAlarmConditionEx, UAObject, UAVariable } from 'node-opcua';
import type { Alarm, Simulator, Tag } from '@fuuz-sims/sdk';
import type { TagNodes } from './nodes.ts';

const { DataType, Variant, StatusCodes, DataValue } = opcua;

/* a catalog alarm as the preset defines it, and a tag's limit alarm */
interface CatalogAlarm { id: string; code?: string | number; text?: string; severity?: number | string }
interface LimitAlarm { id?: string; type: string; code?: string | number; text?: string; severity?: number | string }
/* an alarm record in the core (sim.alarms.records) */
export interface AlarmRecord extends Alarm { activeAt?: number | null; clearedAt?: number | null; ackedAt?: number | null; kind?: string; tagId?: string }
/* a core 'alarm' event */
export interface AlarmEvent { op: 'raised' | 'cleared' | 'acked' | string; alarm: AlarmRecord }

export interface AlarmDef { key: string; name: string; code: string | number; text: string; severity: number; tag: Tag | null }

export function alarmDefs(sim: Simulator): AlarmDef[] {
  const out: AlarmDef[] = [];
  for (const a of (sim.cfg.alarms || []) as CatalogAlarm[]) { out.push({ key: 'cat:' + a.id, name: a.id, code: a.code ?? a.id, text: a.text ?? a.id, severity: +(a.severity ?? 0) || 500, tag: null }); }
  for (const t of sim.tags()) {
    ((t['alarms'] || []) as LimitAlarm[]).forEach((a, i) => out.push({
      key: 'lim:' + t.id + ':' + (a.id || a.type + i), name: (t.id + '_' + (a.id || a.type)).replace(/[^A-Za-z0-9_]/g, '_'),
      code: a.code ?? (t.id + '_' + a.type.toUpperCase()), text: a.text ?? `${t.name || t.id} ${a.type.toUpperCase()}`, severity: +(a.severity ?? 0) || 500, tag: t
    }));
  }
  return out;
}

/* the parts of the core's alarm store this file uses */
const records = (sim: Simulator): Map<string, AlarmRecord> => (sim.alarms as unknown as { records: Map<string, AlarmRecord> }).records;

interface Entry { def: AlarmDef; folder: UAObject; cond: UAAlarmConditionEx | null }

export class AlarmNodes {
  sim: Simulator;
  tn: TagNodes;
  ns: Namespace;
  as: AddressSpace;
  conditions: boolean;
  folder: UAObject | null = null;
  byKey = new Map<string, Entry>();
  sig = '';
  onAlarm: (e: AlarmEvent) => void;

  constructor(sim: Simulator, tagNodes: TagNodes, { conditions = true }: { conditions?: boolean } = {}) {
    this.sim = sim;
    this.tn = tagNodes;
    this.ns = tagNodes.ns;
    this.as = tagNodes.as;
    this.conditions = conditions;
    this.onAlarm = e => this.apply(e);
    sim.on('alarm', this.onAlarm);
  }

  signature(): string { return JSON.stringify(alarmDefs(this.sim).map(d => [d.key, d.code, d.text, d.severity])); }

  rec(key: string): AlarmRecord | null { return records(this.sim).get(key) || null; }

  build(): void {
    this.clear();
    this.sig = this.signature();
    const site = this.tn.folder(this.tn.sitePath());
    this.folder = this.ns.addObject({ browseName: 'Alarms', nodeId: 's=' + this.tn.sitePath() + '/Alarms', typeDefinition: 'FolderType', organizedBy: site });
    for (const def of alarmDefs(this.sim)) { this.addOne(this.folder, def); }
    /* catch up with alarms already active in the core */
    for (const r of this.sim.alarms.list() as AlarmRecord[]) { if (r.active) { this.apply({ op: 'raised', alarm: r }); } if (r.acked) { this.apply({ op: 'acked', alarm: r }); } }
  }

  addOne(alarms: UAObject, def: AlarmDef): void {
    const base = this.tn.sitePath() + '/Alarms/' + def.name;
    const f = this.ns.addObject({ browseName: def.name, nodeId: 's=' + base, typeDefinition: 'FolderType', organizedBy: alarms, description: def.text });
    const v = (name: string, dataType: opcua.DataType, get: () => unknown, set?: (value: unknown) => void): UAVariable => this.ns.addVariable({
      componentOf: f, browseName: name, nodeId: `s=${base}/${name}`, dataType, minimumSamplingInterval: 100,
      accessLevel: set ? 'CurrentRead | CurrentWrite' : 'CurrentRead', userAccessLevel: set ? 'CurrentRead | CurrentWrite' : 'CurrentRead',
      value: {
        timestamped_get: () => new DataValue({ value: new Variant({ dataType, value: get() }), statusCode: StatusCodes.Good, sourceTimestamp: new Date(this.rec(def.key)?.activeAt || this.sim.startedAt), serverTimestamp: new Date() }),
        ...(set ? { timestamped_set: (dv: opcua.DataValue, cb: (err: Error | null, statusCode?: opcua.StatusCode) => void) => { set(dv.value.value); cb(null, StatusCodes.Good); } } : {})
      }
    });
    const activeVar = v('Active', DataType.Boolean, () => !!this.rec(def.key)?.active);
    v('Acked', DataType.Boolean, () => { const r = this.rec(def.key); return r ? !!r.acked : true; });
    v('Severity', DataType.UInt16, () => def.severity);
    v('Message', DataType.String, () => def.text);
    v('Code', DataType.String, () => String(def.code));
    v('LastChange', DataType.DateTime, () => { const r = this.rec(def.key); return new Date(r ? Math.max(r.activeAt || 0, r.clearedAt || 0, r.ackedAt || 0) : this.sim.startedAt); });
    v('Acknowledge', DataType.Boolean, () => false, val => { if (val) { this.sim.ackAlarm(def.key); } });

    let cond: UAAlarmConditionEx | null = null;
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

  apply(e: AlarmEvent): void {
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
      this.sim.log.add({ dir: 'error', summary: `A&C ${entry.def.name} ${e.op}: ${(err as Error).message}` });
    }
  }

  /* re-create when the set of alarms (catalog or tag limits) changed */
  refreshIfChanged(): void { if (this.signature() !== this.sig) { this.build(); } }

  clear(): void {
    /* per-alarm folders are Organized (not components), so deleteNode does not reach them: delete each */
    for (const e of this.byKey.values()) { try { this.ns.deleteNode(e.folder); } catch { /* gone */ } }
    if (this.folder) { try { this.ns.deleteNode(this.folder); } catch { /* gone */ } }
    this.folder = null;
    this.byKey.clear();
  }

  dispose(): void { this.sim.off('alarm', this.onAlarm); }
}
