/*
 * cip.ts — the CIP side of the controller: EPATH parsing, the Message Router, the Logix tag
 * services, Symbol / Template listing, Identity, controller name, change counters and wall clock.
 *
 * Everything here is synchronous and stateless except for what it reads from `ctl` (the
 * Controller in controller.ts). The Connection Manager (Forward Open / Close, Unconnected Send)
 * lives in the session layer because it needs session state; it calls handleMR() for the
 * embedded or connected requests.
 *
 * Reply: [service|0x80, 0, general status, ext size (words), ext…, data] [PROTOCOL.md §7].
 * The CIP framing is plain TypeScript (no Schema on the per-request path); a Write Tag's value is
 * memory bytes of the type the request's type code matched, so there is no free-form value to decode.
 */
import type { ClientHandle } from '@fuuz-sims/sdk';
import { ATOMIC } from '../logix/types.ts';
import type { Base, Image, LogixType, SymbolEntry } from '../logix/image.ts';
import type { Controller, Identity } from '../controller.ts';

export const S = {
  OK: 0x00, CONN_FAILURE: 0x01, RESOURCE: 0x02, BAD_PARAM: 0x03, PATH_SYNTAX: 0x04, PATH_UNKNOWN: 0x05, PARTIAL: 0x06,
  NOT_SUPPORTED: 0x08, BAD_VALUE: 0x09, ATTR_LIST: 0x0A, PRIVILEGE: 0x0F, STATE_CONFLICT: 0x10, TOO_LARGE: 0x11, NOT_ENOUGH: 0x13,
  ATTR_NOT_SUPPORTED: 0x14, TOO_MUCH: 0x15, EMBEDDED: 0x1E, PATH_SIZE: 0x26, GENERAL: 0xFF
} as const;
export const EXT = { OFFSET_BEYOND: 0x2104, BEYOND_END: 0x2105, TYPE_MISMATCH: 0x2107 } as const;

/* an error that answers with a CIP general status (and an extended status) */
export type CipError = Error & { cip: number; ext?: number | undefined };
/* the CIP status a thrown value carries, if any */
export const cipOf = (e: unknown): Partial<Pick<CipError, 'cip' | 'ext'>> => (typeof e === 'object' && e !== null ? e as Partial<CipError> : {});

/* what a Message Router request runs with: the reply size cap and the client it is counted for */
export interface MrContext { cap: number; client?: ClientHandle | null | undefined; inMsp?: boolean }

export function reply(service: number, status = 0, ext: readonly number[] = [], data: Buffer | null = null): Buffer {
  const head = Buffer.alloc(4 + ext.length * 2);
  head[0] = service | 0x80; head[2] = status; head[3] = ext.length;
  ext.forEach((e, i) => head.writeUInt16LE(e, 4 + i * 2));
  return data && data.length ? Buffer.concat([head, data]) : head;
}

/* ── EPATH ──────────────────────────────────────────────────────────────────────────────── */

export type LogicalKind = 'class' | 'inst' | 'elem' | 'conn' | 'attr' | 'other';
export interface PortSeg { t: 'port'; port: number; link: number | string | undefined; extended?: true }
export interface LogicalSeg { t: LogicalKind; v: number }
export interface SymSeg { t: 'sym'; v: string }
export type Segment = PortSeg | LogicalSeg | SymSeg;
const LOGICAL: readonly LogicalKind[] = ['class', 'inst', 'elem', 'conn', 'attr'];

export function parsePath(buf: Buffer): Segment[] {
  const segs: Segment[] = [];
  let i = 0;
  while (i < buf.length) {
    const b = buf.readUInt8(i);
    if ((b & 0xE0) === 0x00) {                          /* port segment */
      let port = b & 0x0F;
      const ext = b & 0x10;
      i++;
      if (port === 0x0F) { port = buf.readUInt16LE(i); i += 2; }
      if (ext) {
        const n = buf[i++] as number;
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
      let v: number | undefined;
      if (fmt === 0) { v = buf[i + 1]; i += 2; }
      else if (fmt === 1) { v = buf.readUInt16LE(i + 2); i += 4; }
      else if (fmt === 2) { v = buf.readUInt32LE(i + 2); i += 6; }
      else { throw pathError(); }
      if (v === undefined || Number.isNaN(v)) { throw pathError(); }
      segs.push({ t: LOGICAL[lt] || 'other', v });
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
const pathError = (): CipError => Object.assign(new Error('path syntax'), { cip: S.PATH_SYNTAX });

export interface CipRequest { service: number; pathBuf: Buffer; segs: Segment[]; data: Buffer }

/* Split a request: service, path segments, data. */
export function parseRequest(buf: Buffer): CipRequest {
  if (buf.length < 2) { throw Object.assign(new Error('short request'), { cip: S.NOT_ENOUGH }); }
  const service = buf.readUInt8(0), words = buf.readUInt8(1);
  if (2 + words * 2 > buf.length) { throw Object.assign(new Error('path size'), { cip: S.PATH_SIZE }); }
  return { service, pathBuf: buf.subarray(2, 2 + words * 2), segs: parsePath(buf.subarray(2, 2 + words * 2)), data: buf.subarray(2 + words * 2) };
}

export function pathText(segs: readonly Segment[]): string {
  return segs.map(s => (s.t === 'sym' ? (s.v.startsWith('Program:') ? s.v : '.' + s.v) : s.t === 'elem' ? `[${s.v}]` : s.t === 'port' ? `port${s.port}/${s.link}` : `${s.t}:${s.v.toString(16)}`)).join('').replace(/^\./, '');
}

const SERVICE_NAMES: Readonly<Record<number, string>> = {
  0x01: 'Get_Attributes_All', 0x03: 'Get_Attribute_List', 0x04: 'Set_Attribute_List', 0x0A: 'Multiple_Service_Packet', 0x0E: 'Get_Attribute_Single',
  0x4C: 'Read_Tag', 0x4D: 'Write_Tag', 0x4E: 'Read_Modify_Write', 0x52: 'Read_Tag_Fragmented', 0x53: 'Write_Tag_Fragmented', 0x55: 'Get_Instance_Attribute_List',
  0x54: 'Forward_Open', 0x5B: 'Large_Forward_Open'
};
export const serviceName = (s: number): string => SERVICE_NAMES[s] || '0x' + s.toString(16);

/* ── tag resolution ─────────────────────────────────────────────────────────────────────── */

const typeBytes = (type: LogixType): Buffer => {
  if (type.kind === 'atomic') { const b = Buffer.alloc(2); b.writeUInt16LE(type.t.code); return b; }
  const b = Buffer.alloc(4); b[0] = 0xA0; b[1] = 0x02; b.writeUInt16LE(type.udt.handle, 2); return b;
};
const sizeOf = (type: LogixType): number => (type.kind === 'atomic' ? type.t.size : type.udt.size);

/* a resolved tag path */
export interface Target { base: Base; type: LogixType; offset: number; avail: number; bit: number | undefined; scope: string | null }

/*
 * Resolve a tag path (symbolic, instance, program-scoped, with indexes and members) to
 *   { base, type, offset, avail, bit? }  or throws { cip, ext }.
 * A number is an array index where the item is an array with no element selected yet. Otherwise, on a
 * symbol-instance path, it is a structure member: its position in the template, hidden BOOL hosts
 * included (Ignition's Logix driver reads members this way).
 */
export function resolveTag(img: Image, segs: readonly Segment[]): Target {
  let i = 0, scope: string | null = null;
  const first = segs[0];
  if (first?.t === 'sym' && /^Program:/i.test(first.v)) {
    scope = first.v.slice(8);
    if (!img.hasProgram(scope)) { throw cipErr(S.PATH_UNKNOWN); }
    i = 1;
  }
  let found: Base | null;
  const head = segs[i], inst = segs[i + 1];
  if (head?.t === 'sym') { found = img.base(scope, head.v); i++; }
  else if (head?.t === 'class' && head.v === 0x6B && inst?.t === 'inst') { found = img.byInstance(scope, inst.v); i += 2; }
  else { throw cipErr(S.PATH_SYNTAX); }
  if (!found || found.access === 3) { throw cipErr(S.PATH_UNKNOWN); }
  const base = found;
  let type: LogixType = base.type, off = 0, dims = base.dims, bit: number | undefined;
  let elemSelected = false;
  const index = (): void => {                                       /* one-dimensional arrays only */
    const s = segs[i];
    if (!dims || s?.t !== 'elem') { return; }
    if (s.v >= dims) { throw cipErr(S.GENERAL, EXT.BEYOND_END); }
    i++;
    off += s.v * sizeOf(type);
    dims -= s.v;
    elemSelected = true;
  };
  index();
  while (i < segs.length) {
    const s = segs[i]!;
    if (s.t !== 'sym' && s.t !== 'elem') { throw cipErr(S.PATH_SYNTAX); }
    if (s.t === 'elem' && head.t !== 'class') { throw cipErr(S.PATH_UNKNOWN); }
    if (type.kind !== 'struct' || (dims && !elemSelected)) { throw cipErr(S.PATH_UNKNOWN); }
    const m = s.t === 'sym' ? type.udt.members.find(x => x.name.toLowerCase() === s.v.toLowerCase()) : type.udt.members[s.v];
    if (!m) { throw cipErr(S.PATH_UNKNOWN); }
    i++;
    off += m.offset;
    elemSelected = false;
    if (m.bit !== undefined) { bit = m.bit; type = { kind: 'atomic', t: ATOMIC.BOOL }; dims = 0; if (i < segs.length) { throw cipErr(S.PATH_UNKNOWN); } break; }
    type = m.type; dims = m.dims;
    index();
  }
  return { base, type, offset: off, avail: elemSelected ? dims : (dims || 1), bit, scope };
}
const cipErr = (cip: number, ext?: number): CipError => Object.assign(new Error('cip ' + cip), { cip, ext });

/* ── the Message Router ─────────────────────────────────────────────────────────────────── */

/*
 * handleMR(ctl, buf, ctx) → Buffer (the CIP reply)
 * ctx = { cap: max reply bytes (connection size or ~504 unconnected), client }
 */
export function handleMR(ctl: Controller, buf: Buffer, ctx: MrContext): Buffer {
  let req: CipRequest;
  try { req = parseRequest(buf); } catch (e) { return reply(buf[0] || 0, cipOf(e).cip || S.PATH_SYNTAX); }
  const { service, segs, data } = req;
  try {
    const head = segs[0];
    /* Multiple Service Packet on the Message Router */
    if (service === 0x0A) {
      if (!(head?.t === 'class' && head.v === 0x02)) { return reply(service, S.PATH_UNKNOWN); }
      if (ctx.inMsp) { return reply(service, S.NOT_SUPPORTED); }   /* one inside another would nest without end */
      return msp(ctl, data, ctx);
    }
    /* tag services on symbolic / instance paths */
    if (head?.t === 'sym' || (head?.t === 'class' && head.v === 0x6B && service !== 0x55)) {
      return tagService(ctl, service, segs, data, ctx);
    }
    if (head?.t !== 'class') { return reply(service, S.PATH_SYNTAX); }
    const second = segs[1];
    const inst = second?.t === 'inst' ? second.v : null;
    const attr = segs.find((s): s is LogicalSeg => s.t === 'attr')?.v;
    switch (head.v) {
      case 0x01: return identity(ctl, service, inst, attr, data);
      case 0x64: return controllerName(ctl, service, inst);
      case 0x6B: return service === 0x55 ? listSymbols(ctl, null, inst ?? 0, data, ctx) : reply(service, S.NOT_SUPPORTED);
      case 0x6C: return template(ctl, service, inst, data, ctx);
      case 0x8B: return wallClock(ctl, service, inst, data);
      case 0xAC: return changeCounters(ctl, service, inst, data);
      case 0x02: return reply(service, S.NOT_SUPPORTED);
      default: return reply(service, S.PATH_UNKNOWN);
    }
  } catch (e) {
    const c = cipOf(e);
    if (c.cip !== undefined) { return reply(service, c.cip, c.ext ? [c.ext] : []); }
    throw e;
  }
}

function msp(ctl: Controller, data: Buffer, ctx: MrContext): Buffer {
  if (data.length < 2) { return reply(0x0A, S.NOT_ENOUGH); }
  const n = data.readUInt16LE(0);
  if (data.length < 2 + n * 2) { return reply(0x0A, S.NOT_ENOUGH); }
  const offs: number[] = [];
  for (let k = 0; k < n; k++) { offs.push(data.readUInt16LE(2 + k * 2)); }
  const replies: Buffer[] = [];
  let anyErr = false, size = 4 + 2 + n * 2;
  for (let k = 0; k < n; k++) {
    const end = k + 1 < n ? offs[k + 1] : data.length;
    const r = handleMR(ctl, data.subarray(offs[k], end), { ...ctx, cap: ctx.cap, inMsp: true });
    if (r[2] !== 0 && r[2] !== S.PARTIAL) { anyErr = true; }
    size += r.length;
    if (size > ctx.cap) { return reply(0x0A, S.TOO_LARGE); }
    replies.push(r);
  }
  const hdr = Buffer.alloc(2 + n * 2);
  hdr.writeUInt16LE(n, 0);
  let o = hdr.length;
  replies.forEach((r, k) => { hdr.writeUInt16LE(o, 2 + k * 2); o += r.length; });
  return reply(0x0A, anyErr ? S.EMBEDDED : 0, [], Buffer.concat([hdr, ...replies]));
}

/* ── tag services ───────────────────────────────────────────────────────────────────────── */

function tagService(ctl: Controller, service: number, segs: readonly Segment[], data: Buffer, ctx: MrContext): Buffer {
  /* Get Instance Attribute List on a program's symbol class: 91 "Program:X" 20 6B 2x inst */
  if (service === 0x55) {
    const [s0, s1, s2] = segs;
    if (s0?.t === 'sym' && /^Program:/i.test(s0.v) && s1?.t === 'class' && s1.v === 0x6B) {
      const prog = s0.v.slice(8);
      if (!ctl.image.hasProgram(prog)) { return reply(service, S.PATH_UNKNOWN); }
      return listSymbols(ctl, prog, s2?.t === 'inst' ? s2.v : 0, data, ctx);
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

function readTag(tgt: Target, data: Buffer, ctx: MrContext, frag: boolean): Buffer {
  const service = frag ? 0x52 : 0x4C;
  if (data.length < (frag ? 6 : 2)) { return reply(service, S.NOT_ENOUGH); }
  const n = data.readUInt16LE(0);
  const byteOff = frag ? data.readUInt32LE(2) : 0;
  if (n === 0 || n > tgt.avail) { return reply(service, S.GENERAL, [EXT.BEYOND_END]); }
  const tb = typeBytes(tgt.type);
  if (tgt.bit !== undefined) {
    if (n !== 1) { return reply(service, S.GENERAL, [EXT.BEYOND_END]); }
    const on = (tgt.base.buf[tgt.offset]! >> tgt.bit) & 1;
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

type TypeCode = { struct: true; handle: number; len: number } | { struct: false; code: number; len: number };

function parseTypeBytes(data: Buffer): TypeCode | null {
  if (data.length < 2) { return null; }
  if (data[0] === 0xA0) { if (data.length < 4) { return null; } return { struct: true, handle: data.readUInt16LE(2), len: 4 }; }
  return { struct: false, code: data.readUInt16LE(0), len: 2 };
}

function typeMatches(tgt: Target, tb: TypeCode): boolean {
  if (tgt.type.kind === 'struct') { return tb.struct && tb.handle === tgt.type.udt.handle; }
  if (tb.struct) { return false; }
  if (tgt.type.t.code === tb.code) { return true; }
  if (tgt.type.t.name === 'DWORD' && tb.code === ATOMIC.DINT.code) { return true; }   /* BOOL array words written as DINT */
  return false;
}

function writeTag(ctl: Controller, tgt: Target, data: Buffer, frag: boolean): Buffer {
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
    b[tgt.offset] = payload[0] ? b[tgt.offset]! | (1 << tgt.bit) : b[tgt.offset]! & ~(1 << tgt.bit);
    return reply(service, ctl.memoryWritten(tgt.base, tgt.offset, tgt.offset + 1) ? S.OK : S.BAD_PARAM);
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
  return reply(service, ctl.memoryWritten(tgt.base, start, start + payload.length) ? S.OK : S.BAD_PARAM);
}

function rmw(ctl: Controller, tgt: Target, data: Buffer): Buffer {
  if (tgt.base.access === 2) { return reply(0x4E, S.PRIVILEGE); }
  if (data.length < 2) { return reply(0x4E, S.NOT_ENOUGH); }
  const size = data.readUInt16LE(0);
  if (![1, 2, 4, 8, 12].includes(size) || data.length < 2 + size * 2) { return reply(0x4E, S.BAD_PARAM); }
  const off = tgt.offset;
  let elemSize: number;
  if (tgt.bit !== undefined) { elemSize = 1; }
  else if (tgt.type.kind === 'atomic' && !['REAL', 'LREAL', 'BOOL'].includes(tgt.type.t.name)) { elemSize = tgt.type.t.size; }
  else { return reply(0x4E, S.BAD_PARAM); }
  if (size > elemSize) { return reply(0x4E, S.BAD_PARAM); }
  const or = data.subarray(2, 2 + size), and = data.subarray(2 + size, 2 + size * 2);
  const b = tgt.base.buf;
  for (let k = 0; k < size; k++) { b[off + k] = (b[off + k]! | or[k]!) & and[k]!; }
  return reply(0x4E, ctl.memoryWritten(tgt.base, off, off + size) ? S.OK : S.BAD_PARAM);
}

/* ── Symbol object 0x6B: Get Instance Attribute List ────────────────────────────────────── */

const SYM_ATTRS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

export function symbolType(x: SymbolEntry): number {
  if (x.system === true) { return x.typeWord; }
  const dimsBits = x.dims ? 0x2000 : 0;
  if (x.type.kind === 'struct') { return 0x8000 | (x.type.udt.instance & 0x0FFF) | dimsBits; }
  return x.type.t.code | dimsBits;
}

function encodeSymbolAttr(x: SymbolEntry, a: number): Buffer {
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

function listSymbols(ctl: Controller, scope: string | null, start: number, data: Buffer, ctx: MrContext): Buffer {
  const attrs = attrIds(data);
  if (attrs.some(a => !SYM_ATTRS.has(a))) { return reply(0x55, S.ATTR_NOT_SUPPORTED); }
  const syms = ctl.image.symbols(scope).filter(x => x.instance >= start);
  const room = Math.min(ctx.cap, 4000) - 8;
  const out: Buffer[] = [];
  let size = 0, status = 0;
  for (const x of syms) {
    const rec = Buffer.concat([u32(x.instance), ...attrs.map(a => encodeSymbolAttr(x, a))]);
    if (size + rec.length > room) { status = S.PARTIAL; break; }
    out.push(rec); size += rec.length;
  }
  return reply(0x55, status, [], Buffer.concat(out));
}
const u32 = (v: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
const u16 = (v: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xFFFF); return b; };

/* ── Get Attribute List helpers ─────────────────────────────────────────────────────────── */

/* the attribute ids a request lists: a count, then that many ids */
function attrIds(data: Buffer): number[] {
  const n = data.length < 2 ? 0 : data.readUInt16LE(0);
  if (data.length < 2 + n * 2) { throw cipErr(S.NOT_ENOUGH); }
  return Array.from({ length: n }, (_, k) => data.readUInt16LE(2 + k * 2));
}

function attrList(service: number, data: Buffer, encode: (id: number) => Buffer | null): Buffer {
  const ids = attrIds(data);
  const parts = [u16(ids.length)];
  let bad = false;
  for (const id of ids) {
    const v = encode(id);
    if (v === null) { parts.push(u16(id), u16(S.ATTR_NOT_SUPPORTED)); bad = true; } else { parts.push(u16(id), u16(0), v); }
  }
  return reply(service, bad ? S.ATTR_LIST : 0, [], Buffer.concat(parts));
}

/* ── Template object 0x6C ───────────────────────────────────────────────────────────────── */

function template(ctl: Controller, service: number, inst: number | null, data: Buffer, ctx: MrContext): Buffer {
  const t = ctl.image.templates.get(inst as number);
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

export function identityBody(id: Identity): Buffer {
  const name = Buffer.from(id.productName, 'latin1');
  const b = Buffer.alloc(15 + name.length);
  b.writeUInt16LE(id.vendorId, 0); b.writeUInt16LE(id.deviceType, 2); b.writeUInt16LE(id.productCode, 4);
  b[6] = id.major ?? 0; b[7] = id.minor ?? 0; b.writeUInt16LE(id.status, 8); b.writeUInt32LE(id.serial >>> 0, 10);
  b[14] = name.length; name.copy(b, 15);
  return b;
}

function identityAttr(id: Identity, attr: number | undefined): Buffer | null {
  switch (attr) {
    case 1: return u16(id.vendorId);
    case 2: return u16(id.deviceType);
    case 3: return u16(id.productCode);
    case 4: return Buffer.from([id.major ?? 0, id.minor ?? 0]);
    case 5: return u16(id.status);
    case 6: return u32(id.serial);
    case 7: { const n = Buffer.from(id.productName, 'latin1'); return Buffer.concat([Buffer.from([n.length]), n]); }
    default: return null;
  }
}

function identity(ctl: Controller, service: number, inst: number | null, attr: number | undefined, data: Buffer): Buffer {
  if (inst !== 1) { return reply(service, S.PATH_UNKNOWN); }
  const id = ctl.identity();
  if (service === 0x01) { return reply(service, 0, [], identityBody(id)); }
  if (service === 0x03) { return attrList(service, data, a => identityAttr(id, a)); }
  if (service === 0x0E) {
    const v = identityAttr(id, attr);
    return v ? reply(service, 0, [], v) : reply(service, S.ATTR_NOT_SUPPORTED);
  }
  return reply(service, S.NOT_SUPPORTED);
}

function controllerName(ctl: Controller, service: number, inst: number | null): Buffer {
  if (inst !== 1) { return reply(service, S.PATH_UNKNOWN); }
  if (service !== 0x01) { return reply(service, S.NOT_SUPPORTED); }
  const n = Buffer.from(ctl.controllerName(), 'latin1');
  return reply(service, 0, [], Buffer.concat([u16(n.length), n]));
}

function changeCounters(ctl: Controller, service: number, inst: number | null, data: Buffer): Buffer {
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

const MAX_CLOCK_MS = Date.UTC(10000, 0);   /* the clock's year has four digits */

function wallClock(ctl: Controller, service: number, inst: number | null, data: Buffer): Buffer {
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
    let bad = false;
    const set = (id: number, ms: number): void => {
      const ok = ms >= 0 && ms < MAX_CLOCK_MS;   /* false for NaN too */
      if (ok) { ctl.clockOffsetMs = ms - Date.now(); } else { bad = true; }
      parts.push(u16(id), u16(ok ? S.OK : S.BAD_VALUE));
    };
    for (let k = 0; k < n; k++) {
      if (o + 2 > data.length) { return reply(service, S.NOT_ENOUGH); }
      const id = data.readUInt16LE(o); o += 2;
      if (id === 6 && o + 8 <= data.length) { set(id, Number(data.readBigUInt64LE(o) / 1000n)); o += 8; }
      else if (id === 0x0A && o + 1 <= data.length) { o += 1; parts.push(u16(id), u16(0)); }
      else if (id === 5 && o + 28 <= data.length) {
        const v = (k2: number): number => data.readInt32LE(o + k2 * 4);
        set(id, Date.UTC(v(0), v(1) - 1, v(2), v(3), v(4), v(5), Math.floor(v(6) / 1000))); o += 28;
      } else { parts.push(u16(id), u16(S.ATTR_NOT_SUPPORTED)); return reply(service, S.ATTR_LIST, [], Buffer.concat(parts)); }
    }
    return reply(service, bad ? S.ATTR_LIST : S.OK, [], Buffer.concat(parts));
  }
  return reply(service, S.NOT_SUPPORTED);
}

export { BY_CODE, STRING_HANDLE } from '../logix/types.ts';
