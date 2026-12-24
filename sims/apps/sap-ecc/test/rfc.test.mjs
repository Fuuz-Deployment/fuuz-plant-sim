/*
 * Classic RFC (the gateway port, 33<sysnr>) over real TCP, driven by open-rfc's node-rfc compatible
 * Client: logon, STFC_CONNECTION, reads, a LUW held across calls on one connection, rollback,
 * enqueue locks between connections, ABAP exceptions and failed logons.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Client } from 'open-rfc';
import { startRfcServer } from '../src/rfc/server.ts';
import { NiDecoder, niFrame } from '../src/rfc/wire.ts';
import { start, CONN, READ } from './lib.mjs';

let t;
before(async () => { t = await start(); });
after(async () => { await t.stop(); });

const params = (who = CONN, extra = {}) => ({ ashost: '127.0.0.1', sysnr: '00', gwserv: String(t.rfc.port), client: who.client, user: who.user, passwd: who.passwd, lang: who.lang, ...extra });
async function open(who, extra) { const c = new Client(params(who, extra), { timeout: 15 }); await c.open(); return c; }
async function withClient(fn, who = CONN) { const c = await open(who); try { return await fn(c); } finally { await c.close().catch(() => {}); } }

const SCRAP = () => ({ GOODSMVT_HEADER: { HEADER_TXT: 'rfc' }, GOODSMVT_CODE: { GM_CODE: '03' }, GOODSMVT_ITEM: [{ MATERIAL: '300008', PLANT: '1000', STGE_LOC: '0002', MOVE_TYPE: '551', ENTRY_QNT: '1', COSTCENTER: '4100' }] });
/* checked over the JSON endpoint: a separate connection, so only committed data shows */
const docExists = async (mblnr, year) => (await t.call('BAPI_GOODSMVT_GETDETAIL', { MATERIALDOCUMENT: mblnr, MATDOCUMENTYEAR: year })).GOODSMVT_ITEMS.length > 0;
const releasedOrder = async () => (await t.call('BAPI_PRODORD_GET_LIST', {})).ORDER_HEADER.filter(h => /^REL/.test(h.SYSTEM_STATUS) && !/TECO|CNF|PCNF/.test(h.SYSTEM_STATUS)).map(h => h.ORDER_NUMBER);

test('logon, STFC_CONNECTION, RFC_PING and the session in the Live View', async () => {
  await withClient(async c => {
    assert.equal(c.alive, true);
    const r = await c.call('STFC_CONNECTION', { REQUTEXT: 'hello from open-rfc' });
    assert.equal(r.ECHOTEXT, 'hello from open-rfc');
    assert.match(r.RESPTEXT, /EC1/);
    assert.deepEqual(await c.call('RFC_PING', {}), {});
    const sum = await t.api('GET', '/api/ecc/summary');
    assert.ok(sum.sessions.some(s => /^RFC /.test(s.remote) && s.user === 'RFC_FUUZ'), 'RFC session listed');
  });
});

test('reads: a production order, a material and RFC_READ_TABLE', async () => {
  await withClient(async c => {
    const [num] = await releasedOrder();
    const d = await c.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: num, ORDER_OBJECTS: { HEADER: 'X', OPERATIONS: 'X' } });
    assert.equal(d.HEADER.length, 1);
    assert.equal(d.HEADER[0].ORDER_NUMBER, num);
    assert.match(d.HEADER[0].SYSTEM_STATUS, /^REL/);
    assert.ok(d.OPERATION.length > 0);
    assert.match(d.HEADER[0].TARGET_QUANTITY, /^\d+\.\d{3}$/);
    const json = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: num, ORDER_OBJECTS: { HEADER: 'X' } });
    assert.equal(d.HEADER[0].TARGET_QUANTITY, json.HEADER[0].TARGET_QUANTITY, 'same value as the JSON path');
    const m = await c.call('BAPI_MATERIAL_GET_DETAIL', { MATERIAL: '100001' });
    assert.ok(m.MATERIAL_GENERAL_DATA.MATL_DESC);
    const rt = await c.call('RFC_READ_TABLE', { QUERY_TABLE: 'T001W', DELIMITER: '|', FIELDS: [{ FIELDNAME: 'WERKS' }] });
    assert.ok(rt.DATA.some(r => r.WA.trim() === '1000'));
  }, READ);
});

test('a confirmation and BAPI_TRANSACTION_COMMIT on one connection land in AFRU', async () => {
  const [num] = await releasedOrder();
  const before = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: num, ORDER_OBJECTS: { OPERATIONS: 'X' } });
  const y0 = +before.OPERATION[0].CONFIRMED_YIELD;
  await withClient(async c => {
    const cf = await c.call('BAPI_PRODORDCONF_CREATE_TT', { TIMETICKETS: [{ ORDERID: num, OPERATION: '0010', YIELD: '3' }] });
    assert.equal(cf.DETAIL_RETURN.at(-1).NUMBER, '100');
    const mid = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: num, ORDER_OBJECTS: { OPERATIONS: 'X' } });
    assert.equal(+mid.OPERATION[0].CONFIRMED_YIELD, y0, 'not visible before the commit');
    const cm = await c.call('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' });
    assert.equal(cm.RETURN.TYPE, '');
  });
  const after = await t.call('BAPI_PRODORD_GET_DETAIL', { NUMBER: num, ORDER_OBJECTS: { OPERATIONS: 'X' } });
  assert.equal(+after.OPERATION[0].CONFIRMED_YIELD, y0 + 3);
  /* the confirmation row in AFRU, read back over a new RFC connection */
  const afru = await withClient(c => c.call('RFC_READ_TABLE', { QUERY_TABLE: 'AFRU', DELIMITER: '|', FIELDS: [{ FIELDNAME: 'AUFNR' }, { FIELDNAME: 'LMNGA' }], OPTIONS: [{ TEXT: `AUFNR = '${num}'` }] }), READ);
  const rows = afru.DATA.map(r => r.WA.split('|').map(s => s.trim()));
  assert.ok(rows.some(([a, q]) => a === num && +q === 3), `AFRU row with yield 3: ${JSON.stringify(rows)}`);
});

test('BAPI_TRANSACTION_ROLLBACK and a close without commit both leave nothing', async () => {
  let doc, yr;
  await withClient(async c => {
    const a = await c.call('BAPI_GOODSMVT_CREATE', SCRAP());
    assert.match(a.MATERIALDOCUMENT, /^49\d{8}$/);
    const inside = await c.call('BAPI_GOODSMVT_GETDETAIL', { MATERIALDOCUMENT: a.MATERIALDOCUMENT, MATDOCUMENTYEAR: a.MATDOCUMENTYEAR });
    assert.equal(inside.GOODSMVT_ITEMS.length, 1, 'visible inside its own LUW');
    await c.call('BAPI_TRANSACTION_ROLLBACK', {});
    await c.call('BAPI_TRANSACTION_COMMIT', {});
    assert.equal(await docExists(a.MATERIALDOCUMENT, a.MATDOCUMENTYEAR), false);
    const b = await c.call('BAPI_GOODSMVT_CREATE', SCRAP());
    doc = b.MATERIALDOCUMENT; yr = b.MATDOCUMENTYEAR;
  });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await docExists(doc, yr), false, 'closed without a commit');
});

test('an enqueue lock held by one RFC connection blocks another until commit', async () => {
  const [num] = await releasedOrder();
  const a = await open(CONN), b = await open(CONN);
  try {
    await a.call('BAPI_PRODORDCONF_CREATE_TT', { TIMETICKETS: [{ ORDERID: num, OPERATION: '0010', YIELD: '1' }] });
    const blocked = await b.call('BAPI_PRODORD_CHANGE', { NUMBER: num, ORDERDATA: { PRIORITY: '1' }, ORDERDATAX: { PRIORITY: 'X' } });
    assert.equal(blocked.RETURN.TYPE, 'E');
    assert.match(blocked.RETURN.MESSAGE, /already being processed by RFC_FUUZ/);
    await a.call('BAPI_TRANSACTION_COMMIT', { WAIT: 'X' });
    const ok = await b.call('BAPI_PRODORD_CHANGE', { NUMBER: num, ORDERDATA: { PRIORITY: '1' }, ORDERDATAX: { PRIORITY: 'X' } });
    assert.equal(ok.RETURN.TYPE, 'S');
  } finally { await a.close().catch(() => {}); await b.close().catch(() => {}); }
});

test('ABAP exceptions come back as ABAPError and the connection stays usable', async () => {
  await withClient(async c => {
    await assert.rejects(c.call('RFC_READ_TABLE', { QUERY_TABLE: 'ZZNOPE' }), e => e.name === 'ABAPError' && e.key === 'TABLE_NOT_AVAILABLE');
    await assert.rejects(c.call('Z_DOES_NOT_EXIST', {}), e => /FU_NOT_FOUND/.test(e.key || e.message));
    assert.deepEqual(await c.call('RFC_PING', {}), {});
    const r = await c.call('STFC_CONNECTION', { REQUTEXT: 'still here' });
    assert.equal(r.ECHOTEXT, 'still here');
  });
});

test('failed logons: wrong password, unknown client, locked user', async () => {
  const bad = (e, re) => e.key === 'RFC_LOGON_FAILURE' && re.test(e.message);
  await assert.rejects(open({ ...CONN, passwd: 'wrong' }), e => bad(e, /Name or password is incorrect/));
  await assert.rejects(open({ ...CONN, client: '800' }), e => bad(e, /Client 800 is not available/));
  for (let i = 0; i < 5; i++) { await assert.rejects(open({ ...READ, passwd: 'x' })); }
  await assert.rejects(open(READ), e => bad(e, /User is locked/));
  await t.api('POST', '/api/ecc/users/RFC_READ/unlock');
  await withClient(async c => assert.deepEqual(await c.call('RFC_PING', {}), {}), READ);
});

test('messages over 28000 bytes: a fragmented response and a streamed request', async () => {
  const c = await open(CONN, { cpic_streaming: 'enabled' });
  try {
    const resb = await c.call('RFC_READ_TABLE', { QUERY_TABLE: 'RESB' });
    assert.ok(resb.DATA.length * 1024 > 28000 && resb.DATA.length > 30, `RESB rows ${resb.DATA.length}`);
    const options = Array.from({ length: 400 }, (_, i) => ({ TEXT: i ? `OR MATNR = '${String(900000 + i).padStart(18, '0')}'` : `MATNR = '000000000000100001'` }));
    const r = await c.call('RFC_READ_TABLE', { QUERY_TABLE: 'MARD', FIELDS: [{ FIELDNAME: 'MATNR' }], OPTIONS: options });
    assert.ok(r.DATA.length >= 1 && r.DATA.every(x => x.WA.includes('100001')));
    assert.deepEqual(await c.call('RFC_PING', {}), {});
  } finally { await c.close().catch(() => {}); }
});

test('before the logon: a silent connection is closed after a while, a large message at once', async () => {
  const srv = await startRfcServer(t.sim, t.sys, { port: 0, host: '127.0.0.1', logonS: 0.3 });
  const closedAfter = bytes => new Promise(resolve => {
    const t0 = Date.now(), s = net.connect(srv.port, '127.0.0.1', () => { if (bytes) { s.write(bytes); } });
    s.on('error', () => {});
    s.on('close', () => resolve(Date.now() - t0));
    s.resume();
  });
  try {
    assert.ok(await closedAfter(null) < 3000);
    const head = Buffer.alloc(4); head.writeUInt32BE(1024 * 1024);
    assert.ok(await closedAfter(head) < 250);
  } finally { await srv.close(); }
});

test('NI frames: split anywhere, several in one chunk, an empty one', () => {
  const frames = [Buffer.from('abc'), Buffer.alloc(0), Buffer.alloc(5000, 7)];
  const bytes = Buffer.concat(frames.map(niFrame));
  for (const step of [1, 3, 4, 4096, bytes.length]) {
    const d = new NiDecoder(), out = [];
    for (let i = 0; i < bytes.length; i += step) { out.push(...d.push(bytes.subarray(i, i + step))); }
    assert.deepEqual(out.map(b => b.toString('hex')), frames.map(b => b.toString('hex')), `step ${step}`);
  }
  assert.throws(() => new NiDecoder(10).push(niFrame(Buffer.alloc(11))), RangeError);
});

test('a parameter name is only a name: "constructor" is unknown', () => {
  assert.equal(t.sys.functions.STFC_CONNECTION.byName.constructor, undefined);
});

test('a stopped application server refuses the connection; an open one is dropped', async () => {
  const c = await open(CONN);
  await t.api('POST', '/api/faults', { target: 'device', type: 'notRunning' });
  try {
    await assert.rejects(c.call('RFC_PING', {}));
    await assert.rejects(open(CONN), e => e.name !== 'ABAPError');
  } finally { await t.api('DELETE', '/api/faults'); await c.close().catch(() => {}); }
  await withClient(async x => assert.deepEqual(await x.call('RFC_PING', {}), {}));
});

test('the gateway driver pattern: a node-rfc Client per call', async () => {
  const c = new Client(params(), { timeout: 15 });
  await c.open();
  const l = await c.call('BAPI_PRODORD_GET_LIST', {});
  await c.close();
  assert.ok(l.ORDER_HEADER.length > 0);
  assert.equal(c.alive, false);
});

test('an ABAP message (MESSAGE type E/A/X without RAISING) ends the session: RFC_ABAP_MESSAGE, LUW rolled back, connection closed', async () => {
  const c = await open(CONN);
  let doc, yr;
  try {
    const a = await c.call('BAPI_GOODSMVT_CREATE', SCRAP());
    doc = a.MATERIALDOCUMENT; yr = a.MATDOCUMENTYEAR;
    const mine = (await t.api('GET', '/api/ecc/summary')).sessions.find(s => /^RFC /.test(s.remote) && s.openRows > 0);
    assert.ok(mine, 'the session holds the uncommitted document');
    await t.api('PUT', '/api/settings', { abapMessageRate: 1, abapMessageType: 'A' });
    let err;
    try { await c.call('BAPI_GOODSMVT_CREATE', SCRAP()); } catch (e) { err = e; } finally { await t.api('PUT', '/api/settings', { abapMessageRate: 0 }); }
    assert.ok(err, 'the call fails');
    assert.equal(err.name, 'ABAPError');
    assert.equal(err.codeString ?? err.code, err.codeString !== undefined ? 'RFC_ABAP_MESSAGE' : 4, JSON.stringify(err));
    assert.equal(err.abapMsgClass, 'ZSIM');
    assert.equal(err.abapMsgType, 'A');
    assert.equal(err.abapMsgNumber, '001');
    assert.equal(err.abapMsgV2, 'BAPI_GOODSMVT_CREATE');
    assert.match(err.message, /Simulated MESSAGE type A/);
    /* the server ended that session; open-rfc, like node-rfc, logs on again for the next call */
    const rfcIds = async () => (await t.api('GET', '/api/ecc/summary')).sessions.filter(s => /^RFC /.test(s.remote)).map(s => s.id);
    await new Promise(r => setTimeout(r, 400));
    assert.ok(!(await rfcIds()).includes(mine.id), 'the session is closed on the SAP side');
    const msgs = (await t.api('GET', '/api/ecc/summary')).stats.abapMessages;
    assert.ok(msgs >= 1);
    assert.deepEqual(await c.call('RFC_PING', {}), {});
  } finally { await c.close().catch(() => {}); await t.api('PUT', '/api/settings', { abapMessageRate: 0 }); }
  assert.equal(await docExists(doc, yr), false, 'the open LUW was rolled back');
  const sum = await t.api('GET', '/api/ecc/summary');
  assert.equal(sum.locks?.length ?? 0, 0, 'no locks left');
});
