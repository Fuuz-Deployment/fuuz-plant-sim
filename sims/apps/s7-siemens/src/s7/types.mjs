/*
 * types.mjs — S7 data types: size in the CPU's memory, the core dataTypes a tag may use, and the
 * big-endian encode / decode (PROTOCOL.md §7). Values in the core:
 *   numbers for integers / reals; ms (number) for TIME, LTIME, TOD, LTOD, S5TIME and timers;
 *   epoch ms (core datetime) for DATE, DT (DATE_AND_TIME) and DTL; strings for STRING / WSTRING / CHAR.
 * DT and DTL carry calendar fields with no zone; we read and write them in UTC.
 */

const INT = ['int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64'];
const NUM = [...INT, 'float32', 'float64'];

const bcd = n => ((Math.floor(n / 10) % 10) << 4) | (n % 10);
const unbcd = b => ((b >> 4) & 0x0F) * 10 + (b & 0x0F);
const big = v => BigInt(Math.round(Number(v) || 0));
const D1990 = Date.UTC(1990, 0, 1);

/* S5TIME: bits 12-13 time base (10 ms, 100 ms, 1 s, 10 s), bits 0-11 three BCD digits */
export function encS5(ms) {
  ms = Math.max(0, Math.min(9990000, Math.round(Number(ms) || 0)));
  const bases = [10, 100, 1000, 10000];
  let i = 0;
  while (i < 3 && Math.round(ms / bases[i]) > 999) { i++; }
  const v = Math.min(999, Math.round(ms / bases[i]));
  return (i << 12) | (Math.floor(v / 100) << 8) | (Math.floor(v / 10) % 10 << 4) | (v % 10);
}
export function decS5(w) {
  const base = [10, 100, 1000, 10000][(w >> 12) & 3];
  return (((w >> 8) & 0x0F) * 100 + ((w >> 4) & 0x0F) * 10 + (w & 0x0F)) * base;
}

/* name → { size (bytes; BOOL = bit), core: allowed core dataTypes, enc(buf, off, v, a), dec(buf, off, a), only?: families } */
export const S7_TYPES = {
  BOOL:  { size: 0, core: ['bool'] },
  BYTE:  { size: 1, core: NUM, enc: (b, o, v) => b.writeUInt8(Number(v) & 0xFF, o), dec: (b, o) => b.readUInt8(o) },
  USINT: { size: 1, core: NUM, enc: (b, o, v) => b.writeUInt8(Number(v) & 0xFF, o), dec: (b, o) => b.readUInt8(o), only: ['1200', '1500'] },
  SINT:  { size: 1, core: NUM, enc: (b, o, v) => b.writeInt8(Math.max(-128, Math.min(127, Number(v) | 0)), o), dec: (b, o) => b.readInt8(o), only: ['1200', '1500'] },
  CHAR:  { size: 1, core: ['string'], enc: (b, o, v) => b.writeUInt8((String(v ?? '').charCodeAt(0) || 0x20) & 0xFF, o), dec: (b, o) => String.fromCharCode(b.readUInt8(o)) },
  WORD:  { size: 2, core: NUM, enc: (b, o, v) => b.writeUInt16BE(Number(v) & 0xFFFF, o), dec: (b, o) => b.readUInt16BE(o) },
  UINT:  { size: 2, core: NUM, enc: (b, o, v) => b.writeUInt16BE(Number(v) & 0xFFFF, o), dec: (b, o) => b.readUInt16BE(o), only: ['1200', '1500'] },
  INT:   { size: 2, core: NUM, enc: (b, o, v) => b.writeInt16BE(Math.max(-32768, Math.min(32767, Math.round(Number(v) || 0))), o), dec: (b, o) => b.readInt16BE(o) },
  DWORD: { size: 4, core: NUM, enc: (b, o, v) => b.writeUInt32BE(Number(v) >>> 0, o), dec: (b, o) => b.readUInt32BE(o) },
  UDINT: { size: 4, core: NUM, enc: (b, o, v) => b.writeUInt32BE(Number(v) >>> 0, o), dec: (b, o) => b.readUInt32BE(o), only: ['1200', '1500'] },
  DINT:  { size: 4, core: NUM, enc: (b, o, v) => b.writeInt32BE(Math.round(Number(v) || 0) | 0, o), dec: (b, o) => b.readInt32BE(o) },
  REAL:  { size: 4, core: ['float32', 'float64', ...INT], enc: (b, o, v) => b.writeFloatBE(Number(v), o), dec: (b, o) => b.readFloatBE(o) },
  LREAL: { size: 8, core: ['float64', 'float32'], enc: (b, o, v) => b.writeDoubleBE(Number(v), o), dec: (b, o) => b.readDoubleBE(o), only: ['1200', '1500'] },
  LINT:  { size: 8, core: ['int64'], enc: (b, o, v) => b.writeBigInt64BE(big(v), o), dec: (b, o) => Number(b.readBigInt64BE(o)), only: ['1500'] },
  ULINT: { size: 8, core: ['uint64', 'int64'], enc: (b, o, v) => b.writeBigUInt64BE(BigInt(Math.max(0, Math.round(Number(v) || 0))), o), dec: (b, o) => Number(b.readBigUInt64BE(o)), only: ['1200', '1500'] },
  LWORD: { size: 8, core: ['uint64', 'int64'], enc: (b, o, v) => b.writeBigUInt64BE(BigInt(Math.max(0, Math.round(Number(v) || 0))), o), dec: (b, o) => Number(b.readBigUInt64BE(o)), only: ['1500'] },
  /* durations: core value in ms */
  TIME:  { size: 4, core: ['int32', 'int64', 'uint32'], enc: (b, o, v) => b.writeInt32BE(Math.round(Number(v) || 0) | 0, o), dec: (b, o) => b.readInt32BE(o) },
  LTIME: { size: 8, core: ['int64', 'int32'], enc: (b, o, v) => b.writeBigInt64BE(big(v) * 1000000n, o), dec: (b, o) => Number(b.readBigInt64BE(o) / 1000000n), only: ['1200', '1500'] },
  TOD:   { size: 4, core: ['uint32', 'int32', 'int64'], enc: (b, o, v) => b.writeUInt32BE(Math.max(0, Math.round(Number(v) || 0)) % 86400000, o), dec: (b, o) => b.readUInt32BE(o) },
  LTOD:  { size: 8, core: ['uint64', 'int64', 'uint32'], enc: (b, o, v) => b.writeBigUInt64BE(BigInt(Math.max(0, Math.round(Number(v) || 0)) % 86400000) * 1000000n, o), dec: (b, o) => Number(b.readBigUInt64BE(o) / 1000000n), only: ['1200', '1500'] },
  S5TIME: { size: 2, core: ['int32', 'int64', 'uint32'], enc: (b, o, v) => b.writeUInt16BE(encS5(v), o), dec: (b, o) => decS5(b.readUInt16BE(o)) },
  /* calendar: core value epoch ms */
  DATE:  { size: 2, core: ['datetime'], enc: (b, o, v) => b.writeUInt16BE(Math.max(0, Math.min(65535, Math.floor((Number(v) - D1990) / 86400000))), o), dec: (b, o) => D1990 + b.readUInt16BE(o) * 86400000 },
  DT: {
    size: 8, core: ['datetime'],
    enc: (b, o, v) => {
      const d = new Date(Number(v) || 0); const y = d.getUTCFullYear(); const ms = d.getUTCMilliseconds();
      b[o] = bcd(y % 100); b[o + 1] = bcd(d.getUTCMonth() + 1); b[o + 2] = bcd(d.getUTCDate()); b[o + 3] = bcd(d.getUTCHours());
      b[o + 4] = bcd(d.getUTCMinutes()); b[o + 5] = bcd(d.getUTCSeconds()); b[o + 6] = bcd(Math.floor(ms / 10));
      b[o + 7] = ((ms % 10) << 4) | (d.getUTCDay() + 1);
    },
    dec: (b, o) => {
      const yy = unbcd(b[o]); const y = yy >= 90 ? 1900 + yy : 2000 + yy;
      return Date.UTC(y, unbcd(b[o + 1]) - 1, unbcd(b[o + 2]), unbcd(b[o + 3]), unbcd(b[o + 4]), unbcd(b[o + 5]), unbcd(b[o + 6]) * 10 + (b[o + 7] >> 4));
    },
    only: ['300', '1500']
  },
  DTL: {
    size: 12, core: ['datetime'],
    enc: (b, o, v) => {
      const d = new Date(Number(v) || 0);
      b.writeUInt16BE(d.getUTCFullYear(), o); b[o + 2] = d.getUTCMonth() + 1; b[o + 3] = d.getUTCDate(); b[o + 4] = d.getUTCDay() + 1;
      b[o + 5] = d.getUTCHours(); b[o + 6] = d.getUTCMinutes(); b[o + 7] = d.getUTCSeconds(); b.writeUInt32BE(d.getUTCMilliseconds() * 1000000, o + 8);
    },
    dec: (b, o) => Date.UTC(b.readUInt16BE(o), b[o + 2] - 1, b[o + 3], b[o + 5], b[o + 6], b[o + 7], Math.floor(b.readUInt32BE(o + 8) / 1000000)),
    only: ['1200', '1500']
  },
  /* STRING[n]: max (1), actual (1), n chars; WSTRING[n]: max (2), actual (2), n UTF-16BE chars */
  STRING: {
    size: a => (+a.length || 254) + 2, core: ['string'],
    enc: (b, o, v, a) => {
      const n = +a.length || 254; const s = Buffer.from(String(v ?? ''), 'latin1').subarray(0, n);
      b[o] = n; b[o + 1] = s.length; b.fill(0, o + 2, o + 2 + n); s.copy(b, o + 2);
    },
    dec: (b, o, a) => { const n = +a.length || 254; const len = Math.min(b[o + 1], n); return b.toString('latin1', o + 2, o + 2 + len); }
  },
  WSTRING: {
    size: a => 2 * (+a.length || 254) + 4, core: ['string'],
    enc: (b, o, v, a) => {
      const n = +a.length || 254; const s = String(v ?? '').slice(0, n);
      b.writeUInt16BE(n, o); b.writeUInt16BE(s.length, o + 2); b.fill(0, o + 4, o + 4 + 2 * n);
      for (let i = 0; i < s.length; i++) { b.writeUInt16BE(s.charCodeAt(i), o + 4 + 2 * i); }
    },
    dec: (b, o, a) => {
      const n = +a.length || 254; const len = Math.min(b.readUInt16BE(o + 2), n); let s = '';
      for (let i = 0; i < len; i++) { s += String.fromCharCode(b.readUInt16BE(o + 4 + 2 * i)); }
      return s;
    },
    only: ['1200', '1500']
  },
  /* T and C areas (S7-300 only): one 2-byte word per timer / counter */
  TIMER:   { size: 2, core: ['int32', 'int64', 'uint32'], enc: (b, o, v) => b.writeUInt16BE(encS5(v), o), dec: (b, o) => decS5(b.readUInt16BE(o)), only: ['300'] },
  COUNTER: { size: 2, core: ['int16', 'int32', 'uint16'], enc: (b, o, v) => { const n = Math.max(0, Math.min(999, Math.round(Number(v) || 0))); b.writeUInt16BE((Math.floor(n / 100) << 8) | bcd(n % 100), o); }, dec: (b, o) => { const w = b.readUInt16BE(o); return ((w >> 8) & 0x0F) * 100 + unbcd(w & 0xFF); }, only: ['300'] }
};

S7_TYPES.DATE_AND_TIME = S7_TYPES.DT;
S7_TYPES.TIME_OF_DAY = S7_TYPES.TOD;

export const typeSize = (a) => { const t = S7_TYPES[a.type]; return typeof t.size === 'function' ? t.size(a) : t.size; };

/* Byte extent of a tag in its area: { start, end (exclusive), bitStart? } */
export function extentOf(tag) {
  const a = tag.address; const n = tag.arrayLength || 1;
  if (a.type === 'BOOL') {
    const first = (+a.offset) * 8 + (+a.bit || 0); const last = first + n - 1;
    return { start: first >> 3, end: (last >> 3) + 1, bitStart: first, bitEnd: last + 1 };
  }
  /* timers / counters are addressed by number: one unit each (the memory image stores a word per number) */
  if (a.type === 'TIMER' || a.type === 'COUNTER') { return { start: +a.offset, end: +a.offset + n }; }
  const sz = typeSize(a);
  return { start: +a.offset, end: +a.offset + sz * n };
}

/* Write a tag's value (scalar or array) into buf at its address. */
export function encodeTag(buf, tag, value) {
  const a = tag.address; const t = S7_TYPES[a.type]; const vals = tag.arrayLength ? (Array.isArray(value) ? value : [value]) : [value];
  if (a.type === 'BOOL') {
    let bit = (+a.offset) * 8 + (+a.bit || 0);
    for (const v of vals) { const by = bit >> 3, m = 1 << (bit & 7); if (by < buf.length) { buf[by] = v ? (buf[by] | m) : (buf[by] & ~m); } bit++; }
    return;
  }
  const sz = typeSize(a); let o = +a.offset;
  for (const v of vals) { if (o + sz <= buf.length) { t.enc(buf, o, v, a); } o += sz; }
}

export function decodeTag(buf, tag) {
  const a = tag.address; const t = S7_TYPES[a.type]; const n = tag.arrayLength || 0;
  if (a.type === 'BOOL') {
    const first = (+a.offset) * 8 + (+a.bit || 0);
    const get = i => !!(buf[(first + i) >> 3] & (1 << ((first + i) & 7)));
    return n ? Array.from({ length: n }, (_, i) => get(i)) : get(0);
  }
  const sz = typeSize(a);
  return n ? Array.from({ length: n }, (_, i) => t.dec(buf, +a.offset + i * sz, a)) : t.dec(buf, +a.offset, a);
}
