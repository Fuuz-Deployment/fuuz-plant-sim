/* Write-backs: LUWs and commit / rollback, number ranges, enqueue locks, orders, confirmations, goods movements, persistence. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start, fc, CONN, READ } from './lib.mjs';

const ORDER = (qty = 20, extra = {}) => ({ ORDERDATA: { MATERIAL: '100001', PLANT: '1000', ORDER_TYPE: 'PP01', QUANTITY: qty, BASIC_START_DATE: '20261214', ...extra } });
const OBJ = { HEADER: 'X', OPERATIONS: 'X', COMPONENTS: 'X', POSITIONS: 'X' };
const stockOf = async (t, matnr, lgort) => {
  const r = await t.call('RFC_READ_TABLE', { QUERY_TABLE: 'MARD', FIELDS: [{ FIELDNAME: 'LABST' }], OPTIONS: [{ TEXT: `MATNR = '${matnr.padStart(18, '0')}' AND LGORT = '${lgort}'` }] });
  return r.DATA.length ? +r.DATA[0].WA.trim() : 0;
};
const exists = async (t, aufnr) => (await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: aufnr, ORDER_OBJECTS: { HEADER: 'X' } })).HEADER.length === 1;

test('a BAPI without a commit in the same connection is lost (stateless call), and its number is not reused', async () => {
  const t = await start();
  try {
    const a = await t.call('BAPI_PRODORD_CREATE', ORDER());
    assert.match(a.ORDER_NUMBER, /^0000010000\d\d$/);
    assert.equal(a.RETURN.TYPE, '');
    /* a separate BAPI_TRANSACTION_COMMIT is a new connection: nothing to commit */
    await t.call('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' });
    assert.equal(await exists(t, a.ORDER_NUMBER), false);
    const b = await t.batch([fc('BAPI_PRODORD_CREATE', ORDER()), fc('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' })]);
    const nb = b.results[0].result.ORDER_NUMBER;
    assert.equal(+nb, +a.ORDER_NUMBER + 1, 'number range gap: the rolled-back number is gone');
    assert.equal(b.rolledBackRows, 0);
    assert.equal(await exists(t, nb), true);
  } finally { await t.stop(); }
});

test('batch without commit and explicit rollback both discard; sessions keep a LUW across calls', async () => {
  const t = await start();
  try {
    const b = await t.batch([fc('BAPI_PRODORD_CREATE', ORDER())]);
    assert.ok(b.rolledBackRows > 10);
    assert.equal(await exists(t, b.results[0].result.ORDER_NUMBER), false);
    const rb = await t.batch([fc('BAPI_PRODORD_CREATE', ORDER()), fc('BAPI_TRANSACTION_ROLLBACK'), fc('BAPI_TRANSACTION_COMMIT')]);
    assert.equal(await exists(t, rb.results[0].result.ORDER_NUMBER), false);

    const s = await t.post('/rfc/v1/sessions', { connection: CONN });
    assert.equal(s.status, 201);
    const h = { 'x-rfc-session': s.body.sessionId };
    const c1 = await t.post('/rfc/v1/call', { functionName: 'BAPI_PRODORD_CREATE', parameters: ORDER() }, h);
    const num = c1.body.ORDER_NUMBER;
    /* inside the LUW the new order is visible; outside it is not */
    const inside = await t.post('/rfc/v1/call', { functionName: 'BAPI_PRODORD_GET_DETAIL', parameters: { NUMBER: num, ORDER_OBJECTS: { HEADER: 'X' } } }, h);
    assert.equal(inside.body.HEADER.length, 1);
    assert.equal(await exists(t, num), false);
    await t.post('/rfc/v1/call', { functionName: 'BAPI_TRANSACTION_COMMIT', parameters: { WAIT: 'X' } }, h);
    assert.equal(await exists(t, num), true);
    const del = await fetch(`${t.base}/rfc/v1/sessions/${s.body.sessionId}`, { method: 'DELETE' });
    assert.equal((await del.json()).closed, true);
    const gone = await t.post('/rfc/v1/call', { functionName: 'RFC_PING' }, h);
    assert.equal(gone.status, 410);
  } finally { await t.stop(); }
});

test('enqueue: an order changed in one open LUW is locked for every other connection until commit', async () => {
  const t = await start();
  try {
    const l = await t.call('BAPI_PRODORD_GET_LIST', {});
    const crtd = l.ORDER_HEADER.find(h => h.SYSTEM_STATUS.startsWith('CRTD') && !/DLFL/.test(h.SYSTEM_STATUS)).ORDER_NUMBER;
    const s = (await t.post('/rfc/v1/sessions', { connection: CONN })).body.sessionId;
    const h = { 'x-rfc-session': s };
    const ch = await t.post('/rfc/v1/call', { functionName: 'BAPI_PRODORD_CHANGE', parameters: { NUMBER: crtd, ORDERDATA: { QUANTITY: 120 }, ORDERDATAX: { QUANTITY: 'X' } } }, h);
    assert.equal(ch.body.RETURN.TYPE, 'S');
    const other = await t.call('BAPI_PRODORD_CHANGE', { NUMBER: crtd, ORDERDATA: { PRIORITY: '1' }, ORDERDATAX: { PRIORITY: 'X' } });
    assert.equal(other.RETURN.TYPE, 'E');
    assert.match(other.RETURN.MESSAGE, /already being processed by RFC_FUUZ/);
    const rel = await t.call('BAPI_PRODORD_RELEASE', { ORDERS: [{ ORDER_NUMBER: crtd }] });
    assert.equal(rel.DETAIL_RETURN[0].TYPE, 'E');
    assert.equal(rel.RETURN.TYPE, 'E');
    const sum = await t.api('GET', '/api/ecc/summary');
    assert.ok(sum.locks.find(x => x.object === 'ESORDER' && x.arg === crtd));
    await t.post('/rfc/v1/call', { functionName: 'BAPI_TRANSACTION_COMMIT', parameters: {} }, h);
    const d = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: crtd, ORDER_OBJECTS: OBJ });
    assert.equal(d.HEADER[0].TARGET_QUANTITY, '120.000');
    assert.equal(d.OPERATION[0].QUANTITY, '120.000');
    const rel2 = await t.batch([fc('BAPI_PRODORD_RELEASE', { ORDERS: [{ ORDER_NUMBER: crtd }] }), fc('BAPI_TRANSACTION_COMMIT')]);
    assert.equal(rel2.results[0].result.DETAIL_RETURN[0].TYPE, 'S');
    /* a SAP GUI user holding the order (CO02) */
    await t.api('POST', '/api/ecc/locks', { object: 'ESORDER', arg: crtd, user: 'PLANNER01' });
    const teco = await t.call('BAPI_PRODORD_COMPLETE_TECH', { ORDERS: [{ ORDER_NUMBER: crtd }] });
    assert.match(teco.DETAIL_RETURN[0].MESSAGE, /PLANNER01/);
    await fetch(`${t.ui}/api/ecc/locks?object=ESORDER&arg=${crtd}`, { method: 'DELETE' });
  } finally { await t.stop(); }
});

test('create, release, confirm with backflush, receive, TECO: one integration run', async () => {
  const t = await start();
  try {
    const before = { seals: await stockOf(t, '300003', '0002'), fg: await stockOf(t, '100001', '0003') };
    const c = await t.batch([fc('BAPI_PRODORD_CREATE', ORDER(40)), fc('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' })]);
    const a = c.results[0].result.ORDER_NUMBER;
    /* confirming an unreleased order fails with the status message */
    const early = await t.call('BAPI_PRODORDCONF_CREATE_TT', { TIMETICKETS: [{ ORDERID: a, OPERATION: '0010', YIELD: 10 }] });
    assert.equal(early.DETAIL_RETURN[0].TYPE, 'E');
    assert.match(early.DETAIL_RETURN[0].MESSAGE, /System status CRTD is active/);
    const r = await t.batch([fc('BAPI_PRODORD_RELEASE', { ORDERS: [{ ORDER_NUMBER: a }] }), fc('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' })]);
    assert.equal(r.results[0].result.DETAIL_RETURN[0].TYPE, 'S');
    /* testrun: messages but no change */
    const tr = await t.batch([fc('BAPI_PRODORDCONF_CREATE_TT', { TESTRUN: 'X', TIMETICKETS: [{ ORDERID: a, OPERATION: '0010', YIELD: 40, FIN_CONF: 'X' }] }), fc('BAPI_TRANSACTION_COMMIT')]);
    assert.equal(tr.results[0].result.DETAIL_RETURN.at(-1).NUMBER, '100');
    assert.equal(await stockOf(t, '300003', '0002'), before.seals);
    /* real confirmation: backflushes the seal kits allocated to operation 0010 */
    const cf = await t.batch([fc('BAPI_PRODORDCONF_CREATE_TT', { TIMETICKETS: [{ ORDERID: a, OPERATION: '0010', YIELD: 38, SCRAP: 2, FIN_CONF: 'X', CONF_TEXT: 'Shift A' }] }), fc('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' })]);
    const dr = cf.results[0].result.DETAIL_RETURN.at(-1);
    assert.equal(dr.TYPE, 'I');
    assert.equal(dr.ID, 'RU');
    assert.match(dr.MESSAGE, /Confirmation of order \d+ saved/);
    assert.equal(dr.CONF_CNT, '00000001');
    assert.equal(await stockOf(t, '300003', '0002'), before.seals - 40);
    const d1 = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: a, ORDER_OBJECTS: OBJ });
    assert.match(d1.HEADER[0].SYSTEM_STATUS, /REL\s+PCNF.*GMPS/);
    assert.equal(d1.OPERATION[0].CONFIRMED_YIELD, '38.000');
    assert.match(d1.OPERATION[0].SYSTEM_STATUS, /CNF/);
    const seal = d1.COMPONENT.find(x => x.MATERIAL.endsWith('300003'));
    assert.equal(seal.WITHDRAWN_QUANTITY, '40.000');
    /* the remaining operations, then the goods receipt */
    await t.batch([fc('BAPI_PRODORDCONF_CREATE_TT', { TIMETICKETS: [{ ORDERID: a, OPERATION: '0020', YIELD: 38, FIN_CONF: 'X' }, { ORDERID: a, OPERATION: '0030', YIELD: 38, FIN_CONF: 'X' }] }), fc('BAPI_TRANSACTION_COMMIT')]);
    const gr = await t.batch([fc('BAPI_GOODSMVT_CREATE', { GOODSMVT_CODE: { GM_CODE: '02' }, GOODSMVT_HEADER: { PSTNG_DATE: '20261216', REF_DOC_NO: 'MES-LOT-77' }, GOODSMVT_ITEM: [{ MATERIAL: '100001', PLANT: '1000', STGE_LOC: '0003', MOVE_TYPE: '101', MVT_IND: 'F', ORDERID: a, ENTRY_QNT: 38, ENTRY_UOM: 'EA' }] }), fc('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' })]);
    const doc = gr.results[0].result;
    assert.deepEqual(doc.RETURN, []);
    assert.match(doc.MATERIALDOCUMENT, /^49\d{8}$/);
    assert.equal(await stockOf(t, '100001', '0003'), before.fg + 38);
    const d2 = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: a, ORDER_OBJECTS: { HEADER: 'X' } });
    assert.match(d2.HEADER[0].SYSTEM_STATUS, /CNF\s+PDLV/);
    assert.equal(d2.HEADER[0].DELIVERED_QUANTITY, '38.000');
    const g = await t.call('BAPI_GOODSMVT_GETDETAIL', { MATERIALDOCUMENT: doc.MATERIALDOCUMENT, MATDOCUMENTYEAR: doc.MATDOCUMENTYEAR });
    assert.equal(g.GOODSMVT_ITEMS[0].MOVE_TYPE, '101');
    assert.equal(g.GOODSMVT_HEADER.REF_DOC_NO, 'MES-LOT-77');
    /* TECO */
    const te = await t.batch([fc('BAPI_PRODORD_COMPLETE_TECH', { ORDERS: [{ ORDER_NUMBER: a }] }), fc('BAPI_TRANSACTION_COMMIT')]);
    assert.equal(te.results[0].result.DETAIL_RETURN[0].TYPE, 'S');
    const d3 = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: a, ORDER_OBJECTS: { HEADER: 'X' } });
    assert.match(d3.HEADER[0].SYSTEM_STATUS, /TECO/);
    /* cancel the first confirmation: backflush reversed */
    const op = (await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: a, ORDER_OBJECTS: { OPERATIONS: 'X' } })).OPERATION[0];
    const cc = await t.batch([fc('BAPI_PRODORDCONF_CANCEL', { CONFIRMATION: op.CONF_NO, CONFIRMATIONCOUNTER: '00000001' }), fc('BAPI_TRANSACTION_COMMIT')]);
    assert.equal(cc.results[0].result.RETURN.TYPE, 'S');
    assert.equal(cc.results[0].result.CREATED_CONF_COUNT, '00000002');
    assert.equal(await stockOf(t, '300003', '0002'), before.seals);
    const again = await t.call('BAPI_PRODORDCONF_CANCEL', { CONFIRMATION: op.CONF_NO, CONFIRMATIONCOUNTER: '00000001' });
    assert.equal(again.RETURN.TYPE, 'E');
  } finally { await t.stop(); }
});

test('goods movements: deficit, codes, transfer, scrap, reversal', async () => {
  const t = await start();
  try {
    const deficit = await t.call('BAPI_GOODSMVT_CREATE', { GOODSMVT_HEADER: { HEADER_TXT: 'test' }, GOODSMVT_CODE: { GM_CODE: '03' }, GOODSMVT_ITEM: [{ MATERIAL: '300007', PLANT: '1000', STGE_LOC: '0002', MOVE_TYPE: '551', ENTRY_QNT: 999999, COSTCENTER: '4100' }] });
    assert.equal(deficit.RETURN[0].TYPE, 'E');
    assert.equal(deficit.RETURN[0].ID, 'M7');
    assert.equal(deficit.RETURN[0].NUMBER, '021');
    assert.match(deficit.RETURN[0].MESSAGE, /^Deficit of SL Unrestricted-use/);
    assert.equal(deficit.RETURN[0].ROW, 1);
    assert.equal(deficit.MATERIALDOCUMENT, '');
    const wrong = await t.call('BAPI_GOODSMVT_CREATE', { GOODSMVT_HEADER: { HEADER_TXT: 'test' }, GOODSMVT_CODE: { GM_CODE: '05' }, GOODSMVT_ITEM: [{ MATERIAL: '300007', PLANT: '1000', STGE_LOC: '0002', MOVE_TYPE: '261', ENTRY_QNT: 1 }] });
    assert.match(wrong.RETURN[0].MESSAGE, /not allowed with goods movement code 05/);
    const nocc = await t.call('BAPI_GOODSMVT_CREATE', { GOODSMVT_HEADER: { HEADER_TXT: 'test' }, GOODSMVT_CODE: { GM_CODE: '03' }, GOODSMVT_ITEM: [{ MATERIAL: '300007', PLANT: '1000', STGE_LOC: '0002', MOVE_TYPE: '201', ENTRY_QNT: 1 }] });
    assert.equal(nocc.RETURN[0].FIELD, 'COSTCENTER');

    const from = await stockOf(t, '300007', '0001'), to = await stockOf(t, '300007', '0002');
    const tf = await t.batch([fc('BAPI_GOODSMVT_CREATE', { GOODSMVT_HEADER: { HEADER_TXT: 'test' }, GOODSMVT_CODE: { GM_CODE: '04' }, GOODSMVT_ITEM: [{ MATERIAL: '300007', PLANT: '1000', STGE_LOC: '0001', MOVE_STLOC: '0002', MOVE_TYPE: '311', ENTRY_QNT: 100, ENTRY_UOM: 'EA' }] }), fc('BAPI_TRANSACTION_COMMIT')]);
    const doc = tf.results[0].result;
    assert.equal(await stockOf(t, '300007', '0001'), from - 100);
    assert.equal(await stockOf(t, '300007', '0002'), to + 100);
    const g = await t.call('BAPI_GOODSMVT_GETDETAIL', { MATERIALDOCUMENT: doc.MATERIALDOCUMENT, MATDOCUMENTYEAR: doc.MATDOCUMENTYEAR });
    assert.equal(g.GOODSMVT_ITEMS.length, 2);
    const rev = await t.batch([fc('BAPI_GOODSMVT_CANCEL', { MATERIALDOCUMENT: doc.MATERIALDOCUMENT, MATDOCUMENTYEAR: doc.MATDOCUMENTYEAR }), fc('BAPI_TRANSACTION_COMMIT')]);
    assert.match(rev.results[0].result.GOODSMVT_HEADRET.MAT_DOC, /^49/);
    assert.equal(await stockOf(t, '300007', '0001'), from);
    const twice = await t.call('BAPI_GOODSMVT_CANCEL', { MATERIALDOCUMENT: doc.MATERIALDOCUMENT, MATDOCUMENTYEAR: doc.MATDOCUMENTYEAR });
    assert.equal(twice.RETURN[0].TYPE, 'E');

    /* material lock between two open LUWs */
    const s = (await t.post('/rfc/v1/sessions', { connection: CONN })).body.sessionId;
    await t.post('/rfc/v1/call', { functionName: 'BAPI_GOODSMVT_CREATE', parameters: { GOODSMVT_HEADER: { HEADER_TXT: 'test' }, GOODSMVT_CODE: { GM_CODE: '03' }, GOODSMVT_ITEM: [{ MATERIAL: '300008', PLANT: '1000', STGE_LOC: '0002', MOVE_TYPE: '551', ENTRY_QNT: 1, COSTCENTER: '4100' }] } }, { 'x-rfc-session': s });
    const blocked = await t.call('BAPI_GOODSMVT_CREATE', { GOODSMVT_HEADER: { HEADER_TXT: 'test' }, GOODSMVT_CODE: { GM_CODE: '03' }, GOODSMVT_ITEM: [{ MATERIAL: '300008', PLANT: '1000', STGE_LOC: '0002', MOVE_TYPE: '551', ENTRY_QNT: 1, COSTCENTER: '4100' }] });
    assert.equal(blocked.RETURN[0].ID, 'M3');
    assert.equal(blocked.RETURN[0].NUMBER, '897');
    await fetch(`${t.base}/rfc/v1/sessions/${s}`, { method: 'DELETE' });
  } finally { await t.stop(); }
});

test('display-only user, update failure, and persistence across a restart', async () => {
  const t = await start();
  let num;
  try {
    const ro = await t.call('BAPI_PRODORD_CREATE', ORDER(), READ);
    assert.equal(ro.RETURN.TYPE, 'E');
    assert.equal(ro.ORDER_NUMBER, '');
    assert.ok((await t.call('BAPI_MATERIAL_GET_DETAIL', { MATERIAL: '100001' }, READ)).MATERIAL_GENERAL_DATA.MATL_DESC);

    await t.api('PUT', '/api/settings', { updateFailureRate: 1 });
    const f = await t.batch([fc('BAPI_PRODORD_CREATE', ORDER()), fc('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' })]);
    assert.equal(f.results[1].result.RETURN.TYPE, 'E');
    assert.match(f.results[1].result.RETURN.MESSAGE, /Update was terminated/);
    assert.equal(await exists(t, f.results[0].result.ORDER_NUMBER), false);
    await t.api('PUT', '/api/settings', { updateFailureRate: 0 });

    const ok = await t.batch([fc('BAPI_PRODORD_CREATE', ORDER(77)), fc('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' })]);
    num = ok.results[0].result.ORDER_NUMBER;
  } finally { await t.stop(true); }
  const t2 = await start({ dir: t.dir });
  try {
    const d = await t2.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: num, ORDER_OBJECTS: { HEADER: 'X' } });
    assert.equal(d.HEADER[0].TARGET_QUANTITY, '77.000');
    const next = await t2.call('BAPI_PRODORD_CREATE', ORDER());
    assert.equal(+next.ORDER_NUMBER, +num + 1, 'number range level persisted');
  } finally { await t2.stop(); }
});

test('device faults: application server stopped, power off', async () => {
  const t = await start();
  try {
    await t.api('POST', '/api/faults', { target: 'device', type: 'notRunning' });
    await assert.rejects(t.call('RFC_PING'), e => e.status === 503 && e.rfc.key === 'RFC_COMMUNICATION_FAILURE');
    await t.api('DELETE', '/api/faults');
    assert.deepEqual(await t.call('RFC_PING'), {});
    await t.api('POST', '/api/faults', { target: 'device', type: 'powerOff' });
    await new Promise(r => setTimeout(r, 300));
    await assert.rejects(fetch(t.base + '/sap/public/ping'));
    await t.api('DELETE', '/api/faults');
  } finally { await t.stop(); }
});
