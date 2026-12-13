/*
 * CESMII i3X 1.0: the packaging-line simulator (apps/i3x-packaging) against the published API contract.
 *
 * Sources (sims/conformance/specs/SOURCES.md, area i3x):
 *   - specs/i3x/openapi.json: the OpenAPI 3.1 document of the CESMII demo server, regenerated from
 *     github.com/cesmii/i3X branch 1.0 @ 9ffc352 by gen-openapi.py; identical (paths + components) to
 *     https://api.i3x.dev/v1/openapi.json, which spec/README.md lists as the "illustrative reference".
 *   - specs/i3x/IMPLEMENTATION_GUIDE.md: the normative Implementation Guide (same commit). Where the guide and the
 *     OpenAPI differ, the guide wins; each such place is marked GUIDE below with its section.
 *
 * Every operation in the OpenAPI is called; each response's status must be declared for that operation (or be an
 * error code from the guide's status table answered under `default`), its Content-Type must match, and its body
 * must validate against the declared schema (Ajv, JSON Schema 2020-12, as OpenAPI 3.1 uses). Requests are validated
 * against the request schemas too, so a "bad request" case is shown to be bad by the spec, not by this file.
 *
 * Needs ajv + ajv-formats (`npm install --no-save ajv@8 ajv-formats@3` from sims/conformance); skips without them.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp, request, openStream, sleep } from '../../.sims/i3x-packaging/test/lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SPEC = path.join(HERE, '..', 'specs', 'i3x', 'openapi.json');

let Ajv2020, addFormats, why = null;
try {
  Ajv2020 = (await import('ajv/dist/2020.js')).default;
  addFormats = (await import('ajv-formats')).default;
} catch { why = 'ajv / ajv-formats not installed: run `npm install --no-save ajv@8 ajv-formats@3` in sims/conformance'; }
if (!why && !fs.existsSync(SPEC)) { why = `missing ${SPEC}`; }
const skip = why || false;

const doc = skip ? null : JSON.parse(fs.readFileSync(SPEC, 'utf8'));
let ajv;
const compiled = new Map();
const schemaOf = s => {
  const key = JSON.stringify(s);
  if (!compiled.has(key)) {
    const rewritten = JSON.parse(key.replaceAll('"#/components/', '"i3x#/components/'));
    compiled.set(key, ajv.compile(rewritten));
  }
  return compiled.get(key);
};
const ref = name => ({ $ref: `#/components/schemas/${name}` });
const validate = (schema, value, where) => {
  const v = schemaOf(schema);
  assert.ok(v(value), `${where}: ${ajv.errorsText(v.errors, { separator: '; ' })}\n${JSON.stringify(value).slice(0, 600)}`);
};
const invalid = (schema, value) => !schemaOf(schema)(value);

/* operations by "METHOD /path" */
const OPS = new Map();
if (doc) { for (const [p, ops] of Object.entries(doc.paths)) { for (const [m, op] of Object.entries(ops)) { OPS.set(`${m.toUpperCase()} ${p}`, op); } } }
const called = new Set();

/* GUIDE "Response Format → Failure": the status codes i3X uses */
const GUIDE_CODES = [200, 206, 400, 401, 403, 404, 500, 501];
/* GUIDE "Query Methods": VQT quality values; timestamp RFC 3339, UTC with no offset */
const QUALITIES = ['Good', 'GoodNoData', 'Bad', 'Uncertain'];
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/* GUIDE "Query Methods" + "Null Value Handling" */
function vqt(v, where) {
  assert.ok(v && typeof v === 'object', `${where}: VQT missing`);
  assert.ok('value' in v, `${where}: value missing`);
  assert.ok(QUALITIES.includes(v.quality), `${where}: quality ${v.quality} not one of ${QUALITIES}`);
  assert.match(v.timestamp, UTC, `${where}: timestamp not RFC 3339 UTC`);
  assert.ok(!Number.isNaN(Date.parse(v.timestamp)), `${where}: timestamp unparseable`);
  if (v.value === null) { assert.ok(['Bad', 'GoodNoData'].includes(v.quality), `${where}: null value with ${v.quality}`); }
  if (['Bad', 'GoodNoData'].includes(v.quality)) { assert.equal(v.value, null, `${where}: ${v.quality} must carry null`); }
  if (v.components) { for (const [k, c] of Object.entries(v.components)) { vqt(c, `${where}.components.${k}`); } }
}

/* GUIDE "Response Format → Failure" */
function errorEnvelope(r, where) {
  assert.equal(r.body.success, false, `${where}: success must be false`);
  const d = r.body.responseDetail;
  assert.ok(d && typeof d.title === 'string' && d.title && typeof d.detail === 'string' && d.detail, `${where}: responseDetail title/detail required`);
  assert.equal(d.status, r.status, `${where}: responseDetail.status equals the HTTP status`);
}
/* GUIDE "Bulk Response": same order and size; top-level success false if any item failed; key per endpoint */
function bulkShape(r, ids, key, where) {
  assert.equal(r.status, 200, `${where}: bulk answers 200 even when items fail`);
  assert.deepEqual(r.body.results.map(x => x[key]), ids, `${where}: results keyed by ${key}, same order and size`);
  assert.equal(r.body.success, r.body.results.every(x => x.success), `${where}: top-level success`);
  for (const x of r.body.results) {
    if (!x.success) { assert.ok(x.responseDetail && x.responseDetail.title && x.responseDetail.detail && Number.isInteger(x.responseDetail.status), `${where}: failed item needs responseDetail`); }
  }
}

/*
 * Call one operation and check the response against the OpenAPI:
 *   status declared (or a guide error code under `default`), Content-Type, body schema.
 * opts.bad: the request is deliberately invalid; it must then fail the request schema.
 */
let app;
async function api(method, p, { body, query, raw, headers, gzip, bad = false } = {}) {
  const key = `${method} ${p}`;
  const op = OPS.get(key);
  assert.ok(op, `${key} is not an operation in the OpenAPI`);
  const reqSchema = op.requestBody?.content?.['application/json']?.schema;
  if (reqSchema && body !== undefined) {
    if (bad) { assert.ok(invalid(reqSchema, body), `${key}: test request meant to be invalid passes the request schema`); }
    else { validate(reqSchema, body, `${key} request`); }
  }
  const url = app.base() + p + (query ? '?' + new URLSearchParams(query) : '');
  const r = await request(url, { method, body: raw ?? body, headers, gzip });
  called.add(op.operationId);
  conforms(op, key, r);
  return r;
}
function conforms(op, key, r) {
  assert.ok(GUIDE_CODES.includes(r.status), `${key}: HTTP ${r.status} is not in the guide's status table`);
  const declared = op.responses[String(r.status)];
  if (!declared) { assert.ok(r.status >= 400, `${key}: success status ${r.status} not declared`); }
  const spec = declared ?? op.responses.default;
  let [ctype, media] = Object.entries(spec.content || {})[0] || [];
  let schema = media?.schema;
  /* GUIDE "Sync Data Loss": 206 carries the normal sync body plus responseDetail (OpenAPI declares no content) */
  if (key === 'POST /subscriptions/sync' && r.status === 206) { ctype = 'application/json'; schema = ref('SuccessResponse_List_SyncBatch__'); }
  /* GUIDE "PUT /objects/history → Response": a bulk response (OpenAPI 200 schema is {}) */
  if (key === 'PUT /objects/history' && r.status === 200) { schema = ref('BulkResponse_NoneType_'); }
  if (ctype) { assert.match(String(r.headers['content-type'] || ''), new RegExp('^' + ctype.replace('/', '\\/')), `${key} ${r.status}: Content-Type`); }
  if (schema) { validate(schema, r.body, `${key} ${r.status} body`); }
  if (r.status >= 400) { errorEnvelope(r, `${key} ${r.status}`); }
  else if (!('results' in r.body)) { assert.equal(r.body.success, true, `${key}: success must be true on ${r.status}`); }
}
const result = r => { assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300)); return r.body.result; };

const LINE = 'cbus-l3', FILLER = 'cbus-l3-filler', DRIVE = 'cbus-l3-filler-drive', SPEED = 'cbus-l3-filler-speed';
const SP = 'cbus-l3-filler-speed-setpoint', AREA = 'cbus-hall-b';
const NOPE = 'no-such-element';

before(async () => {
  if (skip) { return; }
  ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  ajv.addSchema({ $id: 'i3x', components: doc.components });
  app = await startApp();
  await sleep(1200);
});
after(async () => { if (app) { await app.stop(); } });

test('the vendored OpenAPI is what the suite expects', { skip }, () => {
  assert.equal(doc.openapi, '3.1.0');
  assert.equal(OPS.size, 20, [...OPS.keys()].join(', '));
});

test('GET /info: ServerInfo, no auth (guide: Server Capabilities Endpoints)', { skip }, async () => {
  const i = result(await api('GET', '/info'));
  assert.equal(i.specVersion, '1.0');
  for (const k of ['query', 'update', 'subscribe']) { assert.equal(typeof Object.values(i.capabilities[k])[0], 'boolean'); }
});

test('GET /namespaces: at least one, unique URIs (guide: Namespaces)', { skip }, async () => {
  const ns = result(await api('GET', '/namespaces'));
  assert.ok(ns.length >= 1);
  assert.equal(new Set(ns.map(n => n.uri)).size, ns.length);
});

test('object types: list, namespace filter, bulk query with a miss; schemas are valid JSON Schema (guide: Object Types)', { skip }, async () => {
  const ns = new Set(result(await api('GET', '/namespaces')).map(n => n.uri));
  const types = result(await api('GET', '/objecttypes'));
  assert.ok(types.length > 0);
  const tajv = new Ajv2020({ strict: false }); addFormats(tajv);
  assert.equal(new Set(types.map(t => t.elementId)).size, types.length, 'type elementIds unique');
  for (const t of types) {
    assert.ok(ns.has(t.namespaceUri), `${t.elementId}: namespace ${t.namespaceUri} is registered`);
    /* GUIDE "GET /objecttypes": version, when present, is Semantic Versioning */
    if (t.version !== undefined && t.version !== null) { assert.match(t.version, /^\d+\.\d+\.\d+/, `${t.elementId}.version`); }
    assert.doesNotThrow(() => tajv.compile(t.schema), `${t.elementId}: schema compiles`);
  }
  const one = types[0].namespaceUri;
  const filtered = result(await api('GET', '/objecttypes', { query: { namespaceUri: one } }));
  assert.ok(filtered.length > 0 && filtered.every(t => t.namespaceUri === one));
  assert.deepEqual(result(await api('GET', '/objecttypes', { query: { namespaceUri: 'urn:none' } })), []);
  const ids = [types[0].elementId, NOPE, types[1].elementId];
  const q = await api('POST', '/objecttypes/query', { body: { elementIds: ids } });
  bulkShape(q, ids, 'elementId', 'objecttypes/query');
  assert.equal(q.body.results[1].responseDetail.status, 404);
  assert.deepEqual(q.body.results[0].result, types[0]);
});

test('relationship types: list, filter, bulk query; every reverseOf registered (guide: Relationship Types)', { skip }, async () => {
  const rels = result(await api('GET', '/relationshiptypes'));
  const ids = new Set(rels.map(r => r.elementId));
  for (const r of rels) { assert.ok(ids.has(r.reverseOf), `${r.elementId}.reverseOf ${r.reverseOf}`); }
  const ns = rels[0].namespaceUri;
  assert.ok(result(await api('GET', '/relationshiptypes', { query: { namespaceUri: ns } })).every(r => r.namespaceUri === ns));
  const q = await api('POST', '/relationshiptypes/query', { body: { elementIds: [NOPE, 'HasParent'] } });
  bulkShape(q, [NOPE, 'HasParent'], 'elementId', 'relationshiptypes/query');
  assert.equal(q.body.results[0].responseDetail.status, 404);
});

test('objects: list, root, typeElementId, includeMetadata; relationships registered (guide: Object Endpoints)', { skip }, async () => {
  const all = result(await api('GET', '/objects', { query: { includeMetadata: 'true' } }));
  assert.ok(all.length > 20);
  const relIds = new Set(result(await api('GET', '/relationshiptypes')).map(r => r.elementId));
  const typeIds = new Set(result(await api('GET', '/objecttypes')).map(t => t.elementId));
  const byId = new Map(all.map(o => [o.elementId, o]));
  for (const o of all) {
    assert.ok(typeIds.has(o.typeElementId), `${o.elementId}: type ${o.typeElementId} exists`);
    /* GUIDE "GET /objects" field table: parentId (string or null for a root) and isExtended are required */
    assert.ok('parentId' in o && (o.parentId === null || byId.has(o.parentId)), `${o.elementId}: parentId present, null or an object`);
    assert.equal(typeof o.isExtended, 'boolean', `${o.elementId}: isExtended required`);
    /* GUIDE "ElementId and DisplayName" */
    assert.equal(o.elementId, o.elementId.trim(), `${o.elementId}: no leading/trailing white space`);
    assert.ok(!/[\x00-\x1f\x7f]/.test(o.elementId), `${o.elementId}: printable`);
    assert.ok(o.metadata, `${o.elementId}: metadata with includeMetadata=true`);
    /* GUIDE "GET /objects" metadata table: typeNamespaceUri and sourceTypeId are required */
    assert.equal(typeof o.metadata.typeNamespaceUri, 'string', `${o.elementId}: metadata.typeNamespaceUri`);
    assert.equal(typeof o.metadata.sourceTypeId, 'string', `${o.elementId}: metadata.sourceTypeId`);
    for (const k of Object.keys(o.metadata.relationships || {})) { assert.ok(relIds.has(k), `${o.elementId}: relationship ${k} registered`); }
  }
  const roots = result(await api('GET', '/objects', { query: { root: 'true' } }));
  assert.ok(roots.length >= 1 && roots.every(o => o.parentId === null || o.parentId === undefined));
  const plain = result(await api('GET', '/objects'));
  assert.ok(plain.every(o => !o.metadata), 'no metadata unless asked');
  const t = all.find(o => o.elementId === FILLER).typeElementId;
  assert.ok(result(await api('GET', '/objects', { query: { typeElementId: t } })).every(o => o.typeElementId === t));
  const ids = [FILLER, NOPE, LINE];
  const l = await api('POST', '/objects/list', { body: { elementIds: ids, includeMetadata: true } });
  bulkShape(l, ids, 'elementId', 'objects/list');
  assert.equal(l.body.results[1].responseDetail.status, 404);
  assert.ok(l.body.results[0].result.metadata);
});

test('objects/related: hierarchy synthesized, relationshipType filter, miss per item (guide: POST /objects/related)', { skip }, async () => {
  const ids = [FILLER, NOPE];
  const r = await api('POST', '/objects/related', { body: { elementIds: ids } });
  bulkShape(r, ids, 'elementId', 'objects/related');
  const kinds = new Set(r.body.results[0].result.map(x => x.sourceRelationship));
  for (const k of ['HasParent', 'HasComponent']) { assert.ok(kinds.has(k), `${FILLER} related includes ${k}`); }
  const only = await api('POST', '/objects/related', { body: { elementIds: [FILLER], relationshipType: 'HasParent', includeMetadata: true } });
  assert.ok(only.body.results[0].result.length === 1 && only.body.results[0].result[0].sourceRelationship === 'HasParent');
});

test('POST /objects/value: VQT rules, maxDepth 1 / 0 / 2, miss per item (guide: Query Methods, maxDepth)', { skip }, async () => {
  const ids = [LINE, FILLER, SPEED, AREA, NOPE];
  const r = await api('POST', '/objects/value', { body: { elementIds: ids } });
  bulkShape(r, ids, 'elementId', 'objects/value');
  for (const x of r.body.results.slice(0, 4)) { vqt(x.result, x.elementId); assert.equal(x.result.components ?? null, null, `${x.elementId}: maxDepth 1 has no components`); }
  assert.equal(r.body.results[4].responseDetail.status, 404);
  const deep = await api('POST', '/objects/value', { body: { elementIds: [FILLER], maxDepth: 0 } });
  const f = deep.body.results[0].result;
  vqt(f, FILLER);
  assert.ok(f.isComposition && f.components && f.components[DRIVE], 'maxDepth 0 reaches the drive');
  const two = await api('POST', '/objects/value', { body: { elementIds: [FILLER], maxDepth: 2 } });
  vqt(two.body.results[0].result, FILLER);
});

test('every Good / Uncertain value conforms to its Object Type schema (guide: Object Types; Null Value Handling)', { skip }, async () => {
  const objs = result(await api('GET', '/objects'));
  const types = new Map(result(await api('GET', '/objecttypes')).map(t => [t.elementId, t.schema]));
  const ids = objs.map(o => o.elementId);
  const r = await api('POST', '/objects/value', { body: { elementIds: ids } });
  const tajv = new Ajv2020({ strict: false, allErrors: true }); addFormats(tajv);
  const bad = [];
  for (const [i, x] of r.body.results.entries()) {
    assert.ok(x.success, ids[i]);
    vqt(x.result, ids[i]);
    if (x.result.value === null) { continue; }
    const check = tajv.compile(types.get(objs[i].typeElementId));
    if (!check(x.result.value)) { bad.push(`${ids[i]} (${objs[i].typeElementId}): ${tajv.errorsText(check.errors)}`); }
  }
  assert.deepEqual(bad, []);
});

test('POST /objects/history: range, newest first, misses, maxDepth (guide: POST /objects/history)', { skip }, async () => {
  const end = new Date().toISOString(), start = new Date(Date.now() - 3600e3).toISOString();
  const ids = [SPEED, FILLER, AREA, NOPE];
  const r = await api('POST', '/objects/history', { body: { elementIds: ids, startTime: start, endTime: end } });
  bulkShape(r, ids, 'elementId', 'objects/history');
  for (const x of r.body.results.slice(0, 3)) {
    assert.ok(x.result.values.length >= 1, `${x.elementId} has history or a GoodNoData point`);
    x.result.values.forEach((v, j) => vqt(v, `${x.elementId}.values[${j}]`));
  }
  assert.ok(r.body.results[2].result.values.every(v => v.quality === 'GoodNoData'), 'an object with no data answers GoodNoData');
  assert.equal(r.body.results[3].responseDetail.status, 404);
  await api('POST', '/objects/history', { body: { elementIds: [FILLER], startTime: start, endTime: end, maxDepth: 0 } });
});

test('PUT /objects/value: write, read back, miss per item; PUT /objects/history create (guide: Update Methods)', { skip }, async () => {
  const w = await api('PUT', '/objects/value', { body: { updates: [{ elementId: SP, value: { value: 555 } }, { elementId: NOPE, value: { value: 1 } }] } });
  bulkShape(w, [SP, NOPE], 'elementId', 'PUT objects/value');
  assert.equal(w.body.results[0].result, null, 'a successful write echoes result: null');
  assert.equal(w.body.results[1].responseDetail.status, 404);
  const back = await api('POST', '/objects/value', { body: { elementIds: [SP] } });
  assert.equal(back.body.results[0].result.value, 555);
  const ts = new Date(Date.now() - 600e3).toISOString().replace(/\.\d+Z$/, 'Z');
  const h = await api('PUT', '/objects/history', { body: { updates: [{ elementId: SP, value: { value: 500, quality: 'Good', timestamp: ts } }, { elementId: NOPE, value: { value: 1, quality: 'Good', timestamp: ts } }] } });
  bulkShape(h, [SP, NOPE], 'elementId', 'PUT objects/history');
  assert.equal(h.body.results[0].success, true);
  const read = await api('POST', '/objects/history', { body: { elementIds: [SP], startTime: ts, endTime: ts } });
  assert.deepEqual(read.body.results[0].result.values, [{ value: 500, quality: 'Good', timestamp: ts }]);
  await api('PUT', '/objects/value', { body: { updates: [{ elementId: SP, value: { value: 600 } }] } });
});

test('PUT /objects/history answers 501 when the platform has no history writes (guide: PUT /objects/history)', { skip }, async () => {
  app.sim.setSettings({ historyWrites: 'off' });
  try {
    const info = result(await api('GET', '/info'));
    assert.equal(info.capabilities.update.history, false);
    const r = await api('PUT', '/objects/history', { body: { updates: [{ elementId: SP, value: { value: 1, quality: 'Good', timestamp: new Date().toISOString() } }] } });
    assert.equal(r.status, 501);
  } finally { app.sim.setSettings({ historyWrites: 'on' }); }
});

test('bad parameters → 400 with the error envelope (guide: Failure status table)', { skip }, async () => {
  const cases = [
    ['POST', '/objecttypes/query', {}],
    ['POST', '/relationshiptypes/query', { elementIds: 'HasParent' }],
    ['POST', '/objects/list', { ids: [FILLER] }],
    ['POST', '/objects/related', {}],
    ['POST', '/objects/value', { elementIds: [FILLER], maxDepth: -1 }],
    ['POST', '/objects/value', { elementIds: [FILLER], maxDepth: 'all' }],
    ['POST', '/objects/history', { elementIds: [FILLER] }],
    ['POST', '/objects/history', { elementIds: [FILLER], startTime: 'yesterday', endTime: 42 }],
    ['PUT', '/objects/value', { value: 1 }],
    ['PUT', '/objects/history', {}],
    ['POST', '/subscriptions', { displayName: 'no client' }]
  ];
  for (const [m, p, body] of cases) {
    const r = await api(m, p, { body, bad: true });
    assert.equal(r.status, 400, `${m} ${p} ${JSON.stringify(body)} → ${r.status}`);
  }
  const garbage = await api('POST', '/objects/value', { raw: '{not json' });
  assert.equal(garbage.status, 400, 'malformed JSON body');
  /* GUIDE "Update Methods": the platform validates the value against the type */
  const wrong = await api('PUT', '/objects/value', { body: { updates: [{ elementId: FILLER, value: { value: { noSuchAttribute: 1 } } }] } });
  assert.equal(wrong.body.results[0].success, false);
  assert.equal(wrong.body.results[0].responseDetail.status, 400);
});

test('unknown endpoints and paths outside /v1 answer the 404 envelope (guide: Versioning, Failure)', { skip }, async () => {
  for (const url of [app.base() + '/nothing-here', app.base().replace(/\/v1$/, '') + '/objects']) {
    const r = await request(url);
    assert.equal(r.status, 404);
    assert.match(String(r.headers['content-type']), /^application\/json/);
    validate(ref('ErrorResponse'), r.body, url);
    errorEnvelope(r, url);
  }
});

test('auth: 401 envelope everywhere but /info when the server requires a token (guide: Security & Authentication)', { skip }, async () => {
  app.sim.setSettings({ authToken: 'conformance-test-token' });
  try {
    assert.equal((await api('GET', '/info')).status, 200);
    const r = await api('GET', '/namespaces');
    assert.equal(r.status, 401);
    const ok = await api('GET', '/namespaces', { headers: { Authorization: 'Bearer conformance-test-token' } });
    assert.equal(ok.status, 200);
  } finally { app.sim.setSettings({ authToken: '' }); }
});

test('gzip on request (guide: Transport & Encoding)', { skip }, async () => {
  const r = await api('POST', '/objects/value', { body: { elementIds: [LINE], maxDepth: 0 }, gzip: true });
  assert.equal(r.headers['content-encoding'], 'gzip');
});

test('subscriptions: create, list, register (partial), sync / ack / -1 / invalid, unregister, delete (guide: Subscribe Methods)', { skip }, async () => {
  const cid = 'conformance-' + Date.now();
  const s = result(await api('POST', '/subscriptions', { body: { clientId: cid, displayName: 'conf' } }));
  assert.equal(s.clientId, cid);
  assert.equal(s.displayName, 'conf');
  /* GUIDE "POST /subscriptions" response table: displayName is a required string, even when none was sent */
  const unnamed = result(await api('POST', '/subscriptions', { body: { clientId: cid } }));
  assert.equal(typeof unnamed.displayName, 'string', `displayName without a name sent: ${JSON.stringify(unnamed.displayName)}`);
  await api('POST', '/subscriptions/delete', { body: { clientId: cid, subscriptionIds: [unnamed.subscriptionId] } });
  const sid = s.subscriptionId;
  const body = { clientId: cid, subscriptionId: sid };
  const reg = await api('POST', '/subscriptions/register', { body: { ...body, elementIds: [SP, NOPE], maxDepth: 1 } });
  bulkShape(reg, [SP, NOPE], 'elementId', 'register');
  assert.equal(reg.body.results[1].responseDetail.status, 404, 'partial failure, not a failed request');
  const again = await api('POST', '/subscriptions/register', { body: { ...body, elementIds: [SP] } });
  assert.equal(again.body.success, true, 'registering twice succeeds');

  const list = await api('POST', '/subscriptions/list', { body: { clientId: cid, subscriptionIds: [sid, 'nope'] } });
  bulkShape(list, [sid, 'nope'], 'subscriptionId', 'subscriptions/list');
  assert.deepEqual(list.body.results[0].result.monitoredObjects.map(m => m.elementId), [SP]);

  await api('PUT', '/objects/value', { body: { updates: [{ elementId: SP, value: { value: 571 } }] } });
  const first = result(await api('POST', '/subscriptions/sync', { body }));
  assert.ok(first.length >= 1);
  first.forEach(b => b.updates.forEach((u, j) => vqt(u, `batch ${b.sequenceNumber}[${j}]`)));
  const seqs = first.map(b => b.sequenceNumber);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'sequence numbers increase');
  const last = seqs.at(-1);
  /* GUIDE "Sync": invalid lastSequenceNumber clears nothing; ack removes ≤ last; empty array when nothing new */
  const kept = result(await api('POST', '/subscriptions/sync', { body: { ...body, lastSequenceNumber: last + 1000 } }));
  assert.deepEqual(kept.map(b => b.sequenceNumber), seqs, 'an invalid lastSequenceNumber clears nothing');
  assert.deepEqual(result(await api('POST', '/subscriptions/sync', { body: { ...body, lastSequenceNumber: last } })), []);
  await api('PUT', '/objects/value', { body: { updates: [{ elementId: SP, value: { value: 572 } }] } });
  const next = result(await api('POST', '/subscriptions/sync', { body: { ...body, lastSequenceNumber: last } }));
  assert.ok(next[0].sequenceNumber > last, 'next batch numbered after the acknowledged one');
  assert.deepEqual(result(await api('POST', '/subscriptions/sync', { body: { ...body, lastSequenceNumber: -1 } })), [], '-1 clears everything');

  const un = await api('POST', '/subscriptions/unregister', { body: { ...body, elementIds: [SP, NOPE] } });
  bulkShape(un, [SP, NOPE], 'elementId', 'unregister');
  assert.equal(un.body.results[0].success, true);
  const del = await api('POST', '/subscriptions/delete', { body: { clientId: cid, subscriptionIds: [sid, 'nope'] } });
  bulkShape(del, [sid, 'nope'], 'subscriptionId', 'subscriptions/delete');
  assert.equal(del.body.results[0].success, true);
  assert.equal(del.body.results[1].responseDetail.status, 404);
  /* GUIDE "Subscription Life Cycle": deleted → 404 for sync and stream */
  assert.equal((await api('POST', '/subscriptions/sync', { body })).status, 404);
  assert.equal((await api('POST', '/subscriptions/stream', { body })).status, 404);
  await api('PUT', '/objects/value', { body: { updates: [{ elementId: SP, value: { value: 600 } }] } });
});

test('subscriptions: clientId required (400) and scoped (404) on every call (guide: Subscriptions)', { skip }, async () => {
  const s = result(await api('POST', '/subscriptions', { body: { clientId: 'owner' } }));
  const sid = s.subscriptionId;
  const calls = [
    ['/subscriptions/register', { subscriptionId: sid, elementIds: [SP] }],
    ['/subscriptions/unregister', { subscriptionId: sid, elementIds: [SP] }],
    ['/subscriptions/sync', { subscriptionId: sid }],
    ['/subscriptions/stream', { subscriptionId: sid }],
    ['/subscriptions/list', { subscriptionIds: [sid] }],
    ['/subscriptions/delete', { subscriptionIds: [sid] }]
  ];
  for (const [p, b] of calls) {
    assert.equal((await api('POST', p, { body: b, bad: true })).status, 400, `${p} without clientId`);
    const other = await api('POST', p, { body: { clientId: 'intruder', ...b } });
    if (other.body.results) { assert.equal(other.body.results[0].responseDetail.status, 404, `${p} other client: per-item 404`); }
    else { assert.equal(other.status, 404, `${p} other client`); }
  }
  await api('POST', '/subscriptions/delete', { body: { clientId: 'owner', subscriptionIds: [sid] } });
});

test('sync overflow answers 206 with responseDetail (guide: Sync Data Loss)', { skip }, async () => {
  app.sim.setSettings({ queueLimit: 2 });
  try {
    const s = result(await api('POST', '/subscriptions', { body: { clientId: 'overflow' } }));
    const body = { clientId: 'overflow', subscriptionId: s.subscriptionId };
    await api('POST', '/subscriptions/register', { body: { ...body, elementIds: [SP] } });
    for (const v of [581, 582, 583, 584]) { await api('PUT', '/objects/value', { body: { updates: [{ elementId: SP, value: { value: v } }] } }); }
    const r = await api('POST', '/subscriptions/sync', { body });
    assert.equal(r.status, 206);
    assert.equal(r.body.success, true);
    assert.equal(r.body.responseDetail.status, 206);
  } finally { app.sim.setSettings({ queueLimit: 1000 }); await api('PUT', '/objects/value', { body: { updates: [{ elementId: SP, value: { value: 600 } }] } }); }
});

test('SSE stream: text/event-stream, data events are SyncUpdateEntry arrays, sync refused while open, one stream per subscription (guide: Streaming)', { skip }, async () => {
  const s = result(await api('POST', '/subscriptions', { body: { clientId: 'streamer' } }));
  const body = { clientId: 'streamer', subscriptionId: s.subscriptionId };
  await api('POST', '/subscriptions/register', { body: { ...body, elementIds: [SP, FILLER], maxDepth: 0 } });
  validate(OPS.get('POST /subscriptions/stream').requestBody.content['application/json'].schema, body, 'stream request');
  called.add('streamSubscription');
  const st = openStream(app.base() + '/subscriptions/stream', body, { gzip: true });
  await st.ready;
  assert.equal(st.status, 200);
  /* GUIDE "Streaming": SSE. The OpenAPI declares application/json for this 200, which no SSE server can send. */
  assert.match(st.headers['content-type'], /^text\/event-stream/);
  assert.equal(st.headers['content-encoding'], 'gzip');
  const queued = await st.next();
  await api('PUT', '/objects/value', { body: { updates: [{ elementId: SP, value: { value: 591 } }] } });
  const live = await st.next();
  for (const ev of [queued, live]) {
    validate({ type: 'array', items: ref('SyncUpdateEntry') }, ev, 'SSE event');
    ev.forEach((u, j) => vqt(u, `SSE[${j}] ${u.elementId}`));
  }
  const sync = await api('POST', '/subscriptions/sync', { body });
  assert.ok(sync.status >= 400, 'sync errors while a stream is open');
  const st2 = openStream(app.base() + '/subscriptions/stream', body);
  await st2.ready;
  await st.closed;
  st2.close();
  await sleep(100);
  await api('POST', '/subscriptions/delete', { body: { clientId: 'streamer', subscriptionIds: [s.subscriptionId] } });
  await api('PUT', '/objects/value', { body: { updates: [{ elementId: SP, value: { value: 600 } }] } });
});

test('streaming refused → 501 and capabilities.subscribe.stream false (guide: Streaming note)', { skip }, async () => {
  app.sim.setSettings({ stream: 'refuse' });
  try {
    assert.equal(result(await api('GET', '/info')).capabilities.subscribe.stream, false);
    const s = result(await api('POST', '/subscriptions', { body: { clientId: 'nostream' } }));
    assert.equal((await api('POST', '/subscriptions/stream', { body: { clientId: 'nostream', subscriptionId: s.subscriptionId } })).status, 501);
  } finally { app.sim.setSettings({ stream: 'allow' }); }
});

test('every operation in the OpenAPI was exercised', { skip }, () => {
  const all = [...OPS.values()].map(o => o.operationId);
  assert.deepEqual(all.filter(id => !called.has(id)), []);
});
