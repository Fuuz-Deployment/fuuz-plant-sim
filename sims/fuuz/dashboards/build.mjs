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

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
export function flow() {
  return { nodes: [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
    { id: 'ctx', name: 'Capture Device and Theme', type: 'setContext', logging: LOG,
      data: { nextNodes: ['mode'], transform: '{ "device": $string($.device), "theme": $exists($.theme) ? $string($.theme) : "", "seedOnly": $.seedOnly = true }' } },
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
  /* When every stream is another device's subscription (i3X: the HTTP Client device has none, the edge flow posts into
     the ingest server's), the Event Console follows the first stream. */
  if (!d.streamDevice && d.streams && d.streams.length && d.streams.every(s => s.subKey)) {
    const s = d.streams[0];
    d = { ...d, driverType: s.driverType || d.driverType, driver: s.driver || d.driver, streamDevice: s.device, subType: s.subType || d.subType, subKey: s.subKey };
  }
  const dev = d.streamDevice || d.device;
  return '"mfgx.tenant." & $metadata.tenant.id & ".deviceSubscription.' + [d.driverType, d.driver, dev, d.gateway, d.subType, d.subKey ? `sims.${dev}.${d.subKey}` : '#'].join('.') + '"';
}
const box = (props, extra = {}) => ({ padding: 0, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto',
  display: 'flex', flexGrow: false, shadow: false, borderRadius: 0, gap: 0, background: 'default', ...props, ...extra });
const node = (resolvedName, props, name, parent, nodes = [], isCanvas = true) => ({ type: { resolvedName }, isCanvas, props, displayName: resolvedName, custom: { elementName: name }, parent, hidden: false, nodes, linkedNodes: {} });

export function screen(d) {
  const form = d.package + 'DashboardForm';
  const rootProps = { padding: 0, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', hidden: false,
    flexGrow: true, shadow: false, borderRadius: 0, flowsDelay: 0, removeOuterMargin: true, background: 'default', style: { minWidth: 0, maxWidth: '100%', overflowX: 'hidden' } };
  /* Three tabs: the HTML dashboard, the Native tab (native/generic.mjs; the ControlLogix one is native/logix.mjs), and the
     Event Console. The native Event Console scrolls itself into view on every message (scrollIntoView), which
     dragged the page to the bottom when it sat under the dashboard; on its own tab it can't move the dashboard. */
  const tabs = { components: [{ type: 'canvas', name: 'Dashboard', tabTitle: 'Dashboard', props: { design: {
    ROOT: node('Screen', rootProps, 'Screen', null, ['dashForm']),
    dashForm: node('Form', { query: { api: 'Application', query: null, dataPath: 'edges[0]',
      dataTransform: { transform: '$executeFlow("' + FLOW_ID + '", { "device": "' + d.device + '", "theme": $metadata.settings.ThemeMode })', remote: true },
      dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, dataChangeIndicatorSize: 'normal' },
      blockNavigationWhenDirty: false, enableConfirmOnDataChanged: false, flexGrow: false, flexShrink: false, height: 'auto' }, form, 'ROOT', ['dashInner']),
    dashInner: node('Container', box({}), d.package + 'DashboardInner', 'dashForm', ['dashDisplay']),
    dashDisplay: node('DisplayText', { type: 'display', format: 'markdown', label: '', labelPosition: { id: 'None', label: 'None' }, dataPath: 'data.markdown', formElement: form,
      query: { fields: [] }, width: '100%', height: 'auto', validation: { required: false }, visible: true }, d.package + 'DashboardDisplay', 'dashInner', [], false)
  } } }, d.device === 'simsLogixL83e' ? logixDesign(d.gateway).components[1] : nativeTab(d), { type: 'canvas', name: 'EventConsole', tabTitle: 'Event Console', props: { design: {
    ROOT: node('Screen', { ...rootProps, padding: 0, removeOuterMargin: false }, 'Screen', null, ['consoleBox']),
    consoleBox: node('Container', box({ padding: 16, label: 'Live events · ' + consoleSource(d).name, collapsible: false,
      background: 'paper', borderRadius: 8, width: '100%', overflow: 'hidden', style: { minWidth: 0, maxWidth: '100%', overflow: 'hidden' } }), d.package + 'EventConsoleBox', 'ROOT', ['console']),
    console: node('EventConsoleAdapter', { label: 'Every message from ' + consoleSource(d).from + ' on ' + d.gateway, bindingKey: { __transform: bindingExpr(d), __remote: false },
      subscribeOnMount: true, padding: 8, width: '100%', height: '640px' }, d.package + 'EventConsole', 'consoleBox', [], false)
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
