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
 * Health cards, state pills, progress bars, bit grids, MTConnect conditions, UNS device cards and the GPU heat map are
 * drawn as SVG from the value rows (widgets.mjs). Widgets that need the page's own memory (data tree, Sparkplug message
 * counts, the AMR map, robot and mission tables) stay on the HTML tab; the "All values" table lists the same values.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gaugeTransform } from './svg.mjs';
import { multiTrendTransform } from './charts.mjs';
import { TONES, toneOf, statusPill, statePill, lampPill, progressBar, bitGrid, conditionList, unsCards, heatMap } from './widgets.mjs';
import { stored, STORED_QUERY, STORED_READ } from './last-values.mjs';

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
export const names = d => ({ flowName: d.device + 'Live', flow: idOfName(d.device + 'Live'), form: d.device + 'NativeForm', table: d.device + 'Values', hist: d.device + 'History', health: d.device + 'Health' });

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
  return { kind: d.kind, derive: d.derive, uns: d.uns, flatten: d.flatten, amrFleet: d.amr?.fleetPrefix, streams: streamsOf(d).map(s => ({ device: s.device, subKey: s.subKey, kind: s.kind })), labels, trend };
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
      { id: 'ctx', name: 'Capture device', type: 'setContext', logging: LOG, data: { nextNodes: ['smode'], transform: '{ "device": $exists($.device) ? $string($.device) : $string($.dash), "dash": $exists($.dash) ? $string($.dash) : $string($.device), "stored": $.stored = true }' } },
      /* an MQTT dashboard has nothing to read once: its last values, kept by <device>LastValues (last-values.mjs) */
      { id: 'smode', name: 'Stored values?', type: 'ifElse', logging: LOG, data: { transform: '$state.context.stored = true', onTrueNextNodes: ['stry'], onFalseNextNodes: ['try'] } },
      { id: 'stry', name: 'Try stored values', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['sq'], catchNextNodes: ['snone'] } },
      { id: 'sq', name: 'Read stored values', type: 'query', logging: LOG, data: { api: 'application', query: STORED_QUERY,
        variablesTransform: '{ "w": { "id": { "_eq": $state.context.dash } } }', nextNodes: ['sresp'] } },
      { id: 'sresp', name: 'Stored values response', type: 'response', logging: LOG, data: { nextNodes: [], responseTransform: '{ "data": ' + STORED_READ + ' }' } },
      { id: 'snone', name: 'No stored values', type: 'response', logging: LOG, data: { nextNodes: [], responseTransform: '{ "data": { "rows": [], "hist": [] } }' } },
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
    /* plus one heartbeat row (__stream, "Last message") the Live stream card reads */
    "rows": $append($map($append([], rows), function($r) { $merge([$r, { "updated": $at }]) }), [{ "id": "__stream", "key": "__stream", "tag": "Last message", "value": $at, "state": $at, "ms": $ms, "updated": $at }]),
    "hist": $append([], $map($append([], hist), function($h) { $merge([$h, { "id": $h.k & "_" & $slot, "ms": $ms }]) }))
  }
)`;
/* MQTT sources stream many topics through one wildcard subscription: their live flows decode a second at a time */
export const BATCH_MS = 1000;
export const batched = d => streamsOf(d).some(s => ['mqtt', 'amr'].includes(s.kind || d.kind));
export function liveFlow(d) {
  const n = names(d);
  const ss = streamsOf(d);
  const nodes = ss.map((s, i) => ({ id: 'ds' + i, name: 'Subscription ' + (s.subKey || s.device), type: 'deviceSubscription', logging: LOG, data: {
    deviceDriverType: ref(s.driverType), driver: ref(s.driver), device: ref(s.device), deviceGateway: ref(d.gateway),
    deviceSubscriptionType: { id: s.subType, label: s.subType }, deviceSubscription: ref(s.subscription || (s.subKey ? `sims.${s.device}.${s.subKey}` : '#')), nextNodes: [batched(d) ? 'collect' : 'msg'] } }));
  /* a busy broker (the auto plant sends ~250 messages a burst) gets one table upsert a second instead of one a message:
     each upsert redraws every tile, and that kept a freshly opened tab from filling for half a minute */
  if (batched(d)) { nodes.push({ id: 'collect', name: 'Collect a second of messages', type: 'collect', logging: LOG, data: { batchCount: 1000, batchTimeMs: BATCH_MS, payloadCombinationStrategy: 'index', contextCombinationStrategy: 'first', nextNodes: ['msg'] } }); }
  nodes.push(
    /* a JavaScript node sees $state.context, not the payload, and its return value is the next payload */
    { id: 'msg', name: 'Message into context', type: 'setContext', logging: LOG, data: { nextNodes: ['decode'], transform: '{ "msg": $ }' } },
    { id: 'decode', name: 'Decode message', type: 'javascriptTransform', logging: LOG, data: { nextNodes: ['stamp'], transform:
      'var C = ' + JSON.stringify(nativeCfg(d)) + ';\n' + DECODE_JS + '\nreturn NATIVE_BATCH(C, $state.context.msg);' } },
    { id: 'stamp', name: 'Stamp time', type: 'transform', logging: LOG, data: { transform: STAMP, nextNodes: ['setAt', 'rows', 'hasHist'] } },
    /* most messages carry no trend key: an empty upsert still counts as a change of the history table and redraws every
       trend, which on a busy broker (auto plant, ~250 messages a burst) kept the tiles from redrawing for half a minute */
    { id: 'hasHist', name: 'Any trend samples?', type: 'ifElse', logging: LOG, data: { transform: '$count($.hist) > 0', onTrueNextNodes: ['hist'], onFalseNextNodes: [] } },
    { id: 'setAt', name: 'Set last update', type: 'setFieldValue', logging: LOG, data: { screenElementTransform: q(n.form), fieldTransform: q('lastUpdate'), valueTransform: 'at', nextNodes: [] } },
    { id: 'rows', name: 'Upsert value rows', type: 'changeTableData', logging: LOG, data: { screenElementTransform: q(n.table), action: 'upsertRows', rowsTransform: 'rows', nextNodes: [] } },
    { id: 'hist', name: 'Upsert trend samples', type: 'changeTableData', logging: LOG, data: { screenElementTransform: q(n.hist), action: 'upsertRows', rowsTransform: 'hist', nextNodes: [] } }
  );
  return { header: { name: n.flowName, dataFlowTypeId: 'Screen', moduleId: d.module, active: true, logLevelId: 'Info',
    description: `Native dashboard tab for ${d.device}: streams its device subscriptions into the screen (value table, trend history, last update).` }, nodes };
}

/* ── device health: simsDeviceDashboard {health} (the HTML tab's health form) as three rows ──────────────────────
   The HTML tab's renderHealth(): the gateway link carries the status (a device record's own status is often never set). */
const STATUS_COLOR = `function($ok) { $ok = true ? ${q(TONES.ok)} : ($ok = false ? ${q(TONES.error)} : ${q(TONES.neutral)}) }`;
export function healthTransform(device) {
  return `(
  $h := $executeFlow("simsDeviceDashboard", { "device": ${q(device)}, "health": true }).data.health;
  $h := $type($h) = "string" ? $eval($h) : $h;
  $n := $h.deviceGatewayDevice.edges[0].node;
  $d := $n.device; $g := $n.deviceGateway;
  $col := ${STATUS_COLOR};
  $t := function($s) { $type($s) = "string" ? $fromMillis($toMillis($s), "[H01]:[m01]:[s01]") : "never" };
  $hum := function($k) { ( $s := $replace($k, /([a-z])([A-Z])/, "$1 $2"); $uppercase($substring($s, 0, 1)) & $lowercase($substring($s, 1)) ) };
  $m := $n.deviceMetrics;
  $mk := $type($m) = "object" ? $join($map($keys($m)[[0..3]], function($k) { $hum($k) & ": **" & $formatNumber($lookup($m, $k), "#,##0") & "**" }), "  \\n") : "";
  $subs := $count($h.deviceSubscription.edges);
  $dok := $type($d.statusOk) = "boolean" ? $d.statusOk : $n.statusOk;
  $exists($h.error) or $not($exists($n)) ? [
    { "id": "dev", "status": $exists($h.error) ? "Unavailable" : "Not linked", "color": ${q(TONES.error)}, "text": $exists($h.error) ? $h.error : "This device is not linked to a gateway in this tenant." },
    { "id": "link", "status": "Unknown", "color": ${q(TONES.neutral)}, "text": "—" },
    { "id": "gw", "status": "Unknown", "color": ${q(TONES.neutral)}, "text": "—" }
  ] : [
    { "id": "dev",
      "status": $d.active = false ? "Inactive" : ($dok = false ? "Fault" : ($dok ? "Healthy" : "Unknown")),
      "color": $d.active = false ? ${q(TONES.error)} : $col($dok),
      "text": $join([$d.name & " · " & $d.deviceDriver.name & ($d.active = false ? "" : " · active"), $d.statusMessage, "checked " & $t($type($d.statusLastUpdatedAt) = "string" ? $d.statusLastUpdatedAt : $n.statusLastUpdatedAt)][$type($) = "string" and $ != ""], "  \\n") },
    { "id": "link",
      "status": $n.statusOk = false ? "Fault" : ($n.statusOk ? "Connected" : "Unknown"),
      "color": $col($n.statusOk),
      "text": $join([$n.statusMessage, $mk != "" ? $mk : $string($subs) & " subscriptions", "checked " & $t($n.statusLastUpdatedAt)][$type($) = "string" and $ != ""], "  \\n") },
    { "id": "gw",
      "status": $g.socketActive ? "Online" : ($g.socketActive = false ? "Offline" : "Unknown"),
      "color": $g.socketActive = false ? ${q(TONES.error)} : $col($g.statusOk),
      "text": $join([$g.name & ($type($g.applicationVersion) = "string" ? " · v" & $g.applicationVersion : ""), $g.statusMessage, "socket " & ($g.socketActive ? "active" : "inactive")][$type($) = "string" and $ != ""], "  \\n") }
  ]
)`;
}

/* a Table's data transform receives the connection ({ total, edges: [{ node }] }) and returns { edges: <rows> } */
const tableRows = rowsExpr => `( $rows := ${rowsExpr}; { "edges": $append($append([], edges.node), $rows) } )`;

/* ── the canvas tab ───────────────────────────────────────────────────────────────────────────────────────────── */
const node = (resolvedName, props, name, parent, nodes = [], isCanvas = false) => ({ type: { resolvedName }, isCanvas, props, displayName: resolvedName, custom: { elementName: name }, parent, hidden: false, nodes, linkedNodes: {} });
const box = (extra = {}) => ({ padding: 0, margin: 0, flexDirection: 'row', flexWrap: true, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto',
  hidden: false, flexGrow: false, flexShrink: false, shadow: false, borderRadius: 0, collapsible: false, collapsedFooter: false, collapsedSize: 0, collapsedByDefault: false,
  onClickTransform: false, layout: 'flex', bordersInput: {}, justifyItems: 'start', style: {}, background: 'default', gap: '16px', ...extra });
const card = (extra = {}) => box({ flexDirection: 'column', flexWrap: false, padding: 16, margin: 8, background: 'paper', borderRadius: 6, shadow: true, gap: '8px', ...extra });
const TONE = { '#2e7d32': 'ok', '#00897b': 'ok', '#ed6c02': 'warning', '#d32f2f': 'error' };
const SERIES = { '#2e7d32': '#188B3F', '#00897b': '#00897B', '#ed6c02': '#CC7824', '#d32f2f': '#D92C26', '#0288d1': '#0072B2', '#3949ab': '#3949AB', '#757575': '#6B6B6B' };
const esc = s => String(s ?? '').replace(/[*_`#[\]]/g, m => '\\' + m);
/* card bases (each grows to fill its row): a quarter of a 1600 px screen with the side menu, a half, the full row;
   and the status pill height (a 220 x 30 view box) */
const W_UNIT = '240px', W_HALF = '560px', W_FULL = '100%', PILL_H = '38px';
/* split n cards into rows of at most `per`, as evenly as they go: 5 at 4 per row is 3 + 2, 7 is 4 + 3, never 4 + 1 */
export const balance = (n, per) => { const rows = Math.ceil(n / per), out = []; for (let r = 0; r < rows; r++) { out.push(Math.floor(n / rows) + (r < n % rows ? 1 : 0)); } return out; };

/* ── device health: four cards (Device, Device on gateway, Gateway, Live stream), shared by every Native tab ──────
   Adds 'healthT' and 'healthSec' (parent 'page': put both in the page's children) and the hidden health table
   <health> (parent 'histBox'), through the caller's add(id, element). The Screen needs healthInterval(health), and
   the live flow must upsert a "__stream" heartbeat row ({ id, ms, updated }) into <table> with every message. */
export const healthInterval = health => ({ action: `$components.${health}.fn.search()`, interval: 15 });
export function healthSection({ device, form, table, health, subsKeys = [] }, add) {
  const text = (lbl, dataPath, extra = {}) => ({ type: 'display', label: lbl, labelPosition: { id: 'column', label: 'Top' }, formElement: form, dataPath, target: { dataPath: null },
    width: '100%', height: 'auto', padding: 0, labelFontSize: 'caption', fontSize: 'h5', validation: { required: false }, visible: true, ...extra });
  const fixed = (key, md, extra = {}) => text(' ', key, { labelPosition: { id: 'null', label: 'None' }, format: 'markdown', fontSize: 'body1',
    data: { __transform: q(md), __dynamicFields: { payload: null, context: [] }, __cacheKey: key, __remote: false }, ...extra });
  const dyn = (lbl, id, tx, ctx, extra = {}) => text(lbl, 'v_' + id, { ...extra, data: { __transform: tx, __dynamicFields: { payload: null, context: ctx }, __cacheKey: 'v' + id, __remote: false } });
  const svg = (id, transform, height, ctx) => ({ padding: 0, width: '100%', height, validation: { required: false }, uniqueValidationEnabled: false, visible: true, type: 'svg', useFlexGrow: true,
    inputSVG: { __transform: transform, __dynamicFields: { payload: null, context: [].concat(ctx) }, __cacheKey: id, __remote: false, __fallbackValue: null } });
  const n = { table, health }, T_CTX = `components.${table}.data`;
  const HL_CTX = `components.${n.health}.data`;

  /* device health: the HTML tab's four cards, from a hidden table the screen reloads every 15 s */
  const healthCard = (key, title, pillTx, textTx, ctx) => {
    const c = add('h_' + key, node('Container', card({ width: W_UNIT, flexGrow: true, gap: '6px', style: { minWidth: W_UNIT } }), 'NHealth' + key, 'healthSec', ['h_' + key + 't', 'h_' + key + 'p', 'h_' + key + 'x'], true));
    add('h_' + key + 't', node('DisplayText', fixed('h_' + key + 't', esc(title.toUpperCase()), { fontSize: 'caption' }), 'NHealth' + key + 'Title', c));
    add('h_' + key + 'p', node('SVGInput', { ...svg('h_' + key + 'p', pillTx, PILL_H, ctx[0]), inputSVG: { ...svg('h_' + key + 'p', pillTx, PILL_H, ctx[0]).inputSVG, __dynamicFields: { payload: null, context: ctx } } }, 'NHealth' + key + 'Pill', c));
    add('h_' + key + 'x', node('DisplayText', dyn(' ', 'h_' + key + 'x', textTx, ctx, { labelPosition: { id: 'null', label: 'None' }, format: 'markdown', fontSize: 'body2' }), 'NHealth' + key + 'Text', c));
    return c;
  };
  const hRow = id => `$components.${n.health}.data[id = ${q(id)}]`;
  const hCards = ['dev', 'link', 'gw'].map((k, i) => healthCard(k, ['Device', 'Device on gateway', 'Gateway'][i],
    statusPill({ text: `( $h := ${hRow(k)}; $exists($h) ? $h.status : "Checking" )`, color: `( $h := ${hRow(k)}; $exists($h) ? $h.color : ${q(TONES.neutral)} )` }),
    `( $h := ${hRow(k)}; $exists($h) ? $h.text : "Checking…" )`, [HL_CTX]));
  /* live stream: the heartbeat row the live flow writes with every message; the health reload re-evaluates it every 15 s */
  const SROW = `$components.${n.table}.data[id = "__stream"]`;
  const fresh = `( $s := ${SROW}; $exists($s) and $millis() - $s.ms < 30000 )`;
  const reporting = subsKeys.length
    ? `$count($filter($components.${n.table}.data, function($e) { $e.id in ${q(subsKeys)} }))`
    : `$count($components.${n.table}.data[id != "__stream"])`;
  hCards.push(healthCard('stream', 'Live stream',
    statusPill({ text: `( $s := ${SROW}; $not($exists($s)) ? "Waiting" : (${fresh} ? "Streaming" : "Quiet") )`, color: `( ${fresh} ? ${q(TONES.ok)} : ${q(TONES.warning)} )` }),
    `( $s := ${SROW}; $k := ${reporting}; $k & ${q(subsKeys.length ? ` of ${subsKeys.length} subscriptions reporting` : ' values')} & "  \\n" & ($exists($s) ? "last message " & $s.updated : "no message yet since the tab opened") )`,
    [T_CTX, HL_CTX]));
  add('healthT', node('DisplayText', fixed('healthT', '### Device health', { fontSize: 'h6' }), 'NHealthTitle', 'page'));
  add('healthSec', node('Container', box({ gap: '0px', alignItems: 'stretch' }), 'NHealthSection', 'page', hCards, true));
  add(health, node('Table', { margin: 0, width: '100%', height: '1', flexGrow: false, query: { api: 'Application', query: null, dataPath: 'edges', dataTransform: { transform: tableRows(healthTransform(device)), remote: true }, dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, filterPredicate: {} },
    selectable: 'none', showToolPanels: false, showStatusBar: false, enableGrouping: false, enableCharts: false, showColumnMenu: false, hideTableHeader: false, tableName: ' ' }, health, 'histBox', ['hlId'], true));
  add('hlId', node('TableColumn', { label: 'id', format: 'text', sortable: false, dataPath: 'id', field: 'id', query: {} }, 'NHealthId', health));
  return ['healthT', 'healthSec'];
}

/* the history rows plus one "__rate" sample per finished second: how many messages (decode.js "__msg:" samples) arrived in it */
export const rateRows = rows => `(
  $all := $append([], ${rows});
  $m := $filter($all, function($e) { $type($e.k) = "string" and $substring($e.k, 0, 6) = "__msg:" and $type($e.ms) = "number" });
  $m := $append([], $m);
  $cur := $floor($millis() / 1000);
  $secs := $distinct($map($m, function($e) { $floor($e.ms / 1000) }));
  $secs := $filter($append([], $secs), function($s) { $s < $cur });
  $append($all, $map($append([], $secs), function($s) { { "k": "__rate", "ms": $s * 1000 + 999, "v": $count($filter($m, function($e) { $floor($e.ms / 1000) = $s })) } }))
)`;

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
    inputSVG: { __transform: transform, __dynamicFields: { payload: null, context: [].concat(ctx) }, __cacheKey: id, __remote: false, __fallbackValue: null } });
  const H_ROWS = `$components.${n.hist}.data`, H_CTX = `components.${n.hist}.data`, T_CTX = `components.${n.table}.data`;

  /* header */
  /* wraps, so a long subtitle (AI data center) moves LAST UPDATE to its own line instead of running into it */
  add('hdr', node('Container', box({ alignItems: 'flex-end', justifyContent: 'space-between', flexWrap: true, margin: 8, width: 'auto' }), 'NHeader', 'page', ['hdrText', 'updated'], true));
  /* what the machine is (subtitle), then how it is wired (protocol chips, device, gateway) on a quieter line */
  add('hdrText', node('Container', box({ flexDirection: 'column', flexWrap: false, gap: '2px', flexGrow: true, width: '520px', style: { minWidth: 0 } }), 'NHeaderText', 'hdr', ['title', 'sub', 'meta'], true));
  add('title', node('DisplayText', fixed('title', '## ' + esc(d.title)), 'NTitle', 'hdrText'));
  add('sub', node('DisplayText', fixed('sub', esc(d.subtitle || ''), { fontSize: 'body2' }), 'NSubtitle', 'hdrText'));
  add('meta', node('DisplayText', fixed('meta', esc([...(d.chips || []), `${d.device} on ${d.gateway}`].filter(Boolean).join(' · ')), { fontSize: 'caption' }), 'NMeta', 'hdrText'));
  add('updated', node('DisplayText', text('LAST UPDATE', 'lastUpdate', { width: '120px', fontSize: 'body1' }), 'NLastUpdate', 'hdr'));

  /* a value from a row, or a fixed caption: DisplayText bound to the value table */
  const dyn = (lbl, id, tx, ctx, extra = {}) => text(lbl, 'v_' + id, { ...extra, data: { __transform: tx, __dynamicFields: { payload: null, context: ctx }, __cacheKey: 'v' + id, __remote: false } });
  const caption = (id, tx, ctx = [T_CTX]) => dyn(' ', id, tx, ctx, { labelPosition: { id: 'null', label: 'None' }, fontSize: 'caption' });
  const rowOf = key => `$components.${n.table}.data[id = ${q(key)}]`;
  const updated = (key, code) => `( $r := ${rowOf(key)}; $exists($r) ? (${code ? `($exists($r.raw) and $r.raw != $r.state ? "code " & $r.raw & " · " : "") & ` : ''}"updated " & $r.updated) : "waiting for data" )`;
  /* the layout map's colors by label: { Running: '#188B3F', ... } */
  const colorsOf = key => {
    const m = (d.sections || []).flatMap(s => s.widgets || []).find(w => w.key === key && w.map)?.map || (d.subs || {})[key]?.map || {};
    return Object.fromEntries(Object.values(m).filter(Array.isArray).map(([lb, c]) => [lb, toneOf(c)]));
  };
  healthSection({ device: d.healthDevice || d.device, form: n.form, table: n.table, health: n.health, subsKeys: Object.keys(d.subs || {}) }, add);

  /* The grid. A Container width in calc() is ignored (the card shrinks to its content: the four health cards broke 3 + 1
     and every trend sat alone in its row), so each card has a px basis and grows to fill its row, as logix.mjs does.
     Rows are built here, balanced by the section's cols (g4: 7 tiles are 4 + 3, never 4 + 3 + ... + 1). */
  const sections = [];
  let wi = 0;
  for (const [si, s] of (d.sections || []).entries()) {
    const kids = [], span = {};
    const cardOf = (id, width, minWidth, nodes) => {
      span[id] = width === W_FULL ? 'full' : width === W_HALF ? 'half' : 'unit';
      return add(id, node('Container', card({ width, flexGrow: true, gap: '4px', style: width === W_FULL ? { minWidth: 0, maxWidth: 'calc(100% - 16px)' } : { minWidth: width } }), 'N' + id, 'sec' + si, nodes, true));
    };
    /* every card label alike: the small caps caption the KPI tiles use */
    const title = (id, lbl) => add(id + 'h', node('DisplayText', fixed(id + 'h', esc(String(lbl || '').toUpperCase()), { fontSize: 'caption' }), 'N' + id + 'Title', id));
    for (const w of s.widgets || []) {
      const id = 'w' + (wi++);
      const meta = cfg.labels[w.key] || {};
      const lbl = (w.label || meta.label || w.key || '').toUpperCase();
      if (['kpi', 'counter', 'text'].includes(w.type) && w.key) {
        kids.push(cardOf(id, W_UNIT, W_UNIT, [id + 't', id + 'c']));
        add(id + 't', node('DisplayText', fromRow(lbl, id, w.key, 'value', w.type === 'text' ? { fontSize: 'h6' } : {}), 'N' + id + 'Text', id));
        add(id + 'c', node('DisplayText', caption(id + 'c', updated(w.key)), 'N' + id + 'Caption', id));
      } else if ((w.type === 'state' || w.type === 'lamp') && w.key) {
        /* the kit's StatusPill: the layout's color for the state, or its words (Running, Fault, Idle) */
        kids.push(cardOf(id, W_UNIT, W_UNIT, [id + 'h', id + 'p', id + 'c']));
        add(id + 'h', node('DisplayText', fixed(id + 'h', esc(lbl), { fontSize: 'caption' }), 'N' + id + 'Label', id));
        const tx = w.type === 'lamp' ? lampPill(rowOf(w.key), { on: w.on, off: w.off, color: w.color }) : statePill(rowOf(w.key), colorsOf(w.key));
        add(id + 'p', node('SVGInput', svg(id + 'p', tx, PILL_H, T_CTX), 'N' + id + 'Pill', id));
        add(id + 'c', node('DisplayText', caption(id + 'c', updated(w.key, w.type === 'state')), 'N' + id + 'Caption', id));
      } else if (w.type === 'progress' && w.key) {
        kids.push(cardOf(id, W_UNIT, W_UNIT, [id + 'h', id + 'g']));
        title(id, w.label || meta.label);
        add(id + 'g', node('SVGInput', svg(id + 'g', progressBar(rowOf(w.key), { min: w.min ?? 0, max: w.max ?? 100, unit: w.unit || meta.unit || '', dp: w.dp ?? meta.dp ?? 1 }), '80px', T_CTX), 'N' + id + 'Bar', id));
      } else if (w.type === 'bits' && w.key) {
        const g = bitGrid(rowOf(w.key), { names: w.names || [], alarm: w.alarm || [] }, 1200);
        kids.push(cardOf(id, W_FULL, W_FULL, [id + 'h', id + 'g', id + 'c']));
        title(id, w.label || meta.label);
        add(id + 'g', node('SVGInput', svg(id + 'g', g.transform, g.height + 6 + 'px', T_CTX), 'N' + id + 'Bits', id));
        add(id + 'c', node('DisplayText', caption(id + 'c', updated(w.key)), 'N' + id + 'Caption', id));
      } else if (w.type === 'conditions') {
        kids.push(cardOf(id, W_HALF, W_HALF, [id + 'h', id + 'g']));
        title(id, w.label || 'Active conditions');
        add(id + 'g', node('SVGInput', svg(id + 'g', conditionList(rowOf('condList')), '150px', T_CTX), 'N' + id + 'Conditions', id));
      } else if (w.type === 'uns') {
        kids.push(cardOf(id, W_FULL, W_FULL, [id + 'h', id + 'g']));
        title(id, w.label || 'Unified Namespace');
        add(id + 'g', node('SVGInput', svg(id + 'g', unsCards(`$components.${n.table}.data`, { max: w.max || 8 }), '640px', T_CTX), 'N' + id + 'Uns', id));
      } else if (w.type === 'heatmap') {
        const hm = heatMap(rowOf('g:temps'), rowOf('g:thr'), { racks: w.racks, trays: w.trays, perTray: w.perTray });
        kids.push(cardOf(id, W_FULL, W_FULL, [id + 'h', id + 'g']));
        title(id, (w.label || 'GPU heat map') + ' · temperature');
        add(id + 'g', node('SVGInput', svg(id + 'g', hm.transform, hm.height + 'px', T_CTX), 'N' + id + 'Heat', id));
      } else if (w.type === 'gauge' && w.key) {
        const bands = (w.bands || []).map((b, i, a) => ({ from: Math.max(w.min ?? 0, b[0]), to: i + 1 < a.length ? a[i + 1][0] : (w.max ?? 100), tone: TONE[b[1]] || 'info' })).filter(b => b.to > b.from);
        kids.push(cardOf(id, W_UNIT, W_UNIT, [id + 'h', id + 'g']));
        title(id, w.label || meta.label);
        add(id + 'g', node('SVGInput', svg(id + 'g', gaugeTransform({ value: row(w.key, 'num'), min: w.min ?? 0, max: w.max ?? 100, unit: w.unit || meta.unit || '', label: '', ranges: bands, decimals: w.dp ?? 1 }), '180px', T_CTX), 'N' + id + 'Gauge', id));
      } else if (w.type === 'trend' && (w.series || []).length) {
        kids.push(cardOf(id, W_HALF, W_HALF, [id + 'h', id + 'g']));
        title(id, w.label + (w.unit ? ' · ' + w.unit : ''));
        add(id + 'g', node('SVGInput', svg(id + 'g', multiTrendTransform({ rows: w.series.some(s => s.key === '__rate') ? rateRows(H_ROWS) : H_ROWS, spanS: 120, H: 200, W: 640, min: w.min ?? null, max: w.max ?? null,
          series: w.series.map((s, i) => ({ key: s.key, label: s.label || s.key, color: SERIES[s.color] || s.color || ['#0072B2', '#CC7824', '#056130'][i % 3], step: !!s.step, area: i === 0 && w.series.length === 1, current: row(s.key, 'num') })) }), '200px', [H_CTX, T_CTX]), 'N' + id + 'Trend', id));
      }
    }
    if (!kids.length) { continue; }
    add('secT' + si, node('DisplayText', fixed('secT' + si, '### ' + esc(s.title), { fontSize: 'h6' }), 'NSectionTitle' + si, 'page'));
    /* rows: a full-width card alone; runs of the others balanced by the section's cols (half cards are two to a row);
       every card in a row stretches to the row's height */
    const per = { g1: 1, g2: 2, g3: 3, g4: 4 }[s.cols] || 4;
    const rows = [];
    let run = [];
    const flush = () => {
      if (!run.length) { return; }
      const n = run.some(k => span[k] === 'half') ? Math.min(per, 2) : per;
      let at = 0;
      for (const c of balance(run.length, n)) { rows.push(run.slice(at, at + c)); at += c; }
      run = [];
    };
    for (const k of kids) { if (span[k] === 'full') { flush(); rows.push([k]); } else { run.push(k); } }
    flush();
    const rowIds = rows.map((r, ri) => {
      const rid = 'sec' + si + 'r' + ri;
      for (const k of r) { des[k].parent = rid; }
      return add(rid, node('Container', box({ gap: '0px', alignItems: 'stretch', flexWrap: true }), 'NSection' + si + 'Row' + ri, 'sec' + si, r, true));
    });
    add('sec' + si, node('Container', box({ gap: '0px', flexDirection: 'column', flexWrap: false }), 'NSection' + si, 'page', rowIds, true));
    sections.push('secT' + si, 'sec' + si);
  }
  /* device health is for whoever set the device up: after the machine, before the raw values */
  sections.push('healthT', 'healthSec');


  /* every value: the starting read, then upserted live */
  const seed = seedDevices(d);
  const keep = stored(d);
  const storedTx = part => `$append([], $executeFlow("${SEED_FLOW}", { "dash": ${q(d.device)}, "stored": true }).data.${part})`;
  /* an MQTT dashboard (AMR included: kind amr) has nothing a gateway read returns: it starts from its stored values */
  const seedTx = keep ? storedTx('rows') : seed.length ? '$append([], [' + seed.map(dev => `$executeFlow("${SEED_FLOW}", { "device": ${q(dev)}, "dash": ${q(d.device)} }).data.rows`).join(', ') + '])' : '[]';
  add('tableCard', node('Container', card({ width: 'auto', style: { maxWidth: 'calc(100% - 16px)' } }), 'NTableCard', 'page', [n.table, 'histBox'], true));
  /* tall enough for every row, so the grid doesn't scroll itself and cut off its last row (Robot) */
  const tableH = String(Math.min(1200, 64 + (Object.keys(cfg.labels).length + 4) * 30));
  add(n.table, node('Table', { margin: 0, width: '100%', height: tableH, flexGrow: false, query: { api: 'Application', query: null, dataPath: 'edges', dataTransform: { transform: tableRows(seedTx), remote: true }, dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, filterPredicate: {} },
    selectable: 'none', showToolPanels: false, showStatusBar: false, enableGrouping: false, enableCharts: false, showColumnMenu: false, hideTableHeader: false, tableName: 'All values' }, n.table, 'tableCard', ['cTag', 'cKey', 'cVal', 'cUpd'], true));
  add('cTag', node('TableColumn', { label: 'Value', format: 'text', sortable: true, dataPath: 'tag', field: 'tag', width: '340px', query: {} }, 'NColName', n.table));
  add('cKey', node('TableColumn', { label: 'Key', format: 'text', sortable: true, dataPath: 'key', field: 'key', width: '240px', query: {} }, 'NColKey', n.table));
  add('cVal', node('TableColumn', { label: 'Current', format: 'text', sortable: false, dataPath: 'value', field: 'value', width: '420px', query: {} }, 'NColValue', n.table));
  add('cUpd', node('TableColumn', { label: 'Updated', format: 'text', sortable: true, dataPath: 'updated', field: 'updated', width: '120px', query: {} }, 'NColUpdated', n.table));
  /* the history table is never shown (a 1px box): it only holds the samples the trends draw */
  add('histBox', node('Container', box({ height: '1px', overflow: 'hidden', margin: 0 }), 'NHistoryBox', 'tableCard', [n.hist, n.health], true));
  add(n.hist, node('Table', { margin: 0, width: '100%', height: '1', flexGrow: false, query: { api: 'Application', query: null, dataPath: 'edges', dataTransform: keep ? { transform: tableRows(storedTx('hist')), remote: true } : { transform: tableRows('[]'), remote: false }, dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, filterPredicate: {} },
    selectable: 'none', showToolPanels: false, showStatusBar: false, enableGrouping: false, enableCharts: false, showColumnMenu: false, hideTableHeader: false, tableName: ' ' }, n.hist, 'histBox', ['hMs', 'hV'], true));
  add('hMs', node('TableColumn', { label: 'ms', format: 'text', sortable: false, dataPath: 'ms', field: 'ms', query: {} }, 'NHistMs', n.hist));
  add('hV', node('TableColumn', { label: 'v', format: 'text', sortable: false, dataPath: 'v', field: 'v', query: {} }, 'NHistV', n.hist));

  add('page', node('Container', box({ flexDirection: 'column', flexWrap: false, gap: '4px' }), 'NPage', 'form', ['hdr', ...sections, 'tableCard'], true));
  des.form = node('Form', { query: { api: 'Application', query: null, dataPath: 'edges[0]', dataTransform: { transform: '{ "lastUpdate": "—" }', remote: false }, dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, dataChangeIndicatorSize: 'normal' },
    blockNavigationWhenDirty: false, enableConfirmOnDataChanged: false, flexGrow: false, flexShrink: false, height: 'auto' }, n.form, 'ROOT', ['page'], true);
  des.ROOT = node('Screen', { padding: 8, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', hidden: false, flexGrow: true,
    shadow: false, borderRadius: 0, flowsDelay: 0, removeOuterMargin: false, background: 'default', intervals: [healthInterval(n.health)], screenDataFlowIds: [n.flow], pageLoadDataFlowIds: [] }, 'NativeScreen', null, ['form'], true);
  return { type: 'canvas', name: 'Native', tabTitle: 'Native', props: { design: des } };
}
