/* The Effect Schemas at the edge: env, S4_USERS, settings (every preset's), addresses, the seed and service files,
 * OData body envelope and query options, and the config UI's console call. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addressErrors, badUsers, decodeBodyEnvelope, decodeCall, decodeEnv, decodeFormat, decodePaging, decodeSeed, decodeServiceSchema,
  parseUsers, validateSettings
} from '../src/schemas.ts';
import { SEED_FILE } from '../src/server.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));

test('env: the shipped install env and empty values pass; each bad value is named, all at once', () => {
  const sim = read(path.join(HERE, '..', 'install', 'sim.json'));
  assert.deepEqual(decodeEnv(sim.env), sim.env);
  assert.deepEqual(decodeEnv({}), {});
  assert.deepEqual(decodeEnv({ PORT: '', PROTOCOL_PORT: '', HOST: '', SAP_CLIENT: '', LOG_REQUESTS: '', UI_PORT: 'whatever' }), { PORT: '', PROTOCOL_PORT: '', HOST: '', SAP_CLIENT: '', LOG_REQUESTS: '' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '0', SAP_CLIENT: '800', SAP_SID: 'PRD', S4_USERS: 'a:x:read', S4_APIKEY_ROLE: 'full', LOG_REQUESTS: '1' }),
    { PROTOCOL_PORT: '0', SAP_CLIENT: '800', SAP_SID: 'PRD', S4_USERS: 'a:x:read', S4_APIKEY_ROLE: 'full', LOG_REQUESTS: '1' });
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ PORT: '70000' }), /PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: 'x' }), /ADVERTISE_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ HOST: 'a b' }), /HOST must be an address/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'http://x' }), /ADVERTISE_HOST must be a host name/);
  assert.throws(() => decodeEnv({ SAP_CLIENT: '1 0' }), /SAP_CLIENT must be a client number/);
  assert.throws(() => decodeEnv({ SAP_SID: 'S;4' }), /SAP_SID must be a system id/);
  assert.throws(() => decodeEnv({ S4_APIKEY_ROLE: 'admin' }), /S4_APIKEY_ROLE must be full or read/);
  assert.throws(() => decodeEnv({ LOG_REQUESTS: 'true' }), /LOG_REQUESTS must be 0 or 1/);
  assert.throws(() => decodeEnv({ S4_USERS: 'RFC_FUUZ:pw:admin' }), /S4_USERS entries must be .*\(bad: RFC_FUUZ\)/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', LOG_REQUESTS: 'yes' }), e => /PROTOCOL_PORT/.test(e.message) && /LOG_REQUESTS/.test(e.message));
});

test('S4_USERS: upper-cased users, role full by default, the override password; bad entries are found', () => {
  assert.deepEqual(parseUsers('rfc_fuuz:pw , rfc_read:pw2:read,'), new Map([
    ['RFC_FUUZ', { user: 'RFC_FUUZ', password: 'pw', role: 'full' }],
    ['RFC_READ', { user: 'RFC_READ', password: 'pw2', role: 'read' }]
  ]));
  assert.deepEqual(parseUsers('A,B:x:read', 'over'), new Map([['A', { user: 'A', password: 'over', role: 'full' }], ['B', { user: 'B', password: 'over', role: 'read' }]]));
  assert.deepEqual(parseUsers(''), new Map());
  assert.deepEqual(badUsers('A:pw,B:pw:read'), []);
  assert.deepEqual(badUsers('A,:pw,C:pw:write'), ['A', ':pw', 'C:pw:write']);
  assert.deepEqual(badUsers('A', 'override'), []);
});

test('settings: every preset passes; the messages are the simulator\'s own', () => {
  const dir = path.join(HERE, '..', 'presets');
  const presets = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  assert.ok(presets.length >= 1);
  for (const f of presets) { assert.deepEqual(validateSettings(read(path.join(dir, f)).settings || {}), [], f); }
  assert.deepEqual(validateSettings({}), []);
  assert.deepEqual(validateSettings({ activityIntervalS: '5', activityMaxOpenOrders: '0', activityKeepDone: 10, users: [] }), []);
  assert.deepEqual(validateSettings({ client: '10', sid: 's4h', activityIntervalS: 0, activityMaxOpenOrders: 1.5, activityMaxOpenDeliveries: -1, activityKeepDone: 9 }), [
    'client must be 3 digits', 'sid must be 3 characters, letter first', 'activityIntervalS must be at least 1',
    'activityMaxOpenOrders must be a whole number >= 0', 'activityMaxOpenDeliveries must be a whole number >= 0', 'activityKeepDone must be a whole number >= 10'
  ]);
  assert.deepEqual(validateSettings({ client: null }), ['client must be 3 digits']);
  assert.deepEqual(validateSettings({ users: 'RFC_FUUZ' }), ['users must be a list']);
  assert.deepEqual(validateSettings({ users: [{ user: 'MES_IF', role: 'read' }, { user: 'X', role: 'admin' }, null, { user: 'THIS_IS_TOO_LONG' }] }), [
    'users[1].role must be full or read', 'users[2].user must be 1-12 characters', 'users[3].user must be 1-12 characters'
  ]);
});

test('addresses: the KPI path is any text, or none', () => {
  assert.deepEqual(addressErrors({ path: 'Ewm/OpenTasks' }), []);
  assert.deepEqual(addressErrors({}), []);
  assert.deepEqual(addressErrors(undefined), []);
  assert.deepEqual(addressErrors({ path: '' }), []);
  assert.deepEqual(addressErrors({ path: { x: 1 } }), ['path must be text, e.g. Ewm/OpenTasks']);
});

test('files: the committed seed and service schema decode; broken ones are refused with the file named', () => {
  const seed = read(SEED_FILE);
  assert.equal(decodeSeed(seed, SEED_FILE), seed);
  assert.throws(() => decodeSeed({ seededAt: 'x', tables: { MARA: [] } }, 'seed.json'), /seed\.json is not a sap-ecc seed \(.*table MAKT/);
  assert.throws(() => decodeSeed(null, 'seed.json'), /seed\.json is not a sap-ecc seed/);
  const file = path.join(HERE, '..', 'service', 'schema.json');
  const schema = read(file);
  assert.equal(decodeServiceSchema(schema, file), schema);
  assert.throws(() => decodeServiceSchema({ services: { X: { sets: {}, functionImports: 'no' } } }, 'schema.json'), /schema\.json is not a service schema/);
});

test('OData body envelope: {} for no body, { d } unwrapped, anything else not an object refused', () => {
  assert.deepEqual(decodeBodyEnvelope(''), { ok: true, value: {} });
  assert.deepEqual(decodeBodyEnvelope('{"A":1}'), { ok: true, value: { A: 1 } });
  assert.deepEqual(decodeBodyEnvelope('{"d":{"A":1},"x":2}'), { ok: true, value: { A: 1 } });
  assert.deepEqual(decodeBodyEnvelope('{"d":[1]}'), { ok: true, value: { d: [1] } });
  assert.deepEqual(decodeBodyEnvelope('{"d":null}'), { ok: true, value: { d: null } });
  assert.deepEqual(decodeBodyEnvelope('{nope'), { ok: false, error: 'Malformed request body: not valid JSON' });
  for (const t of ['null', '[]', '"x"', '5']) { assert.deepEqual(decodeBodyEnvelope(t), { ok: false, error: 'Malformed request body: expected a JSON object' }, t); }
});

test('query options: $format, $skip / $top / $inlinecount in that order', () => {
  assert.deepEqual(decodeFormat(null), { ok: true, value: null });
  assert.deepEqual(decodeFormat('JSON'), { ok: true, value: 'JSON' });
  assert.deepEqual(decodeFormat('xml'), { ok: false, error: "Format 'xml' is not supported; use $format=json" });
  const q = s => decodePaging(new URLSearchParams(s));
  assert.deepEqual(q(''), { ok: true, value: { skip: 0, top: Infinity, count: false } });
  assert.deepEqual(q('$skip=2&$top=5&$inlinecount=allpages'), { ok: true, value: { skip: 2, top: 5, count: true } });
  assert.deepEqual(q('$inlinecount=none'), { ok: true, value: { skip: 0, top: Infinity, count: false } });
  assert.deepEqual(q('$inlinecount='), { ok: true, value: { skip: 0, top: Infinity, count: false } });
  assert.deepEqual(q('$top=-1&$skip=x'), { ok: false, error: "Invalid value 'x' for $skip" });
  assert.deepEqual(q('$top=1.5'), { ok: false, error: "Invalid value '1.5' for $top" });
  assert.deepEqual(q('$inlinecount=yes'), { ok: false, error: "Invalid value 'yes' for $inlinecount" });
});

test('console call: defaults GET and If-Match *, text fields only', () => {
  assert.deepEqual(decodeCall({ path: 'API_WAREHOUSE/Warehouse' }), { ok: true, value: { method: 'GET', path: 'API_WAREHOUSE/Warehouse', body: undefined, ifMatch: '*' } });
  assert.deepEqual(decodeCall({ method: 'patch', path: 'X', body: { A: 1 }, ifMatch: 'W/"1"' }), { ok: true, value: { method: 'PATCH', path: 'X', body: { A: 1 }, ifMatch: 'W/"1"' } });
  assert.deepEqual(decodeCall(null), { ok: true, value: { method: 'GET', path: '', body: undefined, ifMatch: '*' } });
  assert.equal(decodeCall({ method: 5 }).ok, false);
});
