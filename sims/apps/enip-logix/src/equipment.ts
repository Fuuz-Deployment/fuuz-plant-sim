/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): one packaging line, and its slow analog values. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

export const equipment = (t: Tag): Equipment => (/^(AI|Zone)_/.test(t.id) ? { unit: 'process', kind: 'process' } : { unit: 'line', kind: 'packaging' });
