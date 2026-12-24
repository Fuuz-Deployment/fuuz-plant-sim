/* The SAP Gateway front door and the OData V2 behavior a Fuuz HTTP Client flow meets. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { start, SERVICE_PATH } from '../src/server.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, '..', 'data');
const basic = (u, p = 'Fuuz-Sim-1') => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
const FULL = basic('RFC_FUUZ'), READ = basic('RFC_READ');
let s, base;

before(async () => {
  if (!fs.existsSync(path.join(DATA, 'ProductionOrderSet.json'))) { execFileSync(process.execPath, [path.join(HERE, '..', 'tools', 'make-mockdata.mjs')], { stdio: 'inherit' }); }
  s = await start({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${s.port}${SERVICE_PATH}`;
});
after(() => s.stop());

const get = (p, auth = FULL, headers = {}) => fetch(base + p, { headers: { authorization: auth, accept: 'application/json', ...headers } });
const json = async r => { assert.equal(r.status, 200, await r.clone().text()); return (await r.json()).d; };
const token = async (auth = FULL) => { const r = await get('/', auth, { 'x-csrf-token': 'Fetch' }); await r.text(); return r.headers.get('x-csrf-token'); };
const send = (method, p, body, auth = FULL, tok) => fetch(base + p, { method, headers: { authorization: auth, accept: 'application/json', 'content-type': 'application/json', ...(tok ? { 'x-csrf-token': tok } : {}) }, body: body ? JSON.stringify(body) : undefined });

test('logon: no or wrong credentials and an unknown client get 401 with the SAP realm', async () => {
  let r = await fetch(base + '/ProductionOrderSet');
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate'), /SAP NetWeaver Application Server \[EC1\/100\]/);
  r = await get('/ProductionOrderSet', basic('RFC_FUUZ', 'wrong'));
  assert.equal(r.status, 401);
  r = await get('/ProductionOrderSet?sap-client=800');
  assert.equal(r.status, 401);
  assert.match(await r.text(), /client 800/);
  assert.equal((await get('/ProductionOrderSet?sap-client=100&$top=1')).status, 200);
});

test('$metadata is the V2 service; an unknown service answers like SAP Gateway', async () => {
  const r = await get('/$metadata', FULL, { accept: 'application/xml' });
  assert.equal(r.status, 200);
  const xml = await r.text();
  assert.match(xml, /DataServiceVersion="2.0"/);
  for (const set of ['ProductionOrderSet', 'OperationSet', 'MaterialSet', 'StockSet', 'ConfirmationSet']) { assert.match(xml, new RegExp(`EntitySet Name="${set}"`)); }
  const u = await fetch(base.replace('ZPP_PRODORD_SRV', 'ZNOPE_SRV') + '/', { headers: { authorization: FULL } });
  assert.equal(u.status, 404);
  assert.equal((await u.json()).error.code, '/IWFND/MED/170');
});

test('queries: $filter, $select, $top, $orderby, $inlinecount, $expand, key access, V2 date format', async () => {
  const all = await json(await get('/ProductionOrderSet?$format=json&$inlinecount=allpages'));
  assert.equal(+all.__count, JSON.parse(fs.readFileSync(path.join(DATA, 'ProductionOrderSet.json'), 'utf8')).length);
  const some = await json(await get("/ProductionOrderSet?$format=json&$filter=Material eq '100001'&$select=OrderNumber,Material&$orderby=OrderNumber desc&$top=2"));
  assert.ok(some.results.length >= 1 && some.results.length <= 2);
  assert.ok(some.results.every(o => o.Material === '100001' && o.MaterialText === undefined));
  const sorted = some.results.map(o => o.OrderNumber);
  assert.deepEqual(sorted, [...sorted].sort().reverse());
  const one = await json(await get("/ProductionOrderSet('1000000')?$format=json&$expand=Operations"));
  assert.equal(one.OrderNumber, '1000000');
  assert.match(one.StartDate, /^\/Date\(\d+\)\/$/);
  assert.ok(one.Operations.results.length >= 1);
  assert.ok(one.Operations.results.every(op => op.OrderNumber === '1000000'));
  const stock = await json(await get("/StockSet?$format=json&$filter=Plant eq '1000'"));
  assert.ok(stock.results.length > 0);
});

test('CSRF: a change without the fetched token is refused 403 Required; with it the create works and reads back', async () => {
  const conf = { ConfirmationId: 'T1', OrderNumber: '1000002', OperationNumber: '0010', Yield: '5', Scrap: '1', FinalConfirmation: false, Text: 'test' };
  let r = await send('POST', '/ConfirmationSet', conf);
  assert.equal(r.status, 403);
  assert.equal(r.headers.get('x-csrf-token'), 'Required');
  r = await send('POST', '/ConfirmationSet', conf, FULL, 'not-a-token');
  assert.equal(r.status, 403);
  const tok = await token();
  assert.ok(tok);
  r = await send('POST', '/ConfirmationSet', conf, FULL, tok);
  assert.equal(r.status, 201, await r.clone().text());
  const back = await json(await get("/ConfirmationSet('T1')?$format=json"));
  assert.equal(back.Yield, '5');
  /* a token is bound to the user that fetched it */
  r = await send('POST', '/ConfirmationSet', { ...conf, ConfirmationId: 'T2' }, READ, tok);
  assert.equal(r.status, 403);
});

test('the read-only user can read and fetch a token, but every change is refused with an SAP error body', async () => {
  assert.equal((await get('/MaterialSet?$top=1', READ)).status, 200);
  const tok = await token(READ);
  const r = await send('POST', '/ConfirmationSet', { ConfirmationId: 'R1', OrderNumber: '1000002', OperationNumber: '0010', Yield: '1' }, READ, tok);
  assert.equal(r.status, 403);
  const e = (await r.json()).error;
  assert.match(e.message.value, /not authorized/);
});

const op = (method, url, body) => `Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\n${method} ${url} HTTP/1.1\r\nContent-Type: application/json\r\nAccept: application/json\r\n\r\n${body ? JSON.stringify(body) : ''}\r\n`;
const multipart = (boundary, parts) => parts.map(p => `--${boundary}\r\n${p}`).join('') + `--${boundary}--\r\n`;
const changeSet = (...ops) => `Content-Type: multipart/mixed; boundary=cs\r\n\r\n${multipart('cs', ops)}\r\n`;
const batch = async (parts, auth = FULL) => fetch(base + '/$batch', { method: 'POST', headers: { authorization: auth, 'x-csrf-token': await token(auth), 'content-type': 'multipart/mixed; boundary=b1' }, body: typeof parts === 'string' ? parts : multipart('b1', parts) });
const count = async set => +(await json(await get(`/${set}?$inlinecount=allpages&$top=1`))).__count;

test('$batch: a change by the read-only user or to a read-only set refuses the whole batch; a malformed one is 400', async () => {
  const conf = id => op('POST', 'ConfirmationSet', { ConfirmationId: id, OrderNumber: '1000002' });
  const n = await count('ConfirmationSet'), orders = await count('ProductionOrderSet'), stock = await count('StockSet');
  assert.equal((await batch([op('GET', 'MaterialSet?$top=1')], READ)).status, 202, 'reading is fine');
  for (const parts of [[changeSet(conf('B1'))], [op('GET', 'MaterialSet?$top=1'), op('DELETE', "ProductionOrderSet('1000000')")]]) {
    const r = await batch(parts, READ);
    assert.equal(r.status, 403);
    assert.match((await r.json()).error.message.value, /not authorized/);
  }
  assert.equal((await batch([changeSet(conf('B2'), op('POST', 'StockSet', { Material: 'X' }))])).status, 405);
  assert.deepEqual([await count('ConfirmationSet'), await count('ProductionOrderSet'), await count('StockSet')], [n, orders, stock]);
  const ok = await batch([changeSet(conf('B3'))]);
  assert.equal(ok.status, 202);
  assert.match(await ok.text(), /HTTP\/1\.1 201/);
  /* a part of another content type would keep the mock server's parser busy for ever */
  for (const bad of ['rubbish', '--b1\r\nContent-Type: text/plain\r\n\r\nGET MaterialSet HTTP/1.1\r\n\r\n--b1--\r\n']) { assert.equal((await batch(bad)).status, 400); }
});

test('errors have SAP\'s shape and status, and a body that is not JSON does not end the process', async () => {
  const tok = await token();
  const raw = (method, p, body, headers = {}) => fetch(base + p, { method, headers: { authorization: FULL, accept: 'application/json', 'content-type': 'application/json', 'x-csrf-token': tok, ...headers }, body });
  for (const [status, re, r] of [
    [400, /not a JSON object/, await raw('POST', '/ConfirmationSet', '{bad')],
    [400, /not a JSON object/, await raw('POST', '/ConfirmationSet', '[1]')],
    [400, /parsing/i, await get('/ProductionOrderSet?$filter=(((')],
    [404, /constructor/, await get('/constructor')],
    [404, /Not Found/, await get("/ProductionOrderSet('99')")],
    [405, /StockSet/, await raw('POST', '/StockSet', '{"Material":"X"}')],
    [412, /^ETag condition not met$/, await raw('PATCH', "/ProductionOrderSet('1000000')", '{"Plant":"1"}', { 'if-match': 'W/"x"' })]
  ]) {
    assert.equal(r.status, status);
    const e = (await r.json()).error;
    assert.match(e.message.value, re);
    assert.ok(e.code);
  }
  assert.equal((await get('/MaterialSet?$top=1')).status, 200, 'still running');
});

test('sap-client is only a logon check: the data behind it is the same', async () => {
  const r = await send('POST', '/ConfirmationSet?sap-client=100', { ConfirmationId: 'C1', OrderNumber: '1000002' }, FULL, await token());
  assert.equal(r.status, 201);
  for (const q of ['?$format=json', '?sap-client=100&$format=json', '?$format=json&sap-client=100']) { assert.equal((await json(await get(`/ConfirmationSet('C1')${q}`))).OrderNumber, '1000002'); }
});

test('CSRF tokens do not pile up: the newest 1000 stay valid', async () => {
  const first = await token();
  for (let i = 0; i < 1000; i += 50) { await Promise.all(Array.from({ length: 50 }, () => token())); }
  const change = async tok => (await send('POST', '/ConfirmationSet', { ConfirmationId: `P${tok.length}`, OrderNumber: '1000002' }, FULL, tok)).status;
  assert.equal(await change(first), 403);
  assert.equal(await change(await token()), 201);
});

test('$batch: a GET inside a batch, with the token', async () => {
  const tok = await token();
  const boundary = 'batch_1';
  const body = [`--${boundary}`, 'Content-Type: application/http', 'Content-Transfer-Encoding: binary', '', 'GET MaterialSet?$top=2 HTTP/1.1', 'Accept: application/json', '', '', `--${boundary}--`, ''].join('\r\n');
  const r = await fetch(base + '/$batch', { method: 'POST', headers: { authorization: FULL, 'x-csrf-token': tok, 'content-type': `multipart/mixed; boundary=${boundary}` }, body });
  assert.equal(r.status, 202, await r.clone().text());
  const text = await r.text();
  assert.match(text, /HTTP\/1\.1 200/);
  assert.match(text, /"Material"/);
});
