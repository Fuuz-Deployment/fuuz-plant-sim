/*
 * devices.mjs — the MTConnect device model, built from the core config.
 *
 *   device:      cfg.device.name + identity { deviceId, uuid, sampleInterval, descriptionText, …Description attributes }
 *   components:  cfg.settings.components = [{ id, type (XML element name), name?, nativeName?, parent? }]
 *                (parent '' / absent = directly under the Device)
 *   data items:  every tag with address.dataItemId:
 *                address = { component, dataItemId, name?, category, type, subType?, units?, nativeUnits?,
 *                            coordinateSystem?, source?, unavailable?, role? }
 *                component 'device' (or empty) = device-level item.
 */

export const CATEGORIES = ['SAMPLE', 'EVENT', 'CONDITION'];
export const ROLES = ['', 'availability', 'estop', 'execution', 'alarmText'];
const NOT_DESCRIPTION = new Set(['deviceId', 'uuid', 'descriptionText', 'sampleInterval']);
const ID_RX = /^[A-Za-z_][A-Za-z0-9_.\-]*$/;

/* Per-tag address rules (core calls this for every tag). */
export function validateAddress(tag) {
  const a = tag.address || {};
  const errs = [];
  if (!a.dataItemId) { return ['dataItemId is required (the MTConnect DataItem id)']; }
  if (!ID_RX.test(a.dataItemId)) { errs.push('dataItemId must be an XML id (letters, digits, _ . -)'); }
  if (!CATEGORIES.includes(a.category)) { errs.push('category must be SAMPLE, EVENT or CONDITION'); }
  if (!a.type || !/^([a-z]+:)?[A-Z][A-Z0-9_]*$/.test(a.type)) { errs.push('type must be an MTConnect type such as EXECUTION or x:COOLANT'); }
  if (a.role && !ROLES.includes(a.role)) { errs.push('role must be one of ' + ROLES.filter(Boolean).join(', ')); }
  if (a.category === 'CONDITION' && tag.dataType !== 'string') { errs.push('CONDITION items must be string tags (their value is the summary level)'); }
  return errs;
}

/* Whole-config rules: components and data item ids (core passes the config). */
export function validateModel(settings, cfg) {
  const errs = [];
  const comps = Array.isArray(settings.components) ? settings.components : [];
  const ids = new Set();
  for (const c of comps) {
    if (!c.id || !ID_RX.test(c.id)) { errs.push(`component id ${JSON.stringify(c.id)} is not a valid XML id`); continue; }
    if (ids.has(c.id)) { errs.push('duplicate component id ' + c.id); }
    ids.add(c.id);
    if (!c.type || !/^([a-z]+:)?[A-Za-z][A-Za-z0-9]*$/.test(c.type)) { errs.push(`component ${c.id}: type must be an element name such as Linear or Controller`); }
  }
  for (const c of comps) { if (c.parent && !ids.has(c.parent)) { errs.push(`component ${c.id}: unknown parent ${c.parent}`); } }
  const seen = new Set();
  for (const t of cfg?.tags || []) {
    const a = t.address || {};
    if (!a.dataItemId) { continue; }
    if (seen.has(a.dataItemId)) { errs.push('duplicate dataItemId ' + a.dataItemId); }
    seen.add(a.dataItemId);
    if (a.component && a.component !== 'device' && !ids.has(a.component)) { errs.push(`tag ${t.id}: unknown component ${a.component}`); }
    if (ids.has(a.dataItemId)) { errs.push(`dataItemId ${a.dataItemId} clashes with a component id`); }
  }
  return errs;
}

/*
 * Build the model the agents serve. Returns
 *   { device, root: { id, dataItems, children }, componentsInOrder, dataItems: [di], byId, byTag }
 * where di = { id, name, category, type, subType, units, nativeUnits, coordinateSystem, source, component, tagId, role, unavailable }.
 */
export function buildModel(cfg) {
  const idn = cfg.device.identity || {};
  const description = {};
  for (const [k, v] of Object.entries(idn)) { if (!NOT_DESCRIPTION.has(k) && v !== '' && v !== undefined && v !== null) { description[k] = v; } }
  const device = {
    id: idn.deviceId || 'dev1', name: cfg.device.name, uuid: idn.uuid || cfg.device.name,
    sampleInterval: idn.sampleInterval || undefined, description, descriptionText: idn.descriptionText || cfg.device.description || ''
  };
  const root = { id: device.id, type: 'Device', name: device.name, dataItems: [], children: [] };
  const comps = new Map();
  for (const c of cfg.settings?.components || []) { comps.set(c.id, { id: c.id, type: c.type, name: c.name, nativeName: c.nativeName, description: c.description, parent: c.parent || '', dataItems: [], children: [] }); }
  for (const c of comps.values()) { (comps.get(c.parent) || root).children.push(c); }
  const dataItems = [];
  for (const t of cfg.tags) {
    const a = t.address || {};
    if (!a.dataItemId) { continue; }
    const holder = a.component && a.component !== 'device' ? comps.get(a.component) : root;
    if (!holder) { continue; }
    const di = {
      id: a.dataItemId, name: a.name || undefined, category: a.category, type: a.type, subType: a.subType || undefined,
      units: a.units || undefined, nativeUnits: a.nativeUnits || undefined, coordinateSystem: a.coordinateSystem || undefined,
      representation: a.representation || undefined, source: a.source || undefined,
      component: holder.id, tagId: t.id, role: a.role || '', unavailable: !!a.unavailable, decimals: t.decimals
    };
    holder.dataItems.push(di);
    dataItems.push(di);
  }
  /* pre-order list (device first) for stable stream documents */
  const componentsInOrder = [];
  const walk = c => { componentsInOrder.push(c); c.children.forEach(walk); };
  walk(root);
  return {
    device, root, componentsInOrder, dataItems,
    byId: new Map(dataItems.map(d => [d.id, d])),
    byTag: new Map(dataItems.map(d => [d.tagId, d]))
  };
}

/* Value → MTConnect text. Arrays (PATH_POSITION x y z) are space separated. */
export function mtValue(tag, value, quality, di) {
  if (di?.unavailable || quality === 'bad') { return 'UNAVAILABLE'; }
  const one = v => {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) { return 'UNAVAILABLE'; }
      return tag?.decimals !== undefined ? v.toFixed(tag.decimals) : String(Math.round(v * 1e6) / 1e6);
    }
    if (typeof v === 'boolean') { return v ? 'true' : 'false'; }
    if (tag?.dataType === 'datetime') { return new Date(v).toISOString(); }
    const s = String(v ?? '');
    return s === '' ? 'UNAVAILABLE' : s;
  };
  return Array.isArray(value) ? value.map(one).join(' ') : one(value);
}
