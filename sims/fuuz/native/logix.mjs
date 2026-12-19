#!/usr/bin/env node
/*
 * native/logix.mjs: the ControlLogix dashboard as a native Fuuz canvas screen (no iframe, no page-side API calls).
 *
 *   node logix.mjs            writes dist/logix-screen.json + dist/logix-flow.json
 *
 * How it updates live: the Screen root lists the Screen flow `simsLogixLive` in `screenDataFlowIds`. That flow starts
 * with a `deviceSubscription` source node (the platform's own subscription, in the user's session) and, per message
 * `{ topic, value }`, writes into the form (`setFieldValue`), upserts the tag table (`changeTableData`) and keeps the
 * speed history. Elements bind to the form's data. Nothing on the page holds a token or calls an API itself.
 *
 * Probe findings this relies on (mesIsa95, 2026-11-30):
 *   - setFieldValue's element is the element *name* as a JSONata string: "\"logixForm\"" (not $components.logixForm).
 *   - deviceSubscription delivers only with every dropdown set AND deviceSubscription { id: "#" } (a wildcard);
 *     with the subscription left out it receives nothing. Messages are { topic, value }, value as a string.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gaugeTransform, LIGHT } from './svg.mjs';
import { multiTrendTransform, timelineTransform, rateTransform } from './charts.mjs';
import { healthSection, healthInterval } from './generic.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/* The PLC is two Fuuz devices: the gateway scans each device's tags as one group at that device's scan rate and publishes
   only changes. simsLogixL83e (1 s): speed, counts, state, alarm, HMI; simsLogixL83eSlow (10 s): set point and recipe. */
export const DEV = { id: 'simsLogixL83e', slow: 'simsLogixL83eSlow', gateway: 'sims-gateway', driverType: 'plc', driver: 'ethernetIpPlc', subType: 'tagValues' };
export const FLOW_ID = 'simsLogixLive', FORM = 'logixForm', TABLE = 'logixTags', HIST = 'speedHist', HEALTH = 'logixHealth';
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
const q = s => JSON.stringify(s);
const ref = id => ({ id, name: id, label: id });

/* ── the flow ─────────────────────────────────────────────────────────────────────────────────────────────────── */
export function flow(gateway = DEV.gateway) {
  /* one message → { key, value (number when numeric), raw, at } */
  const shape = `(
  $key := $split(topic, ".")[-1];
  $raw := $string(value);
  $num := $contains($raw, /^-?[0-9]+(\\.[0-9]+)?([eE][-+]?[0-9]+)?$/) ? $round($number($raw), 2) : null;
  { "key": $key, "value": $type($num) = "number" ? $num : ($raw = "true" ? true : ($raw = "false" ? false : $raw)), "raw": $raw, "at": $now() }
)`;
  return { header: { name: FLOW_ID, dataFlowTypeId: 'Screen', moduleId: 'simsLogix', active: true, logLevelId: 'Info',
      description: 'Native ControlLogix dashboard: streams the controller tag subscriptions into the screen (form fields, tag table, speed history).' },
    nodes: [
      { id: 'ds', name: 'ControlLogix tags', type: 'deviceSubscription', logging: LOG, data: {
        deviceDriverType: ref(DEV.driverType), driver: ref(DEV.driver), device: ref(DEV.id), deviceGateway: ref(gateway),
        deviceSubscriptionType: { id: DEV.subType, label: DEV.subType }, deviceSubscription: ref('#'), nextNodes: ['shape'] } },
      { id: 'dsSlow', name: 'ControlLogix tags (slow scan)', type: 'deviceSubscription', logging: LOG, data: {
        deviceDriverType: ref(DEV.driverType), driver: ref(DEV.driver), device: ref(DEV.slow), deviceGateway: ref(gateway),
        deviceSubscriptionType: { id: DEV.subType, label: DEV.subType }, deviceSubscription: ref('#'), nextNodes: ['shape'] } },
      { id: 'shape', name: 'Shape tag value', type: 'transform', logging: LOG, data: { transform: shape, nextNodes: ['setAt', 'row', 'hist'] } },
      { id: 'setAt', name: 'Set last update', type: 'setFieldValue', logging: LOG, data: {
        screenElementTransform: q(FORM), fieldTransform: q('lastUpdate'), valueTransform: '$fromMillis($toMillis(at), "[H01]:[m01]:[s01]")', nextNodes: [] } },
      { id: 'row', name: 'Upsert tag row', type: 'changeTableData', logging: LOG, data: {
        screenElementTransform: q(TABLE), action: 'upsertRows', rowsTransform: '( $t := $fromMillis($toMillis(at), "[H01]:[m01]:[s01]"); [{ "id": key, "tag": key, "value": $string(value), "num": $type(value) = "number" ? value : null, "updated": $t },'
          /* the heartbeat row the Device health section's Live stream card reads (generic.mjs healthSection) */
          + ' { "id": "__stream", "tag": "Last message", "value": $t, "ms": $toMillis(at), "updated": $t }] )', nextNodes: [] } },
      /* setFieldValue writes the form as it loaded plus the one field, so state that accumulates lives in tables
         (upsertRows merges): one history row per tag per second, 120 slots each, read by the trends and timeline */
      { id: 'hist', name: 'Tag sample to history', type: 'changeTableData', logging: LOG, data: {
        screenElementTransform: q(HIST), action: 'upsertRows',
        rowsTransform: '[{ "id": key & "_" & $string($floor($toMillis(at) / 1000) % 120), "k": key, "ms": $toMillis(at), "v": $type(value) = "number" ? value : null, "s": $string(value) }]', nextNodes: [] } }
    ] };
}

/* ── starting values: the Logix driver publishes on change only, so a tag that never changes (set point, recipe,
   state text) would stay blank. The form loads them once through this System flow (server side, the platform's
   own device function call), then the live flow takes over. ─────────────────────────────────────────────────── */
export const READ_FLOW_ID = 'simsLogixRead';
export const TAGS = [['Line.State', 'DINT'], ['Line.StateText', 'STRING'], ['Line.Speed', 'REAL'], ['Line.SpeedSP', 'REAL'],
  ['Line.GoodCount', 'DINT'], ['AlarmCode', 'DINT'], ['HMI_Start', 'BOOL'], ['Recipe.Name', 'STRING']];
export function readFlow() {
  const read = `(
  $r := $executeDeviceFunction({ "deviceId": ${q(DEV.id)}, "functionId": "plcReadTags", "functionTimeoutSeconds": 4,
    "request": ${JSON.stringify(TAGS.map(([tag, type]) => ({ tag, type })))} });
  $rows := $r.error ? [] : $append([], $r.response);
  $tags := $merge($append([{}], $rows.{ $replace(tagName, ".", "_"): $type(tagValue) = "number" ? $round(tagValue, 2) : tagValue }));
  $now := $fromMillis($millis(), "[H01]:[m01]:[s01]");
  { "lastUpdate": $now, "readError": $r.error ? $string($r.error) : null,
    "rows": [$each($tags, function($v, $k) { { "id": $k, "tag": $k, "value": $string($v), "num": $type($v) = "number" ? $v : null, "updated": $now } })] }
)`;
  return { header: { name: READ_FLOW_ID, dataFlowTypeId: 'System', moduleId: 'simsLogix', active: true, logLevelId: 'Info',
      description: 'Native ControlLogix dashboard: reads every dashboard tag once (plcReadTags through the gateway) for the form\'s starting values.' },
    nodes: [
      /* a failed device call (gateway offline, or the platform unable to deliver function requests to it) must not
         fail the screen's load: return no starting rows and let the live stream fill them in */
      { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['try'] } },
      { id: 'try', name: 'Try device read', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['read'], catchNextNodes: ['fallback'] } },
      { id: 'read', name: 'Read tags', type: 'transform', logging: LOG, data: { transform: read, nextNodes: ['res'] } },
      { id: 'fallback', name: 'Read failed: start empty', type: 'transform', logging: { ...LOG, executionFailed: false }, data: {
        transform: '{ "lastUpdate": $fromMillis($millis(), "[H01]:[m01]:[s01]"), "readError": "device read failed", "rows": [] }', nextNodes: ['res'] } },
      { id: 'res', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '$', nextNodes: [] } }
    ] };
}

/* ── the screen ───────────────────────────────────────────────────────────────────────────────────────────────── */
const node = (resolvedName, props, name, parent, nodes = [], isCanvas = false) => ({ type: { resolvedName }, isCanvas, props, displayName: resolvedName, custom: { elementName: name }, parent, hidden: false, nodes, linkedNodes: {} });
/* the props a platform Container carries (as the designer saves them): spacing only works with layout "flex" and a CSS gap */
const box = (extra = {}) => ({ padding: 0, margin: 0, flexDirection: 'row', flexWrap: true, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto',
  hidden: false, flexGrow: false, flexShrink: false, shadow: false, borderRadius: 0, collapsible: false, collapsedFooter: false, collapsedSize: 0, collapsedByDefault: false,
  onClickTransform: false, layout: 'flex', bordersInput: {}, justifyItems: 'start', style: {}, background: 'default', gap: '16px', ...extra });
/* a kit SurfaceCard / KpiTile: paper, 6px radius, elevation 1 */
const card = (extra = {}) => box({ flexDirection: 'column', flexWrap: false, padding: 16, margin: 8, background: 'paper', borderRadius: 6, shadow: true, gap: '8px', ...extra });
const text = (label, dataPath, extra = {}) => ({ type: 'display', label, labelPosition: { id: 'column', label: 'Top' }, formElement: FORM, dataPath, target: { dataPath: null },
  width: '100%', height: 'auto', padding: 0, labelFontSize: 'caption', fontSize: 'h4', validation: { required: false }, visible: true, ...extra });
const fixedText = (key, md, extra = {}) => text(' ', key, { labelPosition: { id: 'null', label: 'None' }, format: 'markdown', fontSize: 'body1',
  data: { __transform: q(md), __dynamicFields: { payload: null, context: [] }, __cacheKey: key, __remote: false }, ...extra });
const svg = (key, transform, height, ctx) => ({ padding: 0, width: '100%', height, validation: { required: false }, uniqueValidationEnabled: false, visible: true, type: 'svg', useFlexGrow: true,
  inputSVG: { __transform: transform, __dynamicFields: { payload: null, context: [ctx] }, __cacheKey: key, __remote: false, __fallbackValue: null } });
/* a value from the tags table (rows upserted live by the flow, starting rows from the read flow) */
const tagRow = (key, field) => `$components.${TABLE}.data[id = "${key}"].${field}`;
/* numbers are formatted in the transform (as the generic Native tabs do): with the DisplayText's own number format the
   numeric tiles stayed empty while the string tiles (state, recipe) showed */
const fromTable = (label, key, field, extra = {}) => {
  const { format, decimals, ...rest } = extra;
  const pic = format === 'integer' ? '#,##0' : decimals ? '#,##0.' + '0'.repeat(decimals) : '#,##0.##';
  const tx = field === 'num' ? `( $n := ${tagRow(key, 'num')}; $type($n) = "number" ? $formatNumber($n, ${q(pic)}) : "—" )` : `( $v := ${tagRow(key, field)}; $exists($v) ? $v : "—" )`;
  return text(label, 'kpi_' + key, { ...rest, data: { __transform: tx, __dynamicFields: { payload: null, context: [`components.${TABLE}.data`] }, __cacheKey: 'kpi' + key, __remote: false } });
};

const KPIS = [
  ['LINE STATE', 'Line_StateText', 'value', {}],
  ['LINE SPEED · PPM', 'Line_Speed', 'num', { format: 'number', decimals: 1 }],
  ['SET POINT · PPM', 'Line_SpeedSP', 'num', { format: 'number', decimals: 1 }],
  ['GOOD COUNT', 'Line_GoodCount', 'num', { format: 'integer' }],
  ['ALARM CODE', 'AlarmCode', 'num', { format: 'integer' }],
  ['RECIPE', 'Recipe_Name', 'value', { fontSize: 'h6' }]
];

export function design(gateway = DEV.gateway) {
  const d = {};
  const add = (id, n) => { d[id] = n; return id; };
  const formQuery = { api: 'Application', query: null, dataPath: 'edges[0]', dataTransform: { transform: `$executeFlow("${READ_FLOW_ID}", {})`, remote: true }, dataSubscription: { enabled: false },
    autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, dataChangeIndicatorSize: 'normal' };

  /* header: title + what it is on the left, last update on the right */
  add('hdr', node('Container', box({ alignItems: 'flex-end', justifyContent: 'space-between', flexWrap: false, margin: 8, width: 'auto' }), 'Header', 'page', ['hdrText', 'updated'], true));
  add('hdrText', node('Container', box({ flexDirection: 'column', flexWrap: false, gap: '2px', flexGrow: true, width: 'auto' }), 'HeaderText', 'hdr', ['title', 'sub'], true));
  add('title', node('DisplayText', fixedText('title', '## Packaging Line · ControlLogix 1756-L83E'), 'Title', 'hdrText'));
  add('sub', node('DisplayText', fixedText('sub', `EtherNet/IP · ethernetIpPlc · slot 0 · host.docker.internal · gateway ${gateway}`, { fontSize: 'body2' }), 'Subtitle', 'hdrText'));
  add('updated', node('DisplayText', text('LAST UPDATE', 'lastUpdate', { width: '120px', fontSize: 'body1' }), 'LastUpdate', 'hdr'));

  /* KPI tiles: equal width, wrap on narrow screens */
  const kpiIds = KPIS.map(([label, key, field, extra], i) => {
    const c = add('k' + i, node('Container', card({ width: '170px', flexGrow: true, gap: '4px' }), 'Kpi' + i, 'kpis', ['kt' + i], true));
    add('kt' + i, node('DisplayText', fromTable(label, key, field, extra), 'KpiText' + i, c));
    return c;
  });
  add('kpis', node('Container', box(), 'Kpis', 'page', kpiIds, true));

  /* charts: the shared-ui kit gauge and trend, drawn as SVG by transforms over the form data */
  const cardTitle = (id, md, parent) => add(id, node('DisplayText', fixedText(id, md, { fontSize: 'subtitle1' }), id, parent));
  add('gaugeCard', node('Container', card({ width: '320px', flexGrow: false }), 'GaugeCard', 'charts', ['gaugeTitle', 'gauge'], true));
  cardTitle('gaugeTitle', '**Line speed**', 'gaugeCard');
  add('gauge', node('SVGInput', svg('gauge', gaugeTransform({ value: tagRow('Line_Speed', 'num'), min: 0, max: 300, unit: 'ppm', label: 'Packages per minute',
    ranges: [{ from: 0, to: 60, tone: 'warning' }, { from: 60, to: 260, tone: 'ok' }, { from: 260, to: 300, tone: 'error' }] }), '230px', `components.${TABLE}.data`), 'SpeedGauge', 'gaugeCard'));
  const H_ROWS = `$components.${HIST}.data`, H_CTX = `components.${HIST}.data`;
  add('trendCard', node('Container', card({ width: '420px', flexGrow: true }), 'TrendCard', 'charts', ['trendTitle', 'trend', 'histBox'], true));
  cardTitle('trendTitle', '**Line speed vs set point** · last 2 minutes, ppm', 'trendCard');
  add('trend', node('SVGInput', svg('trend', multiTrendTransform({ rows: H_ROWS, spanS: 120, H: 240, series: [
    { key: 'Line_Speed', label: 'Speed', color: LIGHT.series[0], area: true },
    { key: 'Line_SpeedSP', label: 'Set point', color: LIGHT.series[1], dash: '6 4', step: true, current: tagRow('Line_SpeedSP', 'num') }] }), '240px', H_CTX), 'SpeedTrend', 'trendCard'));
  /* the history table: never shown (a 1px box), it only holds the samples the charts draw */
  add('histBox', node('Container', box({ height: '1px', overflow: 'hidden', margin: 0 }), 'HistoryBox', 'trendCard', [HIST, HEALTH], true));

  /* row 2: performance (speed as % of set point) and good count with its throughput */
  add('perfCard', node('Container', card({ width: '320px', flexGrow: false }), 'PerfCard', 'charts2', ['perfTitle', 'perf'], true));
  cardTitle('perfTitle', '**Performance** · speed vs set point', 'perfCard');
  add('perf', node('SVGInput', svg('perf', gaugeTransform({ value: `( $sp := ${tagRow('Line_SpeedSP', 'num')}; $type($sp) = "number" and $sp > 0 ? 100 * ${tagRow('Line_Speed', 'num')} / $sp : null )`,
    min: 0, max: 120, unit: '%', label: 'of set point', decimals: 0,
    ranges: [{ from: 0, to: 80, tone: 'error' }, { from: 80, to: 95, tone: 'warning' }, { from: 95, to: 120, tone: 'ok' }] }), '230px', `components.${TABLE}.data`), 'PerfGauge', 'perfCard'));
  add('countCard', node('Container', card({ width: '420px', flexGrow: true }), 'CountCard', 'charts2', ['countTitle', 'countRate', 'count'], true));
  cardTitle('countTitle', '**Good count** · last 2 minutes', 'countCard');
  add('countRate', node('DisplayText', text(' ', 'countRate', { labelPosition: { id: 'null', label: 'None' }, format: 'markdown', fontSize: 'body2',
    data: { __transform: rateTransform({ rows: H_ROWS, key: 'Line_GoodCount', unit: 'packages / min' }), __dynamicFields: { payload: null, context: [H_CTX] }, __cacheKey: 'countRate', __remote: false } }), 'CountRate', 'countCard'));
  add('count', node('SVGInput', svg('count', multiTrendTransform({ rows: H_ROWS, spanS: 120, H: 210, series: [
    { key: 'Line_GoodCount', label: 'Good count', color: LIGHT.series[2], area: true, current: tagRow('Line_GoodCount', 'num') }] }), '210px', H_CTX), 'CountTrend', 'countCard'));
  add('charts2', node('Container', box(), 'Charts2', 'page', ['perfCard', 'countCard'], true));

  /* row 3: line state timeline */
  /* in a row like the other charts: an SVG element sizes itself from a flex-row card, not from a column's stretch */
  add('stateCard', node('Container', card({ width: '420px', flexGrow: true }), 'StateCard', 'charts3', ['stateTitle', 'timeline'], true));
  add('charts3', node('Container', box(), 'Charts3', 'page', ['stateCard'], true));
  cardTitle('stateTitle', '**Line state** · last 2 minutes', 'stateCard');
  add('timeline', node('SVGInput', svg('timeline', timelineTransform({ rows: H_ROWS, key: 'Line_StateText', current: tagRow('Line_StateText', 'value'), spanS: 120 }), '92px', H_CTX), 'StateTimeline', 'stateCard'));
  add(HIST, node('Table', { margin: 0, width: '100%', height: '1', flexGrow: false, query: { api: 'Application', query: null, dataPath: 'edges', dataTransform: { transform: '{ "edges": $append([], edges.node) }', remote: false }, dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, filterPredicate: {} },
    selectable: 'none', showToolPanels: false, showStatusBar: false, enableGrouping: false, enableCharts: false, showColumnMenu: false, hideTableHeader: false, tableName: ' ' }, HIST, 'histBox', ['hMs', 'hV'], true));
  add('hMs', node('TableColumn', { label: 'ms', format: 'text', sortable: false, dataPath: 'ms', field: 'ms', query: {} }, 'HistMs', HIST));
  add('hV', node('TableColumn', { label: 'v', format: 'text', sortable: false, dataPath: 'v', field: 'v', query: {} }, 'HistV', HIST));
  add('charts', node('Container', box(), 'Charts', 'page', ['gaugeCard', 'trendCard'], true));

  /* device health (the same four cards as every other Native tab): after the machine, before the raw tags */
  const health = healthSection({ device: DEV.id, form: FORM, table: TABLE, health: HEALTH, subsKeys: TAGS.map(([t]) => t.replace(/\./g, '_')) }, add);

  /* tag table: starting rows from the read flow, then upserted live by the screen flow */
  add('tableCard', node('Container', card({ width: 'auto' }), 'TableCard', 'page', [TABLE], true));
  add(TABLE, node('Table', { margin: 0, width: '100%', height: '340', flexGrow: false, query: { api: 'Application', query: null, dataPath: 'edges', dataTransform: { transform: `( $rows := $executeFlow("${READ_FLOW_ID}", {}).rows; { "edges": $append($append([], edges.node), $rows) } )`, remote: true }, dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, filterPredicate: {} },
    selectable: 'none', showToolPanels: false, showStatusBar: false, enableGrouping: false, enableCharts: false, showColumnMenu: false, hideTableHeader: false, tableName: 'Controller tags' }, TABLE, 'tableCard', ['cTag', 'cVal', 'cUpd'], true));
  add('cTag', node('TableColumn', { label: 'Tag', format: 'text', sortable: true, dataPath: 'tag', field: 'tag', width: '320px', query: {} }, 'ColTag', TABLE));
  add('cVal', node('TableColumn', { label: 'Value', format: 'text', sortable: false, dataPath: 'value', field: 'value', width: '320px', query: {} }, 'ColValue', TABLE));
  add('cUpd', node('TableColumn', { label: 'Updated', format: 'text', sortable: true, dataPath: 'updated', field: 'updated', width: '160px', query: {} }, 'ColUpdated', TABLE));

  /* one column container carries the spacing (the Form itself has no gap) */
  add('page', node('Container', box({ flexDirection: 'column', flexWrap: false }), 'Page', 'form', ['hdr', 'kpis', 'charts', 'charts2', 'charts3', ...health, 'tableCard'], true));
  d.form = node('Form', { query: formQuery, blockNavigationWhenDirty: false, enableConfirmOnDataChanged: false, flexGrow: false, flexShrink: false, height: 'auto' }, FORM, 'ROOT', ['page'], true);
  d.ROOT = node('Screen', { padding: 8, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', hidden: false, flexGrow: true,
    shadow: false, borderRadius: 0, flowsDelay: 0, removeOuterMargin: false, background: 'default', intervals: [healthInterval(HEALTH)], screenDataFlowIds: [FLOW_ID], pageLoadDataFlowIds: [] }, 'LogixNativeScreen', null, ['form'], true);

  /* the event console tab as the working dashboards have it (a DisplayText bound to a form on another tab broke it:
     "ce is not a function"); the container's label is the title */
  const consoleTab = { ROOT: node('Screen', { padding: 0, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', hidden: false, flexGrow: true, shadow: false, borderRadius: 0, flowsDelay: 0, removeOuterMargin: false, background: 'default', style: { minWidth: 0, maxWidth: '100%', overflowX: 'hidden' } }, 'LogixConsoleScreen', null, ['consoleBox'], true),
    consoleBox: node('Container', { padding: 16, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', display: 'flex', flexGrow: false, shadow: false, borderRadius: 8, gap: '0px', background: 'paper',
      /* one screen high and scrolling itself: the console grows with every message and would scroll the page endlessly */
      label: `Live events · ${DEV.id}`, collapsible: false, height: 'calc(100vh - 230px)', overflow: 'auto', style: { minWidth: 0, maxWidth: '100%', height: 'calc(100vh - 230px)', overflowX: 'hidden', overflowY: 'auto' } }, 'simsLogixEventConsoleBox', 'ROOT', ['console'], true),
    console: node('EventConsoleAdapter', { label: `Every message from ${DEV.id} on ${gateway}`,
      bindingKey: { __transform: `"mfgx.tenant." & $metadata.tenant.id & ".deviceSubscription.plc.ethernetIpPlc.${DEV.id}.${gateway}.tagValues.sims.#"`, __remote: false },
      subscribeOnMount: true, padding: 8, width: '100%', height: 'auto' }, 'simsLogixEventConsole', 'consoleBox') };
  /* tab 1: the HTML-rendered dashboard (shared simsDeviceDashboard flow, shared-ui kit look); tab 2 native; tab 3 events */
  const htmlTab = {
    ROOT: node('Screen', { padding: 0, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', hidden: false, flexGrow: true, shadow: false, borderRadius: 0, flowsDelay: 0, removeOuterMargin: true, background: 'default', style: { minWidth: 0, maxWidth: '100%', overflowX: 'hidden' } }, 'LogixDashboardScreen', null, ['dashForm'], true),
    dashForm: node('Form', { query: { api: 'Application', query: null, dataPath: 'edges[0]', dataTransform: { transform: `$executeFlow("simsDeviceDashboard", { "device": "${DEV.id}", "theme": $metadata.settings.ThemeMode })`, remote: true }, dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, dataChangeIndicatorSize: 'normal' },
      blockNavigationWhenDirty: false, enableConfirmOnDataChanged: false, flexGrow: false, flexShrink: false, height: 'auto' }, 'simsLogixDashboardForm', 'ROOT', ['dashInner'], true),
    dashInner: node('Container', { padding: 0, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', display: 'flex', flexGrow: false, shadow: false, borderRadius: 0, gap: '0px', background: 'default' }, 'simsLogixDashboardInner', 'dashForm', ['dashDisplay'], true),
    dashDisplay: node('DisplayText', { type: 'display', format: 'markdown', label: '', labelPosition: { id: 'null', label: 'None' }, dataPath: 'data.markdown', formElement: 'simsLogixDashboardForm', query: { fields: [] }, width: '100%', height: 'auto', validation: { required: false }, visible: true }, 'simsLogixDashboardDisplay', 'dashInner')
  };
  return { components: [
    { type: 'canvas', name: 'Dashboard', tabTitle: 'Dashboard', props: { design: htmlTab } },
    { type: 'canvas', name: 'Native', tabTitle: 'Native', props: { design: d } },
    { type: 'canvas', name: 'EventConsole', tabTitle: 'Event Console', props: { design: consoleTab } }] };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'logix-screen.json'), JSON.stringify(design(), null, 1));
  fs.writeFileSync(path.join(HERE, 'dist', 'logix-flow.json'), JSON.stringify(flow(), null, 1));
  console.log('dist/logix-screen.json, dist/logix-flow.json');
}
