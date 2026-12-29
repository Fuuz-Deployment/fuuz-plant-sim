/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): the process units by their prefix, the packaging line as one, and the utilities. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

const LINE = new Set(['Filler', 'Capper', 'CW', 'MD', 'CasePacker', 'Palletizer']), UTILITIES = new Set(['COLD', 'NH3', 'BLR', 'AIR', 'WTR', 'PWR']);
export const equipment = (t: Tag): Equipment => {
  const area = t.id.split('_')[0]!;
  return LINE.has(area) ? { unit: 'line', kind: 'packaging' } : { unit: area, kind: UTILITIES.has(area) ? 'energy' : 'process' };
};
