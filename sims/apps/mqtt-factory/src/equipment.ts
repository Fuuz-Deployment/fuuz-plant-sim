/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): one per device; each kind keeps its own time. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';
import type { RhythmKind } from '@fuuz-sims/sdk';

const KINDS: Record<string, RhythmKind> = { IMM: 'press', ASM: 'assembly', AGV: 'vehicle', CMP: 'energy', EM: 'energy' };
export const equipment = (t: Tag): Equipment => {
  const unit = String(t.address?.['device'] ?? 'factory');
  return { unit, kind: KINDS[unit.split('-')[0]!] ?? 'machine' };
};
