/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): one machine tool. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

export const equipment = (_t: Tag): Equipment => ({ unit: 'cnc', kind: 'machining' });
