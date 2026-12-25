#!/usr/bin/env node
/*
 * build.mjs: the live device dashboards, as native Fuuz screens.
 *
 *   node build.mjs            writes dist/simsDeviceDashboard.flow.json and dist/<device>.screen.json
 *
 * One shared System flow, `simsDeviceDashboard` (module `simsShared`, shipped in every package), renders the page
 * for any device: request {device, theme} -> setContext -> render -> response {data:{markdown}}.
 * The markdown is an <iframe srcdoc> holding kit.css + kit.js (the shared-ui kit port) + page.js + that device's layout from devices.mjs.
 * Each device's screen is a canvas screen:
 *   Screen ─ Form (runs the flow on load) ─ Container ─ DisplayText (markdown: the dashboard iframe)
 *          └ second tab: Container ─ Event Console (bound to the device's subscriptions)
 * The render node runs in Fuuz's ES5 sandbox: its own code is var-only, no arrows, template literals or Date;
 * the page rides along as string literals, so its syntax is never parsed there.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEVICES } from './devices.mjs';
import { nativeTab } from '../native/generic.mjs';
import { design as logixDesign } from '../native/logix.mjs';
import { LISTS } from './amr-missions.mjs';
import { reason } from '../../tools/fuuz-reason.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const rd = f => fs.readFileSync(path.join(HERE, f), 'utf8');
export const FLOW_ID = 'simsDeviceDashboard';
const escScript = s => s.replace(/<\/script>/gi, '<\\/script>');

/* light minify: drop comment-only lines and indentation (page.js and page.css have no multi-line strings) */
const slim = t => t.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//')).join('\n');
const HEAD = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
  + '<title>Device dashboard</title><style>' + rd('kit.css').split('\n').map(l => l.trim()).join('') + '</style></head><body><div class="wrap" id="root"></div>';
const PAGE_JS = () => rd('kit.js') + '\n' + rd('page.js');
const JS = escScript(slim(PAGE_JS()));
/* the page's view of a device: everything except packaging fields */
const pageCfg = d => { const { package: _p, module: _m, screen: _s, screenId: _i, routeId: _ri, route: _r, ...c } = d; return c; };
const CFGS = Object.fromEntries(DEVICES.map(d => [d.device, escScript(JSON.stringify(pageCfg(d)))]));

const RENDERER = [
  'var HEAD = ' + JSON.stringify(HEAD) + ';',
  'var JS = ' + JSON.stringify(JS) + ';',
  'var CFGS = ' + JSON.stringify(CFGS) + ';',
  'var Q = String.fromCharCode(34);',
  'var device = String($state.context.device || "");',
  'var theme = String($state.context.theme || "").replace(/[^A-Za-z]/g, "");',
  'var cfg = CFGS[device];',
  'if (!cfg) { return { payload: { markdown: "Unknown simulator device: " + device } }; }',
  'var seed = String($state.context.seedJson || "{}").split("</").join("<\\\\/");',
  'var html = HEAD',
  '  + "<script>window.__THEME__=" + Q + theme + Q + ";window.__DASH__=" + cfg + ";window.__SEED__=" + seed + ";<\\/script>"',
  '  + "<script>" + JS + "<\\/script></body></html>";',
  'var esc = html.split("&").join("&amp;").split(Q).join("&quot;");',
  'var iframe = "<iframe sandbox=" + Q + "allow-scripts allow-same-origin" + Q',
  '  + " style=" + Q + "width:100%;height:1400px;border:0;display:block;background:transparent" + Q',
  '  + " srcdoc=" + Q + esc + Q + "></iframe>";',
  'return { payload: { markdown: iframe } };'
].join('\n');

/* Read the device's current values once, through the gateway, so the page starts with every metric (the
   subscriptions then stream changes). One call per device for OPC UA and Logix, one per register block for
   Modbus; MQTT has nothing to read. Only the simulator devices this flow knows are queried. */
const SEED = `(
  $d := $state.context.device;
  $d in ${JSON.stringify([...new Set(DEVICES.flatMap(d => [d.device, ...(d.streams || []).filter(s => s.device && !s.subKey).map(s => s.device)]))])} ? (
    $subs := $append([], $query({ "statement": "query{ deviceSubscription(where:{deviceGatewayDevice:{deviceId:{_eq:\\"" & $d & "\\"}}}, first:200){ edges{ node{ id deviceSubscriptionTypeId configuration } } } }" }).deviceSubscription.edges.node);
    $key := function($s) { $split($s.id, ".")[-1] };
    $call := function($fid, $req) { ( $x := $executeDeviceFunction({ "deviceId": $d, "functionId": $fid, "request": $req, "functionTimeoutSeconds": 4 }); $x.error ? null : $x.response ) };
    $pick := function($r, $s, $i, $by) { $type($r) = "array" ? $r[$i] : $type($r) = "object" ? $lookup($r, $by) : null };
    $t := $subs[0].deviceSubscriptionTypeId;
    $pairs := $t = "nodeValues" ? (
        $r := $call("opcuaRead", $append([], $subs.{ "nodeId": configuration.nodes[0] }));
        $map($subs, function($s, $i) { { "k": $key($s), "v": $pick($r, $s, $i, $s.configuration.nodes[0]) } })
      ) : $t = "tagValues" ? (
        $r := $call("plcReadTags", $append([], $subs.{ "tag": configuration.tag, "type": configuration.type, "scope": configuration.scope }));
        $map($subs, function($s, $i) { { "k": $key($s), "v": $pick($r, $s, $i, $s.configuration.tag) } })
      ) : $t = "modbusValues" ? (
        $fn := { "Holding Register": "modbusReadHoldingRegister", "Input Register": "modbusReadInputRegister", "Discrete Input": "modbusReadDiscreteInput", "Coil": "modbusReadCoil" };
        $map($subs, function($s) { { "k": $key($s), "v": $call($lookup($fn, $s.configuration.registerType), { "address": $s.configuration.address, "length": $s.configuration.length }) } })
      ) : [];
    { "seedJson": $string($merge($append([{}], $append([], $pairs)[$exists(v)].{ k: v }))) }
  ) : { "seedJson": "{}" }
)`;

/* Device health for the page's health cards (the screen's health form loads it, an inline flow reloads it every 15 s) */
/* extra: device ids a tenant gave a simulator device (the torque station's TCP Socket device in MES ISA 95, see push.mjs) */
const known = (extra = []) => JSON.stringify([...new Set([...DEVICES.map(d => d.device), ...extra])]);
const health = extra => `(
  $d := $state.context.device;
  $d in ${known(extra)} ? (
    $q := "query{ deviceGatewayDevice(where:{deviceId:{_eq:\\"" & $d & "\\"}}){ edges{ node{ id statusOk statusMessage statusLastUpdatedAt deviceMetrics"
      & " deviceGateway{ id name statusOk statusMessage socketActive statusLastUpdatedAt applicationVersion }"
      & " device{ id name description active statusOk statusMessage statusLastUpdatedAt deviceDriver{ name } } } } }"
      & " deviceSubscription(where:{deviceGatewayDevice:{deviceId:{_eq:\\"" & $d & "\\"}}}, first:200){ edges{ node{ id name description updateFrequencySeconds } } } }";
    { "health": $string($merge([$query({ "statement": $q }), { "checkedAt": $now() }])) }
  ) : { "health": $string({ "error": "Unknown simulator device: " & $d }) }
)`;

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
export function flow(extra = []) {
  const HEALTH = health(extra);
  return { nodes: [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
    { id: 'ctx', name: 'Capture Device and Theme', type: 'setContext', logging: LOG,
      data: { nextNodes: ['hmode'], transform: '{ "device": $string($.device), "theme": $exists($.theme) ? $string($.theme) : "", "seedOnly": $.seedOnly = true, "health": $.health = true }' } },
    { id: 'hmode', name: 'Device Health Only?', type: 'ifElse', logging: LOG, data: { transform: '$state.context.health = true', onTrueNextNodes: ['htry'], onFalseNextNodes: ['mode'] } },
    { id: 'htry', name: 'Try Health Query', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['health'], catchNextNodes: ['hfail'] } },
    { id: 'health', name: 'Read Device Health', type: 'transform', logging: LOG, data: { nextNodes: ['hresp'], transform: HEALTH } },
    { id: 'hfail', name: 'Health Query Failed', type: 'transform', logging: LOG, data: { nextNodes: ['hresp'], transform: '{ "health": $string({ "error": "Health query failed" }) }' } },
    { id: 'hresp', name: 'Health Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": { "health": $.health } }', nextNodes: [] } },
    /* The page renders without waiting on the device; it then calls this flow again with seedOnly for the starting
       values, so a slow or stuck device link can't keep the screen from opening. */
    { id: 'mode', name: 'Starting Values Only?', type: 'ifElse', logging: LOG, data: { transform: '$state.context.seedOnly = true', onTrueNextNodes: ['try'], onFalseNextNodes: ['noSeed'] } },
    { id: 'try', name: 'Try Device Read', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['seed'], catchNextNodes: ['seedFail'] } },
    { id: 'seed', name: 'Read Current Values', type: 'mergeContext', logging: LOG, data: { nextNodes: ['seedOut'], transform: SEED } },
    { id: 'seedFail', name: 'Read Failed', type: 'mergeContext', logging: LOG, data: { nextNodes: ['seedOut'], transform: '{ "seedJson": "{}" }' } },
    { id: 'seedOut', name: 'Starting Values', type: 'javascriptTransform', logging: LOG, data: { nextNodes: ['seedResp'], transform: 'return { payload: { seed: String($state.context.seedJson || "{}") } };' } },
    { id: 'seedResp', name: 'Starting Values Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": { "seed": $.payload.seed } }', nextNodes: [] } },
    { id: 'noSeed', name: 'Render Without Waiting', type: 'mergeContext', logging: LOG, data: { nextNodes: ['render'], transform: '{ "seedJson": "{}" }' } },
    { id: 'render', name: 'Render Dashboard Page', type: 'javascriptTransform', logging: LOG, data: { nextNodes: ['resp'], transform: RENDERER } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": { "markdown": $.payload.markdown } }', nextNodes: [] } }
  ] };
}

/* what the Event Console streams, in words: the device itself, or another device's subscription (MTConnect, i3X) */
function consoleSource(d) {
  const s = !d.streamDevice && d.streams && d.streams.length && d.streams.every(x => x.subKey) ? d.streams[0] : null;
  if (s) { return { name: s.subKey, from: s.device + " subscription " + s.subKey }; }
  return { name: d.subKey || d.device, from: d.streamDevice ? d.streamDevice + " subscription " + d.subKey : d.device };
}
export function bindingExpr(d) {
  /* The key must differ from the Native tab's live flow's key (the same device subscription, '#' or the exact id): the
     platform shares one websocket subscription per key, and when the Native tab unmounts it unsubscribes it, which
     left the Event Console with nothing. "sims.#" and "<id>.#" match the same topics (every subscription id starts
     with "sims.", and # also matches zero words) under a key of their own. */
  /* When every stream is another device's subscription (i3X: the HTTP Client device has none, the edge flow posts into
     the ingest server's), the Event Console follows the first stream. */
  if (!d.streamDevice && d.streams && d.streams.length && d.streams.every(s => s.subKey)) {
    const s = d.streams[0];
    d = { ...d, driverType: s.driverType || d.driverType, driver: s.driver || d.driver, streamDevice: s.device, subType: s.subType || d.subType, subKey: s.subKey };
  }
  const dev = d.streamDevice || d.device;
  return '"mfgx.tenant." & $metadata.tenant.id & ".deviceSubscription.' + [d.driverType, d.driver, dev, d.gateway, d.subType, d.subKey ? `sims.${dev}.${d.subKey}.#` : 'sims.#'].join('.') + '"';
}
const px = g => (typeof g === 'number' ? g + 'px' : g);
const box = (props, extra = {}) => { const b = { padding: 0, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto',
  display: 'flex', flexGrow: false, shadow: false, borderRadius: 0, gap: '0px', background: 'default', ...props, ...extra }; b.gap = px(b.gap); return b; };
const node = (resolvedName, props, name, parent, nodes = [], isCanvas = true) => ({ type: { resolvedName }, isCanvas, props, displayName: resolvedName, custom: { elementName: name }, parent, hidden: false, nodes, linkedNodes: {} });

/* ---------- the data bridge: inline web flows and native forms feed the page ----------
   The page never calls an API. Everything it shows arrives through native screen elements:
     - one inline web flow per stream: Device Subscription -> Set Field Value (feed form, field simsFeed);
     - the health form (loads simsDeviceDashboard {health}) and an inline page-load flow that reloads it every 15 s;
     - the seed form (simsDeviceDashboard {seedOnly}: the starting values of devices that publish on change);
     - AMR: the native mission request form (Options inputs and a Flow Button) and its inline flow.
   The fields sit in a hidden container; the page (same-origin iframe) watches them by their data-data-path. */
export const BRIDGE = { feed: 'simsFeed', health: 'simsHealth', seed: 'simsSeed', amrReply: 'simsAmrReply', site: 'simsSite', history: 'simsHistory', mission: 'simsMission' };
/* the Container's own Hide: display none, with its forms still mounted (they load, and the page reads their text) */
const HIDDEN = { hidden: true, padding: 0, margin: 0 };
const NO_SEED = new Set(['mqtt', 'mtc', 'amr']);   /* these stream everything; nothing to read once */
const streamsOf = d => d.streams && d.streams.length ? d.streams : [null];
/* the device subscription(s) a stream follows: one subscription, or every subscription of the device ('#') */
export function streamFilter(d, st) {
  const s = st || d, dev = s.streamDevice || s.device || d.device;
  return { device: dev, gateway: s.gateway || d.gateway, subscription: s.subKey ? `sims.${dev}.${s.subKey}` : '#' };
}
const seedDevices = d => [d.device, ...streamsOf(d).filter(st => st && st.device && !st.subKey).map(st => st.device)].filter((x, i, a) => a.indexOf(x) === i);
const dyn = (transform, context, key) => ({ __transform: transform, __dynamicFields: { payload: null, context }, __cacheKey: key, __remote: false });
const formProps = (transform, remote) => ({ query: { api: 'Application', query: null, dataPath: 'edges[0]', dataTransform: { transform, remote },
  dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, dataChangeIndicatorSize: 'normal' },
  blockNavigationWhenDirty: false, enableConfirmOnDataChanged: false, flexGrow: false, flexShrink: false, height: 'auto' });
const text = (name, form, dataPath, label = '', format = null) => node('DisplayText', { type: 'display', format, label, labelPosition: label ? { id: 'column', label: 'Top' } : { id: 'null', label: 'None' },
  dataPath, formElement: form, query: { fields: [] }, width: '100%', height: 'auto', validation: { required: false }, visible: true }, name, null, [], false);
const setField = (id, form, field, value, next = []) => ({ id, name: 'Set ' + field, type: 'setFieldValue', logging: LOG,
  data: { screenElementTransform: JSON.stringify(form), fieldTransform: JSON.stringify(field), valueTransform: value, nextNodes: next } });
const inlineFlow = (id, name, description, nodes) => ({ name, description, flowDefinition: { id, name, type: 'Screen', nodes } });

/* a button that changes something runs its flow in a Try: for someone who may only look, the reply field says why nothing happened */
export const tryCall = (call, form, next) => [
  { id: 'try', name: 'Try', type: 'tryCatch', logging: LOG, data: { tryNextNodes: [call], catchNextNodes: ['failed'] } },
  { ...setField('failed', form, 'reply', `"✖ Failed: " & ${reason('no reason given')} & ". Only the Plant Simulators Operator role may do this."`, [next]), name: 'Say Why' }
];

/* AMR: the native mission request card (Options inputs fed by the site's lists, a Flow Button, the reply) */
function amrRequest(d, F, put) {
  const P = d.package, o = `$components.${F}.data`, ctx = f => `components.${F}.data.${f}`;
  const opt = (name, dataPath, label, options, deps, extra = {}) => put(name, node('OptionsInput', { padding: 8, width: '260px', height: 'auto', validation: { required: false }, uniqueValidationEnabled: false,
    visible: true, type: 'options', label, multiselect: false, isClearable: true, selectAll: false, searchPredicate: 'contains', stateTracking: 'id', optionLimit: 60, optionLimitFlex: 10,
    formElement: F, target: { dataPath: null }, dataPath, query: { fields: [] }, options: dyn(options, deps, `${P}${dataPath}Options`), ...extra }, name, null, [], false));
  const shown = (expr, f) => ({ visible: dyn(expr, [ctx('type')], `${P}${f}Visible`) });
  const fields = [
    opt(P + 'ReqType', 'type', 'Mission type', `${o}.opts.types.{ "id": id, "label": name & (template ? " (WMS template)" : "") }`, [ctx('opts')]),
    opt(P + 'ReqFrom', 'from', 'Source station', `${o}.opts.stations[pickDrop].{ "id": id, "label": id & " · " & name }`, [ctx('opts')],
      shown(`${o}.type = "transport"`, 'from')),
    opt(P + 'ReqTo', 'to', 'Destination / charger / parking', `( $t := ${o}.type; $s := ${o}.opts.stations;
      ($t = "charge" ? $s[kind = "charger"] : $t = "park" ? $s[kind = "park"] : $s[pickDrop]).{ "id": id, "label": id & " · " & name } )`,
      [ctx('opts'), ctx('type')], shown(`${o}.type in ["transport", "charge", "park"]`, 'to')),
    opt(P + 'ReqRobot', 'robot', 'Robot', `$append([{ "id": "any", "label": "Any available robot" }], ${o}.opts.robots.{ "id": serial, "label": serial & " · " & model })`, [ctx('opts')]),
    opt(P + 'ReqPriority', 'priority', 'Priority (blank: default)', `${o}.opts.priorities.{ "id": $string(value), "label": label }`, [ctx('opts')]),
    opt(P + 'ReqLoad', 'load', 'Load / part', `${o}.opts.loads.{ "id": $, "label": $ }`, [ctx('opts')], shown(`$not(${o}.type in ["charge", "park"])`, 'load'))
  ];
  const fieldsOf = ['type', 'from', 'to', 'robot', 'priority', 'load'];
  const btn = put(P + 'ReqSend', node('FlowButton', { margin: 8, buttonColor: 'primary', text: 'Send mission request', width: 'auto', height: '40px', disabled: false, hidden: false, useIconButton: false,
    dataFlowId: `inline_${P}SendMission`, payload: dyn(`{ ${fieldsOf.map(f => `"${f}": ${o}.${f}`).join(', ')} }`, fieldsOf.map(ctx), `${P}ReqPayload`) }, P + 'ReqSend', null, [], false));
  const reply = put(P + 'ReqReply', text(P + 'ReqReply', F, 'reply'));
  const hidden = put(P + 'ReqHidden', node('Container', box(HIDDEN), P + 'ReqHidden', null, [put(P + 'ReqReplyJson', text(P + 'ReqReplyJson', F, BRIDGE.amrReply))]));
  const row = put(P + 'ReqRow', node('Container', box({ flexDirection: 'row', flexWrap: true, alignItems: 'flex-end', gap: 4 }), P + 'ReqRow', null, [...fields, btn]));
  const card = put(P + 'ReqCard', node('Container', box({ padding: 12, margin: 0, background: 'paper', borderRadius: 8, label: 'Send mission request', collapsible: true,
    style: { minWidth: 0, maxWidth: '100%' } }), P + 'ReqCard', null, [row, reply, hidden]));
  /* the pick lists are in the screen: a viewer may not run the request flow */
  const start = JSON.stringify({ opts: LISTS, type: 'transport', robot: 'any', reply: `${LISTS.stations.length} stations · ${LISTS.robots.length} robots` });
  const form = put(F, node('Form', formProps(start, false), F, null, [card]));
  /* the request flow: the button's payload (the form's current values) -> simsAmrMissionRequest -> the reply fields */
  const send = inlineFlow(`inline_${P}SendMission`, 'Send mission request', 'Sends the form to the fleet manager through the System flow simsAmrMissionRequest and shows its answer.', [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
    { id: 'ctx', name: 'Request and Start Time', type: 'setContext', logging: LOG, data: { nextNodes: ['sending'], transform: '$merge([$, { "requestId": "dash-" & $string($millis()), "t0": $millis() }])' } },
    setField('sending', F, 'reply', '"Sending…"', ['try']),
    ...tryCall('call', F, 'resp'),
    { id: 'call', name: 'Execute Flow: simsAmrMissionRequest', type: 'executeFlow', logging: LOG,
      data: { flowId: 'simsAmrMissionRequest', payloadTransform: '$merge([$sift($state.context, function($v, $k) { $k != "t0" }), { "action": "request" }])', nextNodes: ['json'] } },
    setField('json', F, BRIDGE.amrReply, '$string({ "accepted": $.data.accepted = true, "missionId": $.data.missionId, "mission": $.data.mission, "reason": $.data.reason, "type": $state.context.type, "requestId": $state.context.requestId, "ms": $millis() - $state.context.t0, "at": $millis() })', ['text']),
    setField('text', F, 'reply', '$.data.accepted = true ? $.data.missionId & " created, " & $.data.note & "." : "Rejected: " & $string($.data.reason)', ['resp']),
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '$', nextNodes: [] } }
  ]);
  return { form, flows: [send] };
}

/* AMR: the Missions tab. The page (amr-history.js) reads two hidden fields: all missions, on load and once a minute, and each
   mission as it changes (a Data Changes node), so the timeline moves with the robots. */
function missionsTab(P) {
  const design = {}, put = (name, n) => { design[name] = n; return name; };
  const page = P + 'MissionsPage', data = P + 'MissionsData', act = P + 'MissionsActions', HF = 'simsAmrMissionHistory';
  const inBox = (name, child) => put(name, node('Container', box({}), name, null, [child]));
  const button = (id, label, payload, color) => put(P + id, node('FlowButton', { margin: 8, buttonColor: color, text: label, width: 'auto', height: '40px', disabled: false, hidden: false, useIconButton: false,
    dataFlowId: `inline_${P}Missions`, payload: dyn(JSON.stringify(payload), [], `${P}${id}Payload`) }, P + id, null, [], false));
  const buttons = put(P + 'MissionsRow', node('Container', box({ flexDirection: 'row', flexWrap: true, alignItems: 'center', gap: 4, style: { paddingTop: 24 } }), P + 'MissionsRow', null, [
    button('Add20', 'Add 20 sample missions', { action: 'samples', count: 20 }, 'primary'), button('Add200', 'Add 200', { action: 'samples', count: 200 }, 'default'),
    button('CancelWaiting', 'Cancel waiting missions', { action: 'cancelWaiting' }, 'default'), put(P + 'MissionsReply', text(P + 'MissionsReply', act, 'reply'))]));
  const forms = [
    put(act, node('Form', formProps('{}', false), act, null, [buttons])),
    put(page, node('Form', formProps(`$executeFlow("${HF}", { "page": true, "theme": $metadata.settings.ThemeMode })`, true), page, null,
      [inBox(P + 'MissionsBox', put(P + 'MissionsHtml', text(P + 'MissionsHtml', page, 'data.markdown', '', 'markdown')))]))
  ].map(f => inBox(f + 'Wrap', f));
  const hidden = put(P + 'MissionsBridge', node('Container', box(HIDDEN), P + 'MissionsBridge', null, [put(data, node('Form', formProps(`{ "${BRIDGE.history}": $executeFlow("${HF}", {}).data.history }`, true), data, null,
    [inBox(P + 'HistoryBox', put(P + 'HistoryText', text(P + 'HistoryText', data, BRIDGE.history))), inBox(P + 'MissionBox', put(P + 'MissionText', text(P + 'MissionText', data, BRIDGE.mission)))]))]));
  put('ROOT', node('Screen', { padding: 0, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', hidden: false,
    flexGrow: true, shadow: false, borderRadius: 0, flowsDelay: 0, removeOuterMargin: true, background: 'default', style: { minWidth: 0, maxWidth: '100%', overflowX: 'hidden' }, pageLoadDataFlowIds: [`inline_${P}MissionsLoop`] },
    'MissionsScreen', null, [...forms, hidden]));
  (function link(id) { (design[id].nodes || []).forEach(c => { design[c].parent = id; link(c); }); })('ROOT');
  const load = next => ({ id: 'load', name: 'Load Missions', type: 'loadFormData', logging: LOG, data: { screenElementTransform: JSON.stringify(data), nextNodes: next } });
  const inlineWebFlows = [
    inlineFlow(`inline_${P}MissionsLoop`, 'Missions, live', 'Hands every changed mission to the page, and reloads all of them once a minute while the screen is open.', [
      { id: 'changed', name: 'A Mission Changed', type: 'dataChanges', logging: LOG, data: { api: 'Application', type: 'SimsAmrMission', operations: ['Create', 'Update'], nextNodes: ['set'] } },
      setField('set', data, BRIDGE.mission, '$string(value.after)'),
      { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['wait'] } },
      { id: 'wait', name: 'Wait 1 min', type: 'delay', logging: LOG, data: { delay: 60000, nextNodes: ['load'] } },
      load(['wait'])
    ]),
    inlineFlow(`inline_${P}Missions`, 'Add or cancel missions', 'The buttons: run the System flow simsAmrMissionRequest, show its answer and reload the missions.', [
      { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
      { id: 'ctx', name: 'Keep the Action', type: 'setContext', logging: LOG, data: { transform: '$', nextNodes: ['busy'] } },
      setField('busy', act, 'reply', '"Working…"', ['try']),
      ...tryCall('call', act, 'resp'),
      { id: 'call', name: 'Execute Flow: simsAmrMissionRequest', type: 'executeFlow', logging: LOG, data: { flowId: 'simsAmrMissionRequest', payloadTransform: '$state.context', nextNodes: ['say'] } },
      setField('say', act, 'reply', '$.data.note', ['load']),
      load(['resp']),
      { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '$', nextNodes: [] } }
    ])
  ];
  return { type: 'canvas', name: 'Missions', tabTitle: 'Missions', props: { inlineWebFlows, design } };
}

export function screen(d) {
  const P = d.package, form = P + 'DashboardForm';
  const design = {}, put = (name, n) => { design[name] = n; return name; };
  const feedForm = P + 'Feed', healthForm = P + 'Health', seedForm = P + 'Seed';
  /* the hidden bridge */
  /* a Form takes layout containers only (a field dropped straight into it doesn't render): each text sits in a Container */
  const inBox = (name, child) => put(name, node('Container', box({}), name, null, [child]));
  const bridgeForms = [
    put(feedForm, node('Form', formProps('{}', false), feedForm, null, [inBox(P + 'FeedBox', put(P + 'FeedText', text(P + 'FeedText', feedForm, BRIDGE.feed)))])),
    put(healthForm, node('Form', formProps(`{ "${BRIDGE.health}": $executeFlow("${FLOW_ID}", { "device": "${d.healthDevice || d.device}", "health": true }).data.health }`, true), healthForm, null,
      [inBox(P + 'HealthBox', put(P + 'HealthText', text(P + 'HealthText', healthForm, BRIDGE.health)))]))
  ];
  if (!NO_SEED.has(d.kind)) {
    const seed = `{ "${BRIDGE.seed}": $string($merge($append([{}], $map(${JSON.stringify(seedDevices(d))}, function($d) { (
      $s := $executeFlow("${FLOW_ID}", { "device": $d, "seedOnly": true }).data.seed; $type($s) = "string" ? $eval($s) : {} ) })))) }`;
    bridgeForms.push(put(seedForm, node('Form', formProps(seed, true), seedForm, null, [inBox(P + 'SeedBox', put(P + 'SeedText', text(P + 'SeedText', seedForm, BRIDGE.seed)))])));
  }
  /* site context (d.site): its flow fetches map, weather and news through HTTP connections; reloaded every everyS */
  const siteForm = P + 'Site';
  if (d.site) {
    bridgeForms.push(put(siteForm, node('Form', formProps(`{ "${BRIDGE.site}": $executeFlow("${d.site.flow}", ${JSON.stringify(d.site.payload)}).data.site }`, true), siteForm, null,
      [inBox(P + 'SiteBox', put(P + 'SiteText', text(P + 'SiteText', siteForm, BRIDGE.site)))])));
  }
  const bridge = put(P + 'Bridge', node('Container', box(HIDDEN), P + 'Bridge', null, bridgeForms));
  /* inline web flows: one Device Subscription per stream into the feed field; the health reload loop */
  const flows = streamsOf(d).map((st, i) => {
    const f = streamFilter(d, st);
    return inlineFlow(`inline_${P}Feed${i}`, `Live ${f.subscription === '#' ? f.device : f.subscription}`,
      `Streams ${f.subscription === '#' ? 'every subscription of ' + f.device : f.subscription} on ${f.gateway} into the dashboard (field ${BRIDGE.feed}).`, [
        { id: 'sub', name: 'Device Subscription', type: 'deviceSubscription', logging: LOG,
          /* no gateway filter: the device id is enough, and a device may sit on a different gateway in another tenant */
          data: { device: { id: f.device }, deviceSubscription: { id: f.subscription }, nextNodes: ['set'] } },
        setField('set', feedForm, BRIDGE.feed, `$string({ "s": ${i}, "topic": $.topic, "value": $.value, "n": $millis() })`),
        /* every Screen flow needs a request node; this one only answers a direct call, the subscription drives the flow */
        { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['resp'] } },
        { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "stream": ' + i + ' }', nextNodes: [] } }
      ]);
  });
  flows.push(inlineFlow(`inline_${P}HealthLoop`, 'Device health every 15 s', 'Reloads the health form (device, gateway link, gateway, subscriptions) every 15 s while the screen is open.', [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['wait'] } },
    { id: 'wait', name: 'Wait 15 s', type: 'delay', logging: LOG, data: { delay: 15000, nextNodes: ['load'] } },
    { id: 'load', name: 'Load Health Form', type: 'loadFormData', logging: LOG, data: { screenElementTransform: JSON.stringify(healthForm), nextNodes: ['wait'] } }
  ]));
  if (d.site) {
    const ms = Math.max(60, d.site.everyS || 600) * 1000;
    flows.push(inlineFlow(`inline_${P}SiteLoop`, `Site context every ${ms / 60000} min`, `Reloads the site form (${d.site.flow}: map, weather, forecast, news) every ${ms / 60000} min while the screen is open.`, [
      { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['wait'] } },
      { id: 'wait', name: 'Wait', type: 'delay', logging: LOG, data: { delay: ms, nextNodes: ['load'] } },
      { id: 'load', name: 'Load Site Form', type: 'loadFormData', logging: LOG, data: { screenElementTransform: JSON.stringify(siteForm), nextNodes: ['wait'] } }
    ]));
  }
  const top = [];
  if (d.kind === 'amr') { const a = amrRequest(d, P + 'Request', put); top.push(a.form); flows.push(...a.flows); }
  const rootProps = { padding: 0, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', hidden: false,
    flexGrow: true, shadow: false, borderRadius: 0, flowsDelay: 0, removeOuterMargin: true, background: 'default', style: { minWidth: 0, maxWidth: '100%', overflowX: 'hidden' },
    pageLoadDataFlowIds: [`inline_${P}HealthLoop`, ...(d.site ? [`inline_${P}SiteLoop`] : [])] };
  put('dashForm', node('Form', formProps('$executeFlow("' + FLOW_ID + '", { "device": "' + d.device + '", "theme": $metadata.settings.ThemeMode })', true), form, null, ['dashInner']));
  put('dashInner', node('Container', box({}), P + 'DashboardInner', 'dashForm', ['dashDisplay']));
  put('dashDisplay', node('DisplayText', { type: 'display', format: 'markdown', label: '', labelPosition: { id: 'null', label: 'None' }, dataPath: 'data.markdown', formElement: form,
    query: { fields: [] }, width: '100%', height: 'auto', validation: { required: false }, visible: true }, P + 'DashboardDisplay', 'dashInner', [], false));
  /* the platform wraps every Form in flex 1 1 0% (its flexGrow prop doesn't change that), so two forms in one column
     share its height equally: the AMR request form beside a 5000 px dashboard got 2700 px of empty space. Each form
     sits in its own Container, which keeps its content height. */
  const wrapped = [...top, 'dashForm'].map(f => put(f + 'Wrap', node('Container', box({}), f + 'Wrap', null, [f])));
  put('stack', node('Container', box({}), P + 'Stack', null, wrapped));
  put('ROOT', node('Screen', rootProps, 'DashboardScreen', null, ['stack', bridge]));
  /* parents follow the tree */
  (function link(id) { (design[id].nodes || []).forEach(c => { design[c].parent = id; link(c); }); })('ROOT');
  /* Three tabs, and Missions on the AMR one: the HTML dashboard, the Native tab (native/generic.mjs; the ControlLogix one is native/logix.mjs), and the
     Event Console. The native Event Console scrolls itself into view on every message (scrollIntoView), which
     dragged the page to the bottom when it sat under the dashboard; on its own tab it can't move the dashboard. */
  const tabs = { components: [{ type: 'canvas', name: 'Dashboard', tabTitle: 'Dashboard', props: { inlineWebFlows: flows, design } },
    ...(d.kind === 'amr' ? [missionsTab(d.package)] : []),
    d.device === 'simsLogixL83e' ? logixDesign(d.gateway).components[1] : nativeTab(d), { type: 'canvas', name: 'EventConsole', tabTitle: 'Event Console', props: { design: {
    ROOT: node('Screen', { ...rootProps, padding: 0, removeOuterMargin: false, pageLoadDataFlowIds: [] }, 'ConsoleScreen', null, ['consoleBox']),
    consoleBox: node('Container', box({ padding: 16, label: 'Live events · ' + consoleSource(d).name, collapsible: false,
      /* the console ignores its own height and grows with every message (100 logs were ~8,000 px of page): the box is
         one screen high and scrolls itself, so the page never does */
      background: 'paper', borderRadius: 8, width: '100%', height: 'calc(100vh - 230px)', overflow: 'auto',
      style: { minWidth: 0, maxWidth: '100%', height: 'calc(100vh - 230px)', overflowX: 'hidden', overflowY: 'auto' } }), d.package + 'EventConsoleBox', 'ROOT', ['console']),
    console: node('EventConsoleAdapter', { label: 'Every message from ' + consoleSource(d).from + ' on ' + d.gateway, bindingKey: { __transform: bindingExpr(d), __remote: false },
      subscribeOnMount: true, padding: 8, width: '100%', height: 'auto' }, d.package + 'EventConsole', 'consoleBox', [], false)
  } } }] };
  /* noHtml: a device simsDeviceDashboard does not render yet (the torque station) gets the Native and Event Console tabs */
  if (d.noHtml) { tabs.components = tabs.components.slice(1); }
  return tabs;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const out = path.join(HERE, 'dist');
  fs.mkdirSync(out, { recursive: true });
  const f = flow();
  fs.writeFileSync(path.join(out, FLOW_ID + '.flow.json'), JSON.stringify(f));
  for (const d of DEVICES) { fs.writeFileSync(path.join(out, d.device + '.screen.json'), JSON.stringify(screen(d))); }
  /* sandbox lint: only the renderer's own lines */
  const own = RENDERER.split('\n').filter(l => !/^var (HEAD|JS|CFGS) =/.test(l)).join('\n');
  const bad = [[/`/, 'template literal'], [/new Date/, 'Date'], [/=>/, 'arrow'], [/\blet\b|\bconst\b/, 'let/const']].filter(b => b[0].test(own)).map(b => b[1]);
  console.log(`flow ${FLOW_ID}: ${(JSON.stringify(f).length / 1024).toFixed(0)} KB, sandbox lint ${bad.length ? 'FAIL ' + bad.join(', ') : 'clean'}`);
  for (const d of DEVICES) { console.log(`screen "${d.screen}" (${d.device}) -> module ${d.module}`); }
  /* the page itself must parse after minifying */
  try { new Function(slim(PAGE_JS())); } catch (e) { bad.push('page.js does not parse after minify: ' + e.message); console.log(bad[bad.length - 1]); }
  if (bad.length) { process.exit(1); }
}
