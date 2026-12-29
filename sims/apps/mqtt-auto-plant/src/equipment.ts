/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): the process values of each shop. The stations' own clocks are in plant.ts. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

export const equipment = (t: Tag): Equipment => ({ unit: 'values/' + String(t.address?.['device'] ?? 'plant'), kind: 'process' });
