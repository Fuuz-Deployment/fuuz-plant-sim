/*
 * nodes.mjs — core tags as OPC UA variables, in the original e-coat module's address space layout:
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
import { BASE } from '../engine/line.mjs';

const { DataType, DataValue, Variant, VariantArrayType, StatusCodes, coerceInt64, coerceUInt64 } = opcua;

export const UA_TYPE = {
  bool: DataType.Boolean, int8: DataType.SByte, int16: DataType.Int16, int32: DataType.Int32, int64: DataType.Int64,
  uint8: DataType.Byte, uint16: DataType.UInt16, uint32: DataType.UInt32, uint64: DataType.UInt64,
  float32: DataType.Float, float64: DataType.Double, string: DataType.String, datetime: DataType.DateTime
};
const QUALITY = { good: StatusCodes.Good, uncertain: StatusCodes.Uncertain, bad: StatusCodes.Bad };

function toUa(dataType, v) {
  const one = x => {
    switch (dataType) {
      case 'datetime': return new Date(x);
      case 'int64': return coerceInt64(x);
      case 'uint64': return coerceUInt64(x);
      case 'int32': return Math.round(x) | 0;
      default: return x;
    }
  };
  return Array.isArray(v) ? v.map(one) : one(v);
}

export function fromUa(dataType, v) {
  const one = x => {
    if ((dataType === 'int64' || dataType === 'uint64') && Array.isArray(x) && x.length === 2) { return x[0] * 4294967296 + x[1]; }
    if (x instanceof Date) { return x.getTime(); }
    return x;
  };
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.length === 'number' && !(v instanceof Date)) { v = Array.from(v); }
  if (Array.isArray(v) && !(dataType === 'int64' || dataType === 'uint64')) { return v.map(one); }
  if (Array.isArray(v) && Array.isArray(v[0])) { return v.map(one); }
  return one(v);
}

export const pathOf = t => (t.address?.path ? String(t.address.path) : `${BASE}/Tags/${t.id}`).split('/').filter(Boolean).join('/');

export class TagNodes {
  constructor(sim, addressSpace, { onWrite } = {}) {
    this.sim = sim;
    this.as = addressSpace;
    this.ns = addressSpace.getOwnNamespace();
    this.objects = new Map();   /* path → object node */
    this.vars = new Map();      /* tag id → variable node */
    this.onWrite = onWrite;
  }

  object(path) {
    if (this.objects.has(path)) { return this.objects.get(path); }
    const i = path.lastIndexOf('/');
    const name = i < 0 ? path : path.slice(i + 1);
    const parent = i < 0 ? this.as.rootFolder.objects : this.object(path.slice(0, i));
    const node = this.ns.addObject({ organizedBy: parent, browseName: name, nodeId: 's=' + path });
    this.objects.set(path, node);
    return node;
  }

  build() { for (const t of this.sim.tags()) { this.add(t); } }

  dataValue(t) {
    const cur = this.sim.get(t.id);
    const now = new Date();
    if (!cur) { return new DataValue({ statusCode: StatusCodes.BadNodeIdUnknown, serverTimestamp: now }); }
    if (this.sim.link().error) { return new DataValue({ statusCode: StatusCodes.BadCommunicationError, serverTimestamp: now, sourceTimestamp: now }); }
    return new DataValue({
      value: new Variant({ dataType: UA_TYPE[t.dataType], arrayType: t.arrayLength ? VariantArrayType.Array : undefined, value: toUa(t.dataType, cur.value) }),
      statusCode: QUALITY[cur.quality] || StatusCodes.Good,
      sourceTimestamp: new Date(cur.ts),
      serverTimestamp: now
    });
  }

  add(t) {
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
    const node = this.ns.addVariable({
      componentOf: parent,
      nodeId,
      browseName: path.slice(i + 1),
      dataType: UA_TYPE[t.dataType],
      valueRank: t.arrayLength ? 1 : -1,
      arrayDimensions: t.arrayLength ? [t.arrayLength] : undefined,
      minimumSamplingInterval: 500,
      accessLevel: access,
      userAccessLevel: access,
      value: {
        timestamped_get: () => this.dataValue(t),
        timestamped_set: t.writable ? (dataValue, callback) => {
          try {
            this.sim.write(t.id, fromUa(t.dataType, dataValue.value.value), 'client');
            this.onWrite?.(t, null);
            callback(null, StatusCodes.Good);
          } catch (e) {
            this.onWrite?.(t, e);
            callback(null, e.status === 403 ? StatusCodes.BadNotWritable : e.status === 404 ? StatusCodes.BadNodeIdUnknown : StatusCodes.BadTypeMismatch);
          }
        } : undefined
      }
    });
    this.vars.set(t.id, node);
    return node;
  }

  remove(id) {
    const node = this.vars.get(id);
    if (!node) { return; }
    this.vars.delete(id);
    try { this.ns.deleteNode(node); } catch { /* already gone */ }
  }
}
