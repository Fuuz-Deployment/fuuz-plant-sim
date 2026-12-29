/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): one dairy. The packaging line and vats keep their own clocks in plant.ts. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

export const equipment = (_t: Tag): Equipment => ({ unit: 'values', kind: 'process' });
