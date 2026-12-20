/*
 * ABAP values on the classic RFC wire (Unicode partner, code page 4103 = UTF-16LE) and the
 * metadata rows a client reads before it calls: RFC_GET_FUNCTION_INTERFACE's PARAMS (RFC_FUNINT)
 * and DDIF_FIELDINFO_GET's X030L_WA / DFIES_TAB, generated from the simulator's own DDIC
 * (src/ecc/ddic.mjs) so every structure has one binary layout on both sides of a call.
 *
 * The byte positions the client reads (RFC_FUNINT columns, the DFIES and X030L offsets, packed
 * decimal and integer encodings) follow what open-rfc v0.2.6 decodes (Apache-2.0, see NOTICE:
 * src/protocol/classic-rfc.ts, src/metadata/ddif-fieldinfo.ts, src/values/classic-structure.ts,
 * src/values/packed-decimal.ts). The code is our own.
 *
 * Engine values are node-rfc shaped (see src/ecc/abap.mjs): C / N / D / T strings, P decimal
 * strings, I numbers.
 */

import type { Field, Value } from '../ecc/ddic.ts';

/* one field of a structure's wire layout */
export interface LayoutField { f: Field; exid: string; offset: number; bytes: number }
export interface Layout { name: string; src: readonly Field[]; fields: LayoutField[]; length: number }

/* CHAR n as n UTF-16 code units, blank padded (too long a value is cut, as a MOVE would) */
export function charBytes(s: unknown, n: number): Buffer {
  const v = String(s ?? '').slice(0, n).padEnd(n, ' ');
  return Buffer.from(v, 'utf16le');
}
export const charText = (b: Buffer): string => b.toString('utf16le');

/* ABAP type P: 2·bytes−1 digits and a sign nibble (C +, D −) */
export const packedBytes = (len: number): number => Math.floor(len / 2) + 1;
export function encodePacked(value: unknown, bytes: number, dec: number): Buffer {
  let s = String(value ?? '').trim();
  if (s === '') { s = '0'; }
  let neg = false;
  if (s[0] === '-' || s[0] === '+') { neg = s[0] === '-'; s = s.slice(1); }
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m) { throw new Error(`'${String(value)}' is not a decimal number`); }
  let frac = (m[2] || '').padEnd(dec, '0');
  if (frac.length > dec) { frac = frac.slice(0, dec); }
  let digits = ((m[1] || '0') + frac).replace(/^0+(?=\d)/, '');
  const cap = bytes * 2 - 1;
  if (digits.length > cap) { throw new Error(`${String(value)} overflows packed ${bytes} bytes`); }
  if (!/[1-9]/.test(digits)) { neg = false; }
  const nib = digits.padStart(cap, '0') + (neg ? 'D' : 'C');
  return Buffer.from(nib, 'hex');
}
export function decodePacked(b: Buffer, dec: number): string {
  const hex = b.toString('hex').toUpperCase();
  if (/^0+$/.test(hex)) { return dec ? `0.${'0'.repeat(dec)}` : '0'; }
  const digits = hex.slice(0, -1), sign = hex.slice(-1);
  if (!/^\d+$/.test(digits)) { throw new Error('packed number contains a non-decimal nibble'); }
  const neg = sign === 'B' || sign === 'D';
  const int = (dec ? digits.slice(0, -dec) : digits).replace(/^0+(?=\d)/, '') || '0';
  const out = dec ? `${int}.${digits.slice(-dec)}` : int;
  return neg && /[1-9]/.test(digits) ? `-${out}` : out;
}

/* ── field layout ───────────────────────────────────────────────────────────────────────────── */
/* RFC type (EXID), bytes in a Unicode structure, alignment and the RFC_FUNINT length of a scalar */
export function wireType(f: Field): { exid: string; bytes: number; align: number; funLen: number } {
  switch (f.type) {
    case 'C': return { exid: 'C', bytes: 2 * f.len, align: 2, funLen: f.len };
    case 'N': return { exid: 'N', bytes: 2 * f.len, align: 2, funLen: f.len };
    case 'D': return { exid: 'D', bytes: 16, align: 2, funLen: 8 };
    case 'T': return { exid: 'T', bytes: 12, align: 2, funLen: 6 };
    case 'P': { const n = packedBytes(f.len); return { exid: 'P', bytes: n, align: 1, funLen: n }; }
    case 'I': return { exid: 'I', bytes: 4, align: 4, funLen: 4 };
    case 'X': return { exid: 'X', bytes: f.len, align: 1, funLen: f.len };
    default: throw new Error(`type ${f.type as string} has no RFC mapping`);
  }
}

const layouts = new Map<string, Layout>();
/* a structure's binary layout: { fields: [{ f, exid, offset, bytes }], length } */
export function layout(name: string, fields: readonly Field[]): Layout {
  const hit = layouts.get(name);
  if (hit && hit.src === fields) { return hit; }
  let off = 0, maxAlign = 1;
  const out = fields.map(f => {
    const w = wireType(f);
    off = Math.ceil(off / w.align) * w.align;
    maxAlign = Math.max(maxAlign, w.align);
    const r: LayoutField = { f, exid: w.exid, offset: off, bytes: w.bytes };
    off += w.bytes;
    return r;
  });
  const L = { name, src: fields, fields: out, length: Math.ceil(off / maxAlign) * maxAlign };
  layouts.set(name, L);
  return L;
}

/* one value in its field's wire form (engine value -> bytes) */
export function encodeValue(f: Field, v: unknown): Buffer {
  switch (f.type) {
    case 'C': return charBytes(v, f.len);
    case 'N': { const s = String(v ?? '').replace(/\s+/g, ''); return charBytes(s === '' ? '0'.repeat(f.len) : s.padStart(f.len, '0').slice(-f.len), f.len); }
    case 'D': { const s = String(v ?? ''); return charBytes(/^\d{8}$/.test(s) ? s : '00000000', 8); }
    case 'T': { const s = String(v ?? ''); return charBytes(/^\d{6}$/.test(s) ? s : '000000', 6); }
    case 'P': return encodePacked(v, packedBytes(f.len), f.dec);
    case 'I': { const b = Buffer.alloc(4); b.writeInt32LE(Math.trunc(+(v as number) || 0)); return b; }
    case 'X': { const b = Buffer.alloc(f.len); Buffer.from(String(v ?? ''), 'hex').copy(b); return b; }
    default: throw new Error(`type ${f.type as string} has no RFC mapping`);
  }
}

/* bytes -> the engine's (node-rfc) value */
export function decodeValue(f: Field, b: Buffer): Value {
  switch (f.type) {
    case 'C': return charText(b).replace(/\s+$/, '');
    case 'N': return charText(b).replace(/\s+$/, '');
    case 'D': { const s = charText(b); return /^\s*$/.test(s) ? '' : s; }
    case 'T': { const s = charText(b); return /^\s*$/.test(s) ? '' : s; }
    case 'P': return decodePacked(b, f.dec);
    case 'I': return b.readInt32LE(0);
    case 'X': return b.toString('hex').toUpperCase();
    default: throw new Error(`type ${f.type as string} has no RFC mapping`);
  }
}

export function encodeStruct(L: Layout, obj: unknown = {}): Buffer {
  const b = Buffer.alloc(L.length);
  L.fields.forEach((x, i) => {
    encodeValue(x.f, (obj as Readonly<Record<string, unknown>> | null | undefined)?.[x.f.name]).copy(b, x.offset);
    /* the alignment gap after a character field holds blanks (NUMC: zeros), others binary zero */
    const end = x.offset + x.bytes, next = L.fields[i + 1]?.offset ?? L.length;
    if ((x.exid === 'C' || x.exid === 'N') && next > end) { Buffer.from((x.exid === 'C' ? ' ' : '0').repeat((next - end) / 2), 'utf16le').copy(b, end); }
  });
  return b;
}

export function decodeStruct(L: Layout, b: Buffer): Record<string, Value> {
  if (b.length < L.length) { const full = Buffer.alloc(L.length); b.copy(full); b = full; }
  const out: Record<string, Value> = {};
  for (const x of L.fields) { out[x.f.name] = decodeValue(x.f, b.subarray(x.offset, x.offset + x.bytes)); }
  return out;
}

/* ── RFC_GET_FUNCTION_INTERFACE: PARAMS rows (RFC_FUNINT) ───────────────────────────────────── */
export const FUNINT_ROW = 404;
export const RSEXC_ROW = 62;

export interface FunintSpec { cls: string; name: string; tab?: string; field?: string; exid?: string; pos?: number; off?: number; len?: number; dec?: number; dflt?: string; text?: string; optional?: boolean }
export function funintRow({ cls, name, tab = '', field = '', exid = '', pos = 0, off = 0, len = 0, dec = 0, dflt = '', text = '', optional = false }: FunintSpec): Buffer {
  const b = Buffer.alloc(FUNINT_ROW);
  charBytes(cls, 1).copy(b, 0);
  charBytes(name, 30).copy(b, 2);
  charBytes(tab, 30).copy(b, 62);
  charBytes(field, 30).copy(b, 122);
  charBytes(exid, 1).copy(b, 182);
  b.writeInt32LE(pos, 184); b.writeInt32LE(off, 188); b.writeInt32LE(len, 192); b.writeInt32LE(dec, 196);
  charBytes(dflt, 21).copy(b, 200);
  charBytes(text, 79).copy(b, 242);
  charBytes(optional ? 'X' : '', 1).copy(b, 400);
  charBytes('', 1).copy(b, 402);
  return b;
}

/* ── DDIF_FIELDINFO_GET: X030L_WA and DFIES_TAB rows ─────────────────────────────────────────── */
export const DFIES_ROW = 1074;
const X030L_LEN = 256;

export function x030l(name: string, L: Layout): Buffer {
  const b = Buffer.alloc(X030L_LEN);
  charBytes(name, 30).copy(b, 0);
  b.writeUInt16BE(L.fields.length, 162);
  b.writeUInt32BE(L.length, 164);
  charBytes('S', 1).copy(b, 172);
  b[248] = 2;
  return b;
}

export function dfiesRow(name: string, x: LayoutField, pos: number): Buffer {
  const b = Buffer.from(' '.repeat(DFIES_ROW / 2), 'utf16le');
  const put = (off: number, chars: number, s: unknown): number => charBytes(s, chars).copy(b, off);
  const num = (off: number, chars: number, n: number): number => put(off, chars, String(n).padStart(chars, '0'));
  put(0, 30, name);
  put(60, 30, x.f.name);
  num(122, 4, pos);
  num(130, 6, x.offset);
  num(334, 6, x.bytes);
  num(358, 6, x.f.dec || 0);
  put(378, 1, x.exid);
  put(1072, 1, 'E');
  return b;
}
