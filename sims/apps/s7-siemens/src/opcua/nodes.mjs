/*
 * nodes.mjs — the CPU's tags as an S7-1500 / S7-1200 OPC UA server shows them (TIA Portal V16+).
 *
 *   ns=3 (http://www.siemens.com/simatic-s7-opcua), string node ids built from the TIA symbol:
 *     "Line".Speed               → ns=3;s="Line"."Speed"
 *     "Line".OEE.OEE             → ns=3;s="Line"."OEE"."OEE"            (struct member)
 *     "Motors".Motor[1].Speed    → ns=3;s="Motors"."Motor"[1]."Speed"   (array of struct element)
 *     "Alarms".Words  (WORD[4])  → ns=3;s="Alarms"."Words"   + elements ns=3;s="Alarms"."Words"[0..3]
 *     Clock_1Hz (M), EStop_OK (I), Beacon_Green (Q) → ns=3;s="Clock_1Hz" …
 *   folders  Objects > <device name> (ns=3;s=PLC) > DataBlocksGlobal (ns=3;s=DataBlocksGlobal) > "Line" …
 *            and Inputs / Outputs / Memory (ns=3;s=Inputs …) for I (and PE) / Q (and PA) / M tags;
 *            on a 300-family persona (OPC UA forced on) also Timers / Counters.
 *   values   read from the S7comm server's memory image (the same bytes a PUT/GET client reads)
 *   writes   writable tags only → sim.write(id, v, 'client') → the memory image (S7comm sees it)
 *
 * Optimized DBs are exposed (a real CPU exposes optimized DBs over OPC UA, unlike S7comm).
 * SIM-area (simulator control) tags are not exposed.
 */
import * as opcua from 'node-opcua';
import { decodeTag } from '../s7/types.mjs';
import { AREA_OF } from '../s7/memory.mjs';

const { DataType, DataValue, Variant, VariantArrayType, StatusCodes, makeEUInformation } = opcua;

/* S7 type → OPC UA built-in type (what a 1500 maps it to, except where noted in PROTOCOL.md §13) */
export const UA_OF_S7 = {
  BOOL: DataType.Boolean, BYTE: DataType.Byte, USINT: DataType.Byte, SINT: DataType.SByte, CHAR: DataType.String,
  WORD: DataType.UInt16, UINT: DataType.UInt16, INT: DataType.Int16,
  DWORD: DataType.UInt32, UDINT: DataType.UInt32, DINT: DataType.Int32,
  REAL: DataType.Float, LREAL: DataType.Double,
  LINT: DataType.Int64, ULINT: DataType.UInt64, LWORD: DataType.UInt64,
  TIME: DataType.Int32, LTIME: DataType.Int64, TOD: DataType.UInt32, TIME_OF_DAY: DataType.UInt32, LTOD: DataType.UInt64,
  S5TIME: DataType.Int32, TIMER: DataType.Int32, COUNTER: DataType.Int16,
  DATE: DataType.DateTime, DT: DataType.DateTime, DATE_AND_TIME: DataType.DateTime, DTL: DataType.DateTime,
  STRING: DataType.String, WSTRING: DataType.String
};
const INT64 = new Set(['LINT', 'ULINT', 'LWORD', 'LTIME', 'LTOD']);
const NS_PER_MS = { LTIME: 1000000n, LTOD: 1000000n };
const DATES = new Set(['DATE', 'DT', 'DATE_AND_TIME', 'DTL']);
const QUALITY = { good: StatusCodes.Good, uncertain: StatusCodes.Uncertain, bad: StatusCodes.Bad };
const FOLDER_OF = { I: 'Inputs', Q: 'Outputs', M: 'Memory', T: 'Timers', C: 'Counters' };

const q = s => `"${String(s).replace(/"/g, '')}"`;

/*
 * Parse a TIA symbol into its DB name and member path.
 *   '"Motors".Motor[1].Speed' → { block: 'Motors', members: [{ name: 'Motor', index: [1] }, { name: 'Speed' }] }
 *   'Clock_1Hz'               → { block: null, members: [{ name: 'Clock_1Hz' }] }
 */
export function parseSymbol(sym) {
  let s = String(sym || '').trim();
  let block = null;
  const m = /^"([^"]+)"\.?(.*)$/.exec(s);
  if (m) { block = m[1]; s = m[2]; }
  const members = [];
  for (const part of s.split('.').filter(Boolean)) {
    const pm = /^"?([^"[\]]+)"?((?:\[[^\]]*\])*)$/.exec(part);
    if (!pm) { members.push({ name: part }); continue; }
    const index = [...pm[2].matchAll(/\[([^\]]*)\]/g)].map(x => x[1].split(',').map(n => +n.trim())).flat();
    members.push(index.length ? { name: pm[1], index } : { name: pm[1] });
  }
  return { block, members };
}

const memberId = mm => q(mm.name) + (mm.index ? `[${mm.index.join(',')}]` : '');

/* The TIA-style node id string (without ns=3;s=) for a tag; null for tags not on the wire. */
export function nodeIdString(tag, dbName) {
  const a = tag.address || {};
  if (!AREA_OF[a.area]) { return null; }
  const p = parseSymbol(tag.name || tag.id);
  if (a.area === 'DB') {
    const block = p.block || dbName || 'DB' + a.db;
    const members = p.block ? p.members : [{ name: tag.id }];
    return [q(block), ...members.map(memberId)].join('.');
  }
  return q(p.block || (p.members.length === 1 ? p.members[0].name : tag.name || tag.id));
}

/* BigInt → node-opcua [high, low] (two's complement for negatives) */
const hiLo = v => [Number((v >> 32n) & 0xFFFFFFFFn), Number(v & 0xFFFFFFFFn)];
const fromHiLo = (x, signed) => {
  if (!Array.isArray(x)) { return BigInt(Math.round(Number(x) || 0)); }
  let v = (BigInt(x[0] >>> 0) << 32n) | BigInt(x[1] >>> 0);
  if (signed && v >= 1n << 63n) { v -= 1n << 64n; }
  return v;
};

export class S7Nodes {
  constructor(sim, mem, addressSpace, { ns, onWrite } = {}) {
    this.sim = sim;
    this.mem = mem;
    this.as = addressSpace;
    this.ns = ns;
    this.onWrite = onWrite;
    this.objects = new Map();   /* node id string → object node */
    this.vars = new Map();      /* tag id → variable node */
    this.ids = new Map();       /* tag id → node id string */
  }

  folder(id, name, parent) {
    if (this.objects.has(id)) { return this.objects.get(id); }
    const node = this.ns.addFolder(parent, { nodeId: 's=' + id, browseName: name, displayName: name });
    this.objects.set(id, node);
    return node;
  }

  child(id, name, parent, description) {
    if (this.objects.has(id)) { return this.objects.get(id); }
    const node = this.ns.addObject({ nodeId: 's=' + id, browseName: name, displayName: name, componentOf: parent, description });
    this.objects.set(id, node);
    return node;
  }

  build(deviceName) {
    const objects = this.as.rootFolder.objects;
    this.plc = this.folder('PLC', deviceName, objects);
    this.dbFolder = this.folder('DataBlocksGlobal', 'DataBlocksGlobal', this.plc);
    const dbNames = new Map((this.sim.cfg.settings?.dbs || []).map(d => [+d.number, d.name]));
    for (const t of this.sim.tags()) {
      const a = t.address || {};
      if (!AREA_OF[a.area]) { continue; }
      const sid = nodeIdString(t, dbNames.get(+a.db));
      if (!sid) { continue; }
      let parent;
      let leaf;
      if (a.area === 'DB') {
        const p = parseSymbol(t.name);
        const block = p.block || dbNames.get(+a.db) || 'DB' + a.db;
        const members = p.block ? p.members : [{ name: t.id }];
        parent = this.child(q(block), block, this.dbFolder, `DB${a.db}`);
        let path = q(block);
        for (const mm of members.slice(0, -1)) {
          path += '.' + q(mm.name);
          parent = this.child(path, mm.name, parent);
          if (mm.index) { path += `[${mm.index.join(',')}]`; parent = this.child(path, `${mm.name}[${mm.index.join(',')}]`, parent); }
        }
        leaf = members[members.length - 1];
        leaf = leaf.index ? `${leaf.name}[${leaf.index.join(',')}]` : leaf.name;
      } else {
        const f = FOLDER_OF[AREA_OF[a.area]];
        parent = this.folder(f, f, this.plc);
        leaf = sid.replace(/^"|"$/g, '');
      }
      this.addVar(t, sid, leaf, parent);
    }
  }

  wireOf(id) {
    const w = this.mem.wire.find(x => x.tag.id === id);
    return w ? this.mem._bufFor(w) : null;
  }

  /* the tag's value from the memory image, as the UA type wants it */
  uaValue(t) {
    const b = this.wireOf(t.id);
    if (!b) { return undefined; }
    const type = t.address.type;
    if (INT64.has(type)) {
      const sz = 8, n = t.arrayLength || 0, o = +b.tag.address.offset;
      const one = i => {
        const off = o + i * sz;
        const raw = type === 'LINT' || type === 'LTIME' ? b.buf.readBigInt64BE(off) : b.buf.readBigUInt64BE(off);
        return hiLo(raw);
      };
      return n ? Array.from({ length: n }, (_, i) => one(i)) : one(0);
    }
    const v = decodeTag(b.buf, b.tag);
    if (DATES.has(type)) { return Array.isArray(v) ? v.map(x => new Date(x)) : new Date(v); }
    return v;
  }

  /* a UA write → core value (ms for durations, epoch ms for dates) */
  coreValue(t, v) {
    const type = t.address.type;
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.length === 'number' && !(v instanceof Date)) { v = Array.from(v); }
    const one = x => {
      if (INT64.has(type)) {
        const big = fromHiLo(x, type === 'LINT' || type === 'LTIME');
        return Number(NS_PER_MS[type] ? big / NS_PER_MS[type] : big);
      }
      if (x instanceof Date) { return x.getTime(); }
      return x;
    };
    if (t.arrayLength) { return (Array.isArray(v) && !(INT64.has(type) && typeof v[0] === 'number')) ? v.map(one) : [one(v)]; }
    return one(v);
  }

  status(t) {
    const l = this.sim.link();
    if (!l.up || l.error) { return StatusCodes.BadCommunicationError; }
    return QUALITY[this.sim.get(t.id)?.quality] || StatusCodes.Good;
  }

  dataValue(t, element) {
    const now = new Date();
    const cur = this.sim.get(t.id);
    if (!cur) { return new DataValue({ statusCode: StatusCodes.BadNodeIdUnknown }); }
    const st = this.status(t);
    if (st !== StatusCodes.Good && st !== StatusCodes.Uncertain) { return new DataValue({ statusCode: st, serverTimestamp: now, sourceTimestamp: now }); }
    let value = this.uaValue(t);
    const arr = t.arrayLength && element === undefined;
    if (element !== undefined) { value = value[element]; }
    const dataType = UA_OF_S7[t.address.type];
    if (arr && dataType === DataType.Boolean) { value = value.map(Boolean); }
    return new DataValue({
      value: new Variant({ dataType, arrayType: arr ? VariantArrayType.Array : VariantArrayType.Scalar, value }),
      statusCode: st, sourceTimestamp: new Date(cur.ts), serverTimestamp: now
    });
  }

  write(t, uaValue, element) {
    let v = this.coreValue({ ...t, arrayLength: element === undefined ? t.arrayLength : 0 }, uaValue);
    if (element !== undefined) {
      const all = this.sim.get(t.id).value.slice();
      all[element] = v;
      v = all;
    }
    this.sim.write(t.id, v, 'client');
  }

  addVar(t, sid, browseName, parent) {
    const dataType = UA_OF_S7[t.address.type];
    const access = t.writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead';
    const setter = element => (t.writable ? (dataValue, callback) => {
      try {
        if (!this.sim.link().up) { callback(null, StatusCodes.BadCommunicationError); return; }
        this.write(t, dataValue.value.value, element);
        this.onWrite?.(t, null);
        callback(null, StatusCodes.Good);
      } catch (e) {
        this.onWrite?.(t, e);
        callback(null, e.status === 403 ? StatusCodes.BadNotWritable : StatusCodes.BadTypeMismatch);
      }
    } : undefined);
    const base = {
      componentOf: parent,
      nodeId: 's=' + sid,
      browseName,
      displayName: browseName,
      description: [t.description, t.unit ? `[${t.unit}]` : ''].filter(Boolean).join(' ') || t.name,
      dataType,
      valueRank: t.arrayLength ? 1 : -1,
      arrayDimensions: t.arrayLength ? [t.arrayLength] : undefined,
      accessLevel: access,
      userAccessLevel: access,
      minimumSamplingInterval: 100,
      value: { timestamped_get: () => this.dataValue(t), timestamped_set: setter(undefined) }
    };
    const numeric = ![DataType.Boolean, DataType.String, DataType.DateTime].includes(dataType);
    const node = numeric && !t.arrayLength && t.unit
      ? this.ns.addAnalogDataItem({ ...base, engineeringUnitsRange: { low: t.range?.min ?? 0, high: t.range?.max ?? 100 }, engineeringUnits: makeEUInformation(t.unit, t.unit, t.unit) })
      : this.ns.addVariable({ ...base, typeDefinition: 'BaseDataVariableType' });
    this.vars.set(t.id, node);
    this.ids.set(t.id, sid);
    /* array elements as their own variables: "Alarms"."Words"[0] … (0-based, Array[0..n-1]) */
    for (let i = 0; i < (t.arrayLength || 0); i++) {
      this.ns.addVariable({
        componentOf: node, nodeId: `s=${sid}[${i}]`, browseName: `${browseName}[${i}]`, displayName: `${browseName}[${i}]`,
        dataType, valueRank: -1, accessLevel: access, userAccessLevel: access, minimumSamplingInterval: 100, typeDefinition: 'BaseDataVariableType',
        value: { timestamped_get: () => this.dataValue(t, i), timestamped_set: setter(i) }
      });
    }
    return node;
  }
}
