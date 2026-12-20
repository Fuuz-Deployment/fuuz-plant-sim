/*
 * encoding.ts — Modbus register encodings of a PLC-style server (PROTOCOL.md §3).
 *
 *   int16 / uint16      one register
 *   int32 / uint32 / float32   two registers; order 'lowFirst' (CDAB, the default here) or 'highFirst' (ABCD)
 *   string              ceil(length / 2) registers, 2 characters per register, first character in the HIGH byte
 * Bytes inside a register are always big-endian (Modbus).
 */

export const WORDS: Record<string, number> = { int16: 1, uint16: 1, int32: 2, uint32: 2, float32: 2 };
export const REGISTER_TYPES = ['int16', 'uint16', 'int32', 'uint32', 'float32', 'string'] as const;
export type RegisterType = typeof REGISTER_TYPES[number];
export const isRegisterType = (t: unknown): t is RegisterType => (REGISTER_TYPES as readonly unknown[]).includes(t);
export const wordsOf = (type: string, length?: unknown): number => (type === 'string' ? Math.max(1, Math.ceil((+(length as number) || 2) / 2)) : (WORDS[type] || 1));

/* Modbus request limits (Modbus Application Protocol V1.1b3 §6). */
export const LIMITS = { readBits: 2000, readWords: 125, writeBits: 1968, writeWords: 123 };

export interface EncodeOptions { lowFirst?: boolean; length?: number; scale?: number }

const f32 = new DataView(new ArrayBuffer(4));
const num = (v: unknown): number => (typeof v === 'number' ? v : (typeof v === 'boolean' ? (v ? 1 : 0) : (Number.isFinite(+(v as number)) ? +(v as number) : 0)));
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : (v > hi ? hi : v));

function split32(u32: number, lowFirst: boolean): number[] { const hi = (u32 >>> 16) & 0xFFFF, lo = u32 & 0xFFFF; return lowFirst ? [lo, hi] : [hi, lo]; }
function join32(w: readonly number[], lowFirst: boolean): number { const a = w[0] ?? 0, b = w[1] ?? 0; return lowFirst ? (((b & 0xFFFF) << 16) | (a & 0xFFFF)) >>> 0 : (((a & 0xFFFF) << 16) | (b & 0xFFFF)) >>> 0; }

/* One value → its registers. scale multiplies before integer rounding (value × scale on the wire). The type may be
   any string (a register tag's type or its data type's default); an unknown one encodes as one zero word. */
export function encode(type: string, value: unknown, { lowFirst = true, length = 2, scale = 1 }: EncodeOptions = {}): number[] {
  switch (type) {
    case 'int16': return [clamp(Math.round(num(value) * scale), -32768, 32767) & 0xFFFF];
    case 'uint16': return [clamp(Math.round(num(value) * scale), 0, 65535)];
    case 'int32': { const v = Math.round(num(value) * scale); return split32(clamp(Number.isFinite(v) ? v : 0, -2147483648, 2147483647) >>> 0, lowFirst); }
    case 'uint32': { const v = Math.round(num(value) * scale); return split32(clamp(Number.isFinite(v) ? v : 0, 0, 4294967295) >>> 0, lowFirst); }
    case 'float32': { f32.setFloat32(0, num(value)); return split32(f32.getUint32(0), lowFirst); }
    case 'string': {
      const n = wordsOf('string', length);
      const s = String(value ?? '');
      const out: number[] = new Array<number>(n).fill(0);
      for (let i = 0; i < n * 2 && i < s.length; i++) { const c = s.charCodeAt(i) & 0xFF; out[i >> 1]! |= (i & 1) ? c : c << 8; }
      return out;
    }
  }
  return [0];
}

export function decode(type: string, w: readonly number[], { lowFirst = true, scale = 1 }: EncodeOptions = {}): number | string {
  switch (type) {
    case 'int16': { const v = (w[0] ?? 0) & 0xFFFF; return (v >= 0x8000 ? v - 0x10000 : v) / scale; }
    case 'uint16': return ((w[0] ?? 0) & 0xFFFF) / scale;
    case 'int32': return (join32(w, lowFirst) | 0) / scale;
    case 'uint32': return join32(w, lowFirst) / scale;
    case 'float32': { f32.setUint32(0, join32(w, lowFirst)); return f32.getFloat32(0); }
    case 'string': {
      let s = '';
      for (const x of w) { const a = (x >> 8) & 0xFF, b = x & 0xFF; if (a) { s += String.fromCharCode(a); } if (b) { s += String.fromCharCode(b); } }
      return s;
    }
  }
  return 0;
}
