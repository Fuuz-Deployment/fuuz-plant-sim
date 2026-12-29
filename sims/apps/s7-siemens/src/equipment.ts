/* equipment.ts — which machine each tag belongs to, for its pace (core irregular.ts): one packaging machine, its tank and the supplies. */
import type { Tag, Equipment } from '@fuuz-sims/sdk';

export const equipment = (t: Tag): Equipment => (
  /^(Tank|Pressure|Flow)/.test(t.id) ? { unit: 'tank', kind: 'process' }
    : /^(AirPressure|Humidity|Ambient|Voltage|Power|Energy)/.test(t.id) ? { unit: 'supplies', kind: 'energy' } : { unit: 'line', kind: 'packaging' });
