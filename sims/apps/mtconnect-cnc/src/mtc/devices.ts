/*
 * devices.ts — the MTConnect device model, built from the core config.
 *
 *   device:      cfg.device.name + identity { deviceId, uuid, sampleInterval, descriptionText, …Description attributes }
 *   components:  cfg.settings.components = [{ id, type (XML element name), name?, nativeName?, parent? }]
 *                (parent '' / absent = directly under the Device)
 *   data items:  every tag with address.dataItemId:
 *                address = { component, dataItemId, name?, category, type, subType?, units?, nativeUnits?,
 *                            coordinateSystem?, source?, unavailable?, role? }
 *                component 'device' (or empty) = device-level item.
 * The address and components rules are Effect Schemas (../schemas.ts); the cross-checks against the tags are here.
 */
import type { Quality, Settings, SimConfig, Tag } from '@fuuz-sims/sdk';
import { addressErrors, componentErrors } from '../schemas.ts';

export { CATEGORIES, ROLES } from '../schemas.ts';
const NOT_DESCRIPTION = new Set(['deviceId', 'uuid', 'descriptionText', 'sampleInterval']);

/* a component of the model (the root is the Device itself) */
export interface ModelNode {
  id: string;
  type: string;
  name: string | undefined;
  nativeName?: string | undefined;
  description?: string | undefined;
  parent?: string;
  dataItems: DataItem[];
  children: ModelNode[];
}

export interface DataItem {
  id: string;
  name: string | undefined;
  category: string;
  type: string;
  subType: string | undefined;
  units: string | undefined;
  nativeUnits: string | undefined;
  coordinateSystem: string | undefined;
  representation: string | undefined;
  source: string | undefined;
  /* the holding component's id (the device id for device-level items) */
  component: string;
  tagId: string;
  role: string;
  unavailable: boolean;
  decimals: number | undefined;
  /* [device, …components] down to the holder (set by the Node agent for XPath) */
  ancestors?: ModelNode[];
}

export interface DeviceInfo {
  id: string;
  name: string;
  uuid: string;
  sampleInterval: unknown;
  description: Record<string, unknown>;
  descriptionText: string;
}

export interface DeviceModelDoc {
  device: DeviceInfo;
  root: ModelNode;
  componentsInOrder: ModelNode[];
  dataItems: DataItem[];
  byId: Map<string, DataItem>;
  byTag: Map<string, DataItem>;
}

/* an address field as text: absent / empty → undefined (the XML leaves the attribute out) */
const text = (v: unknown): string | undefined => (v ? String(v) : undefined);

/* Per-tag address rules (core calls this for every tag). */
export function validateAddress(tag: Tag): string[] {
  return addressErrors(tag.address || {}, tag.dataType);
}

/* Whole-config rules: components and data item ids (core passes the config). */
export function validateModel(settings: Settings, cfg: Partial<SimConfig> | undefined): string[] {
  const { errors: errs, ids } = componentErrors(settings['components']);
  const seen = new Set<unknown>();
  for (const t of cfg?.tags || []) {
    const a = t.address || {};
    const id = a['dataItemId'];
    if (!id) { continue; }
    if (seen.has(id)) { errs.push('duplicate dataItemId ' + String(id)); }
    seen.add(id);
    const comp = a['component'];
    if (comp && comp !== 'device' && !(typeof comp === 'string' && ids.has(comp))) { errs.push(`tag ${t.id}: unknown component ${String(comp)}`); }
    if (typeof id === 'string' && ids.has(id)) { errs.push(`dataItemId ${id} clashes with a component id`); }
  }
  return errs;
}

interface ComponentDef { id: string; type: string; name?: unknown; nativeName?: unknown; description?: unknown; parent?: unknown }

/*
 * Build the model the agents serve. Returns
 *   { device, root: { id, dataItems, children }, componentsInOrder, dataItems: [di], byId, byTag }
 */
export function buildModel(cfg: SimConfig): DeviceModelDoc {
  const idn = cfg.device.identity || {};
  const description: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(idn)) { if (!NOT_DESCRIPTION.has(k) && v !== '' && v !== undefined && v !== null) { description[k] = v; } }
  const deviceId = text(idn['deviceId']) ?? 'dev1';
  const device: DeviceInfo = {
    id: deviceId, name: cfg.device.name, uuid: text(idn['uuid']) ?? cfg.device.name,
    sampleInterval: idn['sampleInterval'] || undefined, description, descriptionText: text(idn['descriptionText']) ?? (cfg.device.description || '')
  };
  const root: ModelNode = { id: device.id, type: 'Device', name: device.name, dataItems: [], children: [] };
  const comps = new Map<string, ModelNode>();
  const defs = cfg.settings?.['components'];
  for (const c of (Array.isArray(defs) ? defs : []) as ComponentDef[]) {
    comps.set(c.id, { id: c.id, type: c.type, name: c.name as string | undefined, nativeName: c.nativeName as string | undefined, description: c.description as string | undefined, parent: (c.parent || '') as string, dataItems: [], children: [] });
  }
  for (const c of comps.values()) { (comps.get(c.parent ?? '') || root).children.push(c); }
  const dataItems: DataItem[] = [];
  for (const t of cfg.tags) {
    const a = t.address || {};
    if (!a['dataItemId']) { continue; }
    const comp = a['component'];
    const holder = comp && comp !== 'device' ? comps.get(comp as string) : root;
    if (!holder) { continue; }
    const di: DataItem = {
      id: String(a['dataItemId']), name: text(a['name']), category: a['category'] as string, type: a['type'] as string, subType: text(a['subType']),
      units: text(a['units']), nativeUnits: text(a['nativeUnits']), coordinateSystem: text(a['coordinateSystem']),
      representation: text(a['representation']), source: text(a['source']),
      component: holder.id, tagId: t.id, role: (a['role'] || '') as string, unavailable: !!a['unavailable'], decimals: t.decimals
    };
    holder.dataItems.push(di);
    dataItems.push(di);
  }
  /* pre-order list (device first) for stable stream documents */
  const componentsInOrder: ModelNode[] = [];
  const walk = (c: ModelNode) => { componentsInOrder.push(c); c.children.forEach(walk); };
  walk(root);
  return {
    device, root, componentsInOrder, dataItems,
    byId: new Map(dataItems.map(d => [d.id, d])),
    byTag: new Map(dataItems.map(d => [d.tagId, d]))
  };
}

/* Value → MTConnect text. Arrays (PATH_POSITION x y z) are space separated. */
export function mtValue(tag: Tag | null | undefined, value: unknown, quality: Quality | undefined, di: DataItem | undefined): string {
  if (di?.unavailable || quality === 'bad') { return 'UNAVAILABLE'; }
  const one = (v: unknown): string => {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) { return 'UNAVAILABLE'; }
      return tag?.decimals !== undefined ? v.toFixed(tag.decimals) : String(Math.round(v * 1e6) / 1e6);
    }
    if (typeof v === 'boolean') { return v ? 'true' : 'false'; }
    if (tag?.dataType === 'datetime') { return new Date(v as string | number).toISOString(); }
    const s = String(v ?? '');
    return s === '' ? 'UNAVAILABLE' : s;
  };
  return Array.isArray(value) ? value.map(one).join(' ') : one(value);
}
