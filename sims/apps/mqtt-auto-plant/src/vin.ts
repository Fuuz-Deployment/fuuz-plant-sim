/*
 * vin.ts — the vehicle order mix and 17-character VINs (ISO 3779 / 49 CFR 565 layout, North
 * American check digit in position 9).
 *
 *   1-3  WMI   '5AC'  fictional ACME Motors WMI (5 = USA). Not a real assignment as far as we know.
 *   4-8  VDS   model (2) + body/drive (1) + trim (1) + restraint system (1)
 *   9    check digit (0-9 or X)
 *   10   model year (2027 = 'V')
 *   11   plant code 'S' (Spartanburg)
 *   12-17 serial number, 6 digits
 */

export interface Model { code: string; name: string; vds: string; share: number }
export interface Trim { name: string; code: string; share: number }
export interface Color { code: string; name: string; share: number }

export const MODELS: Model[] = [
  { code: 'RX5', name: 'ACME RX5', vds: 'R5S', share: 0.42 },
  { code: 'RX7', name: 'ACME RX7', vds: 'R7S', share: 0.28 },
  { code: 'RC6', name: 'ACME RC6 Coupe', vds: 'C6C', share: 0.15 },
  { code: 'RX5e', name: 'ACME RX5e (BEV)', vds: 'R5E', share: 0.15 }
];
export const TRIMS: Trim[] = [
  { name: 'Base', code: '1', share: 0.25 },
  { name: 'Sport', code: '2', share: 0.35 },
  { name: 'Premium', code: '3', share: 0.3 },
  { name: 'Performance', code: '4', share: 0.1 }
];
export const COLORS: Color[] = [
  { code: 'W01', name: 'Glacier White', share: 0.24 },
  { code: 'K02', name: 'Obsidian Black', share: 0.22 },
  { code: 'G03', name: 'Graphite Grey', share: 0.18 },
  { code: 'S06', name: 'Silver Mist', share: 0.12 },
  { code: 'B04', name: 'Ocean Blue', share: 0.12 },
  { code: 'R05', name: 'Ember Red', share: 0.08 },
  { code: 'G07', name: 'Forest Green', share: 0.04 }
];

const TRANSLIT: Record<string, number> = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const YEAR = 'ABCDEFGHJKLMNPRSTVWXY123456789';   /* 2010 = A … 2027 = V … */

export function checkDigit(vin: string): string {
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const c = vin[i] ?? '';
    const v = /\d/.test(c) ? +c : TRANSLIT[c];
    if (v === undefined) { throw new Error('invalid VIN character ' + vin[i]); }
    sum += v * (WEIGHTS[i] ?? 0);
  }
  const r = sum % 11;
  return r === 10 ? 'X' : String(r);
}

export function yearCode(year: number): string { return YEAR[(year - 2010) % 30] as string; }

export interface VinParts { model: Pick<Model, 'vds'>; trim: Pick<Trim, 'code'>; serial: number; year?: number; plant?: string; wmi?: string }
export function makeVin({ model, trim, serial, year = 2027, plant = 'S', wmi = '5AC' }: VinParts): string {
  const vds = model.vds + trim.code + 'A';
  const draft = wmi + vds + '0' + yearCode(year) + plant + String(serial % 1000000).padStart(6, '0');
  return draft.slice(0, 8) + checkDigit(draft) + draft.slice(9);
}

export function validVin(vin: string): boolean { return /^[A-HJ-NPR-Z0-9]{17}$/.test(vin) && checkDigit(vin) === vin[8]; }

export function pick<T extends { share: number }>(list: readonly T[], r: number): T {
  let acc = 0;
  for (const x of list) { acc += x.share; if (r < acc) { return x; } }
  return list[list.length - 1] as T;
}
