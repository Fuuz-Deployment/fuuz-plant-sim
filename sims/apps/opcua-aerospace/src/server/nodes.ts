/* Copied from apps/opcua-food-plant/src/server (same tag and alarm mapping). Keep in step by hand.
 *
 * nodes.ts — core tags as OPC UA variables.
 *
 *   browse path  Objects/<enterprise>/<site>/<tag.address.path>   (FolderType per segment)
 *   node id      ns=1;s=<enterprise>/<site>/<path>, or tag.address.nodeId when set
 *   data type    core dataType → UA built-in type; arrays are ValueRank 1
 *   analog       numeric tags with a unit or a range are AnalogItemType (EURange, EngineeringUnits)
 *   values       read on demand from the core (timestamped_get): StatusCode from the tag quality,
 *                SourceTimestamp = when the value changed, ServerTimestamp = now
 *   writes       writable tags → sim.write(id, v, 'client'); read-only tags are CurrentRead only, so
 *                the stack answers BadNotWritable
 *   faults       a protocolError fault answers reads with BadCommunicationError (sampled per read)
 */
import * as opcua from 'node-opcua';
import type { AddVariableOptions, AddressSpace, BaseNode, Namespace, UAObject, UAVariable } from 'node-opcua';
import type { Quality, Simulator, Tag } from '@fuuz-sims/sdk';

const { DataType, DataValue, Variant, VariantArrayType, StatusCodes, makeEUInformation, coerceInt64, coerceUInt64 } = opcua;
type StatusCode = opcua.StatusCode;

export const UA_TYPE: Record<string, opcua.DataType> = {
  bool: DataType.Boolean, int8: DataType.SByte, int16: DataType.Int16, int32: DataType.Int32, int64: DataType.Int64,
  uint8: DataType.Byte, uint16: DataType.UInt16, uint32: DataType.UInt32, uint64: DataType.UInt64,
  float32: DataType.Float, float64: DataType.Double, string: DataType.String, datetime: DataType.DateTime
};
const NUMERIC = new Set(['int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64', 'float32', 'float64']);
const QUALITY: Record<Quality, StatusCode> = { good: StatusCodes.Good, uncertain: StatusCodes.Uncertain, bad: StatusCodes.Bad };

/* core value → UA variant value */
function toUa(dataType: string, v: unknown): unknown {
  const one = (x: unknown): unknown => {
    switch (dataType) {
      case 'datetime': return new Date(x as number | string | Date);
      case 'int64': return coerceInt64(x as number);
      case 'uint64': return coerceUInt64(x as number);
      default: return x;
    }
  };
  return Array.isArray(v) ? v.map(one) : one(v);
}

/* UA written value → core value */
export function fromUa(dataType: string, v: unknown): unknown {
  const wide = dataType === 'int64' || dataType === 'uint64';
  const one = (x: unknown): unknown => {
    if (wide && Array.isArray(x) && x.length === 2) { return (x[0] as number) * 4294967296 + (x[1] as number); }
    if (x instanceof Date) { return x.getTime(); }
    return x;
  };
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { length?: unknown }).length === 'number' && !(v instanceof Date)) { v = Array.from(v as ArrayLike<unknown>); }   /* typed arrays */
  if (Array.isArray(v) && !wide) { return v.map(one); }
  if (Array.isArray(v) && Array.isArray(v[0])) { return v.map(one); }
  return one(v);
}

export function fullPath(settings: Record<string, unknown>, rel: string): string {
  return [settings['enterprise'], settings['site'], rel].filter(Boolean).join('/');
}

/* the address fields this file reads (validated by validateAddress) */
const addr = (t: Tag): { path?: unknown; nodeId?: unknown } => (t.address || {}) as { path?: unknown; nodeId?: unknown };

export interface TagNodesOptions { onWrite?: (t: Tag, err: (Error & { status?: number }) | null) => void }

/*
 * The tag tree. One instance per OPC UA server run; rebuilt when the server restarts.
 */
export class TagNodes {
  sim: Simulator;
  as: AddressSpace;
  ns: Namespace;
  folders = new Map<string, UAObject>();   /* full path → folder node */
  vars = new Map<string, UAVariable>();    /* tag id → variable node */
  onWrite: TagNodesOptions['onWrite'];
  root: UAObject | null = null;

  constructor(sim: Simulator, addressSpace: AddressSpace, { onWrite }: TagNodesOptions = {}) {
    this.sim = sim;
    this.as = addressSpace;
    this.ns = addressSpace.getOwnNamespace();
    this.onWrite = onWrite;
  }

  get settings(): Record<string, unknown> { return this.sim.cfg.settings || {}; }

  /* Objects/<enterprise>/<site> plus area folders, each an event source of its parent (for A&C) */
  folder(path: string): UAObject {
    const known = this.folders.get(path);
    if (known) { return known; }
    const parts = path.split('/');
    const parentPath = parts.slice(0, -1).join('/');
    const objects = this.as.rootFolder.objects;
    const parent: BaseNode = parentPath ? this.folder(parentPath) : objects;
    const depth = parts.length;
    /* enterprise, site and area folders notify events up to the Server object */
    const eventSourceOf: BaseNode | undefined = depth <= 3 ? (depth === 1 ? objects.server : parent) : undefined;
    const node = this.ns.addObject({
      browseName: parts[parts.length - 1] ?? '',
      nodeId: 's=' + path,
      typeDefinition: 'FolderType',
      organizedBy: parent,
      ...(eventSourceOf ? { eventSourceOf } : {})
    });
    if (depth === 1) { this.root = node; }
    this.folders.set(path, node);
    return node;
  }

  sitePath(): string { return fullPath(this.settings, ''); }

  /* the area folder a tag belongs to (alarm condition source) */
  areaOf(tag: Tag): UAObject {
    const rel = String(addr(tag).path || '').split('/').filter(Boolean);
    return this.folder(fullPath(this.settings, rel[0] || 'Tags'));
  }

  build(): void {
    this.folder(this.sitePath());
    for (const t of this.sim.tags()) { this.add(t); }
  }

  dataValue(t: Tag): opcua.DataValue {
    const cur = this.sim.get(t.id);
    if (!cur) { return new DataValue({ statusCode: StatusCodes.BadNodeIdUnknown }); }
    const now = new Date();
    if (this.sim.link().error) { return new DataValue({ statusCode: StatusCodes.BadCommunicationError, serverTimestamp: now, sourceTimestamp: now }); }
    const dataType = UA_TYPE[t.dataType];
    return new DataValue({
      value: new Variant({ ...(dataType !== undefined ? { dataType } : {}), ...(t.arrayLength ? { arrayType: VariantArrayType.Array } : {}), value: toUa(t.dataType, cur.value) }),
      statusCode: QUALITY[cur.quality] || StatusCodes.Good,
      sourceTimestamp: new Date(cur.ts),
      serverTimestamp: now
    });
  }

  /* a client write: into the core, then the status the stack answers */
  private write(t: Tag, dataValue: opcua.DataValue, callback: (err: Error | null, statusCode?: StatusCode) => void): void {
    try {
      this.sim.write(t.id, fromUa(t.dataType, dataValue.value.value), 'client');
      this.onWrite?.(t, null);
      callback(null, StatusCodes.Good);
    } catch (err) {
      const e = err as Error & { status?: number };
      this.onWrite?.(t, e);
      callback(null, e.status === 403 ? StatusCodes.BadNotWritable : e.status === 404 ? StatusCodes.BadNodeIdUnknown : StatusCodes.BadTypeMismatch);
    }
  }

  add(t: Tag): UAVariable {
    if (this.vars.has(t.id)) { this.remove(t.id); }
    const a = addr(t);
    const rel = String(a.path || ('Tags/' + t.id)).split('/').filter(Boolean);
    const path = fullPath(this.settings, rel.join('/'));
    const parent = this.folder(path.split('/').slice(0, -1).join('/'));
    const nodeId = a.nodeId ? String(a.nodeId) : 's=' + path;
    const access = t.writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead';
    const leaf = rel[rel.length - 1] ?? '';
    const dataType = UA_TYPE[t.dataType];
    const desc = t.description || t.name;
    const base: AddVariableOptions = {
      componentOf: parent,
      browseName: leaf,
      displayName: leaf,
      nodeId,
      ...(desc !== undefined ? { description: desc } : {}),
      ...(dataType !== undefined ? { dataType } : {}),
      valueRank: t.arrayLength ? 1 : -1,
      ...(t.arrayLength ? { arrayDimensions: [t.arrayLength] } : {}),
      accessLevel: access,
      userAccessLevel: access,
      minimumSamplingInterval: 100,
      value: {
        timestamped_get: () => this.dataValue(t),
        ...(t.writable ? { timestamped_set: (dataValue: opcua.DataValue, callback: (err: Error | null, statusCode?: StatusCode) => void) => this.write(t, dataValue, callback) } : {})
      }
    };
    let node: UAVariable;
    const analog = NUMERIC.has(t.dataType) && !t.arrayLength && (t.unit || t.range);
    if (analog) {
      const lo = Number(t.range?.min ?? 0), hi = Number(t.range?.max ?? 0);
      const unit = t.unit || '';
      node = this.ns.addAnalogDataItem({ ...base, engineeringUnitsRange: { low: lo, high: hi || lo + 100 }, engineeringUnits: makeEUInformation(unit, unit, unit) });
    } else {
      node = this.ns.addVariable({ ...base, typeDefinition: 'BaseDataVariableType' });
    }
    this.vars.set(t.id, node);
    return node;
  }

  remove(id: string): void {
    const node = this.vars.get(id);
    if (!node) { return; }
    this.vars.delete(id);
    try { this.ns.deleteNode(node); } catch { /* already gone */ }
  }
}
