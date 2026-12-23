/*
 * flows.mjs: the Fuuz data flows of the Labels app (node shapes as in sims/fuuz/native and the MES Label Designer).
 *
 *   labelsPrint        System       one label: design + event -> bound values -> ZPL; prints (printerPrintRaw), archives a
 *                                   DocumentRender (history), acknowledges the PLC handshake. dryRun: preview only.
 *   labelsOnSignal     System       one production signal: which label designs listen to it, should it print (change /
 *                                   every N / always, against the design's last label), then labelsPrint per job.
 *   labelsSignal<X>    Integration  one per simulator source: Device Subscription node -> labelsOnSignal. Shipped inactive:
 *                                   activate it once the subscription exists (README "Wire a simulator").
 *   labelsDesignApi    Screen       the screen's only server: list, get, save, setActive, preview, print, seed.
 *   labelsSeed         System       creates the sample formats, the Zpl render format and the custom fields when they are missing.
 *   labelMap<Design>   System       one per sample design: Request -> Prepare (string work, optional) -> Data Mapping node
 *                                   (the design's native Fuuz Data Mapping, mappings/*.json) -> { values }. labelsPrint
 *                                   runs it with $executeFlow (lib/mapping.mjs, formats/mappings.mjs).
 *
 * Every JavaScript node starts with lib/core.js (ES5, no Map / Set / Date): $state.context in, the return value out.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FORMATS, SOURCES, designInput, subscriptionId, GATEWAY } from '../formats/index.mjs';
import { MAPPINGS } from '../formats/mappings.mjs';
import { mappingFlow } from '../lib/mapping.mjs';
import { CUSTOM_FIELDS } from './custom-fields.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CORE_SRC = fs.readFileSync(path.join(HERE, '..', 'lib', 'core.js'), 'utf8').replace(/\r\n/g, '\n');
export const CORE = new Function(CORE_SRC + '\nreturn LABEL_CORE;')();
const cfg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'config.json'), 'utf8'));
export const MODULE = cfg.module;
export const ID = cfg.flows;

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
const ref = id => ({ id, name: id, label: id });
const js = body => `${CORE_SRC}\n/* ---- node ---- */\nvar C = LABEL_CORE, ctx = $state.context;\n${body.trim()}\n`;
const n = (id, name, type, data, note) => ({ id, name, type, logging: LOG, data, ...(note ? { note } : {}) });
const header = (name, type, description, active = true) => ({ name, dataFlowTypeId: type, moduleId: MODULE, active, logLevelId: 'Info', description });
const Q = JSON.stringify;

/* the seeded designs, normalized exactly as a save from the screen would store them */
export const SEEDS = FORMATS.map(f => {
  const r = CORE.normalizeDesign(designInput(f));
  if (!r.ok) { throw new Error(`format ${f.id}: ${r.errors.join('; ')}`); }
  return { id: f.id, name: r.name, description: r.description, notes: r.notes, design: r.design, customFields: CORE.customFields(r.design) };
});

/* ---------------------------------------------------------------------------------------------------- labelsPrint */

export const PRINT_DESIGN_QUERY = 'query LabelsPrintDesign($where: DocumentDesignWhereInput!) { designs: documentDesign(where: $where, first: 1) { edges { node { id name active effectiveDeployment { id documentDesignVersionId design } } } } }';
export const RENDER_MUTATION = 'mutation LabelsArchive($payload: [DocumentRenderCreatePayloadInput!]!) { createDocumentRender(payload: $payload) { id } }';

export const RENDER_UPDATE = 'mutation LabelsResult($payload: [DocumentRenderUpdatePayloadInput!]!) { updateDocumentRender(payload: $payload) { id } }';
export const RENDER_CLAIMED_QUERY = 'query LabelsClaimed($where: DocumentRenderWhereInput!) { renders: documentRender(where: $where, first: 1) { edges { node { id } } } }';
/* $c = the flow's context */
const RENDER_METADATA = `{ "engine": "zpl-handlebars", "app": "simsLabels", "source": $exists($c.input.source) ? $c.input.source : "manual",
      "renderedContent": $c.zpl, "copies": $c.copies, "stock": $c.d.stock, "printerDeviceId": $c.printer,
      "printed": $c.printed = true, "printError": $c.printError, "missing": $c.missing, "renderedAt": $c.now }`;
const renderCreate = idField => `(
  $c := $state.context;
  { "payload": [ { "create": { ${idField}
    "name": $replace($c.designId, "zplLabel_", "") & "-" & $string($millis()) & ".zpl",
    "documentDesignId": $c.designId, "documentDesignVersionId": $c.versionId, "documentDesignDeploymentId": $c.deploymentId,
    "documentRenderFormatId": "Zpl", "culture": "en-US",
    "payload": $merge([{ "event": $c.event, "values": $c.values }, $exists($c.input.auto) ? { "auto": $c.input.auto } : {}]),
    "metadata": ${RENDER_METADATA}
  } } ] }
)`;

/* JSONata: the placeholder values. A design with a native mapping runs its mapping flow (Data Mapping node, see
 * lib/mapping.mjs) over the event; a design without one (drafts from the screen) reads each binding path ($eval).
 * The caller's values (Print now with typed values) go on top. */
export const EVALUATE = `(
  $e := $state.context.event;
  $m := $state.context.d.mapping;
  $given := $type($state.context.input.values) = "object" ? $state.context.input.values : {};
  $native := $type($m.flowId) = "string" and $m.flowId != "";
  $r := $native ? ( $x := $executeFlow($m.flowId, $e); $type($x.values) = "object" ? $x : ($type($x.data) = "object" ? $x.data : {}) ) : {};
  $vals := $native ? ($type($r.values) = "object" ? $r.values : {}) : (
    $b := $filter($state.context.d.bindings, function($x) { $not($x.name in $keys($given)) });
    $merge($append([{}], $map($b, function($x) { { $x.name: $eval($x.path, $e) } })))
  );
  { "values": $merge([$vals, $given]), "mappingError": $r.error }
)`;

const PRINT_EVENT_JS = js(`
var input = ctx.input || {}, d = ctx.d || {}, tr = d.trigger || {}, ev;
if (input.event && typeof input.event === 'object') { ev = JSON.parse(JSON.stringify(input.event)); }
else if (input.message !== undefined) {
  ev = C.normalizeSignal(input.message, input.device || tr.device || null, ctx.now);
  var m = C.matchTrigger(tr.device ? tr : { device: ev.device }, ev);
  ev = m.ok ? m.event : ev;
  if (!ev.fields) { ev.fields = ev.payload && typeof ev.payload === 'object' ? ev.payload : {}; }
} else { ev = { device: tr.device || null, value: null, payload: null, fields: {}, receivedAt: ctx.now }; }
if (!ev.receivedAt) { ev.receivedAt = ctx.now; }
if (input.read !== undefined && input.read !== null && tr.read) {
  var rf = C.readFields(input.read, tr.read), f = ev.fields && typeof ev.fields === 'object' ? ev.fields : {};
  for (var k in rf) { if (Object.prototype.hasOwnProperty.call(rf, k)) { f[k] = rf[k]; } }
  ev.fields = f;
}
if (tr.mode === 'everyN' && ev.count === undefined) { ev.count = C.getPath(ev, tr.countPath || 'value'); }
if (tr.mode !== 'everyN' && ev.key === undefined) { ev.key = C.keyOf(ev, tr.keyPath); }
return { event: ev };
`);

const PRINT_MERGE_JS = js(`
var d = ctx.d || {}, input = ctx.input || {};
var r = C.merge(d.template, ctx.values, C.formatsOf(d));
var copies = Math.max(1, Math.min(99, Math.floor(+input.copies || +d.copies || 1)));
var zpl = r.zpl;
if (copies > 1 && zpl.indexOf('^PQ') < 0) { zpl = zpl.replace(/\\^XZ\\s*$/, '^PQ' + copies + '^XZ'); }
return { zpl: zpl, missing: r.missing, used: r.used, copies: copies };
`);

export function labelsPrint() {
  const nodes = [
    n('req', 'Request', 'request', { nextNodes: ['ctx'] }),
    n('ctx', 'Keep the request', 'setContext', { transform: '{ "input": $, "now": $now() }', nextNodes: ['q'] }),
    n('q', 'Load the label design', 'query', { api: 'application', query: PRINT_DESIGN_QUERY,
      variablesTransform: '{ "where": { "id": { "_eq": $type($state.context.input.designId) = "string" ? $state.context.input.designId : "__none__" } } }', nextNodes: ['pick'] }),
    n('pick', 'Pick the design', 'mergeContext', { nextNodes: ['has'], transform: `(
  $n := designs.edges[0].node;
  $in := $state.context.input;
  $dep := $n.effectiveDeployment;
  $d := $type($in.design) = "object" ? $in.design : ($type($dep.design) = "string" ? $eval($dep.design) : $dep.design);
  { "d": $d, "designId": $exists($n.id) ? $n.id : $in.designId, "designName": $exists($n.name) ? $n.name : $in.name,
    "versionId": $dep.documentDesignVersionId, "deploymentId": $dep.id, "designActive": $n.active }
)` }, 'An unsaved design sent by the screen (preview) wins over the deployed one.'),
    n('has', 'Design found?', 'ifElse', { transform: '$type($state.context.d.template) = "string"', onTrueNextNodes: ['ev'], onFalseNextNodes: ['noDesign'] }),
    n('noDesign', 'Respond: no design', 'response', { responseTransform: '{ "ok": false, "stage": "design", "error": "No deployed label design " & $string($state.context.input.designId) & " (save it in the Label Designs screen first)." }', nextNodes: [] }),
    n('ev', 'Shape the event', 'javascriptTransform', { transform: PRINT_EVENT_JS, nextNodes: ['evk'] }, 'A raw gateway message (sample, last event) is normalized and decoded like labelsOnSignal does; a read answer (plcReadTags) fills event.fields.'),
    n('evk', 'Keep the event', 'mergeContext', { transform: '{ "event": event }', nextNodes: ['tryB'] }),
    n('tryB', 'Try the mapping', 'tryCatch', { tryNextNodes: ['bind'], catchNextNodes: ['bindFail'] }),
    n('bind', 'Map the event to the placeholders', 'transform', { transform: EVALUATE, nextNodes: ['bindk'] }, 'The mapping flow of the design (labelMap...: a native Fuuz Data Mapping) turns the event into placeholder values; a design without one reads each binding path.'),
    n('bindFail', 'Respond: the mapping failed', 'response', { responseTransform: '{ "ok": false, "stage": "mapping", "error": $state.lastError.message ? $state.lastError.message : "The placeholder mapping failed.", "mappingFlowId": $state.context.d.mapping.flowId, "event": $state.context.event }', nextNodes: [] }),
    n('bindk', 'Keep the values', 'mergeContext', { transform: '{ "values": values, "mappingError": mappingError }', nextNodes: ['merge'] }),
    n('merge', 'Merge the ZPL', 'javascriptTransform', { transform: PRINT_MERGE_JS, nextNodes: ['mergek'] }, 'Each {{placeholder}} filled; values in ^FD fields are hex-escaped under ^FH.'),
    n('mergek', 'Keep the ZPL', 'mergeContext', { transform: '$', nextNodes: ['dry'] }),
    n('dry', 'Preview only?', 'ifElse', { transform: '$state.context.input.dryRun = true', onTrueNextNodes: ['preview'], onFalseNextNodes: ['complete'] }),
    n('preview', 'Respond: preview', 'response', { responseTransform: '( $c := $state.context; { "ok": true, "dryRun": true, "designId": $c.designId, "zpl": $c.zpl, "values": $c.values, "missing": $c.missing, "mappingError": $c.mappingError, "event": $c.event, "stock": $c.d.stock } )', nextNodes: [] }),
    n('complete', 'Every value present?', 'ifElse', { transform: '$count($state.context.missing) = 0 or $state.context.input.allowMissing = true', onTrueNextNodes: ['prn'], onFalseNextNodes: ['missing'] }),
    n('missing', 'Respond: values missing', 'response', { responseTransform: '( $c := $state.context; { "ok": false, "stage": "values", "error": "No value for " & $join($c.missing, ", ") & ": nothing was printed." & ($c.mappingError ? " The Data Mapping did not run: " & $c.mappingError : ""), "missing": $c.missing, "mappingError": $c.mappingError, "values": $c.values, "event": $c.event, "zpl": $c.zpl } )', nextNodes: [] }),
    n('prn', 'Which printer', 'mergeContext', { transform: '( $p := $state.context.input.printerDeviceId; { "printer": $type($p) = "string" and $p != "" ? $p : $state.context.d.printerDeviceId } )', nextNodes: ['wantClaim'] }),
    n('wantClaim', 'One label per claim?', 'ifElse', { transform: '$type($state.context.input.claim) = "string" and $type($state.context.deploymentId) = "string"', onTrueNextNodes: ['tryC'], onFalseNextNodes: ['hasPrn'] },
      'A counter signal names its label (design, epoch, block). Messages run in parallel, so the first run to record that id prints and the others stop.'),
    n('tryC', 'Try recording the label first', 'tryCatch', { tryNextNodes: ['claim'], catchNextNodes: ['claimErr'] }),
    n('claim', 'Record the label before printing', 'mutate', { api: 'Application', mutation: RENDER_MUTATION, nextNodes: ['claimOk'], variablesTransform: renderCreate('"id": $c.input.claim,') }),
    n('claimOk', 'This run prints it', 'mergeContext', { transform: '{ "renderId": createDocumentRender[0].id, "claimed": true }', nextNodes: ['hasPrn'] }),
    n('claimErr', 'Not recorded', 'mergeContext', { transform: '{ "claimError": $state.lastError.message ? $state.lastError.message : "The history record was not written." }', nextNodes: ['claimQ'] }),
    n('claimQ', 'Did another run record it?', 'query', { api: 'application', query: RENDER_CLAIMED_QUERY, variablesTransform: '{ "where": { "id": { "_eq": $state.context.input.claim } } }', nextNodes: ['claimDup'] }),
    n('claimDup', 'Already recorded?', 'ifElse', { transform: '$count(renders.edges) > 0 and $not($state.context.claimed = true)', onTrueNextNodes: ['dup'], onFalseNextNodes: ['noRecord'] }),
    n('dup', 'Respond: another run prints it', 'response', { responseTransform: '( $c := $state.context; { "ok": true, "duplicate": true, "printed": false, "designId": $c.designId, "renderId": $c.input.claim, "event": $c.event } )', nextNodes: [] }),
    n('noRecord', 'Respond: not recorded, or a later step failed', 'response', { responseTransform: '( $c := $state.context; { "ok": false, "stage": "history", "printed": false, "designId": $c.designId, "error": ($c.claimed = true ? "The label was recorded, but a later step failed: " : "The label was not recorded, so it was not printed: ") & $c.claimError, "event": $c.event } )', nextNodes: [] }),
    n('hasPrn', 'Printer configured?', 'ifElse', { transform: '$type($state.context.printer) = "string" and $state.context.printer != ""', onTrueNextNodes: ['tryP'], onFalseNextNodes: ['canArchive'] }),
    n('tryP', 'Try printing', 'tryCatch', { tryNextNodes: ['print'], catchNextNodes: ['printErr'] }),
    n('print', 'Print raw ZPL', 'executeDeviceFunction V2', {
      deviceIdTransform: '$state.context.printer', functionIdTransform: '"printerPrintRaw"',
      requestTransform: { filename: '$replace($state.context.designId, "zplLabel_", "") & "-" & $string($millis()) & ".zpl"', data: '$state.context.zpl' },
      functionTimeoutSecondsTransform: '30', nextNodes: ['printOk'] }, 'printerPrintRaw { filename, data } (DeviceDriverTypeFunction of the printer driver type). The .zpl extension matters: without one the gateway assumes a PDF.'),
    n('printOk', 'Printed', 'mergeContext', { transform: '$exists(error) and error != null ? { "printed": false, "printError": $type(error) = "string" ? error : $string(error.message) } : { "printed": true, "printResult": $ }', nextNodes: ['canArchive'] }),
    n('printErr', 'Print failed', 'mergeContext', { transform: '{ "printed": false, "printError": $state.lastError.message ? $state.lastError.message : "The printer did not take the label." }', nextNodes: ['canArchive'] }),
    n('canArchive', 'Deployed design (history possible)?', 'ifElse', { transform: '$type($state.context.deploymentId) = "string" and $not($type($state.context.input.design) = "object")', onTrueNextNodes: ['tryA'], onFalseNextNodes: ['wantAck'] }),
    n('tryA', 'Try the history record', 'tryCatch', { tryNextNodes: ['claimed'], catchNextNodes: ['archiveErr'] }),
    n('claimed', 'Recorded before printing?', 'ifElse', { transform: '$state.context.claimed = true', onTrueNextNodes: ['update'], onFalseNextNodes: ['archive'] }),
    n('update', 'Add the result to the record', 'mutate', { api: 'Application', mutation: RENDER_UPDATE, nextNodes: ['updateOk'],
      variablesTransform: `( $c := $state.context; { "payload": [ { "where": { "id": $c.renderId }, "update": { "metadata": ${RENDER_METADATA} } } ] } )` }),
    n('updateOk', 'Result added', 'mergeContext', { transform: '{ "archived": true }', nextNodes: ['wantAck'] }),
    n('archive', 'Record the printed label', 'mutate', { api: 'Application', mutation: RENDER_MUTATION, nextNodes: ['archiveOk'], variablesTransform: renderCreate('') },
      'DocumentRender = the label history: payload { event, values, auto }, metadata { renderedContent (the ZPL), printed, printError, source }.'),
    n('archiveOk', 'Recorded', 'mergeContext', { transform: '{ "renderId": createDocumentRender[0].id, "archived": true }', nextNodes: ['wantAck'] }),
    n('archiveErr', 'Recording failed', 'mergeContext', { transform: '{ "archived": false, "archiveError": $state.lastError.message ? $state.lastError.message : "The history record was not written." }', nextNodes: ['wantAck'] }),
    n('wantAck', 'Acknowledge the PLC?', 'ifElse', { transform: '$state.context.input.ack = true and $type($state.context.d.trigger.ack.functionId) = "string" and $not($exists($state.context.printError))', onTrueNextNodes: ['tryK'], onFalseNextNodes: ['done'] },
      'Only for a signal (ack: true) whose trigger names an acknowledgement, and only when the label did not fail to print.'),
    n('tryK', 'Try the acknowledgement', 'tryCatch', { tryNextNodes: ['ack'], catchNextNodes: ['ackErr'] }),
    n('ack', 'Acknowledge the posting', 'transform', { nextNodes: ['ackOk'], transform: `(
  $t := $state.context.d.trigger;
  $x := $executeDeviceFunction({ "deviceId": $t.device, "functionId": $t.ack.functionId, "request": $t.ack.request, "functionTimeoutSeconds": 10 });
  $exists($x.error) and $x.error != null ? { "acked": false, "ackError": $type($x.error) = "string" ? $x.error : $string($x.error.message) } : { "acked": true }
)` }, 'modbusWriteCoils { address, values } / plcWriteTag { tag, type, value }: the simulator then presents the next waiting posting.'),
    n('ackOk', 'Acknowledged', 'mergeContext', { transform: '$', nextNodes: ['done'] }),
    n('ackErr', 'Acknowledgement failed', 'mergeContext', { transform: '{ "acked": false, "ackError": $state.lastError.message }', nextNodes: ['done'] }),
    n('done', 'Respond', 'response', { nextNodes: [], responseTransform: `(
  $c := $state.context;
  { "ok": $not($exists($c.printError)), "designId": $c.designId, "renderId": $c.renderId, "printer": $c.printer, "printed": $c.printed = true, "printError": $c.printError,
    "archived": $c.archived = true, "archiveError": $c.archiveError, "acked": $c.acked, "ackError": $c.ackError,
    "zpl": $c.zpl, "values": $c.values, "missing": $c.missing, "event": $c.event }
)` })
  ];
  return { id: ID.print, header: header(ID.print, 'System', 'Labels: one ZPL label from a label design (DocumentDesign, engine zpl-handlebars) and an event. Input { designId, event | message (+ device, read), values?, printerDeviceId?, copies?, dryRun?, allowMissing?, ack?, source?, design? (unsaved, preview only) }. Maps the event to the placeholders (the Data Mapping flow of the design), merges, prints with printerPrintRaw, records a DocumentRender, acknowledges the PLC posting.'), nodes };
}

/* ---------------------------------------------------------------------------------------------------- labelsOnSignal */

export const SIGNAL_DESIGNS_QUERY = 'query LabelsSignalDesigns($where: DocumentDesignWhereInput!) { designs: documentDesign(where: $where, first: 200) { edges { node { id name active effectiveDeployment { id documentDesignVersionId design } } } } }';
export const SIGNAL_RENDERS_QUERY = 'query LabelsSignalLast($where: DocumentRenderWhereInput!) { renders: documentRender(where: $where, first: 100, orderBy: [{ field: createdAt, direction: desc }]) { edges { node { id documentDesignId payload createdAt } } } }';

const SIGNAL_NORMALIZE_JS = js(`
var input = ctx.input || {};
return { event: C.normalizeSignal(input.message, input.device || null, ctx.now) };
`);
const SIGNAL_CANDIDATES_JS = js(`
var rows = ((ctx.q || {}).designs || {}).edges || [], out = [], ids = [];
for (var i = 0; i < rows.length; i++) {
  var x = rows[i].node || {}, dep = x.effectiveDeployment || {}, d = dep.design;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
  if (!d || d.engine !== C.ENGINE || !d.trigger) { continue; }
  if (!C.matchTrigger(d.trigger, ctx.event).ok) { continue; }
  out.push({ id: x.id, name: x.name, active: x.active, versionId: dep.documentDesignVersionId, deploymentId: dep.id, design: d });
  ids.push(x.id);
}
return { candidates: out, candidateIds: ids };
`);
const SIGNAL_PLAN_JS = js(`
var rows = ((ctx.r || {}).renders || {}).edges || [], last = {}, autos = {}, lastAuto = {};
for (var i = 0; i < rows.length; i++) {
  var x = rows[i].node || {}, p = x.payload;
  if (typeof p === 'string') { try { p = JSON.parse(p); } catch (e) { p = null; } }
  if (!last[x.documentDesignId] && p && p.event) { last[x.documentDesignId] = p.event; }
  if (p && p.auto) { (autos[x.documentDesignId] = autos[x.documentDesignId] || []).push(p.auto); }
}
for (var a = 0; a < ctx.candidates.length; a++) { lastAuto[ctx.candidates[a].id] = C.furthestAuto(autos[ctx.candidates[a].id], ctx.candidates[a].versionId); }
var plan = C.planJobs(ctx.candidates, ctx.event, last, lastAuto);
for (var j = 0; j < plan.jobs.length; j++) {
  for (var k = 0; k < ctx.candidates.length; k++) { if (ctx.candidates[k].id === plan.jobs[j].designId) { plan.jobs[j].read = ctx.candidates[k].design.trigger.read || null; plan.jobs[j].device = ctx.candidates[k].design.trigger.device; } }
}
return { plan: plan };
`);
/* JSONata: the device function a job's trigger reads (cheese: plcReadTags), or nothing */
const READ_EXPR = '$exists($j.read.functionId) ? $executeDeviceFunction({ "deviceId": $j.device, "functionId": $j.read.functionId, "request": $j.read.request, "functionTimeoutSeconds": 10 }) : null';
const JOB_PAYLOAD = '{ "designId": $j.designId, "event": $j.event, "read": $read, "printerDeviceId": $j.printerDeviceId, "copies": $j.copies, "ack": true, "source": "signal", "auto": $j.auto, "claim": $j.claim }';

export function labelsOnSignal() {
  const nodes = [
    n('req', 'Request', 'request', { nextNodes: ['ctx'] }),
    n('ctx', 'Keep the message', 'setContext', { transform: '{ "input": $, "now": $now() }', nextNodes: ['norm'] }),
    n('norm', 'Normalize the message', 'javascriptTransform', { transform: SIGNAL_NORMALIZE_JS, nextNodes: ['normk'] }, 'Routing key -> subscription key; MQTT topic and JSON payload; Modbus words; tag values.'),
    n('normk', 'Keep the event', 'mergeContext', { transform: '$', nextNodes: ['q'] }),
    n('q', 'Load the label designs', 'query', { api: 'application', query: SIGNAL_DESIGNS_QUERY, variablesTransform: '{ "where": { "id": { "_startsWith": "zplLabel_" }, "active": { "_eq": true } } }', nextNodes: ['qk'] },
      'Active label designs (the Label Designer id prefix zplLabel_) with their deployed design; the trigger is in the design JSON.'),
    n('qk', 'Keep the designs', 'mergeContext', { transform: '{ "q": $ }', nextNodes: ['cand'] }),
    n('cand', 'Designs listening to this message', 'javascriptTransform', { transform: SIGNAL_CANDIDATES_JS, nextNodes: ['candk'] }),
    n('candk', 'Keep the candidates', 'mergeContext', { transform: '$', nextNodes: ['any'] }),
    n('any', 'Any design listening?', 'ifElse', { transform: '$count($state.context.candidateIds) > 0', onTrueNextNodes: ['r'], onFalseNextNodes: ['none'] }),
    n('none', 'Respond: nothing listens', 'response', { responseTransform: '{ "ok": true, "printed": 0, "reason": "No active label design listens to " & $string($state.context.event.device) & " " & $string($state.context.event.subscription) & ($state.context.event.topic ? " (" & $state.context.event.topic & ")" : "") & "." }', nextNodes: [] }),
    n('r', 'Load their last labels', 'query', { api: 'application', query: SIGNAL_RENDERS_QUERY, variablesTransform: '{ "where": { "documentDesignId": { "_in": $state.context.candidateIds } } }', nextNodes: ['rk'] }),
    n('rk', 'Keep the last labels', 'mergeContext', { transform: '{ "r": $ }', nextNodes: ['plan'] }),
    n('plan', 'Decide what prints', 'javascriptTransform', { transform: SIGNAL_PLAN_JS, nextNodes: ['plank'] }, 'change: the key differs from the last label; everyN: the counter crossed a multiple of N; always. Stops after the design\'s stopAfter labels, until the design is saved again.'),
    n('plank', 'Keep the plan', 'mergeContext', { transform: '$', nextNodes: ['jobs'] }),
    n('jobs', 'Anything to print?', 'ifElse', { transform: '$count($state.context.plan.jobs) > 0', onTrueNextNodes: ['tryR'], onFalseNextNodes: ['skip'] }),
    n('skip', 'Respond: nothing to print', 'response', { responseTransform: '{ "ok": true, "printed": 0, "skipped": $state.context.plan.skipped }', nextNodes: [] }),
    n('tryR', 'Try reading the posting', 'tryCatch', { tryNextNodes: ['read'], catchNextNodes: ['readErr'] }),
    n('read', 'Read the posting (first job)', 'transform', { transform: `( $j := $state.context.plan.jobs[0]; { "read0": ${READ_EXPR} } )`, nextNodes: ['readk'] },
      'Only for triggers with a read (the cheese PkgPost members, plcReadTags).'),
    n('readErr', 'Read failed', 'mergeContext', { transform: '{ "read0": null, "readError": $state.lastError.message }', nextNodes: ['first'] }),
    n('readk', 'Keep the read', 'mergeContext', { transform: '$', nextNodes: ['first'] }),
    n('first', 'Print the first label', 'executeFlow', { flowId: ID.print, nextNodes: ['firstk'],
      payloadTransform: `( $j := $state.context.plan.jobs[0]; $read := $state.context.read0; ${JOB_PAYLOAD} )` }),
    n('firstk', 'Keep the result', 'mergeContext', { transform: '{ "results": [$] }', nextNodes: ['more'] }),
    n('more', 'More labels for this message?', 'ifElse', { transform: '$count($state.context.plan.jobs) > 1', onTrueNextNodes: ['rest'], onFalseNextNodes: ['done'] }),
    n('rest', 'Print the other labels', 'transform', { nextNodes: ['restk'], transform: `{ "results": $append($state.context.results, [$state.context.plan.jobs[[1..999]].(
  $j := $; $read := ${READ_EXPR};
  $executeFlow("${ID.print}", ${JOB_PAYLOAD})
)]) }` }, 'Several designs on one signal (rare): $executeFlow per extra design.'),
    n('restk', 'Keep the results', 'mergeContext', { transform: '$', nextNodes: ['done'] }),
    n('done', 'Respond', 'response', { nextNodes: [], responseTransform: `(
  $c := $state.context;
  { "ok": $count($c.results[ok != true]) = 0, "printed": $count($c.results[printed = true]), "labels": $count($c.results[ok = true and $not(duplicate = true)]),
    "results": [$c.results.{ "designId": designId, "ok": ok, "renderId": renderId, "printed": printed, "duplicate": duplicate, "printError": printError, "acked": acked, "missing": missing, "error": error }],
    "skipped": $c.plan.skipped, "readError": $c.readError, "event": $c.event }
)` })
  ];
  return { id: ID.onSignal, header: header(ID.onSignal, 'System', 'Labels: a production signal from a simulator (Device Subscription message) -> the label designs whose trigger takes it -> labelsPrint for each one that should print now. Input { device, message }.'), nodes };
}

/* one Integration flow per simulator source: the Device Subscription node and a call */
export const signalFlowId = s => ID.signalPrefix + s.device.replace(/^sims/, '');
export function signalFlow(s) {
  const nodes = [
    n('ds', 'Subscription ' + subscriptionId(s), 'deviceSubscription', {
      deviceDriverType: ref(s.driverType), driver: ref(s.driver), device: ref(s.device), deviceGateway: ref(GATEWAY),
      deviceSubscriptionType: { id: s.subType, label: s.subType }, deviceSubscription: ref(subscriptionId(s)), nextNodes: ['call'] }),
    n('call', 'labelsOnSignal', 'executeFlow', { flowId: ID.onSignal, payloadTransform: `{ "device": ${Q(s.device)}, "message": $ }`, nextNodes: [] })
  ];
  return { id: signalFlowId(s), header: header(signalFlowId(s), 'Integration',
    `Labels: production signal ${subscriptionId(s)} (${s.description}) -> labelsOnSignal. Inactive when installed: create the subscription (README), then activate this flow.`, false), nodes };
}

/* ---------------------------------------------------------------------------------------------------- labelsSeed */

export const SEED_QUERY = 'query LabelsSeedState($where: DocumentDesignWhereInput!) { designs: documentDesign(where: $where, first: 50) { edges { node { id } } } formats: documentRenderFormat(where: { id: { _eq: "Zpl" } }, first: 1) { edges { node { id } } } }';
export const SEED_CREATE = 'mutation LabelsSeedCreate($d: [DocumentDesignCreatePayloadInput!]!, $v: [DocumentDesignVersionCreatePayloadInput!]!) { createDocumentDesign(payload: $d) { id } versions: createDocumentDesignVersion(payload: $v) { id number documentDesignId } }';
export const DEPLOY = 'mutation LabelsDeploy($p: [DeployDocumentDesignVersionPayloadInput!]!) { deployed: deployDocumentDesignVersion(payload: $p) { id } }';
export const CUSTOM_FIELDS_UPDATE = 'mutation LabelsCustomFields($u: [DocumentDesignUpdatePayloadInput!]!) { meta: updateDocumentDesign(payload: $u) { id } }';
export const FIELDS_QUERY = 'query LabelsFields($where: DataModelCustomFieldWhereInput!) { fields: dataModelCustomField(where: $where, first: 200) { edges { node { id apiFieldName } } } }';
export const FIELDS_CREATE = 'mutation LabelsFieldsCreate($c: [DataModelCustomFieldCreatePayloadInput!]!) { fieldsCreated: createDataModelCustomField(payload: $c) { id } }';
export const FORMAT_CREATE = 'mutation LabelsZplFormat($f: [DocumentRenderFormatCreatePayloadInput!]!) { createDocumentRenderFormat(payload: $f) { id } }';

export function labelsSeed() {
  const seeds = SEEDS.map(s => ({ id: s.id, name: s.name, description: s.description, notes: s.notes, design: s.design, customFields: s.customFields }));
  const nodes = [
    n('req', 'Request', 'request', { nextNodes: ['ctx'] }),
    n('ctx', 'The sample formats', 'setContext', { transform: `{ "input": $, "seeds": ${JSON.stringify(seeds)} }`, nextNodes: ['q'] }),
    n('q', 'What exists', 'query', { api: 'application', query: SEED_QUERY, variablesTransform: '{ "where": { "id": { "_in": $state.context.seeds.id } } }', nextNodes: ['plan'] }),
    n('plan', 'Plan', 'mergeContext', { nextNodes: ['fmt'], transform: `(
  $have := designs.edges.node.id;
  $only := $type($state.context.input.ids) = "array" ? $state.context.input.ids : $state.context.seeds.id;
  { "missing": [$state.context.seeds[$not(id in $have) and id in $only]], "existing": [$have], "hasZpl": $count(formats.edges) > 0 }
)` }),
    n('fmt', 'Zpl render format there?', 'ifElse', { transform: '$state.context.hasZpl = true', onTrueNextNodes: ['any'], onFalseNextNodes: ['tryF'] }),
    n('tryF', 'Try creating the Zpl format', 'tryCatch', { tryNextNodes: ['mkF'], catchNextNodes: ['fErr'] }),
    n('mkF', 'Create the Zpl render format', 'mutate', { api: 'Application', mutation: FORMAT_CREATE, nextNodes: ['any'],
      variablesTransform: '{ "f": [ { "create": { "id": "Zpl", "label": "ZPL", "description": "Zebra Programming Language label (raw printer commands)", "mimeType": "text/plain", "extension": "zpl" } } ] }' },
      'The label history (DocumentRender) needs the render format Zpl.'),
    n('fErr', 'Format not created', 'mergeContext', { transform: '{ "warnings": ["The Zpl render format could not be created: " & $state.lastError.message] }', nextNodes: ['any'] }),
    n('any', 'Anything to create?', 'ifElse', { transform: '$count($state.context.missing) > 0', onTrueNextNodes: ['mk'], onFalseNextNodes: ['tryM'] }),
    n('mk', 'Create designs and versions', 'mutate', { api: 'Application', mutation: SEED_CREATE, nextNodes: ['mkk'], variablesTransform: `(
  $m := $state.context.missing;
  { "d": [$m.{ "create": { "id": id, "name": name, "description": description, "active": true, "primaryGenerationDataFlowId": "${ID.print}" } }],
    "v": [$m.{ "create": { "number": "1.0.0", "description": notes, "documentDesignId": id, "design": design } }] }
)` }),
    n('mkk', 'Keep the versions', 'mergeContext', { transform: '{ "versions": [versions] }', nextNodes: ['dep'] }),
    n('dep', 'Deploy them', 'mutate', { api: 'Application', mutation: DEPLOY, nextNodes: ['tryM'], variablesTransform: '{ "p": [$state.context.versions.{ "documentDesignVersionId": id }] }' }),
    n('tryM', 'Try the custom fields', 'tryCatch', { tryNextNodes: ['cfQ'], catchNextNodes: ['metaErr'] }),
    n('cfQ', 'Which custom fields exist', 'query', { api: 'application', query: FIELDS_QUERY, variablesTransform: '{ "where": { "dataModelName": { "_eq": "DocumentDesign" } } }', nextNodes: ['cfPlan'] }),
    n('cfPlan', 'Which are missing', 'mergeContext', { nextNodes: ['cfAny'], transform: `(
  $have := fields.edges.node.apiFieldName;
  $all := ${JSON.stringify(CUSTOM_FIELDS)};
  { "newFields": [$all[$not(apiFieldName in $have)]] }
)` }, 'By API name: the MES Label Designer uses seven of the same fields. A field that exists is never changed.'),
    n('cfAny', 'Fields to create?', 'ifElse', { transform: '$count($state.context.newFields) > 0', onTrueNextNodes: ['cfMk'], onFalseNextNodes: ['metaAny'] }),
    n('cfMk', 'Create the missing custom fields', 'mutate', { api: 'Application', mutation: FIELDS_CREATE, nextNodes: ['cfMade'], variablesTransform: '{ "c": [$state.context.newFields.{ "create": $ }] }' }),
    n('cfMade', 'Keep their names', 'mergeContext', { transform: '{ "fieldsCreated": [$state.context.newFields.apiFieldName] }', nextNodes: ['metaAny'] }),
    n('metaAny', 'New designs to describe?', 'ifElse', { transform: '$count($state.context.missing) > 0', onTrueNextNodes: ['meta'], onFalseNextNodes: ['done'] }),
    n('meta', 'Write the custom fields', 'mutate', { api: 'Application', mutation: CUSTOM_FIELDS_UPDATE, nextNodes: ['done'],
      variablesTransform: '{ "u": [$state.context.missing.{ "where": { "id": id }, "update": { "_customFields": customFields } }] }' }),
    n('metaErr', 'Custom fields not written', 'mergeContext', { transform: '{ "warnings": $append($exists($state.context.warnings) ? $state.context.warnings : [], ["The custom fields of the sample designs were not written. Labels still print. Saving a design writes its fields: " & $state.lastError.message]) }', nextNodes: ['done'] }),
    n('done', 'Respond', 'response', { nextNodes: [], responseTransform: '{ "ok": true, "created": [$state.context.missing.id], "existing": $state.context.existing, "fieldsCreated": $exists($state.context.fieldsCreated) ? $state.context.fieldsCreated : [], "warnings": $exists($state.context.warnings) ? $state.context.warnings : [] }' })
  ];
  return { id: ID.seed, header: header(ID.seed, 'System', `Labels: creates the ${SEEDS.length} sample label formats (DocumentDesign + version 1.0.0, deployed), the Zpl render format and the DocumentDesign custom fields when missing. Input {} or { ids: [...] }. Safe to run again.`), nodes };
}

/* ---------------------------------------------------------------------------------------------------- labelsDesignApi */

export const LIST_QUERY = 'query LabelsList($where: DocumentDesignWhereInput!) { designs: documentDesign(where: $where, first: 200, orderBy: [{ field: name, direction: asc }]) { edges { node { id name description active updatedAt effectiveDeployment { id documentDesignVersionId design } } } } }';
export const GET_QUERY = 'query LabelsGet($dw: DocumentDesignWhereInput!, $vw: DocumentDesignVersionWhereInput!, $rw: DocumentRenderWhereInput!) { design: documentDesign(where: $dw, first: 1) { edges { node { id name description active updatedAt effectiveDeployment { id documentDesignVersionId design } } } } versions: documentDesignVersion(where: $vw, first: 20, orderBy: [{ field: createdAt, direction: desc }]) { edges { node { id number description deployed createdAt design } } } renders: documentRender(where: $rw, first: 25, orderBy: [{ field: createdAt, direction: desc }]) { edges { node { id name createdAt payload metadata documentDesignVersion { number } } } } }';
export const LOOKUPS_QUERY = 'query LabelsLookups { printers: device(where: { deviceDriver: { deviceDriverTypeId: { _eq: "printer" } } }, first: 100, orderBy: [{ field: name, direction: asc }]) { edges { node { id name deviceDriverId active } } } subs: deviceSubscription(where: {}, first: 500) { edges { node { id name deviceSubscriptionTypeId configuration deviceGatewayDevice { deviceId deviceGatewayId } } } } }';
export const SAVE_STATE_QUERY = 'query LabelsSaveState($dw: DocumentDesignWhereInput!, $vw: DocumentDesignVersionWhereInput!) { design: documentDesign(where: $dw, first: 1) { edges { node { id active } } } versions: documentDesignVersion(where: $vw, first: 50, orderBy: [{ field: createdAt, direction: desc }]) { edges { node { id number deployed } } } }';
export const CREATE_DESIGN = 'mutation LabelsCreateDesign($p: [DocumentDesignCreatePayloadInput!]!) { createDocumentDesign(payload: $p) { id } }';
export const UPDATE_DESIGN = 'mutation LabelsUpdateDesign($p: [DocumentDesignUpdatePayloadInput!]!) { updateDocumentDesign(payload: $p) { id active } }';
export const CREATE_VERSION = 'mutation LabelsCreateVersion($p: [DocumentDesignVersionCreatePayloadInput!]!) { version: createDocumentDesignVersion(payload: $p) { id number } }';
export const UPDATE_VERSION = 'mutation LabelsUpdateVersion($p: [DocumentDesignVersionUpdatePayloadInput!]!) { version: updateDocumentDesignVersion(payload: $p) { id number } }';

const SAVE_JS = js(`
var input = ctx.input || {};
var r = C.normalizeDesign(input.design || {});
if (!r.ok) { return { ok: false, errors: r.errors, warnings: r.warnings }; }
var id = input.id ? String(input.id) : C.slugId(r.name, ctx.millis);
if (id.indexOf('zplLabel_') !== 0) { return { ok: false, errors: ['Only label designs (ids starting zplLabel_) are saved here.'] }; }
return { ok: true, id: id, created: !input.id, name: r.name, description: r.description || r.name, notes: r.notes, design: r.design,
  active: input.design && input.design.active === false ? false : true, customFields: C.customFields(r.design), warnings: r.warnings };
`);

/* the next version number: patch + 1 of the highest; a newest version that was never deployed is a draft, updated in place */
export const SAVE_PLAN = `(
  $v := [versions.edges.node];
  $parts := function($s) { $map($split($s, "."), function($x) { $number($x) }) };
  $max := $count($v) > 0 ? $sort([$v.number], function($a, $b) { ( $pa := $parts($a); $pb := $parts($b); $pa[0] != $pb[0] ? $pa[0] > $pb[0] : ($pa[1] != $pb[1] ? $pa[1] > $pb[1] : $pa[2] > $pb[2]) ) })[-1] : null;
  $p := $max ? $parts($max) : null;
  {
    "exists": $count(design.edges) > 0,
    "draftId": $count($v) > 0 and $v[0].deployed = false ? $v[0].id : null,
    "number": $p ? $string($p[0]) & "." & $string($p[1]) & "." & $string($p[2] + 1) : "1.0.0"
  }
)`;

export function labelsDesignApi() {
  const a = action => `$state.context.input.action = "${action}"`;
  const nodes = [
    n('req', 'Request', 'request', { nextNodes: ['ctx'] }),
    n('ctx', 'Keep the request', 'setContext', { transform: '{ "input": $, "millis": $millis() }', nextNodes: ['route'] }),
    n('route', 'Action', 'switch', { branches: [
      { name: 'list', transform: a('list'), nextNodes: ['list'] },
      { name: 'get', transform: a('get'), nextNodes: ['get'] },
      { name: 'lookups', transform: a('lookups'), nextNodes: ['lookups'] },
      { name: 'save', transform: a('save'), nextNodes: ['save'] },
      { name: 'setActive', transform: a('setActive'), nextNodes: ['setActive'] },
      { name: 'preview', transform: a('preview'), nextNodes: ['preview'] },
      { name: 'print', transform: a('print'), nextNodes: ['print'] },
      { name: 'seed', transform: a('seed'), nextNodes: ['seed'] },
      { name: 'unknown', transform: 'true', nextNodes: ['bad'] }] }),
    n('bad', 'Respond: unknown action', 'response', { responseTransform: '{ "ok": false, "error": "Unknown action " & $string($state.context.input.action) & ". Send list, get, lookups, save, setActive, preview, print or seed." }', nextNodes: [] }),

    /* list: every label design (id prefix zplLabel_), with the deployed design's site, product family, size and source */
    n('list', 'Load the label designs', 'query', { api: 'application', query: LIST_QUERY, variablesTransform: `(
  $s := $trim($string($state.context.input.search));
  $base := { "id": { "_startsWith": "zplLabel_" } };
  { "where": $s != "" ? { "_and": [$base, { "_or": [ { "name": { "_contains": $s } }, { "description": { "_contains": $s } } ] }] } : $base }
)`, nextNodes: ['listR'] }),
    n('listR', 'Respond: list', 'response', { nextNodes: [], responseTransform: `{ "ok": true, "rows": [designs.edges.node.(
  $d := $type(effectiveDeployment.design) = "string" ? $eval(effectiveDeployment.design) : effectiveDeployment.design;
  { "id": id, "name": name, "description": description, "active": active, "updatedAt": updatedAt, "deployed": $exists(effectiveDeployment.id),
    "site": $d.site, "productFamily": $d.productFamily, "stock": $d.stock, "source": $d.trigger.device,
    "sourceKey": $d.trigger.topicFilter ? $d.trigger.topicFilter : $d.trigger.subscription, "printerDeviceId": $d.printerDeviceId }
)] }` }),

    /* get: the design, its versions, its last 25 labels */
    n('get', 'Load one design', 'query', { api: 'application', query: GET_QUERY, nextNodes: ['getR'],
      variablesTransform: '( $id := $string($state.context.input.id); { "dw": { "id": { "_eq": $id } }, "vw": { "documentDesignId": { "_eq": $id } }, "rw": { "documentDesignId": { "_eq": $id } } } )' }),
    n('getR', 'Respond: design', 'response', { nextNodes: [], responseTransform: `(
  $n := design.edges[0].node;
  $dep := $n.effectiveDeployment;
  $v := [versions.edges.node];
  $parse := function($x) { $type($x) = "string" ? $eval($x) : $x };
  $current := $count($v) > 0 ? $v[0] : null;
  $exists($n.id) ? {
    "ok": true, "id": $n.id, "name": $n.name, "description": $n.description, "active": $n.active, "updatedAt": $n.updatedAt,
    "deployedVersionId": $dep.documentDesignVersionId,
    "design": $current ? $parse($current.design) : $parse($dep.design),
    "versions": [$v.{ "id": id, "number": number, "description": description, "deployed": deployed, "createdAt": createdAt, "live": id = $dep.documentDesignVersionId }],
    "renders": [renders.edges.node.( $m := metadata; { "id": id, "name": name, "createdAt": createdAt, "version": documentDesignVersion.number,
      "source": $m.source, "printed": $m.printed, "printError": $m.printError, "printerDeviceId": $m.printerDeviceId, "zpl": $m.renderedContent,
      "event": ($parse(payload)).event, "values": ($parse(payload)).values, "auto": ($parse(payload)).auto } )]
  } : { "ok": false, "error": "No label design " & $string($state.context.input.id) & "." }
)` }),

    /* lookups: printers and subscriptions for the pickers */
    n('lookups', 'Load printers and subscriptions', 'query', { api: 'application', query: LOOKUPS_QUERY, variablesTransform: '{}', nextNodes: ['lookupsR'] }),
    n('lookupsR', 'Respond: lookups', 'response', { nextNodes: [], responseTransform: `{
  "ok": true,
  "printers": [printers.edges.node.{ "id": id, "name": name, "driver": deviceDriverId, "active": active }],
  "subscriptions": [subs.edges.node.{ "id": id, "key": $split(id, ".")[-1], "name": name, "device": deviceGatewayDevice.deviceId, "type": deviceSubscriptionTypeId,
    "topics": configuration.topics, "configuration": configuration }]
}` }),

    /* save: normalize -> design (create / update) -> version (update the draft / create the next) -> deploy -> custom fields */
    n('save', 'Check and normalize', 'javascriptTransform', { transform: SAVE_JS, nextNodes: ['saveK'] }, 'lib/core.js normalizeDesign: size -> stock dots, placeholders vs mappings, trigger.'),
    n('saveK', 'Keep the design', 'mergeContext', { transform: '{ "save": $ }', nextNodes: ['saveOk'] }),
    n('saveOk', 'Valid?', 'ifElse', { transform: '$state.context.save.ok = true', onTrueNextNodes: ['saveQ'], onFalseNextNodes: ['saveBad'] }),
    n('saveBad', 'Respond: not saved', 'response', { responseTransform: '{ "ok": false, "errors": $state.context.save.errors, "warnings": $state.context.save.warnings }', nextNodes: [] }),
    n('saveQ', 'Load what exists', 'query', { api: 'application', query: SAVE_STATE_QUERY, nextNodes: ['savePlan'],
      variablesTransform: '{ "dw": { "id": { "_eq": $state.context.save.id } }, "vw": { "documentDesignId": { "_eq": $state.context.save.id } } }' }),
    n('savePlan', 'Plan the version', 'mergeContext', { transform: `{ "plan": ${SAVE_PLAN} }`, nextNodes: ['saveExists'] }),
    n('saveExists', 'Design exists?', 'ifElse', { transform: '$state.context.plan.exists = true', onTrueNextNodes: ['saveUpd'], onFalseNextNodes: ['saveNew'] }),
    n('saveNew', 'Create the design', 'mutate', { api: 'Application', mutation: CREATE_DESIGN, nextNodes: ['saveDraft'],
      variablesTransform: `( $s := $state.context.save; { "p": [ { "create": { "id": $s.id, "name": $s.name, "description": $s.description, "active": $s.active, "primaryGenerationDataFlowId": "${ID.print}" } } ] } )` }),
    n('saveUpd', 'Update the design', 'mutate', { api: 'Application', mutation: UPDATE_DESIGN, nextNodes: ['saveDraft'],
      variablesTransform: `( $s := $state.context.save; { "p": [ { "where": { "id": $s.id }, "update": { "name": $s.name, "description": $s.description, "active": $s.active, "primaryGenerationDataFlowId": "${ID.print}" } } ] } )` }),
    n('saveDraft', 'Draft to update?', 'ifElse', { transform: '$type($state.context.plan.draftId) = "string"', onTrueNextNodes: ['saveUpdV'], onFalseNextNodes: ['saveNewV'] },
      'The platform allows one undeployed version per design: a draft left by a failed deploy is updated, not duplicated.'),
    n('saveNewV', 'Create the next version', 'mutate', { api: 'Application', mutation: CREATE_VERSION, nextNodes: ['saveV'],
      variablesTransform: '( $s := $state.context.save; { "p": [ { "create": { "number": $state.context.plan.number, "description": $s.notes, "documentDesignId": $s.id, "design": $s.design } } ] } )' }),
    n('saveUpdV', 'Update the draft', 'mutate', { api: 'Application', mutation: UPDATE_VERSION, nextNodes: ['saveV'],
      variablesTransform: '( $s := $state.context.save; { "p": [ { "where": { "id": $state.context.plan.draftId }, "update": { "description": $s.notes, "design": $s.design } } ] } )' }),
    n('saveV', 'Keep the version', 'mergeContext', { transform: '{ "version": version[0] }', nextNodes: ['saveDep'] }),
    n('saveDep', 'Deploy it', 'mutate', { api: 'Application', mutation: DEPLOY, nextNodes: ['saveTryM'], variablesTransform: '{ "p": [ { "documentDesignVersionId": $state.context.version.id } ] }' },
      'Deployed at once: labelsOnSignal and labelsPrint read the effective deployment.'),
    n('saveTryM', 'Try the custom fields', 'tryCatch', { tryNextNodes: ['saveMeta'], catchNextNodes: ['saveMetaErr'] }),
    n('saveMeta', 'Write the custom fields', 'mutate', { api: 'Application', mutation: CUSTOM_FIELDS_UPDATE, nextNodes: ['saveR'],
      variablesTransform: '{ "u": [ { "where": { "id": $state.context.save.id }, "update": { "_customFields": $state.context.save.customFields } } ] }' },
      'site, product family, size, dpi, source and printer on DocumentDesign (custom fields), for the platform tables and filters.'),
    n('saveMetaErr', 'Custom fields not written', 'mergeContext', { transform: '{ "metaWarning": "Saved, but the DocumentDesign custom fields were not written (click Load sample formats to create them, then save again): " & $state.lastError.message }', nextNodes: ['saveR'] }),
    n('saveR', 'Respond: saved', 'response', { nextNodes: [], responseTransform: `(
  $c := $state.context;
  { "ok": true, "id": $c.save.id, "created": $c.save.created, "versionId": $c.version.id, "number": $c.version.number, "design": $c.save.design,
    "warnings": $append($c.save.warnings, $exists($c.metaWarning) ? [$c.metaWarning] : []) }
)` }),

    /* setActive: the DocumentDesign active flag (deactivate = no more labels from signals) */
    n('setActive', 'Activate or deactivate', 'mutate', { api: 'Application', mutation: UPDATE_DESIGN, nextNodes: ['setActiveR'],
      variablesTransform: '{ "p": [ { "where": { "id": $string($state.context.input.id) }, "update": { "active": $state.context.input.active = true } } ] }' }),
    n('setActiveR', 'Respond: active', 'response', { responseTransform: '{ "ok": true, "id": updateDocumentDesign[0].id, "active": updateDocumentDesign[0].active }', nextNodes: [] }),

    /* preview / print / seed: the System flows */
    n('preview', 'Preview (labelsPrint, dry run)', 'executeFlow', { flowId: ID.print, nextNodes: ['passR'],
      payloadTransform: '$merge([$sift($state.context.input, function($v, $k) { $k != "action" }), { "dryRun": true, "source": "preview" }])' }),
    n('print', 'Print now (labelsPrint)', 'executeFlow', { flowId: ID.print, nextNodes: ['passR'],
      payloadTransform: '$merge([$sift($state.context.input, function($v, $k) { $k != "action" and $k != "design" and $k != "ack" }), { "dryRun": false, "allowMissing": $state.context.input.allowMissing = true, "source": "manual" }])' },
      'Manual print: the deployed design, the event or values the person gave, the printer they picked. Never acknowledges a PLC.'),
    n('seed', 'Create the sample formats (labelsSeed)', 'executeFlow', { flowId: ID.seed, payloadTransform: '{}', nextNodes: ['passR'] }),
    n('passR', 'Respond', 'response', { responseTransform: '$', nextNodes: [] })
  ];
  return { id: ID.api, header: header(ID.api, 'Screen', 'Labels: the Label Designs screen API. { action: list | get | lookups | save | setActive | preview | print | seed, ... }. Label designs are DocumentDesign + DocumentDesignVersion (engine zpl-handlebars) with DocumentDesign custom fields; history is DocumentRender.'), nodes };
}

/* the input schema the Data Mapper saved for a design's mapping (mappings/<flowId>.json) */
const inputSchemaOf = m => JSON.parse(fs.readFileSync(path.join(HERE, '..', 'mappings', `${m.flowId}.json`), 'utf8')).mapping.inputSchema;

export function allFlows() {
  return [labelsPrint(), labelsOnSignal(), labelsSeed(), labelsDesignApi(), ...SOURCES.map(signalFlow), ...MAPPINGS.map(m => mappingFlow(m, MODULE, inputSchemaOf(m)))];
}
