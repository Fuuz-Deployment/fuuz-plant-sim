/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): process values and utilities. The batch and bottling clocks are in distillery.ts. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

export const equipment = (t: Tag): Equipment => ({ unit: t.id.split('_')[0] + '-values', kind: 'process' });
