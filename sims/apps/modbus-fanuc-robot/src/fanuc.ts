/*
 * fanuc.ts — FANUC R-30iB facts the simulator needs (summarised in PROTOCOL.md) and the Modbus word
 * encodings of the HMI-device (SNPX) data model.
 */

/* Alarm facility codes (word 1 of an ALM[] record). SRVO/INTP/SYST confirmed, the rest partial (PROTOCOL.md §7). */
export const FACILITY: Readonly<Record<string, number>> = { OS: 0, FILE: 2, PROG: 3, MEMO: 7, TPIF: 9, SRVO: 11, INTP: 12, PRIO: 13, MOTN: 15, SYST: 24, PALT: 26, LASR: 50, HOST: 67 };

/* Alarm severity codes (word 5 of an ALM[] record), confirmed (PROTOCOL.md §7). */
export const SEVERITY: Readonly<Record<string, number>> = { NONE: 128, WARN: 0, 'PAUSE.L': 2, 'PAUSE.G': 34, 'STOP.L': 6, 'STOP.G': 38, SERVO: 54, 'ABORT.L': 11, 'ABORT.G': 43, SERVO2: 58, SYSTEM: 123 };

export interface SeverityEffect { fault: boolean; stop: boolean; servoOff: boolean; abort: boolean }

/* What a severity does to the robot. */
export function severityEffect(sev: unknown): SeverityEffect {
  const s = String(sev || 'WARN').toUpperCase();
  if (s === 'NONE' || s === 'WARN') { return { fault: false, stop: false, servoOff: false, abort: false }; }
  if (s.startsWith('PAUSE')) { return { fault: true, stop: true, servoOff: false, abort: false }; }
  if (s.startsWith('STOP')) { return { fault: true, stop: true, servoOff: false, abort: false }; }
  if (s.startsWith('ABORT')) { return { fault: true, stop: true, servoOff: false, abort: true }; }
  /* SERVO, SERVO2, SYSTEM */
  return { fault: true, stop: true, servoOff: true, abort: s === 'SYSTEM' };
}

/* PRG[] status word (confirmed). */
export const PRG_STATUS = { ABORTED: 0, PAUSED: 1, RUNNING: 2 } as const;

/* UOP inputs UI[1..18] and outputs UO[1..20]. */
export const UI = { IMSTP: 1, HOLD: 2, SFSPD: 3, CSTOPI: 4, RESET: 5, START: 6, HOME: 7, ENBL: 8, PNS1: 9, PNSTROBE: 17, PROD_START: 18 } as const;
export const UO = { CMDENBL: 1, SYSRDY: 2, PROGRUN: 3, PAUSED: 4, HELD: 5, FAULT: 6, ATPERCH: 7, TPENBL: 8, BATALM: 9, BUSY: 10, SNO1: 11, SNACK: 19 } as const;

export interface Region { from: number; to: number; name: string }

/* FANUC's fixed Modbus tables (0-based wire addresses, PROTOCOL.md §3). */
export const FIXED: Readonly<Record<string, readonly Region[]>> = {
  discreteInput: [
    { from: 0, to: 9999, name: 'DI' }, { from: 10000, to: 19999, name: 'RI' }, { from: 20000, to: 20999, name: 'UI' },
    { from: 21000, to: 21999, name: 'UO' }, { from: 22000, to: 22999, name: 'SI' }, { from: 23000, to: 23999, name: 'SO' },
    { from: 24000, to: 24999, name: 'WI' }, { from: 25000, to: 25999, name: 'WO' }, { from: 26000, to: 26999, name: 'WSI' }, { from: 27000, to: 27999, name: 'WSO' }
  ],
  coil: [{ from: 0, to: 9999, name: 'DO' }, { from: 10000, to: 19999, name: 'RO' }, { from: 20000, to: 29999, name: 'F' }],
  inputRegister: [{ from: 0, to: 999, name: 'GI' }, { from: 1000, to: 1999, name: 'GO' }, { from: 2000, to: 2999, name: 'AI' }, { from: 3000, to: 3999, name: 'AO' }],
  holdingRegister: [{ from: 0, to: 16383, name: '$SNPX_ASG' }]
};
export const regionOf = (table: string, addr: number): Region | null => FIXED[table]?.find(r => addr >= r.from && addr <= r.to) || null;

/* Modbus request limits (spec). */
export const LIMITS = { readBits: 2000, readWords: 125, writeBits: 1968, writeWords: 123 } as const;

/* ── word encoding ────────────────────────────────────────────────────────────────────────── */

/* register formats → words per value ('string' takes the tag's words) */
export const FORMATS: Readonly<Record<string, number>> = { int16: 1, uint16: 1, int32: 2, uint32: 2, float32: 2 };
export const formatWords = (fmt: string, words: unknown): number => (fmt === 'string' ? Math.max(1, Number(words) || 1) : (FORMATS[fmt] || 1));

const f32 = new DataView(new ArrayBuffer(4));
const num = (v: unknown): number => (typeof v === 'number' ? v : (typeof v === 'boolean' ? (v ? 1 : 0) : (Number.isFinite(Number(v)) ? Number(v) : 0)));
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : (v > hi ? hi : v));

/* 32-bit → [first, second] register per word order (lowFirst = CDAB, FANUC's order). */
function split32(u32: number, lowFirst: boolean): number[] { const hi = (u32 >>> 16) & 0xFFFF, lo = u32 & 0xFFFF; return lowFirst ? [lo, hi] : [hi, lo]; }
function join32(w: readonly number[], lowFirst: boolean): number { const a = w[0] ?? 0, b = w[1] ?? 0; return lowFirst ? (((b & 0xFFFF) << 16) | (a & 0xFFFF)) >>> 0 : (((a & 0xFFFF) << 16) | (b & 0xFFFF)) >>> 0; }

/* Encode one value into its words. scale multiplies before integer rounding (FANUC $MULTIPLY). */
export interface WordOptions { lowFirst?: boolean | undefined; words?: number | undefined; scale?: number | undefined }

export function encode(fmt: string, value: unknown, { lowFirst = true, words = 1, scale = 1 }: WordOptions = {}): number[] {
  switch (fmt) {
    case 'int16': return [clamp(Math.round(num(value) * scale), -32768, 32767) & 0xFFFF];
    case 'uint16': return [clamp(Math.round(num(value) * scale), 0, 65535)];
    case 'int32': { const v = Math.round(num(value) * scale); return split32(clamp(Number.isFinite(v) ? v : 0, -2147483648, 2147483647) >>> 0, lowFirst); }
    case 'uint32': { const v = Math.round(num(value) * scale); return split32(clamp(Number.isFinite(v) ? v : 0, 0, 4294967295) >>> 0, lowFirst); }
    case 'float32': { f32.setFloat32(0, num(value)); return split32(f32.getUint32(0), lowFirst); }
    case 'string': {
      /* 2 characters per word, first character in the HIGH byte (PROTOCOL.md §5), 0-padded */
      const s = String(value ?? '');
      const out = new Array<number>(words).fill(0);
      for (let i = 0; i < words * 2 && i < s.length; i++) { const c = s.charCodeAt(i) & 0xFF; out[i >> 1] = (out[i >> 1] ?? 0) | ((i & 1) ? c : c << 8); }
      return out;
    }
  }
  return [0];
}

export type NumberFormat = 'int16' | 'uint16' | 'int32' | 'uint32' | 'float32';

/* Decode words into a value: a string for 'string', a number for the rest (0 for an unknown format). */
export function decode(fmt: 'string', w: readonly number[], opts?: WordOptions): string;
export function decode(fmt: NumberFormat, w: readonly number[], opts?: WordOptions): number;
export function decode(fmt: string, w: readonly number[], opts?: WordOptions): number | string;
export function decode(fmt: string, w: readonly number[], { lowFirst = true, scale = 1 }: WordOptions = {}): number | string {
  switch (fmt) {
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

export interface AlarmCode { facility: string; number: number; facilityId: number | null }

/* Parse "SRVO-050" into { facility, number, facilityId }. */
export function parseCode(code: unknown): AlarmCode | null {
  const m = /^([A-Z]+)-(\d+)$/.exec(String(code || ''));
  if (!m) { return null; }
  const facility = m[1] ?? '';
  return { facility, number: Number(m[2]), facilityId: FACILITY[facility] ?? null };
}
