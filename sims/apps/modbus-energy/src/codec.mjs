/*
 * Register formats. A value is encoded to 16-bit words, most significant word first ("highFirst",
 * Modbus big-endian, as Schneider and ABB send it) unless the unit says lowFirst.
 *
 *   int16 uint16 int32 uint32 int64 uint64 float32 float64   numbers; `scale` multiplies before encoding
 *                                                            (raw = round(value × scale)); floats are not scaled
 *   string                                                   ASCII, 2 chars a word, padded with NUL, `words` long
 */
export const FORMATS = { int16: 1, uint16: 1, int32: 2, uint32: 2, int64: 4, uint64: 4, float32: 2, float64: 4, string: null };
export const wordsOf = (fmt, words) => (fmt === 'string' ? Math.max(1, +words || 1) : FORMATS[fmt] || 1);

const order = (arr, lowFirst) => (lowFirst ? arr.reverse() : arr);

export function encode(fmt, value, { lowFirst = false, words = 1, scale = 1 } = {}) {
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

export function decode(fmt, wordsIn, { lowFirst = false, scale = 1 } = {}) {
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

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
