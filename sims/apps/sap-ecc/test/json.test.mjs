/* The JSON endpoint (/rfc/v1) as the gateway driver sees it: logon, errors, parameter handling, table reads, master data. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, CONN } from './lib.mjs';
import { fromRfc, matches } from '../src/ecc/abap.ts';

let t;
before(async () => { t = await start(); });
after(async () => { await t.stop(); });

test('ping, status and STFC_CONNECTION', async () => {
  assert.deepEqual(await t.call('RFC_PING'), {});
  const s = await t.post('/rfc/v1/status', { connection: CONN });
  assert.equal(s.body.ok, true);
  assert.equal(s.body.message, 'Connected to SAP.');
  const e = await t.call('STFC_CONNECTION', { REQUTEXT: 'hello' });
  assert.equal(e.ECHOTEXT, 'hello');
  assert.match(e.RESPTEXT, /Sysid: EC1/);
  const ping = await fetch(t.base + '/sap/public/ping');
  assert.equal(await ping.text(), 'Server reached.');
});

test('logon failures look like the RFC library', async () => {
  await assert.rejects(t.call('RFC_PING', {}, { ...CONN, passwd: 'wrong' }), e => e.status === 401 && e.rfc.key === 'RFC_LOGON_FAILURE' && /Name or password is incorrect/.test(e.rfc.message));
  await assert.rejects(t.call('RFC_PING', {}, { ...CONN, client: '800' }), e => e.rfc.key === 'RFC_LOGON_FAILURE' && /Client 800 is not available/.test(e.rfc.message));
  const s = await t.post('/rfc/v1/status', { connection: { ...CONN, passwd: 'nope' } });
  assert.equal(s.body.ok, false);
  /* Basic auth + sap-client header is the same logon */
  const r = await t.post('/rfc/v1/call', { functionName: 'RFC_PING' }, { authorization: 'Basic ' + Buffer.from('RFC_FUUZ:Fuuz-Sim-1').toString('base64'), 'sap-client': '100' });
  assert.equal(r.status, 200);
});

test('a user locks after too many failed logons and can be unlocked', async () => {
  const bad = { ...CONN, user: 'RFC_READ', passwd: 'x' };
  for (let i = 0; i < 5; i++) { await assert.rejects(t.call('RFC_PING', {}, bad)); }
  await assert.rejects(t.call('RFC_PING', {}, { ...bad, passwd: 'Fuuz-Sim-1' }), e => /User is locked/.test(e.rfc.message));
  await t.api('POST', '/api/ecc/users/RFC_READ/unlock');
  assert.deepEqual(await t.call('RFC_PING', {}, { ...bad, passwd: 'Fuuz-Sim-1' }), {});
});

test('unknown functions, parameters and bad values are refused before the call', async () => {
  await assert.rejects(t.call('Z_DOES_NOT_EXIST'), e => e.rfc.key === 'FU_NOT_FOUND' && e.rfc.name === 'ABAPError');
  await assert.rejects(t.call('BAPI_MATERIAL_GET_DETAIL', { MATERIAL: '100001', PLANTX: '1000' }), e => e.rfc.key === 'RFC_INVALID_PARAMETER');
  await assert.rejects(t.call('BAPI_MATERIAL_GET_DETAIL', { MATERIAL: 100001 }), e => e.rfc.key === 'RFC_CONVERSION_FAILURE');
  await assert.rejects(t.call('BAPI_MATERIAL_GET_DETAIL', {}), e => e.rfc.key === 'CALL_FUNCTION_PARM_MISSING');
  await assert.rejects(t.call('BAPI_PRODORD_CREATE', { ORDERDATA: { MATERIAL: 'X'.repeat(19) } }), e => e.rfc.key === 'RFC_CONVERSION_FAILURE');
});

test('BAPI_MATERIAL_GET_DETAIL converts the material number and returns BAPIRETURN', async () => {
  const r = await t.call('BAPI_MATERIAL_GET_DETAIL', { MATERIAL: '100001', PLANT: '1000', VALUATIONAREA: '1000' });
  assert.equal(r.MATERIAL_GENERAL_DATA.MATL_TYPE, 'FERT');
  assert.equal(r.MATERIAL_GENERAL_DATA.BASE_UOM, 'EA');
  assert.equal(r.MATERIALPLANTDATA.PROC_TYPE, 'E');
  assert.equal(r.MATERIALVALUATIONDATA.PRICE_CTRL, 'S');
  assert.equal(r.MATERIALVALUATIONDATA.STD_PRICE, '86.40');
  assert.equal(typeof r.MATERIAL_GENERAL_DATA.NET_WEIGHT, 'string');   /* BCD comes back as a string */
  const nf = await t.call('BAPI_MATERIAL_GET_DETAIL', { MATERIAL: '999999' });
  assert.equal(nf.RETURN.TYPE, 'E');
  assert.equal(nf.RETURN.CODE, 'M3305');
});

test('BAPI_MATERIAL_GETLIST with ranges', async () => {
  const r = await t.call('BAPI_MATERIAL_GETLIST', { MATNRSELECTION: [{ SIGN: 'I', OPTION: 'BT', MATNR_LOW: '100001', MATNR_HIGH: '200003' }], PLANTSELECTION: [{ SIGN: 'I', OPTION: 'EQ', PLANT_LOW: '1000' }] });
  assert.deepEqual(r.MATNRLIST.map(m => m.MATERIAL.replace(/^0+/, '')), ['100001', '100002', '200001', '200002', '200003']);
});

test('RFC_READ_TABLE: fields, offsets, delimiter, WHERE, paging and exceptions', async () => {
  const r = await t.call('RFC_READ_TABLE', {
    QUERY_TABLE: 'MARA', DELIMITER: '|', FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'MTART' }, { FIELDNAME: 'NTGEW' }],
    OPTIONS: [{ TEXT: "MTART = 'HALB'" }, { TEXT: " OR MATNR = '000000000000100001'" }]
  });
  assert.deepEqual(r.FIELDS.map(f => [f.FIELDNAME, f.OFFSET, f.LENGTH, f.TYPE]), [['MATNR', '000000', '000018', 'C'], ['MTART', '000019', '000004', 'C'], ['NTGEW', '000024', '000015', 'P']]);
  assert.equal(r.DATA.length, 4);
  const [matnr, mtart, ntgew] = r.DATA[0].WA.split('|');
  assert.equal(matnr, '000000000000100001');
  assert.equal(mtart, 'FERT');
  assert.equal(ntgew.trim(), '4.800');
  const page = await t.call('RFC_READ_TABLE', { QUERY_TABLE: 'MARA', ROWSKIPS: 2, ROWCOUNT: 3, FIELDS: [{ FIELDNAME: 'MATNR' }] });
  assert.equal(page.DATA.length, 3);
  assert.equal(page.DATA[0].WA, '000000000000200001');
  const like = await t.call('RFC_READ_TABLE', { QUERY_TABLE: 'MAKT', FIELDS: [{ FIELDNAME: 'MAKTX' }], OPTIONS: [{ TEXT: "MAKTX LIKE '%caliper%' AND SPRAS EQ 'E'" }] });
  assert.ok(like.DATA.length >= 3);
  /* NUMC and material numbers need their leading zeros, as in the database */
  const none = await t.call('RFC_READ_TABLE', { QUERY_TABLE: 'MARA', OPTIONS: [{ TEXT: "MATNR = '100001'" }] });
  assert.equal(none.DATA.length, 0);
  const meta = await t.call('RFC_READ_TABLE', { QUERY_TABLE: 'AFKO', NO_DATA: 'X' });
  assert.ok(meta.FIELDS.length > 20);
  assert.equal(meta.DATA.length, 0);
  await assert.rejects(t.call('RFC_READ_TABLE', { QUERY_TABLE: 'ZZTAB' }), e => e.rfc.key === 'TABLE_NOT_AVAILABLE');
  await assert.rejects(t.call('RFC_READ_TABLE', { QUERY_TABLE: 'MARA', FIELDS: [{ FIELDNAME: 'NOPE' }] }), e => e.rfc.key === 'FIELD_NOT_VALID');
  await assert.rejects(t.call('RFC_READ_TABLE', { QUERY_TABLE: 'MARA', OPTIONS: [{ TEXT: 'MATNR = ' }] }), e => e.rfc.key === 'OPTION_NOT_VALID');
});

test('a negative ROWSKIPS skips nothing; dates and times that do not exist are conversion errors', async () => {
  const q = { QUERY_TABLE: 'MARA', FIELDS: [{ FIELDNAME: 'MATNR' }] };
  assert.deepEqual((await t.call('RFC_READ_TABLE', { ...q, ROWSKIPS: -1 })).DATA, (await t.call('RFC_READ_TABLE', q)).DATA);
  for (const d of ['20261332', '20260231']) {
    await assert.rejects(t.call('BAPI_PRODORD_CREATE', { ORDERDATA: { MATERIAL: '100001', PLANT: '1000', ORDER_TYPE: 'PP01', QUANTITY: 1, BASIC_START_DATE: d } }), e => e.rfc.key === 'RFC_CONVERSION_FAILURE');
  }
  const time = { name: 'T', type: 'T', len: 6, dec: 0, text: '' };
  assert.equal(fromRfc(time, '240000', 'T'), '240000');
  assert.throws(() => fromRfc(time, '256199', 'T'), /not HHMMSS/);
});

test('patterns (LIKE, CP, NP): wildcards mean what they do in SAP, and no pattern blocks the server', async () => {
  const cp = (OPTION, MATNR_LOW) => t.call('BAPI_MATERIAL_GETLIST', { MATNRSELECTION: [{ SIGN: 'I', OPTION, MATNR_LOW }] }).then(r => r.MATNRLIST.map(m => m.MATERIAL.replace(/^0+/, '')));
  assert.deepEqual(await cp('CP', '*10000+'), ['100001', '100002']);
  const not = await cp('NP', '*10000+');
  assert.ok(not.length > 5 && !not.includes('100001') && not.includes('200001'));
  assert.equal(matches('a.c', 'a_c', '%', '_'), true);
  assert.equal(matches('abc', 'a.c', '%', '_'), false);
  assert.equal(matches('', '%', '%', '_'), true);
  assert.equal(matches('ab', 'ab_', '%', '_'), false);
  const t0 = Date.now();
  const r = await t.call('RFC_READ_TABLE', { QUERY_TABLE: 'MAKT', FIELDS: [{ FIELDNAME: 'MAKTX' }], OPTIONS: [{ TEXT: `MAKTX LIKE '${'%a'.repeat(28)}%b'` }] });
  assert.equal(r.DATA.length, 0);
  assert.equal(matches('a'.repeat(40), '*a'.repeat(30) + 'b', '*', '+'), false);
  assert.ok(Date.now() - t0 < 2000);
});

test('CSAP_MAT_BOM_READ and CS_BOM_EXPL_MAT_V2 (multi-level)', async () => {
  const b = await t.call('CSAP_MAT_BOM_READ', { MATERIAL: '100001', PLANT: '1000', BOM_USAGE: '1' });
  assert.equal(b.T_STKO[0].BASE_QUAN, '1.000');
  assert.equal(b.T_STPO.length, 8);
  assert.equal(b.T_STPO[0].COMPONENT, '200001');
  await assert.rejects(t.call('CSAP_MAT_BOM_READ', { MATERIAL: '300001', PLANT: '1000', BOM_USAGE: '1' }), e => e.rfc.key === 'ERROR');

  const x = await t.call('CS_BOM_EXPL_MAT_V2', { CAPID: 'PP01', MTNRV: '000000000000100001', WERKS: '1000', STLAN: '1', EMENG: 10, MEHRS: 'X', DATUV: '20991231' });
  assert.equal(x.TOPMAT.EMENG, '10.000');
  const lvl2 = x.STB.filter(s => s.STUFE === 2);
  assert.equal(lvl2.length, 3);                                     /* casting, piston blank, forging */
  const blank = x.STB.find(s => s.IDNRK === '000000000000300002');
  assert.equal(blank.MNGKO, '20.000');                              /* 2 pistons per caliper x 10 */
  assert.ok(x.MATCAT.length >= 4);
  await assert.rejects(t.call('CS_BOM_EXPL_MAT_V2', { CAPID: 'PP01', MTNRV: '100001', WERKS: '1000' }), e => e.rfc.key === 'MATERIAL_NOT_FOUND');
});

test('BAPI_PRODORD_GET_LIST and GET_DETAIL (internal number, ORDER_OBJECTS)', async () => {
  const l = await t.call('BAPI_PRODORD_GET_LIST', { PRODUCTION_PLANT_RANGE: [{ SIGN: 'I', OPTION: 'EQ', LOW: '1000' }], MATERIAL_RANGE: [{ SIGN: 'I', OPTION: 'EQ', LOW: '000000000000100001' }] });
  assert.ok(l.ORDER_HEADER.length >= 4);
  const rel = l.ORDER_HEADER.find(h => /^REL/.test(h.SYSTEM_STATUS) && !/TECO|CNF|PCNF/.test(h.SYSTEM_STATUS));
  assert.ok(rel, 'a released, unconfirmed order');
  const bare = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: rel.ORDER_NUMBER });
  assert.equal(bare.HEADER.length, 0);                              /* nothing unless ORDER_OBJECTS asks */
  const d = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: rel.ORDER_NUMBER, ORDER_OBJECTS: { HEADER: 'X', OPERATIONS: 'X', COMPONENTS: 'X', POSITIONS: 'X' } });
  assert.equal(d.HEADER[0].ORDER_NUMBER, rel.ORDER_NUMBER);
  assert.equal(d.OPERATION.length, 3);
  assert.equal(d.OPERATION[0].WORK_CENTER, 'ASSY-01');
  assert.equal(d.COMPONENT.length, 8);
  assert.equal(d.POSITION[0].STORAGE_LOCATION, '0003');
  const short = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: rel.ORDER_NUMBER.replace(/^0+/, ''), ORDER_OBJECTS: { HEADER: 'X' } });
  assert.equal(short.RETURN.TYPE, 'E');
});

test('BAPI_SALESORDER_GETLIST', async () => {
  const r = await t.call('BAPI_SALESORDER_GETLIST', { CUSTOMER_NUMBER: '100003', SALES_ORGANIZATION: '1000' });
  assert.ok(r.SALES_ORDERS.length >= 3);
  const delivered = r.SALES_ORDERS.find(s => s.DLV_QTY !== '0.000');
  assert.equal(delivered.DLV_QTY, '150.000');
  assert.equal(r.SALES_ORDERS[0].DOC_TYPE, 'TA');
  const nf = await t.call('BAPI_SALESORDER_GETLIST', { CUSTOMER_NUMBER: '999', SALES_ORGANIZATION: '1000' });
  assert.equal(nf.RETURN.TYPE, 'E');
});

test('function interfaces are published', async () => {
  const list = await (await fetch(t.base + '/rfc/v1/functions')).json();
  assert.ok(list.find(f => f.name === 'BAPI_GOODSMVT_CREATE').write);
  const r = await t.call('RFC_GET_FUNCTION_INTERFACE', { FUNCNAME: 'BAPI_TRANSACTION_COMMIT' });
  assert.deepEqual(r.PARAMS.map(p => [p.PARAMCLASS, p.PARAMETER]), [['I', 'WAIT'], ['E', 'RETURN']]);
});

test('an ABAP message over JSON: the error has RFC_ABAP_MESSAGE, a session is closed and a batch stops', async () => {
  try {
    const SCRAP = { GOODSMVT_HEADER: { HEADER_TXT: 'msg' }, GOODSMVT_CODE: { GM_CODE: '03' }, GOODSMVT_ITEM: [{ MATERIAL: '300008', PLANT: '1000', STGE_LOC: '0002', MOVE_TYPE: '551', ENTRY_QNT: '1', COSTCENTER: '4100' }] };
    await t.api('PUT', '/api/settings', { abapMessageRate: 1, abapMessageType: 'E' });
    const e = await t.call('BAPI_GOODSMVT_CREATE', SCRAP).then(() => null, x => x);
    assert.ok(e);
    assert.equal(e.rfc.codeString, 'RFC_ABAP_MESSAGE');
    assert.equal(e.rfc.group, 2);
    assert.equal(e.rfc.abapMsgType, 'E');
    assert.equal(e.rfc.abapMsgClass, 'ZSIM');
    /* reads are not affected */
    assert.ok((await t.call('BAPI_MATERIAL_GET_DETAIL', { MATERIAL: '100001' })).MATERIAL_GENERAL_DATA.MATL_DESC);

    const s = await t.post('/rfc/v1/sessions', { connection: CONN });
    const sid = s.body.sessionId;
    const r = await t.post('/rfc/v1/call', { functionName: 'BAPI_GOODSMVT_CREATE', parameters: SCRAP }, { 'x-rfc-session': sid });
    assert.equal(r.status, 500);
    assert.equal(r.body.error.sessionClosed, true);
    const gone = await t.post('/rfc/v1/call', { functionName: 'RFC_PING', parameters: {} }, { 'x-rfc-session': sid });
    assert.equal(gone.status, 410);

    const b = await t.batch([{ functionName: 'RFC_PING', parameters: {} }, { functionName: 'BAPI_GOODSMVT_CREATE', parameters: SCRAP }, { functionName: 'RFC_PING', parameters: {} }], CONN, { stopOnError: false });
    assert.equal(b.results.length, 2, 'nothing runs after the message');
    assert.equal(b.results[1].error.codeString, 'RFC_ABAP_MESSAGE');
  } finally { await t.api('PUT', '/api/settings', { abapMessageRate: 0 }); }
});
