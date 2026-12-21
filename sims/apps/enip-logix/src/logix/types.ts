/*
 * types.ts — Logix atomic types, their CIP codes, sizes and little-endian codecs, plus the
 * predefined STRING structure.
 *
 * Codes [PROTOCOL.md §6]: C1 BOOL, C2 SINT, C3 INT, C4 DINT, C5 LINT, C6 USINT, C7 UINT, C8 UDINT,
 * C9 ULINT, CA REAL, CB LREAL, D3 DWORD (the storage of BOOL arrays).
 */

export type AtomicName = 'BOOL' | 'SINT' | 'INT' | 'DINT' | 'LINT' | 'USINT' | 'UINT' | 'UDINT' | 'ULINT' | 'REAL' | 'LREAL' | 'DWORD';
export interface Atomic { name: AtomicName; code: number; size: number; align: number; ch: string }

export const ATOMIC: Readonly<Record<AtomicName, Atomic>> = {
  BOOL:  { name: 'BOOL', code: 0xC1, size: 1, align: 1, ch: 'A' },
  SINT:  { name: 'SINT', code: 0xC2, size: 1, align: 1, ch: 'B' },
  INT:   { name: 'INT', code: 0xC3, size: 2, align: 2, ch: 'C' },
  DINT:  { name: 'DINT', code: 0xC4, size: 4, align: 4, ch: 'E' },
  LINT:  { name: 'LINT', code: 0xC5, size: 8, align: 8, ch: 'F' },
  USINT: { name: 'USINT', code: 0xC6, size: 1, align: 1, ch: 'B' },
  UINT:  { name: 'UINT', code: 0xC7, size: 2, align: 2, ch: 'C' },
  UDINT: { name: 'UDINT', code: 0xC8, size: 4, align: 4, ch: 'E' },
  ULINT: { name: 'ULINT', code: 0xC9, size: 8, align: 8, ch: 'F' },
  REAL:  { name: 'REAL', code: 0xCA, size: 4, align: 4, ch: 'H' },
  LREAL: { name: 'LREAL', code: 0xCB, size: 8, align: 8, ch: 'I' },
  DWORD: { name: 'DWORD', code: 0xD3, size: 4, align: 4, ch: 'E' }
};
/* the atomic type named exactly `name` (callers pass it upper-cased), or undefined */
export const atomicOf = (name: string): Atomic | undefined => (Object.hasOwn(ATOMIC, name) ? ATOMIC[name as AtomicName] : undefined);
export const BY_CODE: ReadonlyMap<number, Atomic> = new Map(Object.values(ATOMIC).map(t => [t.code, t]));

/* STRING is a predefined structure: handle / template instance 0x0FCE, LEN DINT @0, DATA SINT[82] @4, 88 bytes. */
export const STRING_HANDLE = 0x0FCE;
export const STRING_LEN = 82;

/* Default Logix type for a core dataType. */
export const DEFAULT_TYPE: Readonly<Record<string, string>> = {
  bool: 'BOOL', int8: 'SINT', int16: 'INT', int32: 'DINT', int64: 'LINT',
  uint8: 'USINT', uint16: 'UINT', uint32: 'UDINT', uint64: 'ULINT',
  float32: 'REAL', float64: 'LREAL', string: 'STRING', datetime: 'LINT'
};

export function writeAtomic(buf: Buffer, off: number, t: Atomic, v: unknown): void {
  switch (t.name) {
    case 'BOOL': buf[off] = v ? 0xFF : 0x00; return;
    case 'SINT': buf.writeInt8(clampInt(v, -128, 127), off); return;
    case 'USINT': buf.writeUInt8(clampInt(v, 0, 255), off); return;
    case 'INT': buf.writeInt16LE(clampInt(v, -32768, 32767), off); return;
    case 'UINT': buf.writeUInt16LE(clampInt(v, 0, 65535), off); return;
    case 'DINT': buf.writeInt32LE(clampInt(v, -2147483648, 2147483647), off); return;
    case 'UDINT': case 'DWORD': buf.writeUInt32LE(clampInt(v, 0, 4294967295) >>> 0, off); return;
    case 'LINT': buf.writeBigInt64LE(toBig(v), off); return;
    case 'ULINT': { let b = toBig(v); if (b < 0n) { b = 0n; } buf.writeBigUInt64LE(b, off); return; }
    case 'REAL': buf.writeFloatLE(Number(v), off); return;
    case 'LREAL': buf.writeDoubleLE(Number(v), off); return;
  }
}

export function readAtomic(buf: Buffer, off: number, t: Atomic): number | boolean {
  switch (t.name) {
    case 'BOOL': return buf[off] !== 0;
    case 'SINT': return buf.readInt8(off);
    case 'USINT': return buf.readUInt8(off);
    case 'INT': return buf.readInt16LE(off);
    case 'UINT': return buf.readUInt16LE(off);
    case 'DINT': return buf.readInt32LE(off);
    case 'UDINT': case 'DWORD': return buf.readUInt32LE(off);
    case 'LINT': return Number(buf.readBigInt64LE(off));
    case 'ULINT': return Number(buf.readBigUInt64LE(off));
    case 'REAL': return buf.readFloatLE(off);
    case 'LREAL': return buf.readDoubleLE(off);
  }
  return 0;
}

export function writeString(buf: Buffer, off: number, s: unknown): void {
  const str = String(s ?? '').slice(0, STRING_LEN);
  buf.fill(0, off, off + 88);
  buf.writeInt32LE(str.length, off);
  buf.write(str, off + 4, 'latin1');
}

export function readString(buf: Buffer, off: number): string {
  const n = Math.max(0, Math.min(STRING_LEN, buf.readInt32LE(off)));
  return buf.toString('latin1', off + 4, off + 4 + n);
}

function clampInt(v: unknown, lo: number, hi: number): number {
  let n = typeof v === 'boolean' ? (v ? 1 : 0) : Math.round(Number(v));
  if (!Number.isFinite(n)) { n = 0; }
  return n < lo ? lo : (n > hi ? hi : n);
}

function toBig(v: unknown): bigint {
  if (typeof v === 'bigint') { return v; }
  const n = Math.round(Number(v));
  return BigInt(Number.isFinite(n) ? n : 0);
}

/* A 16-bit CRC (CCITT) — the structure handle Logix puts in "A0 02 <handle>" is CRC-like. */
export function crc16(str: string): number {
  let c = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    c ^= str.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++) { c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF; }
  }
  return c || 0x1234;
}
