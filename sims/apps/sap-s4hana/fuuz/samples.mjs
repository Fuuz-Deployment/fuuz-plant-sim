/*
 * samples.mjs: sample OData call flows for the S/4HANA package, each one a test case with an expected outcome, plus a
 * suite flow that runs them all.
 *
 *   simsSapS4SampleP01…  positive cases: the call should succeed (reads, a confirmation, a goods movement, a warehouse task)
 *   simsSapS4SampleN01…  negative cases: the call should fail the way S/4HANA fails (404, business errors with their
 *                        message class and number in error.code)
 *   simsSapS4SampleSuite runs every case (an executeFlow node per case) and answers { ok, passed, failed, results }
 *
 * A sample flow is the work flow's call transform (build.mjs) with built-in sample input; a request payload overrides
 * any of it, so the same case runs against a real S/4HANA with that system's numbers. Its answer:
 *   { data: { case, kind, title, calls, expect, pass, result } }
 * The sample input matches the sap-s4hana simulator's seed (plant 1000, warehouse 1010). P05, P06 and P07 post data
 * (a confirmation, a transfer posting, a confirmed warehouse task); everything else only reads or is refused.
 * N04 to N07 check the simulator's own message classes (ZSIM_EWM, ZSIM_SHP) only by HTTP status: a real system answers
 * with its own numbers there.
 */
import { transformOf, failTransform } from './build.mjs';

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
export const WRITES = ['simsSapS4SampleP05Confirm', 'simsSapS4SampleP06TransferPosting', 'simsSapS4SampleP07WarehouseTask'];

export const SAMPLES = [
  /* positive */
  { id: 'simsSapS4SampleP01OrderList', kind: 'positive', work: 'simsSapS4OrderList', calls: ['GET A_ProductionOrder_2'],
    title: 'List the released production orders of a plant', input: { plant: '1000', status: 'REL' },
    expect: 'ok, at least one order, every order has REL in its status', check: '$r.ok = true and $r.count > 0 and $count($r.orders[$not("REL" in status)]) = 0' },
  { id: 'simsSapS4SampleP02OrderDetail', kind: 'positive', work: 'simsSapS4OrderDetail', calls: ['GET A_ProductionOrder_2(key) $expand'],
    title: 'Read one production order with its item, operations and status', input: { order: '1000003' },
    expect: 'ok, the header, at least one operation', check: '$r.ok = true and $exists($r.header.material) and $count($r.operations) > 0' },
  { id: 'simsSapS4SampleP03Product', kind: 'positive', work: 'simsSapS4Get', calls: ['GET A_Product(key)'],
    title: 'Read any entity through the generic flow: a product with its plant data', input: { service: 'API_PRODUCT_SRV', path: "/A_Product('100001')?$expand=to_Plant" },
    expect: 'ok, the product, at least one plant', check: '$r.ok = true and $r.data.Product = "100001" and $count($r.data.to_Plant.results) > 0' },
  { id: 'simsSapS4SampleP04Stock', kind: 'positive', work: 'simsSapS4Stock', calls: ['GET A_MatlStkInAcctMod'],
    title: 'Read the storage location stock of a material', input: { plant: '1000', material: '300007' },
    expect: 'ok, at least one stock row with a number', check: '$r.ok = true and $r.count > 0 and $type($r.stock[0].quantity) = "number"' },
  { id: 'simsSapS4SampleP05Confirm', kind: 'positive', work: 'simsSapS4Confirm', calls: ['POST ProdnOrdConf2'],
    title: 'Confirm yield on an operation of a released order (posts data)', input: { order: '1000003', operation: '0010', yield: 1, text: 'Fuuz sample P05' },
    /* the system's own users complete orders (TECO) as they run, the seeded 1000003 too: without an order in the request,
       confirm 1000003 while it is still open, else the first released order that is, else 1000003 anyway */
    pick: 'order', pickFrom: { work: 'simsSapS4OrderList', input: { plant: '1000', status: 'REL' },
      path: '( $open := orders[$not("TECO" in status) and $not("CNF" in status) and $not("DLV" in status) and confirmed < quantity]; $exists($open[order = "1000003"]) ? "1000003" : $open[0].order )' },
    expect: 'ok, a confirmation number and counter', check: '$r.ok = true and $r.confirmation != "" and $r.counter != ""' },
  { id: 'simsSapS4SampleP06TransferPosting', kind: 'positive', work: 'simsSapS4GoodsMovement', calls: ['POST A_MaterialDocumentHeader'],
    title: 'Transfer stock between storage locations, movement type 311 (posts data)',
    input: { movementType: '311', material: '300007', storageLocation: '0001', receivingStorageLocation: '0002', quantity: 1, reference: 'FUUZ-SAMPLE-P06' },
    expect: 'ok, a material document with an issuing and a receiving line', check: '$r.ok = true and $r.materialDocument != "" and $count($r.items) = 2' },
  { id: 'simsSapS4SampleP07WarehouseTask', kind: 'positive', work: 'simsSapS4WarehouseTaskCreate', calls: ['POST WarehouseTask', 'POST ConfirmWarehouseTaskExact'],
    title: 'Move stock from a rack bin to a bulk bin in EWM and confirm the task (posts data)',
    input: { product: '100001', quantity: 1, sourceBin: '0010-01-01-A', destinationBin: 'BULK-01', confirm: true },
    expect: 'ok, a task number, confirmed (status C)', check: '$r.ok = true and $r.task != "" and $r.confirmed = true and $r.status = "C"' },
  /* negative */
  { id: 'simsSapS4SampleN01OrderNotFound', kind: 'negative', work: 'simsSapS4OrderDetail', calls: ['GET A_ProductionOrder_2(key)'],
    title: 'Read an order that does not exist', input: { order: '999999' },
    expect: 'not ok, HTTP 404 with an SAP error body', check: '$r.ok = false and $r.status = 404 and $exists($r.error.code)' },
  { id: 'simsSapS4SampleN02ConfirmNotReleased', kind: 'negative', work: 'simsSapS4Confirm', calls: ['POST ProdnOrdConf2'],
    title: 'Confirm an order that is only created (status CRTD), not released', input: { order: '1000004', operation: '0010', yield: 1 },
    expect: 'not ok, HTTP 400, BS/013 (system status CRTD is active)', check: '$r.ok = false and $r.status = 400 and $r.error.code = "BS/013"' },
  { id: 'simsSapS4SampleN03Deficit', kind: 'negative', work: 'simsSapS4GoodsMovement', calls: ['POST A_MaterialDocumentHeader'],
    title: 'Issue more than the storage location holds', input: { movementType: '201', material: '300001', storageLocation: '0001', costCenter: '4100', quantity: 999999 },
    expect: 'not ok, HTTP 400, M7/021 (deficit), nothing posted', check: '$r.ok = false and $r.status = 400 and $r.error.code = "M7/021"' },
  { id: 'simsSapS4SampleN04EwmStorageLocation', kind: 'negative', work: 'simsSapS4GoodsMovement', calls: ['POST A_MaterialDocumentHeader'],
    title: 'Issue from the EWM-managed storage location 0003 in inventory management instead of through the warehouse',
    input: { movementType: '551', material: '100001', storageLocation: '0003', costCenter: '4100', quantity: 1 },
    expect: 'not ok, HTTP 400', check: '$r.ok = false and $r.status = 400 and $exists($r.error.code)' },
  { id: 'simsSapS4SampleN05TaskBlockedBin', kind: 'negative', work: 'simsSapS4WarehouseTaskCreate', calls: ['POST WarehouseTask'],
    title: 'Create a warehouse task into a bin blocked for putaway', input: { product: '100001', quantity: 1, sourceBin: '0010-01-01-A', destinationBin: '0010-02-02-B' },
    expect: 'not ok, HTTP 400, no task', check: '$r.ok = false and $r.status = 400 and $not($exists($r.task))' },
  { id: 'simsSapS4SampleN06ConfirmUnknownTask', kind: 'negative', work: 'simsSapS4WarehouseTaskConfirm', calls: ['POST ConfirmWarehouseTaskExact'],
    title: 'Confirm a warehouse task that does not exist', input: { task: '999999999999' },
    expect: 'not ok, an HTTP 4xx error', check: '$r.ok = false and $r.status >= 400 and $r.status < 500' },
  { id: 'simsSapS4SampleN07GoodsIssueNotPicked', kind: 'negative', work: 'simsSapS4PostGoodsIssue', calls: ['POST PostGoodsIssue'],
    title: 'Post the goods issue of an outbound delivery that is not picked yet', input: { delivery: '80000003' },
    expect: 'not ok, HTTP 400', check: '$r.ok = false and $r.status = 400' }
];
export const SUITE_ID = 'simsSapS4SampleSuite';
const byId = Object.fromEntries(SAMPLES.map(s => [s.id, s]));

const head = s => `"case": ${JSON.stringify(s.id)}, "kind": ${JSON.stringify(s.kind)}, "title": ${JSON.stringify(s.title)}, "calls": ${JSON.stringify(s.calls)}, "expect": ${JSON.stringify(s.expect)}`;
/* the work transform with the sample input under the request payload, then the check */
export const sampleCallTransform = id => {
  const s = byId[id];
  const input = !s.pick ? JSON.stringify(s.input) : `( $in := $type($) = "object" ? $ : {}; $exists($lookup($in, ${JSON.stringify(s.pick)})) ? ${JSON.stringify(s.input)} : (
    $p := (${JSON.stringify(s.pickFrom.input)}.${transformOf(s.pickFrom.work)}).${s.pickFrom.path};
    $exists($p) ? $merge([${JSON.stringify(s.input)}, { ${JSON.stringify(s.pick)}: $p }]) : ${JSON.stringify(s.input)} ) )`;
  return `( $r := $merge([${input}, $type($) = "object" ? $ : {}]).${transformOf(s.work)};
  { ${head(s)}, "pass": (${s.check}) = true, "result": $r } )`;
};
/* the catch path: SAP not reachable, logon failed, or a transform error */
export const sampleFailTransform = id => `( $e := ${failTransform(byId[id].work)}; { ${head(byId[id])}, "pass": false, "error": $e.error } )`;

export function sampleFlow(id, moduleId) {
  const s = byId[id];
  const nodes = [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['try'] } },
    { id: 'try', name: 'Try SAP', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['call'], catchNextNodes: ['fail'] } },
    { id: 'call', name: `Call ${s.calls.join(', ')}`, type: 'transform', logging: LOG, data: { transform: sampleCallTransform(id), nextNodes: ['resp'] } },
    { id: 'fail', name: 'SAP call failed', type: 'transform', logging: LOG, data: { transform: sampleFailTransform(id), nextNodes: ['resp'] } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
  ];
  const text = `Sample, ${s.kind} case: ${s.title}. Calls ${s.calls.join(', ')} over OData V2. Sample input ${JSON.stringify(s.input)}; a request payload overrides it. Expected: ${s.expect}. Answers { case, kind, expect, pass, result }.`;
  return { id, header: { name: id, dataFlowTypeId: 'System', moduleId, active: true, logLevelId: 'Info', description: text }, nodes, bindToGateway: false };
}

/* the suite: an executeFlow node per case, each answer kept in the context, then a summary */
export const SUITE_COLLECT = '{ "results": $append($exists($state.context.results) ? $state.context.results : [], [$.data]) }';
export const SUITE_SUMMARY = '( $rs := $state.context.results; { "ok": $count($rs[pass != true]) = 0, "passed": $count($rs[pass = true]), "failed": $count($rs[pass != true]), "total": $count($rs), "failures": [$rs[pass != true].{ "case": case, "expect": expect, "error": error, "result": result }], "results": [$rs.{ "case": case, "kind": kind, "title": title, "pass": pass }] } )';

export function suiteFlow(moduleId) {
  const nodes = [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['init'] } },
    { id: 'init', name: 'No results yet', type: 'setContext', logging: LOG, data: { transform: '{ "results": [] }', nextNodes: ['run0'] } }
  ];
  SAMPLES.forEach((s, i) => {
    const next = i + 1 < SAMPLES.length ? `run${i + 1}` : 'sum';
    nodes.push({ id: `run${i}`, name: `Run ${s.id.replace('simsSapS4Sample', '')}`, type: 'executeFlow', logging: LOG, data: { flowId: s.id, payloadTransform: '{}', nextNodes: [`keep${i}`] } });
    nodes.push({ id: `keep${i}`, name: `Keep ${s.id.replace('simsSapS4Sample', '')}`, type: 'setContext', logging: LOG, data: { transform: SUITE_COLLECT, nextNodes: [next] } });
  });
  nodes.push({ id: 'sum', name: 'Summary', type: 'transform', logging: LOG, data: { transform: SUITE_SUMMARY, nextNodes: ['resp'] } });
  nodes.push({ id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } });
  const pos = SAMPLES.filter(c => c.kind === 'positive').length;
  return { id: SUITE_ID, header: { name: SUITE_ID, dataFlowTypeId: 'System', moduleId, active: true, logLevelId: 'Info',
    description: `Runs the ${SAMPLES.length} SAP S/4HANA sample flows (${pos} positive, ${SAMPLES.length - pos} negative) and answers { ok, passed, failed, total, failures, results }. ${WRITES.join(', ')} post data.` },
    nodes, bindToGateway: false };
}
