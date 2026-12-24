/* RFC over SOAP (/sap/bc/soap/rfc): envelopes, value formats, faults, logon, sessions and the LUW across requests. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { XMLParser } from 'fast-xml-parser';
import { start } from './lib.mjs';

const AUTH = 'Basic ' + Buffer.from('RFC_FUUZ:Fuuz-Sim-1').toString('base64');
const parser = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false, isArray: n => n === 'item' });

/* a JS object as RFC parameters in XML: arrays are tables (<item> rows), objects structures */
const xml = v => (Array.isArray(v) ? v.map(r => `<item>${xml(r)}</item>`).join('') : typeof v === 'object' ? Object.entries(v).map(([k, x]) => `<${k}>${xml(x)}</${k}>`).join('') : String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'));
const envelope = (fn, params = {}) => `<?xml version="1.0" encoding="utf-8"?><soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><soap-env:Body><urn:${fn} xmlns:urn="urn:sap-com:document:sap:rfc:functions">${xml(params)}</urn:${fn}></soap-env:Body></soap-env:Envelope>`;

let t;
before(async () => { t = await start(); });
after(async () => { await t.stop(); });

async function soap(fn, params, { cookie, auth = AUTH, client = '100' } = {}) {
  const r = await fetch(`${t.base}/sap/bc/soap/rfc?sap-client=${client}`, { method: 'POST', headers: { 'content-type': 'text/xml; charset=utf-8', ...(auth ? { authorization: auth } : {}), ...(cookie ? { cookie } : {}) }, body: envelope(fn, params) });
  const text = await r.text();
  const setCookie = r.headers.get('set-cookie');
  let doc = null;
  try { doc = parser.parse(text); } catch { /* html */ }
  const body = doc?.Envelope?.Body || {};
  return { status: r.status, text, cookie: setCookie ? setCookie.split(';')[0] : null, res: body[`${fn}.Response`], fault: body.Fault };
}
const rows = v => (v === '' || v === undefined ? [] : v.item);

test('a read: structures, ISO dates, packed numbers as text, no session kept', async () => {
  const r = await soap('BAPI_MATERIAL_GET_DETAIL', { MATERIAL: '100001', PLANT: '1000' });
  assert.equal(r.status, 200);
  assert.equal(r.res.MATERIAL_GENERAL_DATA.MATL_TYPE, 'FERT');
  assert.match(r.res.MATERIAL_GENERAL_DATA.CREATED_ON, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(r.res.MATERIAL_GENERAL_DATA.NET_WEIGHT, '4.800');
  assert.equal(r.res.MATERIALPLANTDATA.PROC_TYPE, 'E');
  assert.equal(r.cookie, null, 'nothing open, so the session ended with the response');
  assert.match(r.text, /<rfc:BAPI_MATERIAL_GET_DETAIL\.Response xmlns:rfc="urn:sap-com:document:sap:rfc:functions">/);
});

test('tables in and out: RFC_READ_TABLE and order detail', async () => {
  const r = await soap('RFC_READ_TABLE', { QUERY_TABLE: 'MARD', DELIMITER: '|', FIELDS: [{ FIELDNAME: 'MATNR' }, { FIELDNAME: 'LABST' }], OPTIONS: [{ TEXT: "LGORT = '0003'" }] });
  assert.equal(rows(r.res.FIELDS).length, 2);
  assert.equal(rows(r.res.DATA).length, 2);
  assert.match(rows(r.res.DATA)[0].WA, /^000000000000100001\|/);
  const d = await soap('BAPI_PRODORD_GET_DETAIL', { NUMBER: '000001000003', ORDER_OBJECTS: { HEADER: 'X', OPERATIONS: 'X' } });
  assert.equal(rows(d.res.HEADER)[0].ORDER_NUMBER, '000001000003');
  assert.equal(rows(d.res.OPERATION).length, 3);
  assert.equal(d.res.POSITION, '', 'tables not asked for come back empty');
});

test('faults, logon and the WSDL', async () => {
  const f = await soap('RFC_READ_TABLE', { QUERY_TABLE: 'ZZTAB' });
  assert.equal(f.status, 500);
  assert.equal(f.fault.faultstring, 'TABLE_NOT_AVAILABLE');
  assert.equal(f.fault.detail['RFC_READ_TABLE.Exception'].Name, 'TABLE_NOT_AVAILABLE');
  const nf = await soap('Z_NOT_THERE', {});
  assert.equal(nf.fault.faultstring, 'FU_NOT_FOUND');
  const bad = await soap('RFC_PING', {}, { auth: 'Basic ' + Buffer.from('RFC_FUUZ:wrong').toString('base64') });
  assert.equal(bad.status, 401);
  assert.equal((await soap('RFC_PING', {}, { auth: null })).status, 401);
  assert.equal((await soap('RFC_PING', {}, { client: '800' })).status, 401);
  const conv = await soap('BAPI_PRODORD_CREATE', { ORDERDATA: { MATERIAL: 'X'.repeat(19) } });
  assert.equal(conv.fault.faultstring, 'RFC_CONVERSION_FAILURE');
  const w = await fetch(`${t.base}/sap/bc/soap/wsdl11?services=BAPI_GOODSMVT_CREATE`);
  assert.equal(w.status, 200);
  assert.match(await w.text(), /<xsd:element name="BAPI_GOODSMVT_CREATE\.Response">/);
});

test('the LUW across requests: commit only counts with the sap-contextid cookie', async () => {
  const item = { MATERIAL: '300008', PLANT: '1000', STGE_LOC: '0002', MOVE_TYPE: '551', ENTRY_QNT: '2', COSTCENTER: '4100' };
  const gm = { GOODSMVT_HEADER: { PSTNG_DATE: '2026-12-02', HEADER_TXT: 'soap' }, GOODSMVT_CODE: { GM_CODE: '03' }, GOODSMVT_ITEM: [item] };
  const exists = async (doc, yr) => rows((await soap('BAPI_GOODSMVT_GETDETAIL', { MATERIALDOCUMENT: doc, MATDOCUMENTYEAR: yr })).res.GOODSMVT_ITEMS).length > 0;

  /* without the cookie: the commit runs in a fresh, empty session; the posting is lost when its session times out */
  const a = await soap('BAPI_GOODSMVT_CREATE', gm);
  assert.match(a.res.MATERIALDOCUMENT, /^49\d{8}$/);
  assert.equal(a.res.RETURN, '');
  assert.match(a.cookie, /^sap-contextid=/, 'open work: the session stays and says how to reach it');
  await soap('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' });
  assert.equal(await exists(a.res.MATERIALDOCUMENT, a.res.MATDOCUMENTYEAR), false);
  /* the abandoned session still holds the material lock: another posting is refused (M3 897) */
  const blocked = await soap('BAPI_GOODSMVT_CREATE', gm);
  assert.equal(rows(blocked.res.RETURN)[0].NUMBER, '897');
  await soap('RFC_PING', {}, { cookie: a.cookie });
  const lo = await fetch(`${t.base}/sap/bc/soap/rfc?sap-sessioncmd=logoff`, { method: 'POST', headers: { cookie: a.cookie } });
  assert.equal(lo.status, 200);

  /* with the cookie: one LUW */
  const b = await soap('BAPI_GOODSMVT_CREATE', gm);
  const c = await soap('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' }, { cookie: b.cookie });
  assert.equal(c.status, 200);
  assert.equal(c.res.RETURN.TYPE, '');
  assert.equal(c.cookie, 'sap-contextid=', 'nothing open any more: the session ends with the commit');
  assert.ok(!(await t.api('GET', '/api/ecc/summary')).sessions.some(s => s.last === 'BAPI_TRANSACTION_COMMIT'));
  assert.equal(await exists(b.res.MATERIALDOCUMENT, b.res.MATDOCUMENTYEAR), true);
  await fetch(`${t.base}/sap/bc/soap/rfc?sap-sessioncmd=logoff`, { method: 'POST', headers: { cookie: b.cookie } });
});

test('a cookie that does not decode (another application of the host) does not matter', async () => {
  const r = await soap('RFC_PING', {}, { cookie: 'other=%zz' });
  assert.equal(r.status, 200);
});

test('production order BAPIs commit themselves over SOAP too', async () => {
  const r = await soap('BAPI_PRODORD_CREATE', { ORDERDATA: { MATERIAL: '100002', PLANT: '1000', ORDER_TYPE: 'PP01', QUANTITY: '12', BASIC_START_DATE: '2026-12-15' } });
  assert.match(r.res.ORDER_NUMBER, /^0000010000\d\d$/);
  assert.equal(r.cookie, null);
  const d = await soap('BAPI_PRODORD_GET_DETAIL', { NUMBER: r.res.ORDER_NUMBER, ORDER_OBJECTS: { HEADER: 'X' } });
  assert.equal(rows(d.res.HEADER)[0].START_DATE, '2026-12-15');
  assert.equal(rows(d.res.HEADER)[0].TARGET_QUANTITY, '12.000');
});

test('an ABAP message over SOAP: a Client fault with the T100 message, and the context is dropped', async () => {
  const SCRAP = { GOODSMVT_HEADER: { HEADER_TXT: 'soap msg' }, GOODSMVT_CODE: { GM_CODE: '03' }, GOODSMVT_ITEM: [{ MATERIAL: '300008', PLANT: '1000', STGE_LOC: '0002', MOVE_TYPE: '551', ENTRY_QNT: '1', COSTCENTER: '4100' }] };
  const a = await soap('BAPI_GOODSMVT_CREATE', SCRAP);
  assert.equal(a.status, 200);
  assert.ok(a.cookie, 'an open LUW keeps the context');
  await t.api('PUT', '/api/settings', { abapMessageRate: 1, abapMessageType: 'X' });
  try {
    const b = await soap('BAPI_GOODSMVT_CREATE', SCRAP, { cookie: a.cookie });
    assert.equal(b.status, 500);
    assert.match(String(b.fault.faultcode), /Client/);
    assert.match(b.text, /Simulated MESSAGE type X/);
    assert.equal(b.cookie, null, 'no context offered back');
  } finally { await t.api('PUT', '/api/settings', { abapMessageRate: 0 }); }
  const sum = await t.api('GET', '/api/ecc/summary');
  assert.ok(!sum.sessions.some(s => s.openRows > 0 && /SOAP|soap/.test(s.remote || '')), 'the open LUW is gone');
});
