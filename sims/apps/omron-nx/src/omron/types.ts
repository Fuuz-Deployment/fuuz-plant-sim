/*
 * types.ts — Omron controller data types (IEC 61131-3 as Sysmac Studio / CX-Programmer name them).
 *
 *   ua      the OPC UA built-in type the simulator publishes the type as. TIME → Double (ms) and
 *           enumerations → Int32.
 *   words   16-bit words the type occupies at an AT address, lower word at the lower address.
 *   core    the core dataTypes a tag of this Omron type may have.
 */
import type { Tag } from '@fuuz-sims/sdk';

/* the OPC UA built-in types the Omron types are published as (names of node-opcua's DataType) */
export type UaTypeName = 'Boolean' | 'SByte' | 'Byte' | 'Int16' | 'UInt16' | 'Int32' | 'UInt32' | 'Int64' | 'UInt64' | 'Float' | 'Double' | 'DateTime' | 'String';
export interface OmronType { ua: UaTypeName; words: number; core: string[] }

export const OMRON_TYPES: Readonly<Record<string, OmronType>> = {
  BOOL:  { ua: 'Boolean', words: 0, core: ['bool'] },
  SINT:  { ua: 'SByte',   words: 1, core: ['int8', 'int16'] },
  USINT: { ua: 'Byte',    words: 1, core: ['uint8', 'uint16'] },
  BYTE:  { ua: 'Byte',    words: 1, core: ['uint8', 'uint16'] },
  INT:   { ua: 'Int16',   words: 1, core: ['int16', 'int8'] },
  UINT:  { ua: 'UInt16',  words: 1, core: ['uint16', 'uint8'] },
  WORD:  { ua: 'UInt16',  words: 1, core: ['uint16', 'uint8'] },
  DINT:  { ua: 'Int32',   words: 2, core: ['int32', 'int16'] },
  UDINT: { ua: 'UInt32',  words: 2, core: ['uint32', 'uint16'] },
  DWORD: { ua: 'UInt32',  words: 2, core: ['uint32', 'uint16'] },
  LINT:  { ua: 'Int64',   words: 4, core: ['int64', 'int32'] },
  ULINT: { ua: 'UInt64',  words: 4, core: ['uint64', 'uint32'] },
  LWORD: { ua: 'UInt64',  words: 4, core: ['uint64', 'uint32'] },
  REAL:  { ua: 'Float',   words: 2, core: ['float32'] },
  LREAL: { ua: 'Double',  words: 4, core: ['float64', 'float32'] },
  TIME:  { ua: 'Double',  words: 4, core: ['int32', 'int64', 'float64', 'uint32'] },
  DATE_AND_TIME: { ua: 'DateTime', words: 4, core: ['datetime'] },
  DATE:  { ua: 'DateTime', words: 4, core: ['datetime'] },
  TIME_OF_DAY: { ua: 'DateTime', words: 4, core: ['datetime'] },
  STRING: { ua: 'String', words: 0, core: ['string'] },
  ENUM:  { ua: 'Int32',   words: 1, core: ['int16', 'int32', 'uint16'] }
};

/* an Omron type name of the table (own keys only: 'toString' is not one) */
export const isOmronType = (t: unknown): t is string => typeof t === 'string' && Object.hasOwn(OMRON_TYPES, t);

const DEFAULT_TYPE: Readonly<Record<string, string>> = {
  bool: 'BOOL', int8: 'SINT', uint8: 'USINT', int16: 'INT', uint16: 'UINT', int32: 'DINT', uint32: 'UDINT', int64: 'LINT', uint64: 'ULINT',
  float32: 'REAL', float64: 'LREAL', string: 'STRING', datetime: 'DATE_AND_TIME'
};

/* the default Omron type for a core dataType */
export function defaultOmronType(dataType: string): string {
  return DEFAULT_TYPE[dataType] || 'INT';
}

/* the two areas the Modbus server maps */
export type Area = 'D' | 'W';
export interface AtAddress { area: Area; word: number; bit: number | null }

/*
 * AT addresses in memory used for CJ-series Units, the two areas the Modbus server maps:
 *   'D100'      DM Area word 100           (holding register 100)
 *   'D100.05'   bit 5 of D100              (BOOL only; holding register 100 bit 5)
 *   'W3.07'     bit 7 of Work Area word 3  (BOOL only; coil 3·16 + 7 = 55)
 *   'W3'        Work Area word 3           (not on Modbus: coils are W bits)
 * Bits are written two-digit as CX-Programmer / Sysmac Studio show them (W3.07); W3.7 is accepted.
 */
export function parseAt(at: unknown): AtAddress | null {
  const m = /^\s*%?([DW])(\d{1,5})(?:\.(\d{1,2}))?\s*$/i.exec(String(at ?? ''));
  if (!m) { return null; }
  const bit = m[3] === undefined ? null : +m[3];
  if (bit !== null && bit > 15) { return null; }
  return { area: (m[1] as string).toUpperCase() as Area, word: +(m[2] as string), bit };
}

export const formatAt = (area: string, word: number, bit?: number | null): string => `${area}${word}${bit === null || bit === undefined ? '' : '.' + String(bit).padStart(2, '0')}`;

/* the Omron type of a tag: address.type, or the default for its dataType */
export const omronTypeOf = (tag: Tag): string => (tag.address?.['type'] as string | undefined) || defaultOmronType(tag.dataType);

/* words a tag occupies at its AT address (arrays: consecutive elements) */
export function wordsOfTag(tag: Tag): number {
  const t = OMRON_TYPES[omronTypeOf(tag)];
  return (t?.words || 0) * (tag.arrayLength || 1);
}

/* ── encode / decode: one value ↔ its words, lower word first (Omron memory order) ──────────── */

const f32 = new DataView(new ArrayBuffer(8));
const num = (v: unknown): number => (typeof v === 'number' ? v : (typeof v === 'boolean' ? (v ? 1 : 0) : (Number.isFinite(Number(v)) ? Number(v) : 0)));
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : (v > hi ? hi : v));

export function encodeWords(type: string, value: unknown): number[] {
  const v = num(value);
  switch (type) {
    case 'SINT': case 'INT': case 'ENUM': return [clamp(Math.round(v), -32768, 32767) & 0xFFFF];
    case 'USINT': case 'BYTE': case 'UINT': case 'WORD': return [clamp(Math.round(v), 0, 65535)];
    case 'DINT': { const x = clamp(Math.round(v), -2147483648, 2147483647) >>> 0; return [x & 0xFFFF, x >>> 16]; }
    case 'UDINT': case 'DWORD': { const x = clamp(Math.round(v), 0, 4294967295) >>> 0; return [x & 0xFFFF, x >>> 16]; }
    case 'REAL': { f32.setFloat32(0, v); const x = f32.getUint32(0); return [x & 0xFFFF, x >>> 16]; }
    case 'LREAL': case 'TIME': case 'LINT': case 'ULINT': case 'LWORD': case 'DATE_AND_TIME': case 'DATE': case 'TIME_OF_DAY': {
      let big: bigint;
      if (type === 'LREAL') { f32.setFloat64(0, v); big = f32.getBigUint64(0); }
      else if (type === 'TIME') { big = BigInt.asUintN(64, BigInt(Math.round(v)) * 1000000n); }                       /* ns */
      else if (type.startsWith('DATE') || type === 'TIME_OF_DAY') { big = BigInt.asUintN(64, BigInt(Math.round(v)) * 1000000n); }  /* ns since 1970 */
      else { big = BigInt.asUintN(64, BigInt(Math.round(v))); }
      return [0, 1, 2, 3].map(i => Number((big >> BigInt(16 * i)) & 0xFFFFn));
    }
  }
  return [0];
}

/* w[i] of a short word list is undefined, which the bit operations below read as 0 (as before) */
export function decodeWords(type: string, w: readonly number[]): number {
  const at = (i: number): number => w[i] ?? 0;
  switch (type) {
    case 'SINT': case 'INT': case 'ENUM': { const x = at(0) & 0xFFFF; return x >= 0x8000 ? x - 0x10000 : x; }
    case 'USINT': case 'BYTE': case 'UINT': case 'WORD': return at(0) & 0xFFFF;
    case 'DINT': return ((at(1) << 16) | (at(0) & 0xFFFF)) | 0;
    case 'UDINT': case 'DWORD': return (((at(1) & 0xFFFF) << 16) | (at(0) & 0xFFFF)) >>> 0;
    case 'REAL': { f32.setUint32(0, (((at(1) & 0xFFFF) << 16) | (at(0) & 0xFFFF)) >>> 0); return f32.getFloat32(0); }
    default: {
      let big = 0n;
      for (let i = 3; i >= 0; i--) { big = (big << 16n) | BigInt(at(i) & 0xFFFF); }
      if (type === 'LREAL') { f32.setBigUint64(0, big); return f32.getFloat64(0); }
      if (type === 'LINT') { return Number(BigInt.asIntN(64, big)); }
      if (type === 'TIME' || type.startsWith('DATE') || type === 'TIME_OF_DAY') { return Number(BigInt.asIntN(64, big) / 1000000n); }
      return Number(big);
    }
  }
}
