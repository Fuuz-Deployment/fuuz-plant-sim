/*
 * nodes.ts — core tags as OPC UA variables, in the original e-coat module's address space layout:
 *
 *   objects    one Object per path segment (BaseObjectType), the first organized by Objects, each next one
 *              organized by its parent; node id ns=1;s=<path so far>, browse name = the segment
 *   variables  ns=1;s=<tag.address.path>, browse name = the last segment, component of its parent object,
 *              BaseDataVariableType, the tag's data type (Double, Int32, Boolean, String for the line's tags),
 *              MinimumSamplingInterval 500 ms, CurrentRead (| CurrentWrite when the tag is writable)
 *   default    a tag without address.path sits at <BASE>/Tags/<id>
 *   values     read on demand from the core (timestamped_get): StatusCode from the tag quality,
 *              SourceTimestamp = when the value changed, ServerTimestamp = now
 *   writes     writable tags → sim.write(id, v, 'client'); read-only tags are CurrentRead only, so the stack
 *              answers BadNotWritable
 *   faults     a protocolError fault answers reads with BadCommunicationError (sampled per read)
 */
import * as opcua from 'node-opcua';
import type { AddressSpace, BaseNode, Namespace, UAObject, UAVariable } from 'node-opcua';
import type { Quality, Simulator, Tag } from '@fuuz-sims/sdk';
import { BASE } from '../engine/line.ts';

const { DataType, DataValue, Variant, VariantArrayType, StatusCodes, coerceInt64, coerceUInt64 } = opcua;
type StatusCode = opcua.StatusCode;
type WriteCallback = (err: Error | null, statusCode?: StatusCode) => void;

export const UA_TYPE: Record<string, opcua.DataType> = {
  bool: DataType.Boolean, int8: DataType.SByte, int16: DataType.Int16, int32: DataType.Int32, int64: DataType.Int64,
  uint8: DataType.Byte, uint16: DataType.UInt16, uint32: DataType.UInt32, uint64: DataType.UInt64,
  float32: DataType.Float, float64: DataType.Double, string: DataType.String, datetime: DataType.DateTime
};
const QUALITY: Record<Quality, StatusCode> = { good: StatusCodes.Good, uncertain: StatusCodes.Uncertain, bad: StatusCodes.Bad };

/* core value → UA variant value */
function toUa(dataType: string, v: unknown): unknown {
  const one = (x: unknown): unknown => {
    switch (dataType) {
      case 'datetime': return new Date(x as number | string | Date);
      case 'int64': return coerceInt64(x as number);
      case 'uint64': return coerceUInt64(x as number);
      case 'int32': return Math.round(x as number) | 0;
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

/* a tag's browse path: address.path (validated by validateAddress), else <BASE>/Tags/<id>; empty segments dropped */
export const pathOf = (t: Tag): string => (t.address?.['path'] ? String(t.address['path']) : `${BASE}/Tags/${t.id}`).split('/').filter(Boolean).join('/');

export interface TagNodesOptions { onWrite?: ((t: Tag, err: (Error & { status?: number }) | null) => void) | undefined }

export class TagNodes {
  sim: Simulator;
  as: AddressSpace;
  ns: Namespace;
  objects = new Map<string, UAObject>();   /* path → object node */
  vars = new Map<string, UAVariable>();    /* tag id → variable node */
  onWrite: TagNodesOptions['onWrite'];

  constructor(sim: Simulator, addressSpace: AddressSpace, { onWrite }: TagNodesOptions = {}) {
    this.sim = sim;
    this.as = addressSpace;
    this.ns = addressSpace.getOwnNamespace();
    this.onWrite = onWrite;
  }

  object(path: string): UAObject {
    const known = this.objects.get(path);
    if (known) { return known; }
    const i = path.lastIndexOf('/');
    const name = i < 0 ? path : path.slice(i + 1);
    const parent: BaseNode = i < 0 ? this.as.rootFolder.objects : this.object(path.slice(0, i));
    const node = this.ns.addObject({ organizedBy: parent, browseName: name, nodeId: 's=' + path });
    this.objects.set(path, node);
    return node;
  }

  build(): void { for (const t of this.sim.tags()) { this.add(t); } }

  dataValue(t: Tag): opcua.DataValue {
    const cur = this.sim.get(t.id);
    const now = new Date();
    if (!cur) { return new DataValue({ statusCode: StatusCodes.BadNodeIdUnknown, serverTimestamp: now }); }
    if (this.sim.link().error) { return new DataValue({ statusCode: StatusCodes.BadCommunicationError, serverTimestamp: now, sourceTimestamp: now }); }
    const dataType = UA_TYPE[t.dataType];
    return new DataValue({
      value: new Variant({ ...(dataType !== undefined ? { dataType } : {}), ...(t.arrayLength ? { arrayType: VariantArrayType.Array } : {}), value: toUa(t.dataType, cur.value) }),
      statusCode: QUALITY[cur.quality] || StatusCodes.Good,
      sourceTimestamp: new Date(cur.ts),
      serverTimestamp: now
    });
  }

  /* a client write: into the core, then the status the stack answers (two parameters: node-opcua's callback style) */
  write(t: Tag, dataValue: opcua.DataValue, callback: WriteCallback): void {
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

  add(t: Tag): UAVariable | null {
    if (this.vars.has(t.id)) { this.remove(t.id); }
    const path = pathOf(t);
    const i = path.lastIndexOf('/');
    if (i < 0) { return null; }
    const nodeId = 's=' + path;
    if (this.as.findNode(`ns=${this.ns.index};${nodeId}`)) {
      this.sim.log.add({ dir: 'error', summary: `tag ${t.id}: node ${nodeId} already exists, not published` });
      return null;
    }
    const parent = this.object(path.slice(0, i));
    const access = t.writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead';
    const dataType = UA_TYPE[t.dataType];
    const node = this.ns.addVariable({
      componentOf: parent,
      nodeId,
      browseName: path.slice(i + 1),
      ...(dataType !== undefined ? { dataType } : {}),
      valueRank: t.arrayLength ? 1 : -1,
      ...(t.arrayLength ? { arrayDimensions: [t.arrayLength] } : {}),
      minimumSamplingInterval: 500,
      accessLevel: access,
      userAccessLevel: access,
      value: {
        timestamped_get: () => this.dataValue(t),
        ...(t.writable ? { timestamped_set: (dataValue: opcua.DataValue, callback: WriteCallback) => this.write(t, dataValue, callback) } : {})
      }
    });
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
