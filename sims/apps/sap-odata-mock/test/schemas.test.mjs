/* The Effect Schemas at the edge: env, ODATA_USERS and the Basic credentials of a request. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decodeBasicAuth, decodeEnv, parseUsers } from '../src/schemas.ts';

const DEFAULT_USERS = [
  ['RFC_FUUZ', { user: 'RFC_FUUZ', password: 'Fuuz-Sim-1', role: 'full' }],
  ['RFC_READ', { user: 'RFC_READ', password: 'Fuuz-Sim-1', role: 'read' }]
];

test('env: defaults, empty values mean the default, the shipped install env passes', () => {
  assert.deepEqual(decodeEnv({}), { port: 8000, host: '0.0.0.0', client: '100', sid: 'EC1', users: new Map(DEFAULT_USERS), logRequests: false });
  assert.deepEqual(decodeEnv({ PORT: '', HOST: '', SAP_CLIENT: '', SAP_SID: '', ODATA_USERS: '', LOG_REQUESTS: '' }), decodeEnv({}));
  const sim = JSON.parse(fs.readFileSync(new URL('../install/sim.json', import.meta.url), 'utf8'));
  const e = decodeEnv(sim.env);
  assert.equal(e.port, 8122);
  assert.equal(e.client, '100');
  assert.equal(e.logRequests, false);
  assert.deepEqual(e.users, new Map(DEFAULT_USERS));
  const custom = decodeEnv({ PORT: '0', HOST: '127.0.0.1', SAP_CLIENT: '800', SAP_SID: 'PRD', LOG_REQUESTS: '1', ODATA_USERS: 'a:x', ODATA_PASSWORD: 'p' });
  assert.deepEqual(custom, { port: 0, host: '127.0.0.1', client: '800', sid: 'PRD', users: new Map([['A', { user: 'A', password: 'p', role: 'full' }]]), logRequests: true });
});

test('env: each bad value is named, all at once', () => {
  assert.throws(() => decodeEnv({ PORT: 'abc' }), /PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ PORT: '70000' }), /PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ HOST: 'a b' }), /HOST must be an address/);
  assert.throws(() => decodeEnv({ SAP_CLIENT: '1 0' }), /SAP_CLIENT must be a client number/);
  assert.throws(() => decodeEnv({ SAP_SID: 'E;1' }), /SAP_SID must be a system id/);
  assert.throws(() => decodeEnv({ LOG_REQUESTS: 'true' }), /LOG_REQUESTS must be 0 or 1/);
  assert.throws(() => decodeEnv({ PORT: 'x', LOG_REQUESTS: 'yes' }), e => /PORT/.test(e.message) && /LOG_REQUESTS/.test(e.message));
  assert.throws(() => decodeEnv({ ODATA_USERS: 'RFC_FUUZ:pw:admin' }), /ODATA_USERS entries must be/);
});

test('ODATA_USERS: upper-cased users, role full by default, the override password, bad entries named', () => {
  assert.deepEqual(parseUsers('rfc_fuuz:pw , rfc_read:pw2:read,'), new Map([
    ['RFC_FUUZ', { user: 'RFC_FUUZ', password: 'pw', role: 'full' }],
    ['RFC_READ', { user: 'RFC_READ', password: 'pw2', role: 'read' }]
  ]));
  assert.deepEqual(parseUsers('A:', undefined), new Map([['A', { user: 'A', password: '', role: 'full' }]]));
  assert.deepEqual(parseUsers('A,B:x:read', 'over'), new Map([
    ['A', { user: 'A', password: 'over', role: 'full' }],
    ['B', { user: 'B', password: 'over', role: 'read' }]
  ]));
  assert.deepEqual(parseUsers(''), new Map());
  assert.throws(() => parseUsers('A'), /USER:password.*\(bad: A\)/);
  assert.throws(() => parseUsers(':pw'), /\(bad: \(no user\)\)/);
  assert.throws(() => parseUsers('A:pw:write,B:pw:full'), /\(bad: A\)/);
});

test('Authorization: Basic credentials decoded, anything else is no credentials', () => {
  const b = s => 'Basic ' + Buffer.from(s).toString('base64');
  assert.deepEqual(decodeBasicAuth(b('RFC_FUUZ:Fuuz-Sim-1')), { name: 'RFC_FUUZ', password: 'Fuuz-Sim-1' });
  assert.deepEqual(decodeBasicAuth(b('u:a:b')), { name: 'u', password: 'a:b' });
  assert.deepEqual(decodeBasicAuth('basic ' + Buffer.from('u:p').toString('base64')), { name: 'u', password: 'p' });
  assert.deepEqual(decodeBasicAuth(b('nopassword')), { name: 'nopassword', password: '' });
  assert.equal(decodeBasicAuth(''), null);
  assert.equal(decodeBasicAuth('Bearer abc'), null);
  assert.equal(decodeBasicAuth('Basic '), null);
  assert.equal(decodeBasicAuth(undefined), null);
});
