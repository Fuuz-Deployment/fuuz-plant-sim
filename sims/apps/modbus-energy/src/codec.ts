/*
 * Register formats. A value is encoded to 16-bit words, most significant word first ("highFirst",
 * Modbus big-endian, as Schneider and ABB send it) unless the unit says lowFirst.
 *
 *   int16 uint16 int32 uint32 int64 uint64 float32 float64   numbers; `scale` multiplies before encoding
 *                                                            (raw = round(value × scale)); floats are not scaled
 *   string                                                   ASCII, 2 chars a word, padded with NUL, `words` long
 */
export const FORMATS = { int16: 1, uint16: 1, int32: 2, uint32: 2, int64: 4, uint64: 4, float32: 2, float64: 4, string: null } as const;
export type Format = keyof typeof FORMATS;
export type NumericFormat = Exclude<Format, 'string'>;

/* the Modbus tables a register tag can sit in (map.ts) */
export const TABLES = ['holdingRegister', 'inputRegister', 'coil', 'discreteInput'] as const;
export type Table = typeof TABLES[number];

/* what a bad-quality value reads as, per numeric format (the meters' "not available" values) */
export const NA: Readonly<Record<NumericFormat, readonly number[]>> = { int16: [0x8000], uint16: [0xFFFF], int32: [0x8000, 0x0000], uint32: [0xFFFF, 0xFFFF], int64: [0x8000, 0, 0, 0], uint64: [0xFFFF, 0xFFFF, 0xFFFF, 0xFFFF], float32: [0xFFC0, 0x0000], float64: [0xFFF8, 0, 0, 0] };

const FORMAT_WORDS: Readonly<Record<string, number | null | undefined>> = FORMATS;
export const wordsOf = (fmt: string, words?: unknown): number => (fmt === 'string' ? Math.max(1, Number(words) || 1) : FORMAT_WORDS[fmt] || 1);

const order = (arr: number[], lowFirst: boolean): number[] => (lowFirst ? arr.reverse() : arr);

export interface EncodeOptions { lowFirst?: boolean; words?: unknown; scale?: number }

export function encode(fmt: string, value: unknown, { lowFirst = false, words = 1, scale = 1 }: EncodeOptions = {}): number[] {
  const n = wordsOf(fmt, words);
  if (fmt === 'string') {
    const s = String(value ?? '');
    return Array.from({ length: n }, (_, i) => ((s.charCodeAt(i * 2) || 0) & 0xFF) << 8 | ((s.charCodeAt(i * 2 + 1) || 0) & 0xFF));
  }
  const b = Buffer.alloc(n * 2);
  let x = typeof value === 'boolean' ? (value ? 1 : 0) : Number(value);
  if (!Number.isFinite(x)) { x = fmt.startsWith('float') ? NaN : 0; }
  const raw = fmt.startsWith('float') ? x : Math.round(x * (scale || 1));
  switch (fmt) {
    case 'int16': b.writeInt16BE(clamp(raw, -0x8000, 0x7FFF)); break;
    case 'uint16': b.writeUInt16BE(clamp(raw, 0, 0xFFFF)); break;
    case 'int32': b.writeInt32BE(clamp(raw, -0x80000000, 0x7FFFFFFF)); break;
    case 'uint32': b.writeUInt32BE(clamp(raw, 0, 0xFFFFFFFF)); break;
    case 'int64': b.writeBigInt64BE(BigInt(raw)); break;
    case 'uint64': b.writeBigUInt64BE(BigInt(Math.max(0, raw))); break;
    case 'float32': b.writeFloatBE(raw); break;
    case 'float64': b.writeDoubleBE(raw); break;
    default: throw new Error('unknown format ' + fmt);
  }
  const out = Array.from({ length: n }, (_, i) => b.readUInt16BE(i * 2));
  return order(out, lowFirst);
}

export interface DecodeOptions { lowFirst?: boolean; scale?: number }

export function decode(fmt: string, wordsIn: readonly number[], { lowFirst = false, scale = 1 }: DecodeOptions = {}): number | string {
  if (fmt === 'string') { return wordsIn.map(w => String.fromCharCode(w >> 8, w & 0xFF)).join('').replace(/\0+$/, ''); }
  const w = order([...wordsIn], lowFirst);
  const b = Buffer.alloc(w.length * 2);
  w.forEach((x, i) => b.writeUInt16BE(x & 0xFFFF, i * 2));
  const s = scale || 1;
  switch (fmt) {
    case 'int16': return b.readInt16BE() / s;
    case 'uint16': return b.readUInt16BE() / s;
    case 'int32': return b.readInt32BE() / s;
    case 'uint32': return b.readUInt32BE() / s;
    case 'int64': return Number(b.readBigInt64BE()) / s;
    case 'uint64': return Number(b.readBigUInt64BE()) / s;
    case 'float32': return b.readFloatBE();
    case 'float64': return b.readDoubleBE();
    default: throw new Error('unknown format ' + fmt);
  }
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
