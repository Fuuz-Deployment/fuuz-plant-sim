/*
 * xml.mjs — MTConnect XML documents (Devices, Streams, Assets, Error) built as strings.
 *
 * Used by the Node agent (Haas-style and the standard fallback) and to write the Devices.xml
 * cppagent loads. Element names, attribute order and namespaces follow the MTConnect 1.x/2.x
 * schemas; the Haas flavour deliberately keeps Haas' own odd component element names
 * (Contourcontrol, Linearrotary, …) because the real NGC agent emits them (PROTOCOL.md §4.2).
 */

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

const attrs = obj => Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => ` ${k}="${esc(v)}"`).join('');

/* EXECUTION → Execution, PATH_FEEDRATE → PathFeedrate, x:COOLANT → x:Coolant */
export function elementName(type) {
  const [ns, t] = type.includes(':') ? type.split(':') : [null, type];
  const pascal = t.toLowerCase().split('_').map(w => (w ? w[0].toUpperCase() + w.slice(1) : '')).join('');
  return ns ? ns + ':' + pascal : pascal;
}

const ns = (doc, v) => `urn:mtconnect.org:MTConnect${doc}:${v}`;

/* "1.7" >= "1.7": schema versions compared as major.minor numbers */
export const atLeast = (v, want) => { const [a, b] = String(v).split('.').map(Number); const [c, d] = want.split('.').map(Number); return a > c || (a === c && (b || 0) >= d); };
/* Devices / Streams / Assets headers carry deviceModelChangeTime from 1.7 on (required by the 2.x XSDs, HeaderType;
   the Error header has none). */
const modelTime = (hdr, v) => (atLeast(v, '1.7') ? hdr.deviceModelChangeTime || hdr.creationTime : undefined);

function rootAttrs(doc, v, extNs) {
  const schemaUrl = `http://schemas.mtconnect.org/schemas/MTConnect${doc}_${v}.xsd`;
  const a = {
    'xmlns:m': ns(doc, v),
    xmlns: ns(doc, v),
    'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
    'xsi:schemaLocation': `${ns(doc, v)} ${schemaUrl}`
  };
  if (extNs) { a['xmlns:x'] = extNs; }
  return a;
}

/* ── Devices (probe) ──────────────────────────────────────────────────────────────────────── */

function dataItemXml(di, ind) {
  const a = attrs({ category: di.category, id: di.id, name: di.name, type: di.type, subType: di.subType, units: di.units, nativeUnits: di.nativeUnits, coordinateSystem: di.coordinateSystem, representation: di.representation });
  if (di.source) { return `${ind}<DataItem${a}><Source>${esc(di.source)}</Source></DataItem>\n`; }
  return `${ind}<DataItem${a}/>\n`;
}

function componentXml(c, ind) {
  let s = `${ind}<${c.type}${attrs({ id: c.id, name: c.name, nativeName: c.nativeName })}>\n`;
  if (c.description) { s += `${ind}  <Description>${esc(c.description)}</Description>\n`; }
  if (c.dataItems.length) { s += `${ind}  <DataItems>\n${c.dataItems.map(d => dataItemXml(d, ind + '    ')).join('')}${ind}  </DataItems>\n`; }
  if (c.children.length) { s += `${ind}  <Components>\n${c.children.map(k => componentXml(k, ind + '    ')).join('')}${ind}  </Components>\n`; }
  return s + `${ind}</${c.type}>\n`;
}

/* model: devices.mjs buildModel() result; hdr: { creationTime, sender, instanceId, version, bufferSize, assetBufferSize, assetCount } */
export function devicesDoc(model, hdr, schemaVersion, extNs) {
  const d = model.device;
  let s = `<?xml version="1.0" encoding="UTF-8"?>\n<MTConnectDevices${attrs(rootAttrs('Devices', schemaVersion, extNs))}>\n`;
  s += `  <Header${attrs({ creationTime: hdr.creationTime, sender: hdr.sender, instanceId: hdr.instanceId, version: hdr.version, assetBufferSize: hdr.assetBufferSize, assetCount: hdr.assetCount, bufferSize: hdr.bufferSize, deviceModelChangeTime: modelTime(hdr, schemaVersion) })}/>\n`;
  s += '  <Devices>\n';
  s += `    <Device${attrs({ id: d.id, name: d.name, uuid: d.uuid, sampleInterval: d.sampleInterval })}>\n`;
  s += `      <Description${attrs(d.description)}>${esc(d.descriptionText || '')}</Description>\n`;
  if (model.root.dataItems.length) { s += `      <DataItems>\n${model.root.dataItems.map(di => dataItemXml(di, '        ')).join('')}      </DataItems>\n`; }
  if (model.root.children.length) { s += `      <Components>\n${model.root.children.map(c => componentXml(c, '        ')).join('')}      </Components>\n`; }
  s += '    </Device>\n  </Devices>\n</MTConnectDevices>\n';
  return s;
}

/* ── Streams (current / sample) ───────────────────────────────────────────────────────────── */

/* obs: { seq, ts, di, value } for samples/events; { seq, ts, di, level, nativeCode, nativeSeverity, qualifier, text } for conditions */
function obsXml(o) {
  const di = o.di;
  const tsIso = new Date(o.ts).toISOString();
  if (di.category === 'CONDITION') {
    const level = o.level === 'UNAVAILABLE' ? 'Unavailable' : o.level[0] + o.level.slice(1).toLowerCase();
    const a = attrs({ dataItemId: di.id, timestamp: tsIso, sequence: o.seq, name: di.name, type: di.type, subType: di.subType, nativeCode: o.nativeCode, nativeSeverity: o.nativeSeverity, qualifier: o.qualifier });
    return o.text ? `<${level}${a}>${esc(o.text)}</${level}>` : `<${level}${a}/>`;
  }
  const el = elementName(di.type);
  return `<${el}${attrs({ dataItemId: di.id, timestamp: tsIso, sequence: o.seq, name: di.name, subType: di.subType })}>${esc(o.value)}</${el}>`;
}

/*
 * observations: obs list (already filtered and ordered). Groups them per component as agents do:
 * DeviceStream > ComponentStream (component element name, name, componentId) > Samples/Events/Condition.
 */
export function streamsDoc(model, hdr, schemaVersion, observations, extNs) {
  const d = model.device;
  const byComp = new Map();
  for (const o of observations) {
    const c = o.di.component;
    if (!byComp.has(c)) { byComp.set(c, { SAMPLE: [], EVENT: [], CONDITION: [] }); }
    byComp.get(c)[o.di.category].push(o);
  }
  let s = `<?xml version="1.0" encoding="UTF-8"?>\n<MTConnectStreams${attrs(rootAttrs('Streams', schemaVersion, extNs))}>\n`;
  s += `  <Header${attrs({ creationTime: hdr.creationTime, sender: hdr.sender, instanceId: hdr.instanceId, version: hdr.version, bufferSize: hdr.bufferSize, nextSequence: hdr.nextSequence, firstSequence: hdr.firstSequence, lastSequence: hdr.lastSequence, deviceModelChangeTime: modelTime(hdr, schemaVersion) })}/>\n`;
  s += '  <Streams>\n';
  s += `    <DeviceStream${attrs({ name: d.name, uuid: d.uuid })}>\n`;
  /* components in model order so documents are stable */
  for (const comp of model.componentsInOrder) {
    const g = byComp.get(comp.id);
    if (!g) { continue; }
    s += `      <ComponentStream${attrs({ component: comp.type, name: comp.name, componentId: comp.id })}>\n`;
    if (g.SAMPLE.length) { s += `        <Samples>\n${g.SAMPLE.map(o => '          ' + obsXml(o) + '\n').join('')}        </Samples>\n`; }
    if (g.EVENT.length) { s += `        <Events>\n${g.EVENT.map(o => '          ' + obsXml(o) + '\n').join('')}        </Events>\n`; }
    if (g.CONDITION.length) { s += `        <Condition>\n${g.CONDITION.map(o => '          ' + obsXml(o) + '\n').join('')}        </Condition>\n`; }
    s += '      </ComponentStream>\n';
  }
  s += '    </DeviceStream>\n  </Streams>\n</MTConnectStreams>\n';
  return s;
}

export function assetsDoc(hdr, schemaVersion) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<MTConnectAssets${attrs(rootAttrs('Assets', schemaVersion))}>\n  <Header${attrs({ creationTime: hdr.creationTime, sender: hdr.sender, instanceId: hdr.instanceId, version: hdr.version, assetBufferSize: hdr.assetBufferSize, assetCount: 0, deviceModelChangeTime: modelTime(hdr, schemaVersion) })}/>\n  <Assets/>\n</MTConnectAssets>\n`;
}

export function errorDoc(hdr, schemaVersion, errorCode, message) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<MTConnectError${attrs(rootAttrs('Error', schemaVersion))}>\n  <Header${attrs({ creationTime: hdr.creationTime, sender: hdr.sender, instanceId: hdr.instanceId, version: hdr.version, bufferSize: hdr.bufferSize })}/>\n  <Errors>\n    <Error errorCode="${esc(errorCode)}">${esc(message)}</Error>\n  </Errors>\n</MTConnectError>\n`;
}
