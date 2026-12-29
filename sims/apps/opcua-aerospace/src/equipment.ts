/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): the rooms, autoclaves and utilities. The work centers' own clocks are in plant.ts. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

export const equipment = (t: Tag): Equipment => {
  const area = t.id.split('_')[0]!;
  return { unit: area + '-values', kind: area === 'UTIL' ? 'energy' : 'process' };
};
