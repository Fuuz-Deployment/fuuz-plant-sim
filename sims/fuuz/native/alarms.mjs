/*
 * native/alarms.mjs: simulator alarms -> Fuuz notification channels.
 *
 * Raise an alarm in a simulator (its Alarms page, a scenario or a fault) and the device reports it over its own protocol:
 * a Logix AlarmCode / alarm_text tag, a Modbus register word, an S7 alarm word read over OPC UA. One Integration flow per
 * simulator (<device>AlarmNotify) listens to that subscription, decodes it with the dashboards' decode.js, and on every
 * change of the active alarm:
 *   - sends a notification to the simulator's channel (<package>Alarms: in-app, to everyone subscribed to the channel);
 *   - records the event in PlantSimAlarmEvent (the alarm history, and what the next message is compared with);
 *   - emails the channel's recipients (the shared Plant Simulators role by default; add users, roles or addresses on the
 *     channel in Fuuz), with the platform's system email, as the platform's own notify flows do.
 * A notification is sent when an alarm is raised, when it changes to another alarm, and when it clears. Drivers that
 * publish every scan (OPC UA) repeat the same value: the flow compares with the channel's last message and stays quiet.
 *
 *   records()  the channels and recipients, as GraphQL create payloads
 *   flow(a)    the Integration flow for one alarm source
 */
import { DEVICES } from '../dashboards/devices.mjs';
import { DECODE_JS, nativeCfg } from './generic.mjs';

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: true };
const ref = id => ({ id, name: id, label: id });
const dev = id => DEVICES.find(d => d.device === id);
const S7_ALARMS = ['Drive -M3 fault', 'E-stop', 'Guard door open', 'Low air', 'Starved', 'Blocked', 'PROFINET device failure', 'HMI battery low'];

/* sub: the subscription key the alarm arrives on; key: the decoded value; mode: code (0 = none) | text | bits */
export const ALARMS = [
  { device: 'simsLogixL83e', name: 'ControlLogix Packaging Line', sub: 'AlarmCode', subscriptionPrefix: 'sims.logix', key: 'AlarmCode', mode: 'code', severity: 'Warning' },
  { device: 'simsCheeseLogix', name: 'Cheese Plant', sub: 'alarm_text', key: 'alarm_text', mode: 'text', severity: 'Warning' },
  { device: 'simsAerospaceOpcua', name: 'Composite Aerostructures', sub: 'alarm_text', key: 'alarm_text', mode: 'text', severity: 'Warning' },
  { device: 'simsDistilleryModbus', name: 'Bourbon Distillery', sub: 'PLANT', key: 'alarmCode', mode: 'code', severity: 'Critical' },
  { device: 'simsBmsModbus', name: 'Building Management (ACME Columbus B1)', sub: 'BLD', key: 'alarmCode', mode: 'code', severity: 'Warning' },
  { device: 'simsS7Opcua', name: 'Siemens S7 Packaging Line', sub: 'alarmWord0', key: 'alarmBits', mode: 'bits', names: S7_ALARMS, severity: 'Warning' }
];
export const channelId = a => dev(a.device).package + 'Alarms';
export const flowName = a => a.device + 'AlarmNotify';

export const INPUT_SCHEMA = { type: 'object', required: ['subject', 'message'], properties: {
  subject: { type: 'string' }, message: { type: 'string' }, simulator: { type: 'string' }, device: { type: 'string' },
  alarm: { type: ['string', 'null'] }, code: { type: ['string', 'null'] }, state: { type: 'string', enum: ['Raised', 'Changed', 'Cleared'] },
  severity: { type: 'string', enum: ['Info', 'Warning', 'Critical'] }, occurredAt: { type: 'string' } } };
export const EMAIL_TEMPLATE = '<p><b>{{subject}}</b></p><p>{{message}}</p><p>{{simulator}} &middot; {{device}} &middot; {{severity}} &middot; {{occurredAt}}</p>';

export function records() {
  const channels = ALARMS.map(a => { const d = dev(a.device); return {
    id: channelId(a), name: `Plant Sim ${a.name} Alarms`, sendEmail: false, inputSchema: INPUT_SCHEMA, emailTemplate: EMAIL_TEMPLATE,
    description: `Alarms raised on the ${d.title} simulator (${d.device}), as its device reports them to Fuuz. Sent by the ${flowName(a)} flow when an alarm is raised, changes or clears. Recipients get the in-app notification and an email.` }; });
  return { channels, recipient: { id: 'plantSimulatorsRecipient', name: 'Plant Simulators role', roleId: 'plantSimulators' },
    links: ALARMS.map(a => ({ id: channelId(a) + 'PlantSimulators', notificationChannelId: channelId(a), recipientId: 'plantSimulatorsRecipient' })) };
}

/* JavaScript node: decode the message, describe the alarm state. Its return value is the node's payload. */
function evalJs(a) {
  const d = dev(a.device);
  const A = { mode: a.mode, key: a.key, names: a.names || null, severity: a.severity, simulator: a.name, device: a.device, map: (nativeCfg(d).labels[a.key] || {}).map || null };
  return [
    'var C = ' + JSON.stringify(nativeCfg(d)) + ';',
    'var A = ' + JSON.stringify(A) + ';',
    DECODE_JS,
    'var pairs = NATIVE_DECODE(C, $state.context.msg), v; var found = false;',
    'for (var i = 0; i < pairs.length; i++) { if (pairs[i].key === A.key) { v = pairs[i].value; found = true; } }',
    'if (!found) { return { skip: true }; }',
    'var text = null, code = null, active = false;',
    'if (A.mode === "code") { var n = +v; active = isFinite(n) && n !== 0; code = active ? String(n) : null; text = active ? ((A.map && A.map[String(n)]) || ("Alarm code " + n)) : null; }',
    'else if (A.mode === "text") { var s = v === null || v === undefined ? "" : String(v).replace(/^\\s+|\\s+$/g, ""); active = s !== "" && !/^(none|no (active )?alarms?|ok|normal|-|—)$/i.test(s); text = active ? s : null; }',
    'else { var on = []; var bits = Object.prototype.toString.call(v) === "[object Array]" ? v : []; for (var b = 0; b < bits.length; b++) { if (bits[b]) { on.push((A.names && A.names[b]) || ("bit " + b)); } } active = on.length > 0; text = active ? on.join(", ") : null; code = null; }',
    'var subject = active ? "[" + A.severity + "] " + A.simulator + ": " + text : A.simulator + ": alarm cleared";',
    'return { skip: false, active: active, text: text, code: code, subject: subject, simulator: A.simulator, device: A.device, severity: active ? A.severity : "Info" };'
  ].join('\n');
}

/* JavaScript node: the email (inline CSS: mail clients ignore style sheets) and its addresses, from the channel's recipients */
const MAIL_JS = `
function isStr(v) { return typeof v === "string" && v.length > 0; }
function esc(v) { return String(v === null || v === undefined ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
var ctx = JSON.parse(JSON.stringify($state.context));
var out = [], seen = {};
function add(a) { if (!isStr(a)) { return; } var k = a.replace(/^\\s+|\\s+$/g, "").toLowerCase(); if (k.indexOf("@") > 0 && !seen[k]) { seen[k] = 1; out.push(k); } }
var rcs = (((ctx.rc || {}).recipients || {}).edges || []);
for (var i = 0; i < rcs.length; i++) { var r = (rcs[i].node || {}).recipient || {}; var em = r.emailAddresses; if (Object.prototype.toString.call(em) === "[object Array]") { for (var j = 0; j < em.length; j++) { add(em[j] && em[j].address ? em[j].address : em[j]); } } if (r.user && r.user.active !== false) { add(r.user.email); } }
var urs = (((ctx.rr || {}).roleUsers || {}).edges || []);
for (var u = 0; u < urs.length; u++) { var us = (urs[u].node || {}).user; if (us && us.active !== false) { add(us.email); } }
var n = ctx.n || {};
var c = { Critical: "#C62828", Warning: "#B26A00", Info: "#1565C0" }[n.severity] || "#1565C0";
var row = function (k, v) { return v ? '<tr><td style="padding:4px 16px 4px 0;color:#6B6B6B;white-space:nowrap">' + esc(k) + '</td><td style="padding:4px 0;color:#1F1F1F">' + esc(v) + '</td></tr>' : ""; };
var html = '<div style="font-family:Roboto,Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1F1F1F;max-width:560px">' +
  '<div style="border-left:6px solid ' + c + ';padding:12px 16px;background:#FAFAFA">' +
  '<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:' + c + ';font-weight:600">' + esc(n.state) + ' &middot; Plant simulator alarm</div>' +
  '<div style="font-size:18px;font-weight:600;margin-top:4px">' + esc(n.subject) + '</div></div>' +
  '<p style="margin:16px 0">' + esc(n.message) + '</p>' +
  '<table style="border-collapse:collapse;font-size:13px">' + row("Simulator", n.simulator) + row("Device", n.device) + row("Alarm", n.alarm) + row("Code", n.code) + row("When", n.occurredAt) + '</table></div>';
return { send: out.length > 0, to: out, subject: n.subject, html: html };
`;

export function flow(a) {
  const d = dev(a.device);
  const ch = channelId(a);
  const subId = (a.subscriptionPrefix || 'sims.' + a.device) + '.' + a.sub;
  const nodes = [
    { id: 'ds', name: 'Alarm subscription ' + a.sub, type: 'deviceSubscription', logging: LOG, data: {
      deviceDriverType: ref(d.driverType), driver: ref(d.driver), device: ref(a.device), deviceGateway: ref(a.gateway || d.gateway),
      deviceSubscriptionType: { id: d.subType, label: d.subType }, deviceSubscription: ref(subId), nextNodes: ['msg'] } },
    { id: 'msg', name: 'Message into context', type: 'setContext', logging: LOG, data: { transform: '{ "msg": $ }', nextNodes: ['eval'] } },
    { id: 'eval', name: 'Decode alarm state', type: 'javascriptTransform', logging: LOG, data: { transform: evalJs(a), nextNodes: ['evals'] } },
    { id: 'evals', name: 'Stash alarm state', type: 'mergeContext', logging: LOG, data: { transform: '{ "a": $ }', nextNodes: ['has'] } },
    { id: 'has', name: 'Alarm value in message?', type: 'ifElse', logging: LOG, data: { transform: '$state.context.a.skip != true', onTrueNextNodes: ['last'], onFalseNextNodes: [] } },
    /* the last event this flow recorded (PlantSimAlarmEvent, the alarm history): a sent notification leaves no record of
       its own to compare with, and OPC UA repeats unchanged values every scan */
    { id: 'last', name: 'Last recorded alarm event', type: 'query', logging: LOG, data: { api: 'application',
      query: 'query ($w: PlantSimAlarmEventWhereInput) { plantSimAlarmEvent(where: $w, first: 1, orderBy: [{field: occurredAt, direction: desc}]) { edges { node { id active message } } } }',
      variablesTransform: `{ "w": { "channelId": { "_eq": ${JSON.stringify(ch)} } } }`, nextNodes: ['lasts'] } },
    { id: 'lasts', name: 'Decide', type: 'mergeContext', logging: LOG, data: { nextNodes: ['send'], transform: `(
  $a := $state.context.a;
  $last := plantSimAlarmEvent.edges[0].node;
  $lastMsg := $exists($last.message) ? $string($last.message) : "";
  $wasActive := $last.active = true;
  $msg := $a.active ? ($a.simulator & " reports " & $a.text & ($a.code ? " (code " & $a.code & ")" : "") & ".") : ($a.simulator & ": the alarm cleared.");
  $same := $contains($lastMsg, $msg);
  $st := $a.active ? ($wasActive ? "Changed" : "Raised") : "Cleared";
  $now := $now();
  {
    "send": $a.active ? $not($same) : $wasActive,
    "n": {
      "subject": $a.subject,
      "message": $msg,
      "simulator": $a.simulator, "device": $a.device, "alarm": $a.text, "code": $a.code,
      "state": $st, "severity": $a.severity, "occurredAt": $now
    }
  }
)` } },
    { id: 'send', name: 'Alarm changed?', type: 'ifElse', logging: LOG, data: { transform: '$state.context.send = true', onTrueNextNodes: ['notify'], onFalseNextNodes: [] } },
    { id: 'notify', name: 'Send to the channel', type: 'sendNotification', logging: LOG, data: { notificationChannelId: ch, transform: '[$state.context.n]', nextNodes: ['remember', 'rq'] } },
    { id: 'remember', name: 'Record the alarm event', type: 'mutate', logging: LOG, data: { api: 'Application', nextNodes: [],
      mutation: 'mutation ($p: [PlantSimAlarmEventCreatePayloadInput!]!) { createPlantSimAlarmEvent(payload: $p) { id } }',
      variablesTransform: `( $n := $state.context.n; { "p": [ { "create": { "channelId": ${JSON.stringify(ch)}, "device": $n.device, "simulator": $n.simulator, "state": $n.state, "active": $state.context.a.active,
        "alarm": $n.alarm, "code": $n.code, "severity": $n.severity, "subject": $n.subject, "message": $n.message, "occurredAt": $n.occurredAt } } ] } )` } },
    { id: 'rq', name: 'Load channel recipients', type: 'query', logging: LOG, data: { api: 'application',
      query: 'query ($rcWhere: NotificationChannelRecipientWhereInput) { recipients: notificationChannelRecipient(where: $rcWhere, first: 100) { edges { node { id recipient { id emailAddresses roleId user { id email active } } } } } }',
      variablesTransform: `{ "rcWhere": { "notificationChannelId": { "_eq": ${JSON.stringify(ch)} } } }`, nextNodes: ['rqs'] } },
    { id: 'rqs', name: 'Stash recipients', type: 'mergeContext', logging: LOG, data: { transform: '{ "rc": $ }', nextNodes: ['rr'] } },
    { id: 'rr', name: 'Load users of recipient roles', type: 'query', logging: LOG, data: { api: 'application',
      query: 'query ($urWhere: UserRoleWhereInput) { roleUsers: userRole(where: $urWhere, first: 500) { edges { node { id userId roleId user { id email active } } } } }',
      variablesTransform: '( $r := [$state.context.rc.recipients.edges.node.recipient.roleId[$type($) = "string"]]; { "urWhere": { "roleId": { "_in": $count($r) > 0 ? $distinct($r) : ["__none__"] } } } )', nextNodes: ['rrs'] } },
    { id: 'rrs', name: 'Stash role users', type: 'mergeContext', logging: LOG, data: { transform: '{ "rr": $ }', nextNodes: ['mail'] } },
    { id: 'mail', name: 'Build the email', type: 'javascriptTransform', logging: LOG, data: { transform: MAIL_JS, nextNodes: ['mails'] } },
    { id: 'mails', name: 'Stash email', type: 'mergeContext', logging: LOG, data: { transform: '{ "mail": $ }', nextNodes: ['mailq'] } },
    { id: 'mailq', name: 'Anyone to email?', type: 'ifElse', logging: LOG, data: { transform: '$state.context.mail.send = true', onTrueNextNodes: ['email'], onFalseNextNodes: [] } },
    { id: 'email', name: 'Email the alarm', type: 'systemEmail', logging: LOG, data: { emailToTransform: '$state.context.mail.to', emailSubjectTransform: '$state.context.mail.subject', emailHtmlTransform: '$state.context.mail.html', useSystemLayout: true, nextNodes: [] } }
  ];
  return { header: { name: flowName(a), dataFlowTypeId: 'Integration', moduleId: d.module, active: true, logLevelId: 'Info',
    description: `Plant simulator alarms -> notification channel ${ch}: on every raise, change or clear of the ${d.device} alarm (${a.sub}), notifies the channel and emails its recipients.` }, nodes };
}
