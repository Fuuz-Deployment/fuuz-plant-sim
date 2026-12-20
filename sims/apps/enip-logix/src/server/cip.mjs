/*
 * cip.mjs — the CIP side of the controller: EPATH parsing, the Message Router, the Logix tag
 * services, Symbol / Template listing, Identity, controller name, change counters and wall clock.
 *
 * Everything here is synchronous and stateless except for what it reads from `ctl` (the
 * Controller in controller.mjs). The Connection Manager (Forward Open / Close, Unconnected Send)
 * lives in the session layer because it needs session state; it calls handleMR() for the
 * embedded or connected requests.
 *
 * Reply: [service|0x80, 0, general status, ext size (words), ext…, data] [PROTOCOL.md §7].
 */
import { ATOMIC, BY_CODE, STRING_HANDLE } from '../logix/types.mjs';

export const S = {
  OK: 0x00, CONN_FAILURE: 0x01, RESOURCE: 0x02, BAD_PARAM: 0x03, PATH_SYNTAX: 0x04, PATH_UNKNOWN: 0x05, PARTIAL: 0x06,
  NOT_SUPPORTED: 0x08, ATTR_LIST: 0x0A, PRIVILEGE: 0x0F, STATE_CONFLICT: 0x10, TOO_LARGE: 0x11, NOT_ENOUGH: 0x13,
  ATTR_NOT_SUPPORTED: 0x14, TOO_MUCH: 0x15, EMBEDDED: 0x1E, PATH_SIZE: 0x26, GENERAL: 0xFF
};
export const EXT = { OFFSET_BEYOND: 0x2104, BEYOND_END: 0x2105, TYPE_MISMATCH: 0x2107 };

export function reply(service, status = 0, ext = [], data = null) {
  const head = Buffer.alloc(4 + ext.length * 2);
  head[0] = service | 0x80; head[2] = status; head[3] = ext.length;
  ext.forEach((e, i) => head.writeUInt16LE(e, 4 + i * 2));
  return data && data.length ? Buffer.concat([head, data]) : head;
}

/* ── EPATH ──────────────────────────────────────────────────────────────────────────────── */

export function parsePath(buf) {
  const segs = [];
  let i = 0;
  while (i < buf.length) {
    const b = buf[i];
    if ((b & 0xE0) === 0x00) {                          /* port segment */
      let port = b & 0x0F;
      const ext = b & 0x10;
      i++;
      if (port === 0x0F) { port = buf.readUInt16LE(i); i += 2; }
      if (ext) {
        const n = buf[i++];
        const link = buf.toString('latin1', i, i + n);
        i += n + (n & 1);
        segs.push({ t: 'port', port, link, extended: true });
      } else {
        segs.push({ t: 'port', port, link: buf[i++] });
      }
      continue;
    }
    if ((b & 0xE0) === 0x20) {                          /* logical */
      const lt = (b >> 2) & 7, fmt = b & 3;
      let v;
      if (fmt === 0) { v = buf[i + 1]; i += 2; }
      else if (fmt === 1) { v = buf.readUInt16LE(i + 2); i += 4; }
      else if (fmt === 2) { v = buf.readUInt32LE(i + 2); i += 6; }
      else { throw pathError(); }
      if (v === undefined || Number.isNaN(v)) { throw pathError(); }
      segs.push({ t: ['class', 'inst', 'elem', 'conn', 'attr'][lt] || 'other', v });
      continue;
    }
    if (b === 0x91) {                                   /* ANSI extended symbol */
      const n = buf[i + 1];
      if (n === undefined || i + 2 + n > buf.length) { throw pathError(); }
      segs.push({ t: 'sym', v: buf.toString('latin1', i + 2, i + 2 + n) });
      i += 2 + n + (n & 1);
      continue;
    }
    throw pathError();
  }
  return segs;
}
const pathError = () => Object.assign(new Error('path syntax'), { cip: S.PATH_SYNTAX });

/* Split a request: service, path segments, data. */
export function parseRequest(buf) {
  if (buf.length < 2) { throw Object.assign(new Error('short request'), { cip: S.NOT_ENOUGH }); }
  const service = buf[0], words = buf[1];
  if (2 + words * 2 > buf.length) { throw Object.assign(new Error('path size'), { cip: S.PATH_SIZE }); }
  return { service, pathBuf: buf.subarray(2, 2 + words * 2), segs: parsePath(buf.subarray(2, 2 + words * 2)), data: buf.subarray(2 + words * 2) };
}

export function pathText(segs) {
  return segs.map(s => (s.t === 'sym' ? (s.v.startsWith('Program:') ? s.v : '.' + s.v) : s.t === 'elem' ? `[${s.v}]` : s.t === 'port' ? `port${s.port}/${s.link}` : `${s.t}:${s.v.toString(16)}`)).join('').replace(/^\./, '');
}

const SERVICE_NAMES = {
  0x01: 'Get_Attributes_All', 0x03: 'Get_Attribute_List', 0x04: 'Set_Attribute_List', 0x0A: 'Multiple_Service_Packet', 0x0E: 'Get_Attribute_Single',
  0x4C: 'Read_Tag', 0x4D: 'Write_Tag', 0x4E: 'Read_Modify_Write', 0x52: 'Read_Tag_Fragmented', 0x53: 'Write_Tag_Fragmented', 0x55: 'Get_Instance_Attribute_List',
  0x54: 'Forward_Open', 0x5B: 'Large_Forward_Open'
};
export const serviceName = s => SERVICE_NAMES[s] || '0x' + s.toString(16);

/* ── tag resolution ─────────────────────────────────────────────────────────────────────── */

const typeBytes = type => {
  if (type.kind === 'atomic') { const b = Buffer.alloc(2); b.writeUInt16LE(type.t.code); return b; }
  const b = Buffer.alloc(4); b[0] = 0xA0; b[1] = 0x02; b.writeUInt16LE(type.udt.handle, 2); return b;
};
const sizeOf = type => (type.kind === 'atomic' ? type.t.size : type.udt.size);

/*
 * Resolve a tag path (symbolic, instance, program-scoped, with indexes and members) to
 *   { base, type, offset, avail, bit? }  or throws { cip, ext }.
 */
export function resolveTag(img, segs) {
  let i = 0, scope = null;
  if (segs[0]?.t === 'sym' && /^Program:/i.test(segs[0].v)) {
    scope = segs[0].v.slice(8);
    if (!img.hasProgram(scope)) { throw cipErr(S.PATH_UNKNOWN); }
    i = 1;
  }
  let base;
  if (segs[i]?.t === 'sym') { base = img.base(scope, segs[i].v); i++; }
  else if (segs[i]?.t === 'class' && segs[i].v === 0x6B && segs[i + 1]?.t === 'inst') { base = img.byInstance(scope, segs[i + 1].v); i += 2; }
  else { throw cipErr(S.PATH_SYNTAX); }
  if (!base || base.access === 3) { throw cipErr(S.PATH_UNKNOWN); }
  let type = base.type, off = 0, dims = base.dims, bit;
  const elems = () => {
    const idx = [];
    while (segs[i]?.t === 'elem') { idx.push(segs[i].v); i++; }
    if (!idx.length) { return; }
    if (!dims) { throw cipErr(S.PATH_UNKNOWN); }
    if (idx.length > 1) { throw cipErr(S.PATH_UNKNOWN); }           /* one-dimensional arrays only */
    if (idx[0] >= dims) { throw cipErr(S.GENERAL, EXT.BEYOND_END); }
    off += idx[0] * sizeOf(type);
    dims = dims - idx[0];
    elemSelected = true;
  };
  let elemSelected = false;
  elems();
  while (i < segs.length) {
    const s = segs[i];
    if (s.t !== 'sym') { throw cipErr(S.PATH_SYNTAX); }
    if (type.kind !== 'struct' || (dims && !elemSelected)) { throw cipErr(S.PATH_UNKNOWN); }
    const m = type.udt.members.find(x => x.name.toLowerCase() === s.v.toLowerCase());
    if (!m) { throw cipErr(S.PATH_UNKNOWN); }
    i++;
    off += m.offset;
    if (m.bit !== undefined) { bit = m.bit; type = { kind: 'atomic', t: ATOMIC.BOOL }; dims = 0; if (i < segs.length) { throw cipErr(S.PATH_UNKNOWN); } break; }
    type = m.type; dims = m.dims; elemSelected = false;
    elems();
  }
  return { base, type, offset: off, avail: elemSelected ? dims : (dims || 1), bit, scope };
}
const cipErr = (cip, ext) => Object.assign(new Error('cip ' + cip), { cip, ext });

/* ── the Message Router ─────────────────────────────────────────────────────────────────── */

/*
 * handleMR(ctl, buf, ctx) → Buffer (the CIP reply)
 * ctx = { cap: max reply bytes (connection size or ~504 unconnected), client }
 */
export function handleMR(ctl, buf, ctx) {
  let req;
  try { req = parseRequest(buf); } catch (e) { return reply(buf[0] || 0, e.cip || S.PATH_SYNTAX); }
  const { service, segs, data } = req;
  try {
    const head = segs[0];
    /* Multiple Service Packet on the Message Router */
    if (service === 0x0A) {
      if (!(head?.t === 'class' && head.v === 0x02)) { return reply(service, S.PATH_UNKNOWN); }
      return msp(ctl, data, ctx);
    }
    /* tag services on symbolic / instance paths */
    if (head?.t === 'sym' || (head?.t === 'class' && head.v === 0x6B && service !== 0x55)) {
      return tagService(ctl, service, segs, data, ctx);
    }
    if (head?.t !== 'class') { return reply(service, S.PATH_SYNTAX); }
    const inst = segs[1]?.t === 'inst' ? segs[1].v : null;
    const attr = segs.find(s => s.t === 'attr')?.v;
    switch (head.v) {
      case 0x01: return identity(ctl, service, inst, attr);
      case 0x64: return controllerName(ctl, service, inst);
      case 0x6B: return service === 0x55 ? listSymbols(ctl, null, inst ?? 0, data, ctx) : reply(service, S.NOT_SUPPORTED);
      case 0x6C: return template(ctl, service, inst, data, ctx);
      case 0x8B: return wallClock(ctl, service, inst, data);
      case 0xAC: return changeCounters(ctl, service, inst, data);
      case 0x02: return reply(service, S.NOT_SUPPORTED);
      default: return reply(service, S.PATH_UNKNOWN);
    }
  } catch (e) {
    if (e.cip !== undefined) { return reply(service, e.cip, e.ext ? [e.ext] : []); }
    throw e;
  }
}

function msp(ctl, data, ctx) {
  if (data.length < 2) { return reply(0x0A, S.NOT_ENOUGH); }
  const n = data.readUInt16LE(0);
  if (data.length < 2 + n * 2) { return reply(0x0A, S.NOT_ENOUGH); }
  const offs = [];
  for (let k = 0; k < n; k++) { offs.push(data.readUInt16LE(2 + k * 2)); }
  const replies = [];
  let anyErr = false;
  for (let k = 0; k < n; k++) {
    const end = k + 1 < n ? offs[k + 1] : data.length;
    const r = handleMR(ctl, data.subarray(offs[k], end), { ...ctx, cap: ctx.cap, inMsp: true });
    if (r[2] !== 0 && r[2] !== S.PARTIAL) { anyErr = true; }
    replies.push(r);
  }
  const hdr = Buffer.alloc(2 + n * 2);
  hdr.writeUInt16LE(n, 0);
  let o = hdr.length;
  replies.forEach((r, k) => { hdr.writeUInt16LE(o, 2 + k * 2); o += r.length; });
  const body = Buffer.concat([hdr, ...replies]);
  if (body.length + 4 > ctx.cap) { return reply(0x0A, S.TOO_LARGE); }
  return reply(0x0A, anyErr ? S.EMBEDDED : 0, [], body);
}

/* ── tag services ───────────────────────────────────────────────────────────────────────── */

function tagService(ctl, service, segs, data, ctx) {
  /* Get Instance Attribute List on a program's symbol class: 91 "Program:X" 20 6B 2x inst */
  if (service === 0x55) {
    if (segs[0]?.t === 'sym' && /^Program:/i.test(segs[0].v) && segs[1]?.t === 'class' && segs[1].v === 0x6B) {
      const prog = segs[0].v.slice(8);
      if (!ctl.image.hasProgram(prog)) { return reply(service, S.PATH_UNKNOWN); }
      return listSymbols(ctl, prog, segs[2]?.t === 'inst' ? segs[2].v : 0, data, ctx);
    }
    return reply(service, S.PATH_UNKNOWN);
  }
  if (ctl.downloading) { return reply(service, S.PATH_UNKNOWN); }
  const tgt = resolveTag(ctl.image, segs);
  switch (service) {
    case 0x4C: return readTag(tgt, data, ctx, false);
    case 0x52: return readTag(tgt, data, ctx, true);
    case 0x4D: return writeTag(ctl, tgt, data, false);
    case 0x53: return writeTag(ctl, tgt, data, true);
    case 0x4E: return rmw(ctl, tgt, data);
    default: return reply(service, S.NOT_SUPPORTED);
  }
}

function readTag(tgt, data, ctx, frag) {
  const service = frag ? 0x52 : 0x4C;
  if (data.length < (frag ? 6 : 2)) { return reply(service, S.NOT_ENOUGH); }
  const n = data.readUInt16LE(0);
  const byteOff = frag ? data.readUInt32LE(2) : 0;
  if (n === 0 || n > tgt.avail) { return reply(service, S.GENERAL, [EXT.BEYOND_END]); }
  const tb = typeBytes(tgt.type);
  if (tgt.bit !== undefined) {
    if (n !== 1) { return reply(service, S.GENERAL, [EXT.BEYOND_END]); }
    const on = (tgt.base.buf[tgt.offset] >> tgt.bit) & 1;
    return reply(service, 0, [], Buffer.concat([tb, Buffer.from([on ? 0xFF : 0x00])]));
  }
  const es = sizeOf(tgt.type);
  const total = n * es;
  if (byteOff >= total) { return reply(service, S.GENERAL, [EXT.OFFSET_BEYOND]); }
  const room = Math.max(es <= 8 ? 8 : 4, ctx.cap - 4 - tb.length - 8);
  let len = total - byteOff;
  let status = 0;
  if (len > room) {
    const step = es <= room ? es : 4;
    len = Math.max(step, Math.floor(room / step) * step);
    status = S.PARTIAL;
  }
  const start = tgt.offset + byteOff;
  return reply(service, status, [], Buffer.concat([tb, tgt.base.buf.subarray(start, start + len)]));
}

function parseTypeBytes(data) {
  if (data.length < 2) { return null; }
  if (data[0] === 0xA0) { if (data.length < 4) { return null; } return { struct: true, handle: data.readUInt16LE(2), len: 4 }; }
  return { struct: false, code: data.readUInt16LE(0), len: 2 };
}

function typeMatches(tgt, tb) {
  if (tgt.type.kind === 'struct') { return tb.struct && tb.handle === tgt.type.udt.handle; }
  if (tb.struct) { return false; }
  if (tgt.type.t.code === tb.code) { return true; }
  if (tgt.type.t.name === 'DWORD' && tb.code === ATOMIC.DINT.code) { return true; }   /* BOOL array words written as DINT */
  return false;
}

function writeTag(ctl, tgt, data, frag) {
  const service = frag ? 0x53 : 0x4D;
  if (tgt.base.access === 2) { return reply(service, S.PRIVILEGE); }
  const tb = parseTypeBytes(data);
  if (!tb || data.length < tb.len + (frag ? 6 : 2)) { return reply(service, S.NOT_ENOUGH); }
  if (!typeMatches(tgt, tb)) { return reply(service, S.GENERAL, [EXT.TYPE_MISMATCH]); }
  const n = data.readUInt16LE(tb.len);
  const byteOff = frag ? data.readUInt32LE(tb.len + 2) : 0;
  let payload = data.subarray(tb.len + (frag ? 6 : 2));
  if (n === 0 || n > tgt.avail) { return reply(service, S.GENERAL, [EXT.BEYOND_END]); }
  if (tgt.bit !== undefined) {
    if (n !== 1 || payload.length < 1) { return reply(service, S.NOT_ENOUGH); }
    const b = tgt.base.buf;
    b[tgt.offset] = payload[0] ? b[tgt.offset] | (1 << tgt.bit) : b[tgt.offset] & ~(1 << tgt.bit);
    ctl.memoryWritten(tgt.base, tgt.offset, tgt.offset + 1);
    return reply(service);
  }
  const es = sizeOf(tgt.type);
  const total = n * es;
  if (!frag && payload.length < total) { return reply(service, S.NOT_ENOUGH); }
  /* bytes past the declared elements are ignored, as a real controller does (pycomm3 sends a trailer) */
  if (frag && byteOff >= total) { return reply(service, S.GENERAL, [EXT.OFFSET_BEYOND]); }
  payload = payload.subarray(0, total - byteOff);
  const start = tgt.offset + byteOff;
  if (tgt.type.kind === 'atomic' && tgt.type.t.name === 'BOOL') {
    for (let k = 0; k < payload.length; k++) { tgt.base.buf[start + k] = payload[k] ? 0xFF : 0; }   /* non-zero BOOL → true */
  } else {
    payload.copy(tgt.base.buf, start);
  }
  ctl.memoryWritten(tgt.base, start, start + payload.length);
  return reply(service);
}

function rmw(ctl, tgt, data) {
  if (tgt.base.access === 2) { return reply(0x4E, S.PRIVILEGE); }
  if (data.length < 2) { return reply(0x4E, S.NOT_ENOUGH); }
  const size = data.readUInt16LE(0);
  if (![1, 2, 4, 8, 12].includes(size) || data.length < 2 + size * 2) { return reply(0x4E, S.BAD_PARAM); }
  let off = tgt.offset, elemSize;
  if (tgt.bit !== undefined) { elemSize = 1; }
  else if (tgt.type.kind === 'atomic' && !['REAL', 'LREAL', 'BOOL'].includes(tgt.type.t.name)) { elemSize = tgt.type.t.size; }
  else { return reply(0x4E, S.BAD_PARAM); }
  if (size > elemSize) { return reply(0x4E, S.BAD_PARAM); }
  const or = data.subarray(2, 2 + size), and = data.subarray(2 + size, 2 + size * 2);
  const b = tgt.base.buf;
  for (let k = 0; k < size; k++) { b[off + k] = (b[off + k] | or[k]) & and[k]; }
  ctl.memoryWritten(tgt.base, off, off + size);
  return reply(0x4E);
}

/* ── Symbol object 0x6B: Get Instance Attribute List ────────────────────────────────────── */

const SYM_ATTRS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

export function symbolType(x) {
  if (x.system) { return x.typeWord; }
  const dimsBits = x.dims ? 0x2000 : 0;
  if (x.type.kind === 'struct') { return 0x8000 | (x.type.udt.instance & 0x0FFF) | dimsBits; }
  return x.type.t.code | dimsBits;
}

function encodeSymbolAttr(x, a) {
  switch (a) {
    case 1: { const n = Buffer.from(x.name, 'latin1'); const b = Buffer.alloc(2 + n.length); b.writeUInt16LE(n.length); n.copy(b, 2); return b; }
    case 2: { const b = Buffer.alloc(2); b.writeUInt16LE(symbolType(x)); return b; }
    case 3: { const b = Buffer.alloc(4); b.writeUInt32LE((0x10000000 + x.instance * 0x100) >>> 0); return b; }
    case 4: return Buffer.alloc(4);
    case 5: { const b = Buffer.alloc(4); b.writeUInt32LE((0x20000000 + x.instance * 0x40) >>> 0); return b; }
    case 6: { const b = Buffer.alloc(4); b.writeUInt32LE(x.system ? 0 : 0x04000000); return b; }
    case 7: { const b = Buffer.alloc(2); b.writeUInt16LE(x.system ? 0 : x.elemSize); return b; }
    case 8: { const b = Buffer.alloc(12); b.writeUInt32LE(x.dims || 0, 0); return b; }
    case 9: return Buffer.alloc(4);
    case 10: return Buffer.from([x.access || 0]);
  }
  return Buffer.alloc(0);
}

function listSymbols(ctl, scope, start, data, ctx) {
  if (data.length < 2) { return reply(0x55, S.NOT_ENOUGH); }
  const n = data.readUInt16LE(0);
  const attrs = [];
  for (let k = 0; k < n; k++) { attrs.push(data.readUInt16LE(2 + k * 2)); }
  if (attrs.some(a => !SYM_ATTRS.has(a))) { return reply(0x55, S.ATTR_NOT_SUPPORTED); }
  const syms = ctl.image.symbols(scope).filter(x => x.instance >= start);
  const room = Math.min(ctx.cap, 4000) - 8;
  const out = [];
  let size = 0, status = 0;
  for (const x of syms) {
    const rec = Buffer.concat([u32(x.instance), ...attrs.map(a => encodeSymbolAttr(x, a))]);
    if (size + rec.length > room) { status = S.PARTIAL; break; }
    out.push(rec); size += rec.length;
  }
  return reply(0x55, status, [], Buffer.concat(out));
}
const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
const u16 = v => { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xFFFF); return b; };

/* ── Get Attribute List helper ──────────────────────────────────────────────────────────── */

function attrList(service, data, encode) {
  if (data.length < 2) { return reply(service, S.NOT_ENOUGH); }
  const n = data.readUInt16LE(0);
  const parts = [u16(n)];
  let bad = false;
  for (let k = 0; k < n; k++) {
    const id = data.readUInt16LE(2 + k * 2);
    const v = encode(id);
    if (v === null) { parts.push(u16(id), u16(S.ATTR_NOT_SUPPORTED)); bad = true; } else { parts.push(u16(id), u16(0), v); }
  }
  return reply(service, bad ? S.ATTR_LIST : 0, [], Buffer.concat(parts));
}

/* ── Template object 0x6C ───────────────────────────────────────────────────────────────── */

function template(ctl, service, inst, data, ctx) {
  const t = ctl.image.templates.get(inst);
  if (!t) { return reply(service, S.PATH_UNKNOWN); }
  if (service === 0x03) {
    return attrList(0x03, data, id => {
      switch (id) {
        case 1: return u16(t.handle);
        case 2: return u16(t.members.length);
        case 3: return u16(t.handle);
        case 4: return u32(t.attr4);
        case 5: return u32(t.size);
        default: return null;
      }
    });
  }
  if (service === 0x4C) {
    if (data.length < 6) { return reply(service, S.NOT_ENOUGH); }
    const off = data.readUInt32LE(0), len = data.readUInt16LE(4);
    const room = ctx.cap - 8;
    const take = Math.min(len, room);
    const out = Buffer.alloc(take);
    if (off < t.payload.length) { t.payload.copy(out, 0, off, Math.min(t.payload.length, off + take)); }
    return reply(service, take < len ? S.PARTIAL : 0, [], out);
  }
  return reply(service, S.NOT_SUPPORTED);
}

/* ── Identity, controller name, change counters, clock ──────────────────────────────────── */

export function identityBody(id) {
  const name = Buffer.from(id.productName, 'latin1');
  const b = Buffer.alloc(15 + name.length);
  b.writeUInt16LE(id.vendorId, 0); b.writeUInt16LE(id.deviceType, 2); b.writeUInt16LE(id.productCode, 4);
  b[6] = id.major; b[7] = id.minor; b.writeUInt16LE(id.status, 8); b.writeUInt32LE(id.serial >>> 0, 10);
  b[14] = name.length; name.copy(b, 15);
  return b;
}

function identity(ctl, service, inst, attr) {
  if (inst !== 1) { return reply(service, S.PATH_UNKNOWN); }
  const id = ctl.identity();
  if (service === 0x01) { return reply(service, 0, [], identityBody(id)); }
  if (service === 0x0E) {
    switch (attr) {
      case 1: return reply(service, 0, [], u16(id.vendorId));
      case 2: return reply(service, 0, [], u16(id.deviceType));
      case 3: return reply(service, 0, [], u16(id.productCode));
      case 4: return reply(service, 0, [], Buffer.from([id.major, id.minor]));
      case 5: return reply(service, 0, [], u16(id.status));
      case 6: return reply(service, 0, [], u32(id.serial));
      case 7: { const n = Buffer.from(id.productName, 'latin1'); return reply(service, 0, [], Buffer.concat([Buffer.from([n.length]), n])); }
      default: return reply(service, S.ATTR_NOT_SUPPORTED);
    }
  }
  return reply(service, S.NOT_SUPPORTED);
}

function controllerName(ctl, service, inst) {
  if (inst !== 1) { return reply(service, S.PATH_UNKNOWN); }
  if (service !== 0x01) { return reply(service, S.NOT_SUPPORTED); }
  const n = Buffer.from(ctl.controllerName(), 'latin1');
  return reply(service, 0, [], Buffer.concat([u16(n.length), n]));
}

function changeCounters(ctl, service, inst, data) {
  if (inst !== 1) { return reply(service, S.PATH_UNKNOWN); }
  if (service !== 0x03) { return reply(service, S.NOT_SUPPORTED); }
  const c = ctl.changeCounters;
  return attrList(0x03, data, id => {
    switch (id) {
      case 1: return u16(c.edits);
      case 2: return u16(1);
      case 3: return u32(c.downloadFinished);
      case 4: return u32(c.downloadStarted);
      case 10: return u32(c.created);
      default: return null;
    }
  });
}

function wallClock(ctl, service, inst, data) {
  if (inst !== 1) { return reply(service, S.PATH_UNKNOWN); }
  const nowMs = Date.now() + ctl.clockOffsetMs;
  const us = BigInt(nowMs) * 1000n;
  if (service === 0x03) {
    return attrList(0x03, data, id => {
      if (id === 5) {
        const d = new Date(nowMs);
        const b = Buffer.alloc(28);
        [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds() * 1000].forEach((v, k) => b.writeInt32LE(v, k * 4));
        return b;
      }
      if (id === 6 || id === 0x0B) { const b = Buffer.alloc(8); b.writeBigUInt64LE(us); return b; }
      if (id === 0x0A) { return Buffer.from([0]); }
      return null;
    });
  }
  if (service === 0x04) {
    if (data.length < 2) { return reply(service, S.NOT_ENOUGH); }
    const n = data.readUInt16LE(0);
    let o = 2;
    const parts = [u16(n)];
    for (let k = 0; k < n; k++) {
      const id = data.readUInt16LE(o); o += 2;
      if (id === 6 && o + 8 <= data.length) { ctl.clockOffsetMs = Number(data.readBigUInt64LE(o) / 1000n) - Date.now(); o += 8; parts.push(u16(id), u16(0)); }
      else if (id === 0x0A && o + 1 <= data.length) { o += 1; parts.push(u16(id), u16(0)); }
      else if (id === 5 && o + 28 <= data.length) {
        const v = k2 => data.readInt32LE(o + k2 * 4);
        ctl.clockOffsetMs = Date.UTC(v(0), v(1) - 1, v(2), v(3), v(4), v(5), Math.floor(v(6) / 1000)) - Date.now(); o += 28; parts.push(u16(id), u16(0));
      } else { parts.push(u16(id), u16(S.ATTR_NOT_SUPPORTED)); return reply(service, S.ATTR_LIST, [], Buffer.concat(parts)); }
    }
    return reply(service, 0, [], Buffer.concat(parts));
  }
  return reply(service, S.NOT_SUPPORTED);
}

export { BY_CODE, STRING_HANDLE };
