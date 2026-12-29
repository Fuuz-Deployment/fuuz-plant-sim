/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): one line, whose machines stop and start together, and the compressed air. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

export const equipment = (t: Tag): Equipment => (/^Air/.test(t.id) ? { unit: 'air', kind: 'energy' } : { unit: 'line', kind: 'packaging' });
