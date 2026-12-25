/*
 * samples.mjs: sample BAPI call flows for the HTTP (RFC over SOAP) variant, each one a test case with an expected
 * outcome, plus a suite flow that runs them all.
 *
 *   simsSapEccSampleP01…  positive cases: the call should succeed (reads, a test run, a confirmation, a goods receipt)
 *   simsSapEccSampleN01…  negative cases: the call should fail the way ECC fails (BAPI RETURN errors, rollback,
 *                         SOAP faults for exceptions, unknown functions, bad values, missing parameters)
 *   simsSapEccSampleSuite runs every case (an executeFlow node per case) and answers { passed, failed, results }
 *
 * A sample flow is the work flow's call and parse transforms (soap.mjs) with built-in sample input; a request
 * payload overrides any of it, so the same case runs against a real ECC with that system's order numbers. Its answer:
 *   { data: { case, kind, title, calls, expect, pass, result } }
 * The sample input matches the sap-ecc simulator's preset (plant 1000). P06 and P07 post data (a confirmation,
 * a goods receipt); everything else only reads or rolls back.
 */
import { soapCallTransform, soapParseTransform, XML_OPTIONS } from './soap.mjs';
import { reason } from '../../../tools/fuuz-reason.mjs';

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
export const WRITES = ['simsSapEccSampleP06Confirm', 'simsSapEccSampleP07GoodsReceipt'];

export const SAMPLES = [
  /* positive */
  { id: 'simsSapEccSampleP01OrderList', kind: 'positive', work: 'simsSapEccSoapOrderList', calls: ['BAPI_PRODORD_GET_LIST'],
    title: 'List the released production orders of a plant', input: { plant: '1000', status: 'REL' },
    expect: 'ok, at least one order, every order has REL in its status', check: '$r.ok = true and $r.count > 0 and $count($r.orders[$not("REL" in status)]) = 0' },
  { id: 'simsSapEccSampleP02OrderDetail', kind: 'positive', work: 'simsSapEccSoapOrderDetail', calls: ['BAPI_PRODORD_GET_DETAIL'],
    title: 'Read one production order with its operations and components', input: { order: '1000003' },
    expect: 'ok, the header, at least one operation', check: '$r.ok = true and $exists($r.header) and $count($r.operations) > 0' },
  { id: 'simsSapEccSampleP03MaterialDetail', kind: 'positive', work: 'simsSapEccSoapCall', calls: ['BAPI_MATERIAL_GET_DETAIL'],
    title: 'Call any BAPI through the generic call flow: material master data', input: { functionName: 'BAPI_MATERIAL_GET_DETAIL', parameters: { MATERIAL: '100001', PLANT: '1000' } },
    expect: 'no fault, a material type, RETURN not E or A', check: '$r.ok = true and $r.result.MATERIAL_GENERAL_DATA.MATL_TYPE != "" and $not($r.result.RETURN.TYPE in ["E", "A"])' },
  { id: 'simsSapEccSampleP04Stock', kind: 'positive', work: 'simsSapEccSoapStock', calls: ['RFC_READ_TABLE'],
    title: 'Read storage location stock from table MARD', input: { plant: '1000', material: '300007' },
    expect: 'ok, at least one stock row with numbers', check: '$r.ok = true and $r.count > 0 and $type($r.stock[0].unrestricted) = "number"' },
  { id: 'simsSapEccSampleP05ConfirmTestRun', kind: 'positive', work: 'simsSapEccSoapConfirm', calls: ['BAPI_PRODORDCONF_CREATE_TT (TESTRUN)'],
    title: 'Check a confirmation without posting it (TESTRUN = X)', input: { order: '1000003', operation: '10', yield: 1, testRun: true },
    expect: 'ok, a test run, nothing committed', check: '$r.ok = true and $r.testRun = true and $r.committed = false' },
  { id: 'simsSapEccSampleP06Confirm', kind: 'positive', work: 'simsSapEccSoapConfirm', calls: ['BAPI_PRODORDCONF_CREATE_TT', 'BAPI_TRANSACTION_COMMIT'],
    title: 'Confirm yield on an operation and commit (posts data)', input: { order: '1000003', operation: '10', yield: 1, text: 'Fuuz sample P06' },
    expect: 'ok, committed, a confirmation number', check: '$r.ok = true and $r.committed = true and $exists($r.confirmation) and $r.confirmation != ""' },
  { id: 'simsSapEccSampleP07GoodsReceipt', kind: 'positive', work: 'simsSapEccSoapGoodsReceipt', calls: ['BAPI_PRODORD_GET_DETAIL', 'BAPI_GOODSMVT_CREATE', 'BAPI_TRANSACTION_COMMIT'],
    title: 'Post a goods receipt for a production order and commit (posts data)', input: { order: '1000001', quantity: 1, reference: 'FUUZ-SAMPLE-P07' },
    expect: 'ok, committed, a material document', check: '$r.ok = true and $r.committed = true and $exists($r.materialDocument) and $r.materialDocument != ""' },
  /* negative */
  { id: 'simsSapEccSampleN01OrderNotFound', kind: 'negative', work: 'simsSapEccSoapOrderDetail', calls: ['BAPI_PRODORD_GET_DETAIL'],
    title: 'Read an order that does not exist', input: { order: '999999' },
    expect: 'not ok, an E message from the BAPI RETURN', check: '$r.ok = false and $count($r.messages[type = "E" or type = "A"]) > 0' },
  { id: 'simsSapEccSampleN02ConfirmNotReleased', kind: 'negative', work: 'simsSapEccSoapConfirm', calls: ['BAPI_PRODORDCONF_CREATE_TT', 'BAPI_TRANSACTION_ROLLBACK'],
    title: 'Confirm an order that is not released (status CRTD): the BAPI refuses, the flow rolls back', input: { order: '1000004', operation: '10', yield: 1 },
    expect: 'not ok, not committed, an E message', check: '$r.ok = false and $r.committed = false and $count($r.messages[type = "E" or type = "A"]) > 0' },
  { id: 'simsSapEccSampleN03UnknownFunction', kind: 'negative', work: 'simsSapEccSoapCall', calls: ['Z_FUUZ_DOES_NOT_EXIST'],
    title: 'Call a function module that does not exist', input: { functionName: 'Z_FUUZ_DOES_NOT_EXIST', parameters: {} },
    expect: 'a SOAP fault FU_NOT_FOUND', check: '$r.ok = false and $r.fault.faultstring = "FU_NOT_FOUND"' },
  { id: 'simsSapEccSampleN04UnknownTable', kind: 'negative', work: 'simsSapEccSoapCall', calls: ['RFC_READ_TABLE'],
    title: 'Read a table that does not exist (a declared ABAP exception)', input: { functionName: 'RFC_READ_TABLE', parameters: { QUERY_TABLE: 'ZZ_NO_SUCH_TABLE' } },
    expect: 'a SOAP fault TABLE_NOT_AVAILABLE', check: '$r.ok = false and $r.fault.faultstring = "TABLE_NOT_AVAILABLE"' },
  { id: 'simsSapEccSampleN05ValueTooLong', kind: 'negative', work: 'simsSapEccSoapCall', calls: ['BAPI_MATERIAL_GET_DETAIL'],
    title: 'Send a material number longer than MATNR (18 characters)', input: { functionName: 'BAPI_MATERIAL_GET_DETAIL', parameters: { MATERIAL: 'MATERIAL-NUMBER-TOO-LONG' } },
    expect: 'a SOAP fault (conversion error), no result', check: '$r.ok = false and $exists($r.fault) and $not($exists($r.result))' },
  { id: 'simsSapEccSampleN06MissingParameter', kind: 'negative', work: 'simsSapEccSoapCall', calls: ['BAPI_PRODORD_GET_DETAIL'],
    title: 'Leave out a mandatory parameter (NUMBER)', input: { functionName: 'BAPI_PRODORD_GET_DETAIL', parameters: {} },
    expect: 'a SOAP fault, no result', check: '$r.ok = false and $exists($r.fault) and $not($exists($r.result))' },
  { id: 'simsSapEccSampleN07GoodsReceiptNoOrder', kind: 'negative', work: 'simsSapEccSoapGoodsReceipt', calls: ['BAPI_PRODORD_GET_DETAIL'],
    title: 'Post a goods receipt for an order that does not exist: the flow stops before BAPI_GOODSMVT_CREATE', input: { order: '999999', quantity: 1 },
    expect: 'not ok, no material document', check: '$r.ok = false and $not($exists($r.materialDocument))' }
];
export const SUITE_ID = 'simsSapEccSampleSuite';
const byId = Object.fromEntries(SAMPLES.map(s => [s.id, s]));

/* the call transform with the sample input under the request payload */
export const sampleCallTransform = id => `$merge([${JSON.stringify(byId[id].input)}, $type($) = "object" ? $ : {}]).${soapCallTransform(byId[id].work)}`;
const head = s => `"case": ${JSON.stringify(s.id)}, "kind": ${JSON.stringify(s.kind)}, "title": ${JSON.stringify(s.title)}, "calls": ${JSON.stringify(s.calls)}, "expect": ${JSON.stringify(s.expect)}`;
export const sampleParseTransform = id => {
  const s = byId[id];
  return `( $r := ${soapParseTransform(s.work)};
  { ${head(s)}, "pass": (${s.check}) = true, "result": $r } )`;
};
/* the catch path: SAP not reachable, logon failed, or a transform error */
export const sampleFailTransform = id => `{ ${head(byId[id])}, "pass": false, "error": ${reason('SAP did not answer')} }`;

export function sampleFlow(id, moduleId) {
  const s = byId[id];
  const nodes = [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['try'] } },
    { id: 'try', name: 'Try SAP', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['call'], catchNextNodes: ['fail'] } },
    { id: 'call', name: `Call ${s.calls.join(', ')}`, type: 'transform', logging: LOG, data: { transform: sampleCallTransform(id), nextNodes: ['parse'] } },
    { id: 'parse', name: 'Parse and check', type: 'xmlToJson', logging: LOG, data: {
      inputTransform: '$', attributeKeyTransform: '"@"', charKeyTransform: '"_"', outputTransform: sampleParseTransform(id),
      enableAdvancedConfiguration: true, advancedConfigurationTransform: XML_OPTIONS, nextNodes: ['resp'] } },
    { id: 'fail', name: 'SAP call failed', type: 'transform', logging: LOG, data: { transform: sampleFailTransform(id), nextNodes: ['resp'] } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
  ];
  const text = `Sample, ${s.kind} case: ${s.title}. Calls ${s.calls.join(', ')} over RFC-SOAP. Sample input ${JSON.stringify(s.input)}; a request payload overrides it. Expected: ${s.expect}. Answers { case, kind, expect, pass, result }.`;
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
    nodes.push({ id: `run${i}`, name: `Run ${s.id.replace('simsSapEccSample', '')}`, type: 'executeFlow', logging: LOG, data: { flowId: s.id, payloadTransform: '{}', nextNodes: [`keep${i}`] } });
    nodes.push({ id: `keep${i}`, name: `Keep ${s.id.replace('simsSapEccSample', '')}`, type: 'setContext', logging: LOG, data: { transform: SUITE_COLLECT, nextNodes: [next] } });
  });
  nodes.push({ id: 'sum', name: 'Summary', type: 'transform', logging: LOG, data: { transform: SUITE_SUMMARY, nextNodes: ['resp'] } });
  nodes.push({ id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } });
  const pos = SAMPLES.filter(c => c.kind === 'positive').length;
  return { id: SUITE_ID, header: { name: SUITE_ID, dataFlowTypeId: 'System', moduleId, active: true, logLevelId: 'Info',
    description: `Runs the ${SAMPLES.length} SAP ECC sample flows (${pos} positive, ${SAMPLES.length - pos} negative) and answers { ok, passed, failed, total, failures, results }. ${WRITES.join(' and ')} post a confirmation and a goods receipt.` },
    nodes, bindToGateway: false };
}
