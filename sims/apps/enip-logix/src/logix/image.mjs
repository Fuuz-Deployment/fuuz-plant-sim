/*
 * image.mjs — the controller's tag database: UDT templates, base tags with their memory, and the
 * mapping between core tags and Logix tags.
 *
 * How core tags map onto Logix tags (tag.address):
 *   { tagPath: 'Line.Speed' | 'Motor[3].Amps' | 'AI_Eng[2]' | 'HMI_Cmd.3' | 'Program:MainProgram.Count',
 *     type?: 'REAL' | 'DINT' | … (the Logix type of a base tag the core tag creates),
 *     access?: 'ReadWrite' | 'ReadOnly' | 'None' (external access of a base tag it creates) }
 *   or { internal: true } for simulator-control tags that are not in the controller.
 *
 * Base tags come from settings.tags (declared: needed for UDTs, arrays of UDTs, explicit dims or
 * access) or are inferred from core tags with a plain path: `Name` makes a base tag of the core
 * tag's type (an array if the core tag is one), `Name[i]` makes an atomic array sized by the
 * largest index, `Name.3` makes a DINT whose bit 3 is the core bool. Several core tags therefore
 * share one base tag (UDT members, array elements, bits of a word); unmapped members and elements
 * are ordinary controller memory that clients can read and write.
 *
 * settings.udts = { NAME: { description?, members: [ { name, type: atomic | 'STRING' | other UDT, dims? } ] } }
 * settings.tags = { 'Line': { type: 'LINE_STATUS' }, 'Motor': { type: 'MOTOR', dims: 8 }, 'Alarm': { type: 'BOOL', dims: 64 } }
 * settings.programs = [ 'MainProgram', … ]
 *
 * UDT layout [PROTOCOL.md §3.7]: consecutive BOOL members share hidden host SINTs named
 * ZZZZZZZZZZ<udt><n>; members align to their size (8 for LINT/LREAL, 4 for DINT/REAL and
 * structures); the structure size rounds up to 4, or 8 when it has 64-bit members.
 */
import { ATOMIC, STRING_HANDLE, DEFAULT_TYPE, writeAtomic, readAtomic, writeString, readString, crc16 } from './types.mjs';

const ID = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const ACCESS = { ReadWrite: 0, ReadOnly: 2, None: 3 };
export const ACCESS_NAMES = Object.keys(ACCESS);

/* ── tag path parsing ───────────────────────────────────────────────────────────────────── */

export function parseTagPath(s) {
  if (typeof s !== 'string' || !s.trim()) { throw new Error('tagPath is required'); }
  let rest = s.trim();
  let program = null;
  const pm = /^Program:([A-Za-z_][A-Za-z0-9_]*)\.(.+)$/.exec(rest);
  if (pm) { program = pm[1]; rest = pm[2]; } else if (/^Program:/i.test(rest)) { throw new Error('program-scoped paths look like Program:<name>.<tag>'); }
  const raw = rest.split('.');
  let bit = null;
  if (raw.length > 1 && /^\d+$/.test(raw[raw.length - 1])) { bit = +raw.pop(); }
  const parts = raw.map(p => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[(\d+)\])?$/.exec(p);
    if (!m) { throw new Error(`bad path segment "${p}" (expected Name or Name[index])`); }
    if (!ID.test(m[1])) { throw new Error(`"${m[1]}" is not a valid Logix name (max 40 chars)`); }
    return { name: m[1], index: m[2] === undefined ? null : +m[2] };
  });
  if (bit !== null && (bit < 0 || bit > 63)) { throw new Error('bit must be 0..63'); }
  return { program, parts, bit };
}

export const fullName = (program, name) => (program ? `Program:${program}.${name}` : name);
const keyOf = (program, name) => (program ? 'program:' + program.toLowerCase() + '.' : '') + name.toLowerCase();

/* ── UDTs ───────────────────────────────────────────────────────────────────────────────── */

function stringTemplate() {
  const t = {
    name: 'STRING', predefined: true, instance: STRING_HANDLE, handle: STRING_HANDLE, size: 88, align: 4,
    members: [
      { name: 'LEN', type: { kind: 'atomic', t: ATOMIC.DINT }, dims: 0, offset: 0, info: 0, typeWord: ATOMIC.DINT.code },
      { name: 'DATA', type: { kind: 'atomic', t: ATOMIC.SINT }, dims: 82, offset: 4, info: 82, typeWord: 0x2000 | ATOMIC.SINT.code }
    ]
  };
  t.payload = templatePayload(t, 'ASCIISTRING82');
  t.attr4 = Math.ceil((t.payload.length + 23) / 4);
  return t;
}

function templatePayload(udt, nameText) {
  const parts = [];
  const defs = Buffer.alloc(udt.members.length * 8);
  udt.members.forEach((m, i) => { defs.writeUInt16LE(m.info & 0xFFFF, i * 8); defs.writeUInt16LE(m.typeWord & 0xFFFF, i * 8 + 2); defs.writeUInt32LE(m.offset, i * 8 + 4); });
  parts.push(defs, Buffer.from(nameText + '\0', 'latin1'));
  for (const m of udt.members) { parts.push(Buffer.from(m.name + '\0', 'latin1')); }
  return Buffer.concat(parts);
}

/* Lay out every UDT in settings.udts (in dependency order). Returns { byName: Map, errors }. */
export function buildUdts(defs = {}, memory = new Map()) {
  const byName = new Map();
  const errors = [];
  byName.set('STRING', stringTemplate());
  const visiting = new Set();
  let nextInst = 0x100;
  for (const v of memory.values()) { if (v >= nextInst) { nextInst = v + 1; } }
  const build = name => {
    const up = name.toUpperCase();
    for (const [k, v] of byName) { if (k.toUpperCase() === up) { return v; } }
    const key = Object.keys(defs).find(k => k.toUpperCase() === up);
    if (!key) { return null; }
    if (visiting.has(up)) { errors.push(`udt ${name}: recursive definition`); return null; }
    visiting.add(up);
    const def = defs[key] || {};
    const members = [];
    let off = 0, align = 4, host = null, hostBit = 0, hostN = 0;
    const seen = new Set();
    for (const [i, m] of (def.members || []).entries()) {
      if (!m || !ID.test(m.name || '')) { errors.push(`udt ${key}.members[${i}]: bad name`); continue; }
      if (seen.has(m.name.toLowerCase())) { errors.push(`udt ${key}: duplicate member ${m.name}`); continue; }
      seen.add(m.name.toLowerCase());
      const dims = m.dims ? +m.dims : 0;
      if (dims && !(Number.isInteger(dims) && dims > 0 && dims <= 4096)) { errors.push(`udt ${key}.${m.name}: dims must be 1..4096`); continue; }
      const tn = String(m.type || '').toUpperCase();
      if (tn === 'BOOL' && !dims) {
        if (!host || hostBit === 8) {
          host = { name: `ZZZZZZZZZZ${key}${hostN++}`, type: { kind: 'atomic', t: ATOMIC.SINT }, dims: 0, offset: off, info: 0, typeWord: ATOMIC.SINT.code, hidden: true };
          members.push(host); off += 1; hostBit = 0;
        }
        members.push({ name: m.name, type: { kind: 'atomic', t: ATOMIC.BOOL }, dims: 0, offset: host.offset, info: hostBit, bit: hostBit, typeWord: ATOMIC.BOOL.code });
        hostBit++;
        continue;
      }
      host = null;
      if (tn === 'BOOL') { errors.push(`udt ${key}.${m.name}: BOOL arrays inside a UDT are not supported (use a DINT and its bits)`); continue; }
      let type;
      if (ATOMIC[tn] && tn !== 'DWORD') { type = { kind: 'atomic', t: ATOMIC[tn] }; }
      else {
        const sub = build(m.type || '');
        if (!sub) { errors.push(`udt ${key}.${m.name}: unknown type ${m.type}`); continue; }
        type = { kind: 'struct', udt: sub };
      }
      const a = type.kind === 'atomic' ? type.t.align : sub_align(type.udt);
      const size = (type.kind === 'atomic' ? type.t.size : type.udt.size) * (dims || 1);
      off = Math.ceil(off / a) * a;
      const code = type.kind === 'atomic' ? type.t.code : 0x8000 | type.udt.instance;
      members.push({ name: m.name, type, dims, offset: off, info: dims, typeWord: code | (dims ? 0x2000 : 0) });
      off += size;
      align = Math.max(align, a);
    }
    visiting.delete(up);
    const inst = memory.get(up) ?? nextInst++;
    memory.set(up, inst);
    const udt = { name: key, description: def.description || '', predefined: false, instance: inst, members, align, size: Math.max(align, Math.ceil(off / align) * align) };
    const chars = members.map(m => (m.type.kind === 'atomic' ? m.type.t.ch : 'J') + 'A').join('');
    udt.handle = crc16(key + ':' + members.map(m => m.name + '/' + m.typeWord + '/' + m.offset).join(','));
    udt.payload = templatePayload(udt, `${key};n${chars}`);
    udt.attr4 = Math.ceil((udt.payload.length + 23) / 4);
    byName.set(key, udt);
    return udt;
  };
  const sub_align = u => u.align || 4;
  for (const name of Object.keys(defs)) {
    if (!ID.test(name)) { errors.push(`udt "${name}": bad name`); continue; }
    if (name.toUpperCase() === 'STRING') { errors.push('udt STRING is predefined'); continue; }
    build(name);
  }
  return { byName, errors };
}

/* ── the image ──────────────────────────────────────────────────────────────────────────── */

const typeFromName = (name, udts) => {
  const tn = String(name || '').toUpperCase();
  if (ATOMIC[tn] && tn !== 'DWORD') { return { kind: 'atomic', t: ATOMIC[tn] }; }
  for (const [k, u] of udts) { if (k.toUpperCase() === tn) { return { kind: 'struct', udt: u }; } }
  return null;
};
const sizeOf = type => (type.kind === 'atomic' ? type.t.size : type.udt.size);

/*
 * buildImage(coreTags, settings, prev) → { image, errors }
 * prev: the previous image (keeps instance ids and memory contents across rebuilds).
 */
export function buildImage(coreTags, settings = {}, prev = null) {
  const errors = [];
  const tmplMemory = prev?.tmplMemory || new Map();
  const { byName: udts, errors: ue } = buildUdts(settings.udts || {}, tmplMemory);
  errors.push(...ue);
  const instMemory = prev?.instMemory || new Map();
  const bases = new Map();   /* key -> base */
  const programs = new Set(['MainProgram', ...(settings.programs || [])]);

  const makeBase = (program, name, type, dims, access, declared) => {
    const k = keyOf(program, name);
    if (bases.has(k)) { return bases.get(k); }
    const boolArray = type.kind === 'atomic' && type.t.name === 'BOOL' && dims > 0;
    const stType = boolArray ? { kind: 'atomic', t: ATOMIC.DWORD } : type;
    const count = boolArray ? Math.ceil(dims / 32) : Math.max(1, dims || 0);
    const elemSize = sizeOf(stType);
    const b = {
      key: k, program, name, fullName: fullName(program, name), type: stType, logicalType: type, dims: boolArray ? count : (dims || 0),
      bits: boolArray ? dims : 0, boolArray, count, elemSize, buf: Buffer.alloc(count * elemSize), access: ACCESS[access] ?? 0,
      accessSet: access !== undefined, declared, mappings: [], instance: 0
    };
    bases.set(k, b);
    if (program) { programs.add(program); }
    return b;
  };

  /* 1. declared base tags */
  for (const [path, d] of Object.entries(settings.tags || {})) {
    let p;
    try { p = parseTagPath(path); } catch (e) { errors.push(`settings.tags["${path}"]: ${e.message}`); continue; }
    if (p.parts.length !== 1 || p.parts[0].index !== null || p.bit !== null) { errors.push(`settings.tags["${path}"]: declare a base tag (Name or Program:P.Name)`); continue; }
    const type = typeFromName(d?.type, udts);
    if (!type) { errors.push(`settings.tags["${path}"]: unknown type ${d?.type}`); continue; }
    const dims = d.dims ? +d.dims : 0;
    if (dims && !(Number.isInteger(dims) && dims > 0 && dims <= 100000)) { errors.push(`settings.tags["${path}"]: dims must be 1..100000`); continue; }
    if (d.access !== undefined && !(d.access in ACCESS)) { errors.push(`settings.tags["${path}"]: access must be ${ACCESS_NAMES.join(', ')}`); continue; }
    makeBase(p.program, p.parts[0].name, type, dims, d.access, true);
  }

  /* 2. parse core tags; infer atomic arrays' size from the largest index */
  const parsed = [];
  const maxIndex = new Map();
  for (const t of coreTags) {
    const a = t.address || {};
    if (a.internal) { continue; }
    let p;
    try { p = parseTagPath(a.tagPath); } catch (e) { errors.push(`tag ${t.id}: ${e.message}`); continue; }
    parsed.push({ t, p });
    const k = keyOf(p.program, p.parts[0].name);
    if (p.parts.length === 1 && p.parts[0].index !== null) { maxIndex.set(k, Math.max(maxIndex.get(k) || 0, p.parts[0].index + (t.arrayLength || 1))); }
  }

  /* 3. inferred base tags */
  for (const { t, p } of parsed) {
    const head = p.parts[0];
    const k = keyOf(p.program, head.name);
    if (bases.has(k)) { continue; }
    if (p.parts.length > 1) { errors.push(`tag ${t.id}: ${fullName(p.program, head.name)} is a structure; declare it in settings.tags`); continue; }
    const a = t.address || {};
    let type;
    if (p.bit !== null) { type = typeFromName(a.wordType || 'DINT', udts); }
    else { type = typeFromName(a.type || DEFAULT_TYPE[t.dataType], udts); }
    if (!type) { errors.push(`tag ${t.id}: unknown Logix type ${a.type}`); continue; }
    let dims = 0;
    if (head.index !== null) { dims = maxIndex.get(k); }
    else if (t.arrayLength && p.bit === null) { dims = t.arrayLength; }
    const access = a.access ?? (t.writable ? 'ReadWrite' : 'ReadOnly');
    makeBase(p.program, head.name, type, dims, access, false);
  }

  /* 4. mappings */
  for (const { t, p } of parsed) {
    const b = bases.get(keyOf(p.program, p.parts[0].name));
    if (!b) { continue; }
    try {
      const m = mapCoreTag(t, p, b);
      b.mappings.push(m);
      if (!b.accessSet && t.writable && b.access === 2) { b.access = 0; }   /* a writable member makes an inferred base read/write */
    } catch (e) { errors.push(`tag ${t.id}: ${e.message}`); }
  }

  /* 5. instance ids (stable across rebuilds) and memory carried over */
  const used = new Set(instMemory.values());
  let next = 1;
  const alloc = key => { if (instMemory.has(key)) { return instMemory.get(key); } while (used.has(next)) { next++; } used.add(next); instMemory.set(key, next); return next; };
  const sys = [];
  if (settings.systemEntries !== false) {
    for (const prog of [...programs].sort()) { sys.push({ scope: null, name: `Program:${prog}`, typeWord: 0x1068 }); }
    sys.push({ scope: null, name: 'Task:MainTask', typeWord: 0x1070 }, { scope: null, name: 'Map:Local', typeWord: 0x1069 }, { scope: null, name: '__DEFVAL_0000000A', typeWord: 0x1000 | ATOMIC.DINT.code });
    for (const prog of programs) { sys.push({ scope: prog, name: 'Routine:MainRoutine', typeWord: 0x106D }); }
  }
  for (const s of sys) { s.system = true; s.instance = alloc((s.scope ? 'program:' + s.scope.toLowerCase() + '|' : '') + 'sys|' + s.name); s.elemSize = 0; s.dims = 0; s.access = 0; }
  for (const b of [...bases.values()].sort((x, y) => x.fullName.localeCompare(y.fullName))) {
    b.instance = alloc((b.program ? 'program:' + b.program.toLowerCase() + '|' : '') + b.name.toLowerCase());
    const old = prev?.bases.get(b.key);
    if (old && old.buf.length === b.buf.length && sameType(old, b)) { old.buf.copy(b.buf); }
  }

  const image = new Image({ udts, bases, sys, programs, instMemory, tmplMemory });
  return { image, errors };
}

const sameType = (a, b) => a.type.kind === b.type.kind && (a.type.kind === 'atomic' ? a.type.t === b.type.t : a.type.udt.name === b.type.udt.name && a.type.udt.size === b.type.udt.size);

/*
 * Resolve a core tag's parsed path inside its base tag to a mapping:
 *   { id, base, offset, kind: 'atomic'|'string'|'bit'|'bits', t, count, bit, datetime }
 */
function mapCoreTag(t, p, b) {
  const head = p.parts[0];
  let type = b.logicalType, off = 0, dims = b.boolArray ? b.bits : b.dims;
  const isBoolArray = b.boolArray;
  /* index on the base */
  if (head.index !== null) {
    if (!dims) { throw new Error(`${b.fullName} is not an array`); }
    if (head.index >= dims) { throw new Error(`index ${head.index} beyond ${b.fullName}[${dims}]`); }
    if (isBoolArray) {
      if (p.parts.length > 1 || p.bit !== null) { throw new Error('a BOOL array element has no members'); }
      return finishBits(t, b, head.index, dims);
    }
    off = head.index * sizeOf(type);
    dims = 0;
  } else if (isBoolArray) {
    if (p.parts.length > 1 || p.bit !== null) { throw new Error('a BOOL array has no members'); }
    return finishBits(t, b, 0, dims);
  }
  /* members */
  let memberBit = null;
  for (const part of p.parts.slice(1)) {
    if (type.kind !== 'struct' || dims) { throw new Error(`cannot take member ${part.name} of ${dims ? 'an array' : 'a ' + (type.t?.name || '')}`); }
    const m = type.udt.members.find(x => x.name.toLowerCase() === part.name.toLowerCase() && !x.hidden);
    if (!m) { throw new Error(`${type.udt.name} has no member ${part.name}`); }
    off += m.offset;
    if (m.bit !== undefined) { memberBit = m.bit; type = m.type; dims = 0; continue; }
    type = m.type; dims = m.dims;
    if (part.index !== null) {
      if (!dims) { throw new Error(`${part.name} is not an array`); }
      if (part.index >= dims) { throw new Error(`index ${part.index} beyond ${part.name}[${dims}]`); }
      off += part.index * sizeOf(type); dims = 0;
    }
  }
  const base = { id: t.id, base: b, offset: off };
  if (memberBit !== null) {
    if (t.dataType !== 'bool') { throw new Error('a BOOL member needs a bool core tag'); }
    return { ...base, kind: 'bit', t: ATOMIC.SINT, bit: memberBit, count: 1 };
  }
  if (p.bit !== null) {
    if (type.kind !== 'atomic' || !['SINT', 'INT', 'DINT', 'LINT', 'USINT', 'UINT', 'UDINT', 'ULINT'].includes(type.t.name)) { throw new Error('bit access needs an integer'); }
    if (p.bit >= type.t.size * 8) { throw new Error(`bit ${p.bit} beyond a ${type.t.name}`); }
    if (t.dataType !== 'bool') { throw new Error('a bit needs a bool core tag'); }
    if (t.arrayLength) { throw new Error('a bit cannot be an array core tag'); }
    return { ...base, kind: 'bit', t: type.t, bit: p.bit, count: 1 };
  }
  if (type.kind === 'struct') {
    if (type.udt.instance !== STRING_HANDLE) { throw new Error(`${p.parts.map(x => x.name).join('.')} is a ${type.udt.name} structure; map its members`); }
    if (t.dataType !== 'string') { throw new Error('a STRING needs a string core tag'); }
    if (dims || t.arrayLength) { throw new Error('STRING arrays are not mapped to core tags'); }
    return { ...base, kind: 'string', count: 1 };
  }
  if (t.dataType === 'string') { throw new Error(`a string core tag needs a STRING, not ${type.t.name}`); }
  const n = t.arrayLength || 1;
  const avail = dims || 1;
  if (t.arrayLength && !dims && head.index === null) { throw new Error(`${type.t.name} is not an array`); }
  if (head.index !== null && n > 1) {
    if (head.index + n > b.dims) { throw new Error(`elements ${head.index}..${head.index + n - 1} beyond ${b.fullName}[${b.dims}]`); }
  } else if (n > avail) { throw new Error(`core array of ${n} > Logix array of ${avail}`); }
  return { ...base, kind: 'atomic', t: type.t, count: n, datetime: t.dataType === 'datetime' };
}

function finishBits(t, b, start, dims) {
  if (t.dataType !== 'bool') { throw new Error('a BOOL array needs bool core tags'); }
  const n = t.arrayLength || 1;
  if (start + n > dims) { throw new Error(`bits ${start}..${start + n - 1} beyond BOOL[${dims}]`); }
  return { id: t.id, base: b, offset: 0, kind: 'bits', start, count: n, array: !!t.arrayLength };
}

export class Image {
  constructor({ udts, bases, sys, programs, instMemory, tmplMemory }) {
    Object.assign(this, { udts, bases, sys, programs, instMemory, tmplMemory });
    this.byCore = new Map();
    for (const b of bases.values()) { for (const m of b.mappings) { this.byCore.set(m.id, m); } }
    this.templates = new Map([...udts.values()].map(u => [u.instance, u]));
  }

  base(program, name) { return this.bases.get(keyOf(program, name)) || null; }

  /* every symbol of a scope (null = controller), sorted by instance; external access None is hidden */
  symbols(scope) {
    const s = scope ? scope.toLowerCase() : null;
    const out = [];
    for (const b of this.bases.values()) { if ((b.program ? b.program.toLowerCase() : null) === s && b.access !== 3) { out.push(b); } }
    for (const x of this.sys) { if ((x.scope ? x.scope.toLowerCase() : null) === s) { out.push(x); } }
    return out.sort((a, b) => a.instance - b.instance);
  }

  byInstance(scope, inst) { return this.symbols(scope).find(x => x.instance === inst && !x.system) || null; }

  hasProgram(name) { return [...this.programs].some(p => p.toLowerCase() === String(name).toLowerCase()); }

  /* core value → memory */
  encode(m, v) {
    const b = m.base.buf;
    switch (m.kind) {
      case 'string': writeString(b, m.offset, v); return;
      case 'bit': {
        const sz = m.t.size;
        if (sz === 8) { let w = b.readBigUInt64LE(m.offset); const mask = 1n << BigInt(m.bit); w = v ? w | mask : w & ~mask; b.writeBigUInt64LE(w, m.offset); return; }
        const byte = m.offset + (m.bit >> 3), bit = m.bit & 7;
        b[byte] = v ? b[byte] | (1 << bit) : b[byte] & ~(1 << bit);
        return;
      }
      case 'bits': {
        const vals = Array.isArray(v) ? v : [v];
        for (let i = 0; i < m.count; i++) {
          const k = m.start + i, byte = k >> 3, bit = k & 7;
          b[byte] = vals[i] ? b[byte] | (1 << bit) : b[byte] & ~(1 << bit);
        }
        return;
      }
      case 'atomic': {
        const vals = Array.isArray(v) ? v : [v];
        for (let i = 0; i < m.count; i++) {
          let x = vals[i] ?? vals[vals.length - 1] ?? 0;
          if (m.datetime) { x = Math.round(Number(x)) * 1000; }
          writeAtomic(b, m.offset + i * m.t.size, m.t, x);
        }
      }
    }
  }

  /* memory → core value */
  decode(m) {
    const b = m.base.buf;
    switch (m.kind) {
      case 'string': return readString(b, m.offset);
      case 'bit': {
        if (m.t.size === 8) { return ((b.readBigUInt64LE(m.offset) >> BigInt(m.bit)) & 1n) === 1n; }
        return (b[m.offset + (m.bit >> 3)] >> (m.bit & 7) & 1) === 1;
      }
      case 'bits': {
        const out = [];
        for (let i = 0; i < m.count; i++) { const k = m.start + i; out.push((b[k >> 3] >> (k & 7) & 1) === 1); }
        return m.count === 1 && !m.array ? out[0] : out;
      }
      case 'atomic': {
        const out = [];
        for (let i = 0; i < m.count; i++) { let x = readAtomic(b, m.offset + i * m.t.size, m.t); if (m.datetime) { x = Math.round(x / 1000); } out.push(x); }
        return m.count === 1 ? out[0] : out;
      }
    }
    return null;
  }

  /* byte range of a mapping inside its base */
  range(m) {
    switch (m.kind) {
      case 'string': return [m.offset, m.offset + 88];
      case 'bit': return m.t.size === 8 ? [m.offset, m.offset + 8] : [m.offset + (m.bit >> 3), m.offset + (m.bit >> 3) + 1];
      case 'bits': return [m.start >> 3, ((m.start + m.count - 1) >> 3) + 1];
      default: return [m.offset, m.offset + m.count * m.t.size];
    }
  }
}
