/*
 * native/last-values.mjs: the last values of an MQTT Native tab, kept in the tenant so a freshly opened tab fills at once.
 * NOT SHIPPED: no package carries the model or the store flows, and no access policy lets a user read the model, so the
 * tabs and simsNativeSeed don't ask for these values. Shipping it takes all three, and the tab's two queries.
 *
 * An MQTT device has nothing to read once (the mqttClient driver only publishes and reports its status), so its Native tab
 * started empty and filled as messages came in: 6 to 30 s. With this, an Edge flow per MQTT device (<device>LastValuesGw)
 * listens to the same subscriptions as the tab and collects 10 s of messages; simsNativeStore decodes them with the tab's
 * own decode.js and merges them into one PlantSimNativeValue record (id = the dashboard's device): every value row, each with the time it
 * last arrived, and the last 2 minutes of trend samples. STORED_QUERY and STORED_READ turn that
 * record into the rows and samples a tab would start from.
 *
 *   MODEL            the PlantSimNativeValue data model (module simsShared), for createDataModel + createDataModelVersion
 *   storeFlow(d)     the Edge flow <device>LastValuesGw (collects on the gateway)
 *   storeSystemFlow  the System flow simsNativeStore (decodes, merges, writes)
 *   STORED_READ      a stored record as { rows, hist }
 *   stored(d)        whether a dashboard keeps its last values (the MQTT devices, generic.mjs batched)
 */
import { DECODE_JS, nativeCfg, streamsOf, batched } from './generic.mjs';

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
const ref = id => ({ id, name: id, label: id });
const q = s => JSON.stringify(s);

export const MODEL_ID = 'plantSimNativeValue';
export const STORE_MS = 10000;     /* how often a device's record is rewritten */
export const HIST_MS = 120000;     /* the trends' span (generic.mjs spanS 120) */
export const stored = d => batched(d);
export const storeFlowName = d => d.device + 'LastValuesGw';

export const MODEL = {
  dataModel: { id: MODEL_ID, name: 'PlantSimNativeValue', dataModelKindId: 'reference', dataModelTypeId: 'transactional', moduleId: 'simsShared',
    description: 'Plant simulator Native tabs: the last decoded values and trend samples of one MQTT dashboard, so the tab fills as soon as it opens.' },
  version: { number: '1', dataModelTypeId: 'transactional', description: 'PlantSimNativeValue 1',
    modelDefinition: {
      name: 'PlantSimNativeValue', kind: 'Reference',
      description: 'The last decoded values and trend samples of one plant simulator MQTT dashboard (id = its device). Written every 10 s by <device>LastValues, not shipped.',
      metadata: { mfgx: { module: { id: 'simsShared', group: { id: 'plantSimulators' } }, labelField: 'id', dataChangeCapture: { exposed: false } },
        mongo: { collection: MODEL_ID }, graphql: { type: 'Object' } },
      fields: [
        { name: 'id', type: 'ID!', description: 'The dashboard device (simsAutoPlantMqtt)', metadata: { unique: true } },
        { name: 'data', type: 'String!', description: 'JSON: { rows: value table rows with ms, hist: trend samples { id, k, v, s, ms } }', metadata: {} },
        { name: 'rowCount', type: 'Int', description: 'How many value rows the record holds', metadata: {} },
        { name: 'storedAt', type: 'DateTime', description: 'When the record was last written', metadata: {} }
      ] } }
};

/* JavaScript nodes see $state.context and return the next payload; no Date in the sandbox (the JSONata steps stamp times) */
const MERGE_JS = `
var b = $state.context.batch || {}, o = $state.context.old || {};
var e = o.${MODEL_ID} && o.${MODEL_ID}.edges && o.${MODEL_ID}.edges[0] ? o.${MODEL_ID}.edges[0].node : null;
var prev = { rows: [], hist: [] };
if (e && typeof e.data === 'string') { try { prev = JSON.parse(e.data) || prev; } catch (x) { prev = { rows: [], hist: [] }; } }
var rows = [], ri = {}, i, r;
var all = [].concat(prev.rows || [], b.rows || []);
for (i = 0; i < all.length; i++) { r = all[i]; if (!r || r.id === undefined || r.id === '__stream') { continue; } if (ri.hasOwnProperty(r.id)) { rows[ri[r.id]] = r; } else { ri[r.id] = rows.length; rows.push(r); } }
var newest = b.ms || 0, hist = [], hi = {}, h;
var hs = [].concat(prev.hist || [], b.hist || []);
/* new objects: the batch's samples come from the flow context and are read-only there (setting h.id did nothing) */
for (i = 0; i < hs.length; i++) { var x = hs[i]; if (!x || typeof x.ms !== 'number' || x.ms < newest - ${HIST_MS}) { continue; } h = { id: x.k + '_' + (Math.floor(x.ms / 1000) % 120), k: x.k, v: x.v, s: x.s, ms: x.ms }; if (hi.hasOwnProperty(h.id)) { hist[hi[h.id]] = h; } else { hi[h.id] = hist.length; hist.push(h); } }
return { rows: rows, hist: hist, count: rows.length };`;

/* The store runs in two parts. Auto plant sends ~52 messages a second: as a System flow, one platform execution per
   message, it fell minutes behind (each write landed 2-3 min late and only the newest batch survived). So:
     <device>LastValuesGw  Edge flow on the gateway: the device's subscriptions -> collect 10 s -> one executeFlow call
     simsNativeStore       System flow (shared): {dash, msgs} -> decode -> merge with the stored record -> upsert
   Only one call per device every 10 s reaches the platform (the tenant's edgeJournalDeliver pattern). */
export const STORE_FLOW = 'simsNativeStore';
export function storeFlow(d) {
  const ss = streamsOf(d);
  const nodes = ss.map((s, i) => ({ id: 'ds' + i, name: 'Subscription ' + (s.subKey || s.device), type: 'deviceSubscription', logging: LOG, data: {
    deviceDriverType: ref(s.driverType), driver: ref(s.driver), device: ref(s.device), deviceGateway: ref(d.gateway),
    deviceSubscriptionType: { id: s.subType, label: s.subType }, deviceSubscription: ref(s.subscription || (s.subKey ? `sims.${s.device}.${s.subKey}` : '#')), nextNodes: ['collect'] } }));
  nodes.push(
    { id: 'collect', name: 'Collect 10 s of messages', type: 'collect', logging: LOG, data: { batchCount: 1000, batchTimeMs: STORE_MS, payloadCombinationStrategy: 'index', contextCombinationStrategy: 'first', nextNodes: ['try'] } },
    { id: 'try', name: 'Try store', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['send'], catchNextNodes: [] } },
    { id: 'send', name: 'Execute ' + STORE_FLOW, type: 'executeFlow', logging: LOG, data: { flowId: STORE_FLOW, payloadTransform: `{ "dash": ${q(d.device)}, "msgs": $append([], $) }`, nextNodes: [] } }
  );
  return { header: { name: storeFlowName(d), dataFlowTypeId: 'Edge', moduleId: d.module, active: true, logLevelId: 'Info',
    description: `Native dashboard tab for ${d.device}: collects 10 s of its messages on the gateway and hands them to ${STORE_FLOW}, which keeps the tab's last values in PlantSimNativeValue.` },
    nodes, bindToGateway: true };
}

export function storeSystemFlow(devices) {
  const NCFGS = Object.fromEntries(devices.filter(stored).map(d => [d.device, nativeCfg(d)]));
  const nodes = [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
    { id: 'ctx', name: 'Dashboard and messages into context', type: 'setContext', logging: LOG, data: { transform: '{ "dash": $string($.dash), "msg": $append([], $.msgs) }', nextNodes: ['decode'] } },
    { id: 'decode', name: 'Decode messages', type: 'javascriptTransform', logging: LOG, data: { nextNodes: ['stamp'], transform:
      'var NCFGS = ' + JSON.stringify(NCFGS) + ';\n' + DECODE_JS + '\nvar C = NCFGS[String($state.context.dash)];\nreturn C ? NATIVE_BATCH(C, $state.context.msg) : { rows: [], hist: [] };' } },
    /* every row and sample of this batch arrived within the last 10 s: stamp them now */
    { id: 'stamp', name: 'Stamp time', type: 'mergeContext', logging: LOG, data: { nextNodes: ['old'], transform:
      '( $ms := $millis(); { "batch": { "ms": $ms, "rows": $append([], $map($append([], rows), function($r) { $merge([$r, { "ms": $ms }]) })), "hist": $append([], $map($append([], hist), function($h) { $merge([$h, { "ms": $ms }]) })) } } )' } },
    { id: 'old', name: 'Stored values', type: 'query', logging: LOG, data: { api: 'application', query: STORED_QUERY,
      variablesTransform: '{ "w": { "id": { "_eq": $state.context.dash } } }', nextNodes: ['olds'] } },
    { id: 'olds', name: 'Stored values into context', type: 'mergeContext', logging: LOG, data: { transform: '{ "old": $ }', nextNodes: ['merge'] } },
    { id: 'merge', name: 'Merge with the stored values', type: 'javascriptTransform', logging: LOG, data: { transform: MERGE_JS, nextNodes: ['save'] } },
    { id: 'save', name: 'Store the last values', type: 'mutate', logging: LOG, data: { api: 'Application', nextNodes: ['resp'],
      mutation: 'mutation ($p: [PlantSimNativeValueUpsertPayloadInput!]!) { upsertPlantSimNativeValue(payload: $p) { id } }',
      variablesTransform: '( $id := $state.context.dash; $v := { "data": $string({ "rows": $append([], rows), "hist": $append([], hist) }), "rowCount": count, "storedAt": $now() }; { "p": [ { "where": { "id": $id }, "create": $merge([{ "id": $id }, $v]), "update": $v } ] } )' } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { nextNodes: [], responseTransform: '{ "data": { "dash": $state.context.dash } }' } }
  ];
  return { header: { name: STORE_FLOW, dataFlowTypeId: 'System', moduleId: 'simsShared', active: true, logLevelId: 'Info',
    description: 'Native dashboard tabs: decodes a batch of an MQTT dashboard\'s messages ({dash, msgs}, sent every 10 s by <device>LastValuesGw on the gateway) and merges it into its PlantSimNativeValue record.' }, nodes };
}

/* the stored record as { rows, hist }, rows stamped with the time each value arrived */
export const STORED_READ = `(
  $e := ${MODEL_ID}.edges[0].node;
  $d := $type($e.data) = "string" ? $eval($e.data) : {};
  {
    "rows": $append([], $map($append([], $d.rows), function($r) { $merge([$r, { "updated": $type($r.ms) = "number" ? $fromMillis($r.ms, "[H01]:[m01]:[s01]") : "" }]) })),
    "hist": $append([], $d.hist)
  }
)`;
export const STORED_QUERY = `query ($w: PlantSimNativeValueWhereInput) { ${MODEL_ID}(where: $w, first: 1) { edges { node { id data } } } }`;
