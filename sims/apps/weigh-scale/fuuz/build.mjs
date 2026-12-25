#!/usr/bin/env node
/*
 * build.mjs: every Fuuz record of the weigh-scale package (Plant Sim Weigh Scale), from config.json, in the shape a
 * Fuuz package export holds them (package-data.json, definition.json, manifest.json). package.mjs writes the .fuuz.
 *
 *   node build.mjs            writes dist/package-data.json, dist/definition.json, dist/manifest.json
 *
 *   devices        simsScaleRest (HTTP Client on the simulator's REST API, :7141), simsScaleIngestServer (HTTP Server
 *                  on the gateway, :5744) + simsScaleIngestClient (posts into it)
 *   subscription   sims.simsScaleIngestServer.scale (httpEndpoint /scale/snapshot), created by simsScaleSubscriptions
 *                  (a Document flow, as every simulator package does: fuuz/subscriptions-via-flow.mjs)
 *   flows          simsScalePoll      Edge, on the gateway: every 2 s GET /api/scale -> shape (flat values) -> POST to
 *                                     the ingest subscription. The gateway has no MT-SICS driver; the simulator's REST
 *                                     API carries the same values the terminal protocols do.
 *                  simsScaleWrite     System: the write-back. { action: read | settings | tare | zero | clearTare |
 *                                     presetTare | resetLatch, ... } -> the simulator REST API through the gateway
 *                                     (HTTP Client simsScaleRest) -> GET /api/scale again -> { ok, confirmed, readBack,
 *                                     mismatches, text }. A write counts only when the read-back shows it.
 *                  simsScaleRead      System: the read alone, for people who may not write
 *                  simsScaleRestLive  Screen: the Native tab's live stream (fuuz/native/generic.mjs liveFlow)
 *                  simsScaleSubscriptions  Document: creates the subscription
 *                  simsIngestHealth, simsDeviceDashboard, simsNativeSeed  the shared flows, copied byte for byte from
 *                                     a package already in the repo (install/check-shared-flows.mjs compares them)
 *   screen         plantSimWeighScaleDashboard: Native (weight, stability, unit, tare, target band, produce, fill
 *                  count, event history, device health, every value), Scale settings (native form: target, fine feed,
 *                  spill, tolerances, tolerance mode, unit, motion band and period, preset tare; Write, Tare, Zero,
 *                  Clear tare, Reset produce latch; each answered with the read-back), Event Console
 *   access         the shared Plant Simulators roles (fuuz/dashboards/access.mjs), with this screen and its menu entry:
 *                  both run simsScaleRead, only the operator simsScaleWrite
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ingestHealthEndpoints, INGEST_HEALTH_FLOW } from '../../../tools/fuuz-ingest-health.mjs';
import { reason, postTry } from '../../../tools/fuuz-reason.mjs';
import { liveFlow, names, SEED_FLOW } from '../../../fuuz/native/generic.mjs';
import { screen as dashboardScreen, FLOW_ID, tryCall } from '../../../fuuz/dashboards/build.mjs';
import { records, routePath } from '../../../fuuz/dashboards/access.mjs';
import { subscriptionFlow } from '../../../fuuz/subscriptions-via-flow.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APPS = path.join(HERE, '..', '..');
export const cfg = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const PKG = cfg.package, GW = cfg.gateway, MOD = cfg.module;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
const q = s => JSON.stringify(s);
const CF = { _customFields: { _externalId: null } };
const DESC = 'Equipment simulator weigh-scale package (sims/apps/weigh-scale/fuuz).';
export const REST = cfg.rest.deviceId, INGEST_SERVER = 'simsScaleIngestServer', INGEST_CLIENT = 'simsScaleIngestClient';
export const FLOW_POLL = 'simsScalePoll', FLOW_WRITE = 'simsScaleWrite', FLOW_READ = 'simsScaleRead', FLOW_SUBS = 'simsScaleSubscriptions';
export const SHARED_FLOWS = [INGEST_HEALTH_FLOW, FLOW_ID, SEED_FLOW];
/* a stable id for a record version: same content, same id (Fuuz refuses a known version id with other content) */
const vid = (tag, obj) => 'c' + crypto.createHash('sha1').update(tag + JSON.stringify(obj)).digest('hex').slice(0, 24);

/* ── the values the dashboard shows: snapshot key -> JSONata on the /api/scale reply ($s), its label and unit ── */
const GREEN = '#2e7d32', AMBER = '#ed6c02', RED = '#d32f2f', GREY = '#757575', BLUE = '#0288d1';
export const VALUES = [
  ['gross', '$s.gross', 'Gross weight'], ['net', '$s.net', 'Net weight'], ['tare', '$s.tare', 'Tare'], ['unit', '$s.unitLabel', 'Display unit'],
  ['stable', '$s.stable', 'Stable', { true: ['Stable', GREEN], false: ['In motion', AMBER] }],
  ['overload', '$s.overload', 'Overload'], ['underload', '$s.underload', 'Underload'],
  ['zeroCaptured', '$s.zeroCaptured', 'Zero captured', { true: ['Captured', GREEN], false: ['Not captured', AMBER] }],
  ['target', '$s.target', 'Target'], ['band', '$string($s.lowLimit) & " to " & $string($s.highLimit) & " " & $s.unitLabel', 'Target band'],
  ['tolerance', '($s.tolMode = "percent" ? "-" & $string($s.tolMinus) & " % / +" & $string($s.tolPlus) & " %" : "-" & $string($s.tolMinus) & " / +" & $string($s.tolPlus) & " " & $s.unitLabel)', 'Tolerance'],
  ['spill', '$s.spill', 'Spill'], ['fineFeed', '$s.fineFeed', 'Fine feed'],
  ['fillPct', '$s.targetKg > 0 ? $round(100 * $s.netKg / $s.targetKg, 1) : 0', 'Net of target', null, '%'],
  ['inTolerance', '$s.inTolerance', 'In tolerance', { true: ['In tolerance', GREEN], false: ['Out of tolerance', GREY] }],
  ['produce', '$s.latched', 'Produce output'], ['fillCount', '$s.fillCount', 'Fill count'],
  ['phase', '$s.phase', 'Fill phase', { idle: ['Idle', GREY], container: ['Container', BLUE], fast: ['Fast feed', BLUE], fine: ['Fine feed', BLUE], spill: ['Spill', AMBER], settle: ['Settling', AMBER], hold: ['Hold', GREEN], unload: ['Unload', GREY] }],
  ['feeding', '$s.feeding', 'Feeding'], ['fillOutcome', '$s.fillOutcome', 'Last fill outcome'],
  ['motionBand', '$s.motionBandD', 'Motion band', null, 'd'], ['motionPeriod', '$s.motionPeriodS', 'Motion period', null, 's'],
  ['tolMode', '$s.tolMode', 'Tolerance mode'], ['powered', '$s.powered', 'Powered', { true: ['On', GREEN], false: ['Off', RED] }],
  ['capacity', '$string($s.capacityKg) & " kg, d = " & $string($s.incrementKg) & " kg"', 'Capacity'],
  ...[1, 2, 3, 4, 5].map(i => [`ev${i}`, `$e(${i - 1})`, `Event ${i} (newest first)`])
];

/* the shape the poll flow posts: { status, polledAt, values: { key: value }, quality } (decode.js kind i3x) */
export const SHAPE = `(
  $raw := $exists(response.body) ? response.body : ($exists(response.data) ? response.data : $);
  $s := $type($raw) = "string" ? $eval($raw) : $raw;
  $ev := $reverse($append([], $s.events));
  $e := function($i) { ( $x := $ev[$i]; $exists($x) ? $substring($x.at, 11, 8) & " " & $x.type & ": " & $x.text : "" ) };
  {
    "status": "ok",
    "polledAt": $now(),
    "values": {
${VALUES.map(([k, x]) => `      ${q(k)}: ${x}`).join(',\n')}
    },
    "quality": { "scale": $s.powered ? "Good" : "Bad" }
  }
)`;

/* ── the write-back System flow ──────────────────────────────────────────────────────────────────────────────── */
export const ACTIONS = ['read', 'settings', 'tare', 'zero', 'clearTare', 'presetTare', 'resetLatch'];
export const UNITS = ['kg', 'g', 'lb', 'oz', 't', 'custom'];
/* only these fields reach the scale, as numbers, booleans or one of the allowed words; CALL refuses an unknown action */
export const WHITELIST = `(
  $n := function($v) { $type($v) = "number" ? $v : ($type($v) = "string" and $trim($v) != "" ? $number($trim($v)) : ()) };
  $w := function($v, $ok) { $v in $ok ? $v : () };
  {
    "action": $.action ? $string($.action) : "read",
    "settings": $merge([{}, {
      "target": $n($.target), "fineFeed": $n($.fineFeed), "spill": $n($.spill), "tolPlus": $n($.tolPlus), "tolMinus": $n($.tolMinus),
      "tolMode": $w($.tolMode, ["weight", "percent"]), "unit": $w($.unit, ${q(UNITS)}),
      "motionBand": $n($.motionBand), "motionPeriod": $n($.motionPeriod),
      "latchMode": $type($.latchMode) = "boolean" ? $.latchMode : ()
    }]),
    "presetTare": $n($.presetTare)
  }
)`;
/* settings key -> its key in GET /api/scale (the read-back) */
const BACK = { target: 'target', fineFeed: 'fineFeed', spill: 'spill', tolPlus: 'tolPlus', tolMinus: 'tolMinus', tolMode: 'tolMode', unit: 'unit', motionBand: 'motionBandD', motionPeriod: 'motionPeriodS', latchMode: 'latchMode' };
/* a refusal arrives as the HTTP client's error, with the scale's own sentence, or its MT-SICS code (I, +, -), in the
   response body it carries */
export const CALL = `(
  $c := $state.context;
  $why := function($error) { (
    $e := $type($error) = "string" and $substring($error, 0, 1) = "{" ? $eval($error) : $error;
    $res := $type($e) = "object" ? $e.jse_info.response;
    $b := $type($res.body) = "string" and $substring($res.body, 0, 1) = "{" ? $eval($res.body) : $res.body;
    $b.error ? "Refused by the scale: " & $b.error
    : $b.code ? "Refused by the scale (code " & $b.code & ")"
    : $res.statusCode ? "Refused by the scale (HTTP " & $res.statusCode & ")"
    : "The scale did not answer: " & ($type($e) = "object" and $e.message ? $e.message : $string($e))
  ) };
  $call := function($req) { (
    $x := $executeDeviceFunction({ "deviceId": ${q(REST)}, "functionId": "HTTPRequest", "request": $req, "functionTimeoutSeconds": 8 });
    $x.error ? { "error": $why($x.error) } : (
      $r := $x.response;
      $raw := $exists($r.body) ? $r.body : ($exists($r.data) ? $r.data : $r);
      { "body": $type($raw) = "string" ? $eval($raw) : $raw }
    )
  ) };
  $read := function() { $call({ "type": "GET", "path": "/api/scale", "responseType": "json" }) };
  $form := function($s) { {
    "target": $s.target, "fineFeed": $s.fineFeed, "spill": $s.spill, "tolPlus": $s.tolPlus, "tolMinus": $s.tolMinus, "tolMode": $s.tolMode,
    "unit": $s.unit, "motionBand": $s.motionBandD, "motionPeriod": $s.motionPeriodS, "latchMode": $s.latchMode, "presetTare": $s.tare
  } };
  $now2 := function($s) { (
    $d := $s.increment >= 1 ? 0 : $length($substringAfter($string($s.increment), "."));
    $f := function($v) { $type($v) = "number" ? $formatNumber($v, $d = 0 ? "0" : "0." & $pad("", $d, "0")) : "—" };
    "Net **" & $f($s.net) & " " & $s.unitLabel & "** · gross " & $f($s.gross) & " · tare " & $f($s.tare) & " · " & ($s.stable ? "stable" : "in motion")
    & " · target " & $f($s.target) & " (" & $f($s.lowLimit) & " to " & $f($s.highLimit) & ")" & " · produce " & ($s.latched ? "ON" : "off") & " · fills " & $string($s.fillCount)
  ) };
  $B := ${q(BACK)};
  $exact := function($k, $s) { $k in ["motionBand", "motionPeriod"] or ($k in ["tolPlus", "tolMinus"] and $s.tolMode = "percent") };
  $differs := function($w, $s) { $append([], $filter($append([], $keys($w)), function($k) { (
    $v := $lookup($w, $k); $b := $lookup($s, $lookup($B, $k));
    $type($v) = "number" ? ($not($type($b) = "number") or $abs($b - $v) > ($exact($k, $s) ? 0.000001 : $s.increment / 2 + 0.000001)) : $b != $v
  ) })).($ & ": wrote " & $string($lookup($w, $)) & ", reads " & $string($lookup($s, $lookup($B, $)))) };
  $down := function($o) { { "ok": false, "confirmed": false, "text": $o.error } };
  $not($c.action in ${q(ACTIONS)}) ? { "ok": false, "confirmed": false, "text": "Unknown action \\"" & $c.action & "\\": use ${ACTIONS.slice(0, -1).join(', ')} or ${ACTIONS.at(-1)}" }
  : $c.action = "read" ? (
    $g := $read();
    $g.error ? $down($g) : { "ok": true, "confirmed": true, "readBack": $g.body, "form": $form($g.body), "now": $now2($g.body), "text": "Read from the scale" }
  ) : $c.action = "settings" ? (
    $w := $c.settings;
    $count($keys($w)) = 0 ? { "ok": false, "confirmed": false, "text": "Nothing to write" } : (
      $p := $call({ "type": "PUT", "path": "/api/scale/settings", "data": $w, "responseType": "json" });
      $p.error ? $down($p) : $exists($p.body.error) ? { "ok": false, "confirmed": false, "text": "Refused by the scale: " & $p.body.error } : (
        $g := $read();
        $g.error ? $down($g) : (
          $bad := $differs($w, $g.body);
          { "ok": true, "confirmed": $count($bad) = 0, "wrote": $w, "readBack": $g.body, "form": $form($g.body), "now": $now2($g.body), "mismatches": $count($bad) = 0 ? [] : $bad,
            "text": $count($bad) = 0
              ? "Written and confirmed by read-back: " & $join($append([], $keys($w)).($ & " " & $string($lookup($w, $))), ", ")
              : "Written, but the read-back differs: " & $join($bad, "; ") }
        )
      )
    )
  ) : (
    $path := $lookup({ "tare": "/api/scale/tare", "zero": "/api/scale/zero", "clearTare": "/api/scale/tare/clear", "presetTare": "/api/scale/tare/preset", "resetLatch": "/api/scale/latch/reset" }, $c.action);
    $c.action = "presetTare" and $not($type($c.presetTare) = "number") ? { "ok": false, "confirmed": false, "text": "Preset tare needs a weight" } : (
      $p := $call({ "type": "POST", "path": $path, "data": $c.action = "presetTare" ? { "value": $c.presetTare } : {}, "responseType": "json" });
      $p.error ? $down($p) : (
        $g := $read();
        $g.error ? $down($g) : (
          $s := $g.body;
          $ok := $c.action = "tare" ? $s.tareActive = true
            : $c.action = "zero" ? $abs($s.gross) <= $s.increment / 2
            : $c.action = "clearTare" ? $s.tare = 0
            : $c.action = "presetTare" ? $abs($s.tare - $c.presetTare) <= $s.increment / 2
            : $s.latched = false;
          $what := $lookup({ "tare": "Tare", "zero": "Zero", "clearTare": "Clear tare", "presetTare": "Preset tare", "resetLatch": "Reset produce latch" }, $c.action);
          { "ok": true, "code": $p.body.code, "confirmed": $ok, "readBack": $s, "form": $form($s), "now": $now2($s),
            "text": $what & ($exists($p.body.code) ? " (" & $p.body.code & ")" : "") & ($ok ? ": confirmed by read-back" : ": not confirmed by the read-back") }
        )
      )
    )
  )
)`;
const scaleFlow = (ctx, call, failed) => ({ nodes: [
  { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['try'] } },
  { id: 'try', name: 'Try Scale', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['ctx'], catchNextNodes: ['fail'] } },
  { id: 'ctx', name: ctx.name, type: 'setContext', logging: LOG, data: { nextNodes: ['call'], transform: ctx.transform } },
  { id: 'call', name: call, type: 'transform', logging: LOG, data: { nextNodes: ['resp'], transform: CALL } },
  { id: 'fail', name: failed, type: 'transform', logging: LOG, data: { nextNodes: ['resp'], transform: `{ "ok": false, "confirmed": false, "text": "${failed}: " & ${reason('no reason given')} }` } },
  { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
] });
export const writeFlow = () => scaleFlow({ name: 'Whitelist Inputs', transform: WHITELIST }, 'Write, Then Read Back (HTTP Client)', 'Write failed');
/* whatever it is asked, it reads */
export const readFlow = () => scaleFlow({ name: 'Read Only', transform: '{ "action": "read" }' }, 'Read the Scale (HTTP Client)', 'Read failed');

/* ── the edge poll flow ── */
function pollNodes() {
  const every = Math.max(1, Math.min(60, +cfg.pollEverySeconds || 60));
  const extra = Math.floor(60 / every) - 1;
  const nodes = [
    { id: 'sched', name: 'Every minute', type: 'cronSchedule', logging: LOG, data: { schedule: cfg.pollCron, payload: {}, nextNodes: extra > 0 ? ['poll', 'wait1'] : ['poll'] } },
    { id: 'poll', name: 'Poll the scale', type: 'transform', logging: LOG, data: { transform: '{}', nextNodes: ['try'] } }
  ];
  for (let k = 1; k <= extra; k++) { nodes.push({ id: `wait${k}`, name: `+${k * every} s`, type: 'delay', logging: LOG, data: { delay: every * 1000, nextNodes: k < extra ? ['poll', `wait${k + 1}`] : ['poll'] } }); }
  nodes.push(
    { id: 'try', name: 'Try read', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['get'], catchNextNodes: ['down'] } },
    { id: 'get', name: 'GET /api/scale', type: 'executeDeviceFunction V2', logging: LOG, data: {
      deviceIdTransform: q(REST), functionIdTransform: q('HTTPRequest'), functionTimeoutSecondsTransform: '2',
      requestTransform: { type: q('GET'), path: q('/api/scale'), responseType: q('json') }, nextNodes: ['shape'] } },
    { id: 'shape', name: 'Shape scale snapshot', type: 'transform', logging: LOG, data: { transform: SHAPE, nextNodes: ['tryPost'] } },
    { id: 'down', name: 'Scale unreachable', type: 'transform', logging: LOG, data: { transform: `{ "status": "unreachable", "polledAt": $now(), "error": ${reason('the scale did not answer')} }`, nextNodes: ['tryPost'] } },
    ...postTry(LOG),
    { id: 'post', name: 'POST to the ingest subscription', type: 'executeDeviceFunction V2', logging: LOG, data: {
      deviceIdTransform: q(INGEST_CLIENT), functionIdTransform: q('HTTPRequest'), functionTimeoutSecondsTransform: '5',
      requestTransform: { type: q('POST'), path: q(cfg.ingest.path), data: '$', responseType: q('text') }, nextNodes: [] } }
  );
  return { every, nodes };
}

/* ── the dashboard layout (fuuz/native/generic.mjs reads it) ── */
const SUBS = Object.fromEntries(VALUES.map(([k, , label, map, unit]) => [k, { label, ...(unit ? { unit } : {}), ...(map ? { map } : {}) }]));
export const LAYOUT = {
  package: MOD, module: MOD, screenId: cfg.screen.id, routeId: cfg.screen.routeId, menuIcon: cfg.screen.menuIcon, device: REST, gateway: GW,
  driverType: 'client', driver: 'HTTPClient', subType: 'httpEndpoint',
  screen: cfg.screen.name, route: cfg.screen.route, icon: 'plc',
  title: 'WS-FILL-01 · 60 kg filling scale', subtitle: 'An industrial weigh scale and filling terminal (MT-SICS compatible), read through the simulator REST API by an edge flow every 2 s',
  chips: ['MT-SICS compatible', 'Continuous output', 'Shared data', 'HTTP Client', 'Edge poll flow', 'Write-back'],
  streams: [{ kind: 'i3x', driverType: 'server', driver: 'HTTPServer', device: INGEST_SERVER, subType: 'httpEndpoint', subKey: cfg.ingest.key }],
  subs: SUBS,
  sections: [
    { title: 'Weight', cols: 'g4', widgets: [
      { type: 'kpi', key: 'net', label: 'Net weight' }, { type: 'kpi', key: 'gross', label: 'Gross weight' },
      { type: 'kpi', key: 'tare', label: 'Tare' }, { type: 'state', key: 'stable', label: 'Stability' } ] },
    { title: 'Target and produce', cols: 'g4', widgets: [
      { type: 'progress', key: 'fillPct', label: 'Net of target', unit: '%', min: 0, max: 120, dp: 1 },
      { type: 'text', key: 'band', label: 'Target band' },
      { type: 'lamp', key: 'produce', label: 'Produce output', on: 'Produce', off: 'Armed', color: GREEN },
      { type: 'counter', key: 'fillCount', label: 'Fill count' } ] },
    { title: 'Scale status', cols: 'g4', widgets: [
      { type: 'text', key: 'unit', label: 'Display unit' }, { type: 'state', key: 'phase', label: 'Fill phase' },
      { type: 'state', key: 'inTolerance', label: 'Tolerance' }, { type: 'state', key: 'zeroCaptured', label: 'Zero' },
      { type: 'lamp', key: 'overload', label: 'Overload', on: 'Overload', off: 'OK', color: RED },
      { type: 'lamp', key: 'underload', label: 'Underload', on: 'Underload', off: 'OK', color: RED },
      { type: 'lamp', key: 'feeding', label: 'Feed', on: 'Feeding', off: 'Off', color: BLUE },
      { type: 'text', key: 'tolerance', label: 'Tolerance' } ] },
    { title: 'Trend', cols: 'g2', widgets: [
      { type: 'trend', label: 'Net weight', series: [{ key: 'net', label: 'net' }, { key: 'target', label: 'target', step: true }] },
      { type: 'trend', label: 'Fill count', series: [{ key: 'fillCount', label: 'fills', step: true }] } ] },
    { title: 'Event history (newest first)', cols: 'g1', widgets: [1, 2, 3, 4, 5].map(i => ({ type: 'text', key: `ev${i}`, label: `Event ${i}` })) }
  ]
};

/* the device-health query the shared render flow runs for its own devices, inline (simsDeviceDashboard does not
   know this device, and it is shared: it is not changed here) */
const HEALTH_Q = `query{ deviceGatewayDevice(where:{deviceId:{_eq:"${REST}"}}){ edges{ node{ id statusOk statusMessage statusLastUpdatedAt deviceMetrics`
  + ' deviceGateway{ id name statusOk statusMessage socketActive statusLastUpdatedAt applicationVersion }'
  + ' device{ id name description active statusOk statusMessage statusLastUpdatedAt deviceDriver{ name } } } } }'
  + ` deviceSubscription(where:{deviceGatewayDevice:{deviceId:{_eq:"${INGEST_SERVER}"}}}, first:200){ edges{ node{ id name description updateFrequencySeconds } } } }`;
const HEALTH_CALL = `$executeFlow("${FLOW_ID}", { "device": ${q(REST)}, "health": true }).data.health`;
const HEALTH_INLINE = `$string($merge([$query({ "statement": ${q(HEALTH_Q)} }), { "checkedAt": $now() }]))`;

/* ── canvas helpers (the shapes fuuz/dashboards/build.mjs uses) ── */
const node = (resolvedName, props, name, parent, nodes = [], isCanvas = true) => ({ type: { resolvedName }, isCanvas, props, displayName: resolvedName, custom: { elementName: name }, parent, hidden: false, nodes, linkedNodes: {} });
const box = (extra = {}) => ({ padding: 0, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto',
  display: 'flex', flexGrow: false, shadow: false, borderRadius: 0, gap: '8px', background: 'default', ...extra });
const dyn = (transform, context, key) => ({ __transform: transform, __dynamicFields: { payload: null, context }, __cacheKey: key, __remote: false });
const formProps = (transform, remote) => ({ query: { api: 'Application', query: null, dataPath: 'edges[0]', dataTransform: { transform, remote },
  dataSubscription: { enabled: false }, autoLoad: true, fields: ['id'], disableDataChangeIndicator: true, dataChangeIndicatorSize: 'normal' },
  blockNavigationWhenDirty: false, enableConfirmOnDataChanged: false, flexGrow: false, flexShrink: false, height: 'auto' });

/* the Scale settings tab: a native form on the read-back, buttons that run simsScaleWrite, the answer under them */
export const SETTINGS_FORM = 'simsScaleSettingsForm';
const FIELDS = [
  ['target', 'Target (sp0105)'], ['fineFeed', 'Fine feed (sp0110)'], ['spill', 'Spill (sp0109)'],
  ['tolMinus', 'Tolerance - (sp0112)'], ['tolPlus', 'Tolerance + (sp0111)'],
  ['motionBand', 'Motion band, d (ce0126)'], ['motionPeriod', 'Motion period, s (ce0127)']
];
const OPTIONS = [['unit', 'Display unit (st0103)', UNITS.map(u => ({ id: u, label: u === 'custom' ? 'custom (pieces)' : u }))],
  ['tolMode', 'Tolerance mode (sp0113)', [{ id: 'weight', label: 'weight' }, { id: 'percent', label: '% of target' }]]];
export const WRITE_INLINE = 'inline_simsScaleWriteBack';
/* The form is read when the flow runs, after FORM_SETTLES ms: a text field hands its value to the form about 350 ms after
   the last keystroke, and a button's own payload is worked out later still, so a click right after typing would send the
   value from before it. */
const FORM_SETTLES = 600;
export const FORM_REQUEST = `( $f := $components.${SETTINGS_FORM}.data; { "action": $.action, ${[...FIELDS.map(f => f[0]), 'unit', 'tolMode', 'presetTare'].map(k => `"${k}": $f.${k}`).join(', ')} } )`;
export function settingsTab() {
  const F = SETTINGS_FORM, design = {}, put = (name, n) => { design[name] = n; return name; };
  const input = ([f, label]) => put('in_' + f, node('TextInput', { type: 'text', label, dataPath: f, formElement: F, target: { dataPath: null }, validation: { required: false },
    width: '200px', padding: 8, height: 'auto', visible: true, variant: 'outlined', multiline: false, inputMode: 'decimal', disabled: false, autoFocus: false, clearable: false,
    uniqueValidationEnabled: false, query: { fields: [] } }, 'simsScaleIn' + f, null, [], false));
  const option = ([f, label, opts]) => put('op_' + f, node('OptionsInput', { padding: 8, width: '200px', height: 'auto', validation: { required: false }, uniqueValidationEnabled: false,
    visible: true, type: 'options', label, multiselect: false, isClearable: false, selectAll: false, searchPredicate: 'contains', stateTracking: 'id', optionLimit: 20, optionLimitFlex: 10,
    formElement: F, target: { dataPath: null }, dataPath: f, query: { fields: [] }, options: dyn(q(opts), [], 'simsScaleOpt' + f) }, 'simsScaleOpt' + f, null, [], false));
  const button = (id, text, color, action) => put('bt_' + id, node('FlowButton', { margin: 8, buttonColor: color, text, title: text, width: 'auto', height: '40px', disabled: false, hidden: false,
    useIconButton: false, dataFlowId: WRITE_INLINE, payload: dyn(q({ action }), [], 'simsScalePay' + id) }, 'simsScaleBtn' + id, null, [], false));
  const shown = (id, dataPath, label, fontSize = 'body1') => put(id, node('DisplayText', { type: 'display', format: 'markdown', label, labelPosition: label ? { id: 'column', label: 'Top' } : { id: 'null', label: 'None' },
    dataPath, formElement: F, query: { fields: [] }, width: '100%', height: 'auto', fontSize, validation: { required: false }, visible: true }, 'simsScale' + id, null, [], false));
  const row = (id, kids) => put(id, node('Container', box({ flexDirection: 'row', flexWrap: true, alignItems: 'flex-end', gap: '4px' }), 'simsScale' + id, null, kids));
  const intro = put('intro', node('DisplayText', { type: 'display', format: 'markdown', label: '', labelPosition: { id: 'null', label: 'None' }, dataPath: 'intro', formElement: F, query: { fields: [] },
    width: '100%', height: 'auto', fontSize: 'body2', validation: { required: false }, visible: true,
    data: dyn(q('Weights are in the scale\'s display unit. **Write settings** sends every field below to the scale through the gateway (System flow simsScaleWrite, HTTP Client simsScaleRest); the flow then reads the scale again and reports a write as confirmed only when the read-back matches. The names in brackets are the scale\'s shared-data fields, which take the same writes over TCP 1701.'), [], 'simsScaleIntro') }, 'simsScaleIntro', null, [], false));
  const card = put('card', node('Container', box({ padding: 16, margin: 8, background: 'paper', borderRadius: 8, shadow: true, label: 'Scale settings (write-back)', style: { minWidth: 0, maxWidth: '100%' } }), 'simsScaleSettingsCard', null, [
    intro,
    row('rowW', FIELDS.slice(0, 5).map(input)),
    row('rowM', [...OPTIONS.map(option), ...FIELDS.slice(5).map(input)]),
    row('rowB', [button('Write', 'Write settings', 'primary', 'settings'),
      button('Reload', 'Read from scale', 'secondary', 'read')]),
    shown('reply', 'reply', 'Last write', 'body1'),
    shown('now', 'now', 'Scale now', 'body2')
  ]));
  const card2 = put('card2', node('Container', box({ padding: 16, margin: 8, background: 'paper', borderRadius: 8, shadow: true, label: 'Tare, zero and the produce latch', style: { minWidth: 0, maxWidth: '100%' } }), 'simsScaleActionsCard', null, [
    row('rowT', [
      button('Tare', 'Tare', 'primary', 'tare'), button('Zero', 'Zero', 'primary', 'zero'),
      button('Clear', 'Clear tare', 'secondary', 'clearTare'),
      input(['presetTare', 'Preset tare']), button('Preset', 'Set preset tare', 'secondary', 'presetTare'),
      button('Latch', 'Reset produce latch', 'secondary', 'resetLatch')
    ])
  ]));
  const READ = `( $r := $executeFlow(${q(FLOW_READ)}, {}).data; $merge([{}, $r.form, { "reply": $r.text, "now": $r.now }]) )`;
  put(F, node('Form', formProps(READ, true), F, null, [card, card2]));
  put('wrap', node('Container', box({}), 'simsScaleSettingsWrap', null, [F]));
  put('ROOT', node('Screen', { padding: 8, margin: 0, flexDirection: 'column', flexWrap: false, alignItems: 'stretch', justifyContent: 'flex-start', width: '100%', height: 'auto', hidden: false,
    flexGrow: true, shadow: false, borderRadius: 0, flowsDelay: 0, removeOuterMargin: false, background: 'default', style: { minWidth: 0, maxWidth: '100%', overflowX: 'hidden' }, pageLoadDataFlowIds: [] }, 'SettingsScreen', null, ['wrap']));
  (function link(id) { (design[id].nodes || []).forEach(c => { design[c].parent = id; link(c); }); })('ROOT');
  const setField = (id, field, value, next) => ({ id, name: 'Set ' + field, type: 'setFieldValue', logging: LOG,
    data: { screenElementTransform: q(F), fieldTransform: q(field), valueTransform: value, nextNodes: next } });
  const flow = { name: 'Write to the scale', description: 'Runs the System flow simsScaleWrite with the button\'s action and the form\'s values (a write, then a read-back) and shows its answer.',
    flowDefinition: { id: WRITE_INLINE, name: 'Write to the scale', type: 'Screen', nodes: [
      { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['sending'] } },
      setField('sending', 'reply', '"Writing…"', ['settle']),
      { id: 'settle', name: 'Let the Last Keystrokes Arrive', type: 'delay', logging: LOG, data: { delay: FORM_SETTLES, nextNodes: ['form'] } },
      { id: 'form', name: 'Read the Form', type: 'transform', logging: LOG, data: { transform: FORM_REQUEST, nextNodes: ['reads'] } },
      { id: 'reads', name: 'Only a Read?', type: 'ifElse', logging: LOG, data: { transform: '$.action = "read"', onTrueNextNodes: ['read'], onFalseNextNodes: ['try'] } },
      { id: 'read', name: 'Execute Flow: simsScaleRead', type: 'executeFlow', logging: LOG, data: { flowId: FLOW_READ, payloadTransform: '{}', nextNodes: ['text'] } },
      ...tryCall('call', F, 'resp'),
      { id: 'call', name: 'Execute Flow: simsScaleWrite', type: 'executeFlow', logging: LOG, data: { flowId: FLOW_WRITE, payloadTransform: '$', nextNodes: ['text'] } },
      setField('text', 'reply', '($.data.confirmed = true ? "✔ " : "✖ ") & $string($.data.text)', ['now']),
      setField('now', 'now', '$exists($.data.now) ? $.data.now : "—"', ['resp']),
      { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "confirmed": $.data.confirmed }', nextNodes: [] } }
    ] } };
  return { type: 'canvas', name: 'ScaleSettings', tabTitle: 'Scale settings', props: { inlineWebFlows: [flow], design } };
}

/* the screen: Native (health from the inline query), Scale settings, Event Console */
export function screenDesign() {
  const tabs = dashboardScreen({ ...LAYOUT, noHtml: true });
  const native = tabs.components[0];
  const s = JSON.stringify(native);
  if (!s.includes(JSON.stringify(HEALTH_CALL).slice(1, -1))) { throw new Error('the Native tab no longer reads health through simsDeviceDashboard: update build.mjs'); }
  tabs.components[0] = JSON.parse(s.split(JSON.stringify(HEALTH_CALL).slice(1, -1)).join(JSON.stringify(HEALTH_INLINE).slice(1, -1)));
  tabs.components.splice(1, 0, settingsTab());
  return tabs;
}

/* the shared flows, as a package already in the repo carries them (check-shared-flows.mjs: same version, same content) */
function untar(buf) {
  const files = [];
  for (let off = 0; off + 512 <= buf.length;) {
    const h = buf.subarray(off, off + 512);
    if (h.every(b => b === 0)) { break; }
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const name = [str(345, 500), str(0, 100)].filter(Boolean).join('/').replace(/^\.\//, '');
    if (h[156] === 48 || h[156] === 0) { files.push({ name, data: buf.subarray(off + 512, off + 512 + size) }); }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
export function readFuuz(file) {
  const files = untar(zlib.gunzipSync(fs.readFileSync(file)));
  const get = n => JSON.parse(files.find(f => f.name === n).data.toString('utf8'));
  return { manifest: get('manifest.json'), definition: get('definition.json'), data: get('package-data.json') };
}
export const SHARED_SOURCE = 'i3x-packaging';
function sharedFlows() {
  const dir = path.join(APPS, SHARED_SOURCE);
  const file = fs.readdirSync(dir).find(f => f.endsWith('.fuuz'));
  const flows = readFuuz(path.join(dir, file)).data.dataFlows.filter(f => SHARED_FLOWS.includes(f.header.id));
  for (const id of SHARED_FLOWS) { if (!flows.some(f => f.header.id === id)) { throw new Error(`apps/${SHARED_SOURCE}/${file} has no shared flow ${id}`); } }
  return SHARED_FLOWS.map(id => flows.find(f => f.header.id === id));
}
const sharedModule = () => readFuuz(path.join(APPS, SHARED_SOURCE, fs.readdirSync(path.join(APPS, SHARED_SOURCE)).find(f => f.endsWith('.fuuz')))).data.data
  .find(e => e.modelName === 'Module').payload.find(m => m.id === 'simsShared');

/* a flow in the export shape */
function exportFlow({ id, name, type, description, nodes, number = '1.0.0', note }) {
  const flow = { id: null, name, version: number, type, nodes };
  const v = vid(id, flow);
  return {
    header: { id, name, description, active: true, substitutesDataFlowId: null, dataFlowTypeId: type, logLevelId: 'Info', mcpToolConfiguration: null, moduleId: MOD, ...CF },
    version: { id: v, number, description: note || description, dataFlowId: id, flow: { ...flow, id: v }, diagram: null }
  };
}

export function build() {
  const devices = [
    { id: INGEST_CLIENT, name: 'sims: weigh scale ingest client (posts into the HTTP Server)', description: DESC, deviceDriverId: 'HTTPClient', configuration: { baseUrl: `http://127.0.0.1:${cfg.ingest.port}`, headers: { 'Content-Type': 'application/json' } }, active: true, statusSyncIntervalSeconds: 60, ...CF },
    { id: INGEST_SERVER, name: 'sims: weigh scale ingest (HTTP Server on the gateway)', description: DESC, deviceDriverId: 'HTTPServer', configuration: { port: cfg.ingest.port, endpoints: ingestHealthEndpoints(), requestSizeLimit: '1mb' }, active: true, statusSyncIntervalSeconds: 60, ...CF },
    { id: REST, name: cfg.rest.name, description: DESC, deviceDriverId: 'HTTPClient', configuration: { baseUrl: cfg.rest.baseUrl, headers: { Accept: 'application/json', 'Content-Type': 'application/json' } }, active: true, statusSyncIntervalSeconds: 60, ...CF }
  ];
  const links = devices.map(d => ({ id: `${GW}.${d.id}`, deviceGatewayId: GW, deviceId: d.id, ...CF }));
  const subscriptions = [
    { id: `sims.${INGEST_SERVER}.${cfg.ingest.key}`, name: cfg.ingest.path, description: `Weigh scale WS-FILL-01 snapshot (weight, status, target band, produce, fill count, events; flat values), posted by ${FLOW_POLL} every ${cfg.pollEverySeconds} s`,
      configuration: { path: cfg.ingest.path, storeAndForward: false, continuousValues: false }, deviceGatewayDeviceId: `${GW}.${INGEST_SERVER}`, deviceSubscriptionTypeId: 'httpEndpoint', updateFrequencySeconds: 1, publishLocalOnly: false }
  ];
  const poll = pollNodes();
  const live = liveFlow(LAYOUT);
  const liveId = names(LAYOUT).flow;
  const flows = [
    exportFlow({ id: FLOW_POLL, name: FLOW_POLL, type: 'Edge', number: '1.2.0', nodes: poll.nodes,
      description: `Reads the weigh scale (HTTP Client ${REST}, GET /api/scale) every ${poll.every} s, flattens the reply and posts it into ${INGEST_SERVER}'s subscription ${cfg.ingest.path}.` }),
    ...sharedFlows(),
    exportFlow({ id: liveId, name: live.header.name, type: 'Screen', nodes: live.nodes, description: live.header.description }),
    exportFlow({ id: FLOW_WRITE, name: FLOW_WRITE, type: 'System', number: '1.3.0', nodes: writeFlow().nodes,
      description: `Writes to the weigh scale through the gateway (HTTP Client ${REST}) and reads it back: { action: ${ACTIONS.join(' | ')}, target, fineFeed, spill, tolPlus, tolMinus, tolMode, unit, motionBand, motionPeriod, latchMode, presetTare } -> { ok, confirmed, readBack, mismatches, text }.` }),
    exportFlow({ id: FLOW_READ, name: FLOW_READ, type: 'System', nodes: readFlow().nodes,
      description: `Reads the weigh scale through the gateway (HTTP Client ${REST}) and changes nothing: {} -> { ok, readBack, form, now, text }.` }),
    subscriptionFlow({ flowId: FLOW_SUBS, moduleId: MOD, packageName: PKG.name, subscriptions })
  ];
  const design = screenDesign();
  const scr = { header: { id: cfg.screen.id, name: cfg.screen.name, description: `Live dashboard and write-back for the weigh scale (${REST}): weight, stability, unit, tare, the target band, the produce output, the fill count, the event history, device health and every value; the Scale settings tab writes setpoints, tare and zero and confirms each by a read-back.`,
    active: true, edgeScreen: false, forceFullscreen: false, moduleId: MOD, substitutesScreenId: null, isWidget: false, ...CF } };
  const route = { id: cfg.screen.routeId, title: cfg.screen.route, path: routePath(LAYOUT), moduleId: MOD, screenId: cfg.screen.id, isMenuAccessible: true, submenu: '' };
  scr.version = { id: vid(cfg.screen.id, design), number: '1.3.0', description: 'Weigh scale dashboard and write-back', screenId: cfg.screen.id, design };
  scr.routes = [route];

  const gwFlows = [FLOW_POLL, INGEST_HEALTH_FLOW].map(id => ({ id: `${GW}.${id}`, deviceGatewayId: GW, dataFlowId: id, ...CF }));
  const rec = (modelName, payload, early) => ({ api: 'application', modelName, payload, metadata: early ? { insertEarly: true } : {} });
  const data = {
    dataModels: [], dataFlows: flows, dataMappings: [], documentDesigns: [], screens: [scr], savedTransforms: [],
    data: [
      rec('ModuleGroup', [{ ...cfg.moduleGroup, ...CF }], true),
      rec('Module', [{ id: MOD, name: cfg.moduleName, description: 'Weigh scale simulator: the edge poll flow, the write-back flow and the dashboard (sims/apps/weigh-scale/fuuz).', moduleGroupId: cfg.moduleGroup.id, ...CF }, sharedModule()], true),
      rec('Device', devices, true),
      rec('DeviceGatewayDevice', links, true),
      rec('Route', [{ ...route, isFullscreen: false, navigateOnQuerystring: false, ignoreQuerystringKeys: null, ...CF }]),
      rec('DeviceGatewayDataFlow', gwFlows),
      ...Object.entries(records().access).map(([model, rows]) => rec(model, rows.map(r => ({ ...r, ...(model === 'Role' ? { homeScreenId: null } : {}), ...CF }))))
    ]
  };

  /* definition.json: one selection per model, chained by insertBefore in install order, listed by model name */
  const versionId = `${PKG.id}_pdv_${PKG.version.replace(/\./g, '_')}`;
  const f = list => [...list, '_customFields._externalId'].map(name => ({ name }));
  const FLOW_FIELDS = ['id', 'name', 'description', 'active', 'substitutesDataFlowId', 'dataFlowTypeId', 'logLevelId',
    'mcpToolConfiguration.enabled', 'mcpToolConfiguration.inputSchema', 'mcpToolConfiguration.outputSchema', 'mcpToolConfiguration.readOnly',
    'mcpToolConfiguration.destructive', 'mcpToolConfiguration.idempotent', 'moduleId'];
  const ids = model => data.data.find(e => e.modelName === model).payload.map(x => x.id);
  const order = [
    ['ModuleGroup', ids('ModuleGroup'), ['id', 'name', 'icon', 'description']],
    ['Module', ids('Module'), ['id', 'name', 'description', 'moduleGroupId']],
    ['Device', [REST, INGEST_SERVER, INGEST_CLIENT], ['id', 'name', 'description', 'deviceDriverId', 'configuration', 'active', 'statusSyncIntervalSeconds']],
    ['DeviceGatewayDevice', [REST, INGEST_SERVER, INGEST_CLIENT].map(d => `${GW}.${d}`), ['id', 'deviceGatewayId', 'deviceId']],
    ['DataFlow', flows.map(x => x.header.id), FLOW_FIELDS],
    ['Screen', [cfg.screen.id], ['id', 'name', 'description', 'active', 'edgeScreen', 'forceFullscreen', 'moduleId', 'substitutesScreenId', 'isWidget']],
    ['Route', [route.id], ['id', 'title', 'path', 'moduleId', 'screenId', 'isMenuAccessible', 'submenu', 'isFullscreen', 'navigateOnQuerystring', 'ignoreQuerystringKeys']],
    ['DeviceGatewayDataFlow', gwFlows.map(x => x.id), ['id', 'deviceGatewayId', 'dataFlowId']],
    ['AccessControlPolicy', ids('AccessControlPolicy'), ['id', 'name', 'policy', 'description']],
    ['AccessControlPolicyGroup', ids('AccessControlPolicyGroup'), ['id', 'name', 'description']],
    ['AccessControlPolicyGroupAccessControlPolicy', ids('AccessControlPolicyGroupAccessControlPolicy'), ['id', 'accessControlPolicyGroupId', 'accessControlPolicyId']],
    ['Role', ids('Role'), ['id', 'name', 'description', 'menu', 'homeScreenId']],
    ['RoleAccessControlPolicyGroup', ids('RoleAccessControlPolicyGroup'), ['id', 'accessControlPolicyGroupId', 'roleId']]
  ];
  const selections = order.map(([modelName, list, fields], i) => ({
    id: `${versionId}_${modelName}`, api: 'application', modelName, selected: list.map(id => ({ id, label: id })), fields: f(fields),
    metadata: { dataTransform: '$', viewFields: [{ id: 'id', label: 'id' }], labelField: 'id', ...(order[i + 1] ? { insertBefore: [{ modelName: order[i + 1][0] }] } : {}) },
    packageDefinitionVersionId: versionId
  })).sort((a, b) => a.modelName.localeCompare(b.modelName));
  const definition = { packageDefinition: { name: PKG.name }, packageDefinitionVersion: { id: versionId, version: PKG.version, packageDefinitionId: PKG.id, exportedFileId: null }, packageDefinitionSelections: selections };
  const manifest = { name: PKG.name, version: PKG.version, applicationPublisherId: null, enterpriseId: 'reactinfuuz', environmentId: 'build', dependencies: {}, specVersion: '2.0.0', platformVersion: '4.0.0' };
  return { manifest, definition, data, subscriptions };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const p = build();
  const out = path.join(HERE, 'dist');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'package-data.json'), JSON.stringify(p.data, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'definition.json'), JSON.stringify(p.definition, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(p.manifest, null, 2) + '\n');
  console.log(`dist/: ${p.data.dataFlows.length} flows (${p.data.dataFlows.map(x => x.header.id).join(', ')}), ${p.data.screens.length} screen with ${p.data.screens[0].version.design.components.length} tabs, ${p.data.data.find(e => e.modelName === 'Device').payload.length} devices`);
}
