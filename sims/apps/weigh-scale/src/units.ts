/*
 * units.ts: weight units and their conversions, the display increment in each unit, and rounding to it.
 *
 * The scale works in kilograms inside. Each unit is an exact rational factor of the kilogram (the international
 * pound is defined as exactly 0.45359237 kg, the avoirdupois ounce as 1/16 lb), so a conversion is one
 * multiplication and one division of integers-as-doubles, never a chain of rounded factors:
 *
 *   g   1 kg = 1000 g                      kg = g * 1 / 1000
 *   kg  1
 *   lb  1 lb = 45359237 / 100000000 kg     kg = lb * 45359237 / 1e8
 *   oz  1 oz = 45359237 / 1600000000 kg    kg = oz * 45359237 / 1.6e9
 *   t   1 t  = 1000 kg (metric tonne)      kg = t * 1000
 *   custom                                 "pieces": count = kg / piece weight (kg); "factor": value = kg * factor
 *
 * The display increment (d) is set in kg (capacity unit); in the other units it is the nearest 1-2-5 step to d
 * converted, the way a terminal picks its secondary-unit increment (0.01 kg -> 10 g, 0.02 lb, 0.5 oz, 0.00001 t).
 * Pieces count in whole pieces (d = 1).
 */

export const UNITS = ['g', 'kg', 'lb', 'oz', 't', 'custom'] as const;
export type Unit = (typeof UNITS)[number];
export const isUnit = (u: unknown): u is Unit => typeof u === 'string' && (UNITS as readonly string[]).includes(u);

/* kilograms per unit as an exact fraction num / den */
const RATIO: Record<Exclude<Unit, 'custom'>, { num: number; den: number }> = {
  g: { num: 1, den: 1000 },
  kg: { num: 1, den: 1 },
  lb: { num: 45359237, den: 100000000 },
  oz: { num: 45359237, den: 1600000000 },
  t: { num: 1000, den: 1 }
};

export interface CustomUnit {
  /* the label shown and sent for the unit (e.g. "pcs") */
  name: string;
  /* pieces: value = kg / pieceWeightKg; factor: value = kg * factor */
  mode: 'pieces' | 'factor';
  pieceWeightKg: number;
  factor: number;
}
export const DEFAULT_CUSTOM: CustomUnit = { name: 'pcs', mode: 'pieces', pieceWeightKg: 0.05, factor: 1 };

/* kg -> unit */
export function fromKg(kg: number, unit: Unit, custom: CustomUnit = DEFAULT_CUSTOM): number {
  if (unit === 'custom') { return custom.mode === 'pieces' ? kg / custom.pieceWeightKg : kg * custom.factor; }
  const r = RATIO[unit];
  return kg * r.den / r.num;
}

/* unit -> kg */
export function toKg(value: number, unit: Unit, custom: CustomUnit = DEFAULT_CUSTOM): number {
  if (unit === 'custom') { return custom.mode === 'pieces' ? value * custom.pieceWeightKg : value / custom.factor; }
  const r = RATIO[unit];
  return value * r.num / r.den;
}

/* the unit's label on the wire and the display */
export const unitLabel = (unit: Unit, custom: CustomUnit = DEFAULT_CUSTOM): string => (unit === 'custom' ? custom.name : unit);

/* the nearest 1-2-5 step (…, 0.01, 0.02, 0.05, 0.1, …) to x, by ratio */
export function niceStep(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) { return 1; }
  const e = Math.floor(Math.log10(x));
  let best = 1, err = Infinity;
  for (const k of [e - 1, e, e + 1]) {
    for (const m of [1, 2, 5]) {
      const s = Number((m * 10 ** k).toPrecision(12));
      const r = Math.abs(Math.log(s / x));
      if (r < err - 1e-12) { err = r; best = s; }
    }
  }
  return best;
}

/* the display increment in a unit, given d in kg */
export function incrementIn(unit: Unit, dKg: number, custom: CustomUnit = DEFAULT_CUSTOM): number {
  if (unit === 'kg') { return dKg; }
  if (unit === 'custom' && custom.mode === 'pieces') { return 1; }
  return niceStep(fromKg(dKg, unit, custom));
}

/* decimals an increment shows: 0.01 -> 2, 0.5 -> 1, 10 -> 0 */
export function decimalsOf(step: number): number {
  if (!(step > 0)) { return 0; }
  const s = Number(step.toPrecision(12)).toString();
  if (s.includes('e-')) { return Number(s.split('e-')[1]); }
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/* round to a whole number of increments (half away from zero), as a number with exactly the step's decimals */
export function roundTo(x: number, step: number): number {
  if (!(step > 0)) { return x; }
  const n = Math.abs(x) / step;
  const k = Math.floor(n + 0.5 + 1e-9);
  const v = Math.sign(x) * k * step;
  return Number(v.toFixed(decimalsOf(step))) || 0;
}

/* the rounded value as text with the step's decimals: 12.3 at 0.01 -> "12.30" */
export function formatTo(x: number, step: number): string {
  return roundTo(x, step).toFixed(decimalsOf(step));
}

/* whole increments from a rounded value: 12.34 at 0.01 -> 1234 (the continuous output's digits) */
export function countsOf(x: number, step: number): number {
  const dec = decimalsOf(step);
  return Math.round(Math.abs(roundTo(x, step)) * 10 ** dec);
}
