/*
 * types.ts — tag data types and value coercion.
 *
 * Every value a generator, a fault or a client write produces goes through coerce() for the tag's
 * dataType, so a protocol server can trust what the store holds (an int16 tag never holds 3.7 or
 * 40000, a float32 tag holds a float32-representable number).
 */

export type Quality = 'good' | 'uncertain' | 'bad';
export type DataTypeKind = 'bool' | 'int' | 'float' | 'string' | 'datetime';
export interface DataTypeDef { kind: DataTypeKind; min?: number; max?: number; f32?: boolean }
/* one element of a tag value (datetime as epoch ms) */
export type Scalar = boolean | number | string;
/* what the store holds for a tag: a scalar, or an array of them for a tag with arrayLength */
export type Value = Scalar | Scalar[];
/* the parts of a tag that coerce() and jsonValue() read */
export interface TypedTag { dataType: string; arrayLength?: number | undefined; maxLength?: number | undefined }

export const DATA_TYPES: Record<string, DataTypeDef> = {
  bool:    { kind: 'bool' },
  int8:    { kind: 'int', min: -128, max: 127 },
  int16:   { kind: 'int', min: -32768, max: 32767 },
  int32:   { kind: 'int', min: -2147483648, max: 2147483647 },
  int64:   { kind: 'int', min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER },
  uint8:   { kind: 'int', min: 0, max: 255 },
  uint16:  { kind: 'int', min: 0, max: 65535 },
  uint32:  { kind: 'int', min: 0, max: 4294967295 },
  uint64:  { kind: 'int', min: 0, max: Number.MAX_SAFE_INTEGER },
  float32: { kind: 'float', f32: true },
  float64: { kind: 'float' },
  string:  { kind: 'string' },
  datetime: { kind: 'datetime' }
};

export const QUALITIES: readonly Quality[] = ['good', 'uncertain', 'bad'];

/* the furthest a JavaScript Date goes, either side of 1970 */
const MAX_DATE = 8.64e15;

export const isNumericType = (t: string): boolean => { const k = DATA_TYPES[t]?.kind; return k === 'int' || k === 'float'; };

/* a value a client may write to a numeric tag: a number, a numeric string, a bigint or a boolean, and finite */
export const isNumber = (v: unknown): boolean => (typeof v === 'string' ? v.trim() !== '' : typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') && Number.isFinite(Number(v));

const toNum = (v: unknown): number => {
  if (typeof v === 'number') { return v; }
  if (typeof v === 'boolean') { return v ? 1 : 0; }
  if (v === null || v === undefined || v === '') { return 0; }
  if (v instanceof Date) { return v.getTime(); }
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

/* Coerce one scalar to the data type. NaN survives for float types (the `nan` fault needs it). */
export function coerceScalar(dataType: string, v: unknown, maxLength?: number): Scalar {
  const dt = DATA_TYPES[dataType];
  if (!dt) { throw new Error('unknown dataType ' + dataType); }
  switch (dt.kind) {
    case 'bool':
      if (typeof v === 'string') { return /^(1|true|on|yes)$/i.test(v.trim()); }
      return toNum(v) >= 0.5 || v === true;
    case 'int': {
      let n = toNum(v);
      if (!Number.isFinite(n)) { n = 0; }
      n = Math.round(n);
      /* min and max are set on every int type */
      return n < dt.min! ? dt.min! : (n > dt.max! ? dt.max! : n);
    }
    case 'float': {
      const n = toNum(v);
      return dt.f32 ? Math.fround(n) : n;
    }
    case 'string': {
      const s = v === null || v === undefined ? '' : String(v);
      return maxLength && s.length > maxLength ? s.slice(0, maxLength) : s;
    }
    case 'datetime': {
      if (typeof v === 'string') { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; }
      const n = toNum(v);
      return Number.isFinite(n) ? Math.max(-MAX_DATE, Math.min(MAX_DATE, Math.round(n))) : 0;
    }
  }
  return v as Scalar;
}

/* Coerce a tag value: scalar, or an array of scalars when tag.arrayLength is set. */
export function coerce(tag: TypedTag, v: unknown): Value {
  if (tag.arrayLength) {
    const src: readonly unknown[] = Array.isArray(v) ? v : [v];
    const out = new Array<Scalar>(tag.arrayLength);
    for (let i = 0; i < tag.arrayLength; i++) { out[i] = coerceScalar(tag.dataType, src[i] ?? src[src.length - 1] ?? 0, tag.maxLength); }
    return out;
  }
  return coerceScalar(tag.dataType, Array.isArray(v) ? (v as readonly unknown[])[0] : v, tag.maxLength);
}

/* JSON-safe form of a value for the API and the UI (datetime as ISO, NaN as the string "NaN"). */
export function jsonValue(tag: TypedTag, v: unknown): unknown {
  const one = (x: unknown): unknown => {
    if (tag.dataType === 'datetime') { return new Date(x as number).toISOString(); }
    if (typeof x === 'number' && !Number.isFinite(x)) { return String(x); }
    return x;
  };
  return Array.isArray(v) ? (v as readonly unknown[]).map(one) : one(v);
}

export function defaultValue(tag: TypedTag): Value {
  const k = DATA_TYPES[tag.dataType]?.kind;
  const one = k === 'bool' ? false : (k === 'string' ? '' : 0);
  return tag.arrayLength ? new Array<Scalar>(tag.arrayLength).fill(one) : one;
}
