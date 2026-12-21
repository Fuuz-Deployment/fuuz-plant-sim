/*
 * continuous.ts: the classic continuous output frame most industrial weigh terminals can stream (here over TCP, at
 * continuousHz frames a second), read by PLCs, remote displays and data collectors without any request:
 *
 *   STX  SWA  SWB  SWC  W W W W W W  T T T T T T  CR  [CHK]
 *   0x02                6 weight     6 tare       0x0D  checksum (optional)
 *
 * Weight and tare are the displayed values (net when a tare is on, else gross; tare 0 when none) as six ASCII
 * digits with no decimal point and no sign, zero padded; the sign and the decimal point are in the status bytes.
 *
 *   SWA  bits 0-2  decimal point: 000 XXXX00, 001 XXXXX0, 010 XXXXXX, 011 XXXXX.X, 100 XXXX.XX, 101 XXX.XXX,
 *                  110 XX.XXXX, 111 X.XXXXX
 *        bits 3-4  build (increment) code: 01 = x1, 10 = x2, 11 = x5
 *        bit 5     always 1
 *   SWB  bit 0 net · bit 1 negative · bit 2 out of range (over or under) · bit 3 motion · bit 4 kg (0 = lb) ·
 *        bit 5 always 1 · bit 6 zero not captured (power-up)
 *   SWC  bits 0-2  unit: 000 lb or kg (SWB bit 4), 001 g, 010 t, 011 oz, 100 ozt, 101 dwt, 110 ton, 111 custom
 *        bit 3 print request · bit 4 expanded x10 · bit 5 always 1
 *   CHK  the two's complement of the low 7 bits of the sum of every byte before it, STX and CR included:
 *        (-(sum) & 0x7F), so (sum + CHK) & 0x7F = 0
 *
 * Bits 6 of SWA and SWC and bit 7 of every byte are 0.
 */
import type { Unit } from './units.ts';

export const STX = 0x02, CR = 0x0d;
export const UNIT_CODE: Record<Unit, number> = { kg: 0, lb: 0, g: 1, t: 2, oz: 3, custom: 7 };

export interface FrameInput {
  weight: number;        /* displayed weight, any sign */
  tare: number;          /* displayed tare */
  step: number;          /* the display increment (0.01, 0.02, 0.5, 10 ...) */
  unit: Unit;
  net: boolean;
  motion: boolean;
  outOfRange: boolean;
  zeroNotCaptured: boolean;
  printRequest?: boolean;
  expand?: boolean;
  checksum?: boolean;
}

/* decimals of a step (0.01 -> 2) */
function decimals(step: number): number {
  const s = String(Number(step.toPrecision(12)));
  if (s.includes('e-')) { return Number(s.split('e-')[1]); }
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/* SWA's decimal point code: 2 = no decimals, 3..7 = 1..5 decimals; a step of 10 -> 1 (XXXXX0), 100 -> 0 (XXXX00) */
export function dpCode(step: number): number {
  const dec = decimals(step);
  if (dec > 0) { return Math.min(7, 2 + dec); }
  if (step >= 100) { return 0; }
  if (step >= 10) { return 1; }
  return 2;
}
/* SWA's build code from the step's leading digit: 1 -> 1, 2 -> 2, 5 -> 3 */
export function buildCode(step: number): number {
  const lead = Number(step.toExponential(0).charAt(0));
  return lead === 2 ? 2 : lead === 5 ? 3 : 1;
}

export function statusA(step: number): number { return 0x20 | (buildCode(step) << 3) | dpCode(step); }
export function statusB(i: Pick<FrameInput, 'net' | 'weight' | 'outOfRange' | 'motion' | 'unit' | 'zeroNotCaptured' | 'step'>): number {
  const negative = Math.round(i.weight / i.step) < 0;
  const kg = i.unit === 'kg' || i.unit === 'g' || i.unit === 't';
  return 0x20 | (i.net ? 1 : 0) | (negative ? 2 : 0) | (i.outOfRange ? 4 : 0) | (i.motion ? 8 : 0) | (kg ? 16 : 0) | (i.zeroNotCaptured ? 64 : 0);
}
export function statusC(i: Pick<FrameInput, 'unit' | 'printRequest' | 'expand'>): number {
  return 0x20 | UNIT_CODE[i.unit] | (i.printRequest ? 8 : 0) | (i.expand ? 16 : 0);
}

/* six digits: the displayed value without its decimal point (dummy zeros included), clamped to 999999 */
export function digits6(value: number, step: number): string {
  const dec = decimals(step);
  const n = Math.min(999999, Math.round(Math.round(Math.abs(value) / step) * step * 10 ** dec));
  return String(n).padStart(6, '0');
}

export function checksum(bytes: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) { sum += bytes[i]!; }
  return (-sum) & 0x7f;
}

export function encodeFrame(i: FrameInput): Buffer {
  const body = Buffer.from([STX, statusA(i.step), statusB(i), statusC(i), ...Buffer.from(digits6(i.weight, i.step) + digits6(i.tare, i.step), 'ascii'), CR]);
  return i.checksum === false ? body : Buffer.concat([body, Buffer.from([checksum(body)])]);
}

/* the other way, for the tests and the e2e client: a frame -> its fields */
export function decodeFrame(buf: Buffer) {
  if (buf.length < 17 || buf[0] !== STX || buf[16] !== CR) { throw new Error('not a continuous output frame'); }
  const a = buf[1]!, b = buf[2]!, c = buf[3]!;
  const dp = a & 7;
  const div = dp >= 3 ? 10 ** (dp - 2) : 1;
  const w = Number(buf.toString('ascii', 4, 10)), t = Number(buf.toString('ascii', 10, 16));
  const neg = (b & 2) !== 0;
  const hasChk = buf.length >= 18;
  return {
    weight: (neg ? -w : w) / div, tare: t / div, dp, build: (a >> 3) & 3,
    net: (b & 1) !== 0, negative: neg, outOfRange: (b & 4) !== 0, motion: (b & 8) !== 0, kg: (b & 16) !== 0, zeroNotCaptured: (b & 64) !== 0,
    unitCode: c & 7, printRequest: (c & 8) !== 0, expand: (c & 16) !== 0,
    checksumOk: hasChk ? ((Array.from(buf.subarray(0, 18)).reduce((s, x) => s + x, 0)) & 0x7f) === 0 : null,
    fixedBits: (a & 0x20) !== 0 && (b & 0x20) !== 0 && (c & 0x20) !== 0
  };
}
