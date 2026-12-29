/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): one process cell. Replace it with your device's machines, or leave it out for a single machine. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

export const equipment = (_t: Tag): Equipment => ({ unit: 'cell', kind: 'process' });
