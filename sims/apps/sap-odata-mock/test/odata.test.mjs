/* The SAP Gateway front door and the OData V2 behavior a Fuuz HTTP Client flow meets. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { start, SERVICE_PATH } from '../src/server.mjs';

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
