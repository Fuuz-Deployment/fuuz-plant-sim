/*
 * tags.ts — the plant's tag list (contracts/lib/resolve.mjs, ported to src/engine/contracts) as core
 * tags, and the OPC UA attributes the original plant-sim server gave each node.
 *
 *   core tag id    <module or WorkUnit code>_<signal>, every character outside [A-Za-z0-9_] as _
 *                  (RF01_PLC_Cmd_Request, RF01_TAGPRN_PrinterStatus); unique per plant
 *   address.path   the full OPC UA path from the enterprise (ENT-ACME/SITE-DETROIT/…/RF01/PLC/Heartbeat);
 *                  the node id is ns=1;s=<address.path>. The bridge joins core tags to engine tags on it.
 *   generator      manual: the engine is the only source of values (bridge.ts)
 *   writable       PLC/Cmd/Request (String, the command mailbox) and PLC/Cmd/MesWatchdog (UInt32, roofing)
 */
import type { TagInput } from '@fuuz-sims/sdk';
import type { ResolvedPlant, ResolvedTag } from './engine/types.ts';

export type NodeKind = 'events' | 'facts' | 'watchdog' | 'request' | 'analog' | 'variable';
export const ANALOG_CLASSES = new Set(['PROCESS', 'SETPOINT', 'COUNTER']);
export const CORE_TYPE: Record<string, string> = { Double: 'float64', Int32: 'int32', UInt32: 'uint32', Boolean: 'bool', String: 'string' };
const RING_SIGNALS = new Set(['Events/Ring', 'PLC/Facts/Ring']);

/* what kind of OPC UA node the original server made for this tag */
export function nodeKind(tag: ResolvedTag): NodeKind {
  if (RING_SIGNALS.has(tag.signal)) { return tag.signal === 'Events/Ring' ? 'events' : 'facts'; }
  if (tag.writable && tag.signal === 'PLC/Cmd/MesWatchdog') { return 'watchdog'; }
  if (tag.writable) { return 'request'; }
  const numeric = tag.dataType === 'Double' || tag.dataType === 'Int32' || tag.dataType === 'UInt32';
  return numeric && ANALOG_CLASSES.has(tag.class) ? 'analog' : 'variable';
}

/* the Description attribute, word for word as plant-sim set it */
export function uaDescription(tag: ResolvedTag): string {
  switch (nodeKind(tag)) {
    case 'events': return 'Event ring: JSON array of the last 128 events (contracts/data-classes.md)';
    case 'facts': return 'Fact ring: JSON array of the last 64 facts (contracts/plc-interface.md)';
    case 'watchdog': return 'Fuuz watchdog: write any changing UInt32 every few seconds; unchanged for watchdogSec = Fuuz gone';
    case 'request': return 'Command mailbox: write one JSON {seq, code, type, payload} (contracts/plc-interface.md)';
    case 'analog': return (tag.standard ? 'standard ' : '') + tag.class + ' ' + tag.signal;
    default: { const states = tag.states && tag.states.length ? ' [' + tag.states.join('|') + ']' : ''; return tag.class + ' ' + tag.signal + states; }
  }
}

/* EURange default of an analog node without lo / hi */
export const hiDefault = (tag: ResolvedTag): number => (tag.class === 'COUNTER' ? (tag.dataType === 'UInt32' ? 4294967295 : 1e9) : 1000);

const initial = (dt: string): string | boolean | number => (dt === 'String' ? '' : dt === 'Boolean' ? false : 0);

export function tagId(tag: ResolvedTag): string {
  let id = ((tag.module || tag.workunit) + '_' + tag.signal).replace(/[^A-Za-z0-9_]/g, '_');
  if (!/^[A-Za-z_]/.test(id)) { id = 'T_' + id; }
  return id;
}

/* resolved plant → core tag list (same order as the engine's tag store) */
/* a core tag of the plant (TagInput with the fields set here always present) */
export type PlantTag = TagInput & { id: string; address: { path: string }; range?: { min: number; max: number } };
export function coreTagsFor(plant: ResolvedPlant): PlantTag[] {
  const used = new Set<string>();
  return plant.tags.map(t => {
    let id = tagId(t);
    for (let n = 2; used.has(id); n++) { id = tagId(t) + '_' + n; }
    used.add(id);
    const tag: PlantTag = {
      id,
      name: (t.module ? t.module : t.workunit) + '/' + t.signal,
      description: uaDescription(t),
      dataType: CORE_TYPE[t.dataType] || 'string',
      unit: t.unit || '',
      writable: !!t.writable,
      generator: { type: 'manual', value: initial(t.dataType) },
      address: { path: t.path }
    };
    if (typeof t.lo === 'number' && typeof t.hi === 'number') { tag.range = { min: t.lo, max: t.hi }; }
    return tag;
  });
}

export const selectionOf = (plant: ResolvedPlant): { type: string; size: string } => ({ type: plant.plantType, size: plant.size });
