/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): one per meter, because each feeder has its own load. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

export const equipment = (t: Tag): Equipment => ({ unit: /^(L3|Cmp|Ch|Main|Drive)/.exec(t.id)?.[1] ?? 'plant', kind: 'energy' });
