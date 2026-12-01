/*
 * native/generic.mjs: the "Native" tab of every simulator dashboard, built from the same layout data as the HTML tab
 * (dashboards/devices.mjs). No iframe and no page-side API calls: native canvas elements bound to two tables that a
 * Screen flow fills from the platform's own device subscriptions.
 *
 *   liveFlow(d)   Screen flow <device>Live: one deviceSubscription node per stream -> Decode (decode.js, JavaScript)
 *                 -> Stamp (JSONata: time and history slot) -> set "last update", upsert value rows, upsert history.
 *   nativeTab(d)  the canvas tab: header, one row of tiles / gauges / trends per layout section, then every value.
 *   nativeCfg(d)  the slice of the layout the decoder needs (kind, derive, UNS, streams, labels, trend keys).
 *
 * Starting values come from simsNativeSeed (seedFlow below): it asks simsDeviceDashboard for the same gateway read the
 * HTML tab uses and decodes it with the same decode.js, so a value that never changes is not blank on a driver that
 * publishes on change. (simsDeviceDashboard itself is shared with other branches' devices and is not changed here.)
 * Widgets with no native equivalent (data tree, UNS / Sparkplug browsers, bit grids, GPU heat map) are covered by the
 * "All values" table; the HTML tab keeps them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gaugeTransform } from './svg.mjs';
import { multiTrendTransform } from './charts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DECODE_JS = fs.readFileSync(path.join(HERE, 'decode.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(l => l.trim()).filter(Boolean).join('\n');
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
const q = s => JSON.stringify(s);
const ref = id => ({ id, name: id, label: id });

/* every stream of a device page, resolved: device, subscription coordinates and kind */
export function streamsOf(d) {
  const base = { driverType: d.driverType, driver: d.driver, subType: d.subType, kind: d.kind };
  if (d.streams && d.streams.length) { return d.streams.map(s => ({ ...base, ...s, device: s.device || d.device, kind: s.kind && s.kind !== 'modbus' ? s.kind : d.kind })); }
  return [{ ...base, device: d.streamDevice || d.device, subKey: d.subKey }];
}
/* Fuuz derives a flow's id from its name and capitalises a letter that follows a digit (simsLogixL83eLive -> simsLogixL83ELive) */
export const idOfName = name => name.replace(/(\d)([a-z])/g, (m, a, b) => a + b.toUpperCase());
export const names = d => ({ flowName: d.device + 'Live', flow: idOfName(d.device + 'Live'), form: d.device + 'NativeForm', table: d.device + 'Values', hist: d.device + 'History' });

const label = m => (m == null ? m : Object.fromEntries(Object.entries(m).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v])));
const widgets = d => (d.sections || []).flatMap(s => s.widgets || []);
export function nativeCfg(d) {
  const labels = {};
  for (const [k, s] of Object.entries(d.subs || {})) { labels[k] = { label: s.label, unit: s.unit, dp: s.dp, map: label(s.map) }; }
  for (const w of widgets(d)) {
    if (!w.key) { continue; }
    labels[w.key] = { label: (labels[w.key] && labels[w.key].label) || w.label, unit: w.unit ?? labels[w.key]?.unit, dp: w.dp ?? labels[w.key]?.dp, map: label(w.map) || labels[w.key]?.map };
  }
  for (const ds of Object.values(d.derive || {})) { for (const x of ds) { labels[x.key] = labels[x.key] || { label: x.label || x.key, map: label(x.map) }; } }
  const trend = {};
  for (const w of widgets(d)) { if (w.type === 'trend') { for (const s of w.series || []) { trend[s.key] = 1; } } }
  return { kind: d.kind, derive: d.derive, uns: d.uns, flatten: d.flatten, streams: streamsOf(d).map(s => ({ device: s.device, subKey: s.subKey, kind: s.kind })), labels, trend };
}
/* devices the starting-value read covers: register / tag / node streams (MQTT and HTTP endpoints have nothing to read) */
export const seedDevices = d => [...new Set(streamsOf(d).filter(s => !s.subKey && !s.subscription && !['mqtt', 'mtc', 'json'].includes(s.kind)).map(s => s.device))];

/* ── starting values: one System flow for every device ─────────────────────────────────────────────────────────── */
export const SEED_FLOW = 'simsNativeSeed';
export function seedFlow(devices) {
  const NCFGS = Object.fromEntries(devices.map(d => [d.device, nativeCfg(d)]));
  const js = [
    'var NCFGS = ' + JSON.stringify(NCFGS) + ';',
    DECODE_JS,
    'var C = NCFGS[String($state.context.dash)];',
    'var seed = $state.context.seed; if (typeof seed === "string") { try { seed = JSON.parse(seed); } catch (e) { seed = {}; } }',
    'return { rows: C ? NATIVE_ROWS(C, NATIVE_SEED(C, seed || {})).rows : [] };'
  ].join('\n');
  return { header: { name: SEED_FLOW, dataFlowTypeId: 'System', moduleId: 'simsShared', active: true, logLevelId: 'Info',
    description: 'Native dashboard tabs: the starting values of a simulator device (simsDeviceDashboard seedOnly read through the gateway), decoded into value rows. Request {device, dash}.' },
    nodes: [
      { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
      { id: 'ctx', name: 'Capture device', type: 'setContext', logging: LOG, data: { nextNodes: ['try'], transform: '{ "device": $string($.device), "dash": $exists($.dash) ? $string($.dash) : $string($.device) }' } },
      { id: 'try', name: 'Try device read', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['read'], catchNextNodes: ['none'] } },
      /* a JavaScript node sees $state.context, not the payload: the read goes into the context */
      { id: 'read', name: 'Read starting values', type: 'mergeContext', logging: LOG, data: { nextNodes: ['decode'], transform: '{ "seed": $executeFlow("simsDeviceDashboard", { "device": $state.context.device, "seedOnly": true }).data.seed }' } },
      { id: 'none', name: 'Read failed: start empty', type: 'mergeContext', logging: LOG, data: { nextNodes: ['decode'], transform: '{ "seed": "{}" }' } },
      { id: 'decode', name: 'Decode into rows', type: 'javascriptTransform', logging: LOG, data: { nextNodes: ['resp'], transform: js } },
      { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { nextNodes: [],
        responseTransform: '( $at := $fromMillis($millis(), "[H01]:[m01]:[s01]"); { "data": { "rows": $append([], $map($append([], $.rows), function($r) { $merge([$r, { "updated": $at }]) })) } } )' } }
    ] };
}

/* ── the live flow ────────────────────────────────────────────────────────────────────────────────────────────── */
const STAMP = `(
  $ms := $millis();
  $at := $fromMillis($ms, "[H01]:[m01]:[s01]");
  $slot := $string($floor($ms / 1000) % 120);
  {
    "at": $at,
    "rows": $append([], $map($append([], rows), function($r) { $merge([$r, { "updated": $at }]) })),
    "hist": $append([], $map($append([], hist), function($h) { $merge([$h, { "id": $h.k & "_" & $slot, "ms": $ms }]) }))
  }
)`;
export function liveFlow(d) {
  const n = names(d);
  const ss = streamsOf(d);
  const nodes = ss.map((s, i) => ({ id: 'ds' + i, name: 'Subscription ' + (s.subKey || s.device), type: 'deviceSubscription', logging: LOG, data: {
    deviceDriverType: ref(s.driverType), driver: ref(s.driver), device: ref(s.device), deviceGateway: ref(d.gateway),
    deviceSubscriptionType: { id: s.subType, label: s.subType }, deviceSubscription: ref(s.subscription || (s.subKey ? `sims.${s.device}.${s.subKey}` : '#')), nextNodes: ['msg'] } }));
  nodes.push(
    /* a JavaScript node sees $state.context, not the payload, and its return value is the next payload */
    { id: 'msg', name: 'Message into context', type: 'setContext', logging: LOG, data: { nextNodes: ['decode'], transform: '{ "msg": $ }' } },
    { id: 'decode', name: 'Decode message', type: 'javascriptTransform', logging: LOG, data: { nextNodes: ['stamp'], transform:
      'var C = ' + JSON.stringify(nativeCfg(d)) + ';\n' + DECODE_JS + '\nreturn NATIVE_ROWS(C, NATIVE_DECODE(C, $state.context.msg));' } },
    { id: 'stamp', name: 'Stamp time', type: 'transform', logging: LOG, data: { transform: STAMP, nextNodes: ['setAt', 'rows', 'hist'] } },
    { id: 'setAt', name: 'Set last update', type: 'setFieldValue', logging: LOG, data: { screenElementTransform: q(n.form), fieldTransform: q('lastUpdate'), valueTransform: 'at', nextNodes: [] } },
    { id: 'rows', name: 'Upsert value rows', type: 'changeTableData', logging: LOG, data: { screenElementTransform: q(n.table), action: 'upsertRows', rowsTransform: 'rows', nextNodes: [] } },
    { id: 'hist', name: 'Upsert trend samples', type: 'changeTableData', logging: LOG, data: { screenElementTransform: q(n.hist), action: 'upsertRows', rowsTransform: 'hist', nextNodes: [] } }
  );
  return { header: { name: n.flowName, dataFlowTypeId: 'Screen', moduleId: d.module, active: true, logLevelId: 'Info',
    description: `Native dashboard tab for ${d.device}: streams its device subscriptions into the screen (value table, trend history, last update).` }, nodes };
}

/* ── the canvas tab ───────────────────────────────────────────────────────────────────────────────────────────── */
const node = (resolvedName, props, name, parent, nodes = [], isCanvas = false) => ({ type: { resolvedName }, isCanvas, props, displayName: resolvedName, custom: { elementName: name }, parent, hidden: false, nodes, linkedNodes: {} });
const box = (extra = {}) => ({ padding: 0, margin: 0, flexDirection: 'row', flexWrap: true, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto',
  hidden: false, flexGrow: false, flexShrink: false, shadow: false, borderRadius: 0, collapsible: false, collapsedFooter: false, collapsedSize: 0, collapsedByDefault: false,
  onClickTransform: false, layout: 'flex', bordersInput: {}, justifyItems: 'start', style: {}, background: 'default', gap: '16px', ...extra });
const card = (extra = {}) => box({ flexDirection: 'column', flexWrap: false, padding: 16, margin: 8, background: 'paper', borderRadius: 6, shadow: true, gap: '8px', ...extra });
const TONE = { '#2e7d32': 'ok', '#00897b': 'ok', '#ed6c02': 'warning', '#d32f2f': 'error' };
const SERIES = { '#2e7d32': '#188B3F', '#00897b': '#00897B', '#ed6c02': '#CC7824', '#d32f2f': '#D92C26', '#0288d1': '#0072B2', '#3949ab': '#3949AB', '#757575': '#6B6B6B' };
const esc = s => String(s ?? '').replace(/[*_`#[\]]/g, m => '\\' + m);

export function nativeTab(d) {
  const n = names(d), cfg = nativeCfg(d);
  const des = {};
  const add = (id, x) => { des[id] = x; return id; };
  const text = (lbl, dataPath, extra = {}) => ({ type: 'display', label: lbl, labelPosition: { id: 'column', label: 'Top' }, formElement: n.form, dataPath, target: { dataPath: null },
    width: '100%', height: 'auto', padding: 0, labelFontSize: 'caption', fontSize: 'h5', validation: { required: false }, visible: true, ...extra });
  const fixed = (key, md, extra = {}) => text(' ', key, { labelPosition: { id: 'null', label: 'None' }, format: 'markdown', fontSize: 'body1',
    data: { __transform: q(md), __dynamicFields: { payload: null, context: [] }, __cacheKey: key, __remote: false }, ...extra });
  const row = (key, field) => `$components.${n.table}.data[id = ${q(key)}].${field}`;
  const fromRow = (lbl, id, key, field, extra = {}) => text(lbl, 'v_' + id, { ...extra,
    data: { __transform: `( $v := ${row(key, field)}; $exists($v) ? $v : "—" )`, __dynamicFields: { payload: null, context: [`components.${n.table}.data`] }, __cacheKey: 'v' + id, __remote: false } });
  const svg = (id, transform, height, ctx) => ({ padding: 0, width: '100%', height, validation: { required: false }, uniqueValidationEnabled: false, visible: true, type: 'svg', useFlexGrow: true,
    inputSVG: { __transform: transform, __dynamicFields: { payload: null, context: [ctx] }, __cacheKey: id, __remote: false, __fallbackValue: null } });
  const H_ROWS = `$components.${n.hist}.data`, H_CTX = `components.${n.hist}.data`, T_CTX = `components.${n.table}.data`;

  /* header */
  /* wraps, so a long subtitle (AI data center) moves LAST UPDATE to its own line instead of running into it */
  add('hdr', node('Container', box({ alignItems: 'flex-end', justifyContent: 'space-between', flexWrap: true, margin: 8, width: 'auto' }), 'NHeader', 'page', ['hdrText', 'updated'], true));
  add('hdrText', node('Container', box({ flexDirection: 'column', flexWrap: false, gap: '2px', flexGrow: true, width: '520px', style: { minWidth: 0 } }), 'NHeaderText', 'hdr', ['title', 'sub'], true));
  add('title', node('DisplayText', fixed('title', '## ' + esc(d.title)), 'NTitle', 'hdrText'));
  add('sub', node('DisplayText', fixed('sub', esc([d.subtitle, ...(d.chips || [])].filter(Boolean).join(' · ') + ` · ${d.device} on ${d.gateway}`), { fontSize: 'body2' }), 'NSubtitle', 'hdrText'));
  add('updated', node('DisplayText', text('LAST UPDATE', 'lastUpdate', { width: '120px', fontSize: 'body1' }), 'NLastUpdate', 'hdr'));

  const sections = [];
  let wi = 0;
  for (const [si, s] of (d.sections || []).entries()) {
    const kids = [];
    for (const w of s.widgets || []) {
      const id = 'w' + (wi++);
      const meta = cfg.labels[w.key] || {};
      const lbl = (w.label || meta.label || w.key || '').toUpperCase() + (w.unit && !['gauge', 'trend'].includes(w.type) ? '' : '');
      if (['kpi', 'counter', 'text', 'state', 'lamp', 'progress'].includes(w.type) && w.key) {
        const c = add(id, node('Container', card({ width: 'calc(25% - 16px)', flexGrow: false, gap: '4px', style: { minWidth: '170px' } }), 'N' + id, 'sec' + si, [id + 't'], true));
        const field = w.type === 'state' || w.type === 'lamp' ? 'state' : 'value';
        const extra = w.type === 'lamp' ? { data: { __transform: `( $n := ${row(w.key, 'num')}; $exists($n) ? ($n != 0 ? ${q(w.on || 'On')} : ${q(w.off || 'Off')}) : "—" )`, __dynamicFields: { payload: null, context: [T_CTX] }, __cacheKey: 'v' + id, __remote: false } } : {};
        add(id + 't', node('DisplayText', { ...fromRow(lbl, id, w.key, field, w.type === 'text' ? { fontSize: 'h6' } : {}), ...extra }, 'N' + id + 'Text', c));
        kids.push(c);
      } else if (w.type === 'gauge' && w.key) {
        const bands = (w.bands || []).map((b, i, a) => ({ from: Math.max(w.min ?? 0, b[0]), to: i + 1 < a.length ? a[i + 1][0] : (w.max ?? 100), tone: TONE[b[1]] || 'info' })).filter(b => b.to > b.from);
        const c = add(id, node('Container', card({ width: 'calc(25% - 16px)', flexGrow: false, style: { minWidth: '260px' } }), 'N' + id, 'sec' + si, [id + 'h', id + 'g'], true));
        add(id + 'h', node('DisplayText', fixed(id + 'h', '**' + esc(w.label || meta.label) + '**', { fontSize: 'subtitle1' }), 'N' + id + 'Title', c));
        add(id + 'g', node('SVGInput', svg(id + 'g', gaugeTransform({ value: row(w.key, 'num'), min: w.min ?? 0, max: w.max ?? 100, unit: w.unit || meta.unit || '', label: '', ranges: bands, decimals: w.dp ?? 1 }), '210px', T_CTX), 'N' + id + 'Gauge', c));
        kids.push(c);
      } else if (w.type === 'trend' && (w.series || []).length) {
        const c = add(id, node('Container', card({ width: 'calc(50% - 16px)', flexGrow: true, style: { minWidth: '420px' } }), 'N' + id, 'sec' + si, [id + 'h', id + 'g'], true));
        add(id + 'h', node('DisplayText', fixed(id + 'h', '**' + esc(w.label) + '**' + (w.unit ? ' · ' + esc(w.unit) : '') + ' · last 2 minutes', { fontSize: 'subtitle1' }), 'N' + id + 'Title', c));
        add(id + 'g', node('SVGInput', svg(id + 'g', multiTrendTransform({ rows: H_ROWS, spanS: 120, H: 220, min: w.min ?? null, max: w.max ?? null,
          series: w.series.map((s, i) => ({ key: s.key, label: s.label || s.key, color: SERIES[s.color] || s.color || ['#0072B2', '#CC7824', '#056130'][i % 3], step: !!s.step, area: i === 0 && w.series.length === 1 })) }), '220px', H_CTX), 'N' + id + 'Trend', c));
        kids.push(c);
      }
    }
    if (!kids.length) { continue; }
    add('secT' + si, node('DisplayText', fixed('secT' + si, '### ' + esc(s.title), { fontSize: 'h6' }), 'NSectionTitle' + si, 'page'));
    /* a 4-column grid like the HTML tab (a row of 8 tiles was 7 + 1), and tiles keep their own height beside a gauge */
    add('sec' + si, node('Container', box({ gap: '0px', alignItems: 'flex-start' }), 'NSection' + si, 'page', kids, true));
    sections.push('secT' + si, 'sec' + si);
  }

  /* every value: the starting read, then upserted live */
  const seed = seedDevices(d);
  const seedTx = seed.length ? '$append([], [' + seed.map(dev => `$executeFlow("${SEED_FLOW}", { "device": ${q(dev)}, "dash": ${q(d.device)} }).data.rows`).join(', ') + '])' : '[]';
  add('tableCard', node('Container', card({ width: 'auto' }), 'NTableCard', 'page', [n.table, 'histBox'], true));
  /* tall enough for every row, so the grid doesn't scroll itself and cut off its last row (Robot) */
  const tableH = String(Math.min(1200, 64 + (Object.keys(cfg.labels).length + 4) * 42));
  add(n.table, node('Table', { margin: 0, width: '100%', height: tableH, flexGrow: false, query: { api: 'Application', query: null, dataPath: 'edges', dataTransform: { transform: seedTx, remote: true }, dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, filterPredicate: {} },
    selectable: 'none', showToolPanels: false, showStatusBar: false, enableGrouping: false, enableCharts: false, showColumnMenu: false, hideTableHeader: false, tableName: 'All values' }, n.table, 'tableCard', ['cTag', 'cKey', 'cVal', 'cUpd'], true));
  add('cTag', node('TableColumn', { label: 'Value', format: 'text', sortable: true, dataPath: 'tag', field: 'tag', width: '300px', query: {} }, 'NColName', n.table));
  add('cKey', node('TableColumn', { label: 'Key', format: 'text', sortable: true, dataPath: 'key', field: 'key', width: '260px', query: {} }, 'NColKey', n.table));
  add('cVal', node('TableColumn', { label: 'Current', format: 'text', sortable: false, dataPath: 'value', field: 'value', width: '260px', query: {} }, 'NColValue', n.table));
  add('cUpd', node('TableColumn', { label: 'Updated', format: 'text', sortable: true, dataPath: 'updated', field: 'updated', width: '120px', query: {} }, 'NColUpdated', n.table));
  /* the history table is never shown (a 1px box): it only holds the samples the trends draw */
  add('histBox', node('Container', box({ height: '1px', overflow: 'hidden', margin: 0 }), 'NHistoryBox', 'tableCard', [n.hist], true));
  add(n.hist, node('Table', { margin: 0, width: '100%', height: '1', flexGrow: false, query: { api: 'Application', query: null, dataPath: 'edges', dataTransform: { transform: '[]', remote: false }, dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, filterPredicate: {} },
    selectable: 'none', showToolPanels: false, showStatusBar: false, enableGrouping: false, enableCharts: false, showColumnMenu: false, hideTableHeader: true, tableName: ' ' }, n.hist, 'histBox', ['hMs', 'hV'], true));
  add('hMs', node('TableColumn', { label: 'ms', format: 'text', sortable: false, dataPath: 'ms', field: 'ms', query: {} }, 'NHistMs', n.hist));
  add('hV', node('TableColumn', { label: 'v', format: 'text', sortable: false, dataPath: 'v', field: 'v', query: {} }, 'NHistV', n.hist));

  add('page', node('Container', box({ flexDirection: 'column', flexWrap: false, gap: '4px' }), 'NPage', 'form', ['hdr', ...sections, 'tableCard'], true));
  des.form = node('Form', { query: { api: 'Application', query: null, dataPath: 'edges[0]', dataTransform: { transform: '{ "lastUpdate": "—" }', remote: false }, dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, dataChangeIndicatorSize: 'normal' },
    blockNavigationWhenDirty: false, enableConfirmOnDataChanged: false, flexGrow: false, flexShrink: false, height: 'auto' }, n.form, 'ROOT', ['page'], true);
  des.ROOT = node('Screen', { padding: 8, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', hidden: false, flexGrow: true,
    shadow: false, borderRadius: 0, flowsDelay: 0, removeOuterMargin: false, background: 'default', intervals: [], screenDataFlowIds: [n.flow], pageLoadDataFlowIds: [] }, 'Screen', null, ['form'], true);
  return { type: 'canvas', name: 'Native', tabTitle: 'Native', props: { design: des } };
}
