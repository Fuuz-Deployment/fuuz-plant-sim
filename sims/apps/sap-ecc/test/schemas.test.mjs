/* The Effect Schemas at the edge: env, settings, tag addresses, the JSON RFC bodies, Basic credentials,
   the SOAP envelope and the config UI's API bodies. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  decodeEnv, settingsErrors, addressErrors, decodeBasicAuth, decodeRfcBody, decodeBatch, decodeSoapCall, decodeUiCall, decodeUiLock
} from '../src/schemas.ts';
import { validateSettings, validateAddress } from '../src/main.ts';
import { parseCall } from '../src/server/soap.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => [f, JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8'))]);

test('env: defaults, empty values mean the default, the shipped install env passes', () => {
  const none = { protocolPort: undefined, rfcPort: undefined, advertiseHost: 'localhost', advertisePort: '', advertiseGatewayPort: '', db: '', reseed: false, age: true, rfcPassword: '', stateFile: '' };
  assert.deepEqual(decodeEnv({}), none);
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', RFC_PORT: '', ADVERTISE_HOST: '', ADVERTISE_PORT: '', ADVERTISE_GATEWAY_PORT: '', ECC_RESEED: '', ECC_AGE: '', ECC_DB: '', ECC_RFC_PASSWORD: '', STATE_FILE: '' }), none);
  const sim = JSON.parse(fs.readFileSync(new URL('../install/sim.json', import.meta.url), 'utf8'));
  const e = decodeEnv(sim.env);
  assert.equal(e.protocolPort, 8121);
  assert.equal(e.rfcPort, 3321);
  assert.equal(e.advertisePort, '8121');
  assert.equal(e.advertiseGatewayPort, '3321');
  assert.equal(e.reseed, false);
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '0', RFC_PORT: '3300', ECC_RESEED: '1', ECC_RFC_PASSWORD: 'pw', ECC_DB: '/x/ecc.sqlite' }),
    { ...none, protocolPort: 0, rfcPort: 3300, advertisePort: '0', advertiseGatewayPort: '3300', reseed: true, rfcPassword: 'pw', db: '/x/ecc.sqlite' });
  assert.equal(decodeEnv({ PROTOCOL_PORT: '9000', ADVERTISE_PORT: '443' }).advertisePort, '443');
  assert.equal(decodeEnv({ ECC_AGE: '0' }).age, false);
  assert.equal(decodeEnv({ ECC_AGE: '1' }).age, true);
});

test('env: each bad value is named, all at once', () => {
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ RFC_PORT: '70000' }), /RFC_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_GATEWAY_PORT: '-1' }), /ADVERTISE_GATEWAY_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST must be a host name or address/);
  assert.throws(() => decodeEnv({ ECC_RESEED: 'yes' }), /ECC_RESEED must be 0 or 1/);
  assert.throws(() => decodeEnv({ ECC_AGE: 'off' }), /ECC_AGE must be 0 or 1/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', ADVERTISE_HOST: 'http://x' }), e => /PROTOCOL_PORT/.test(e.message) && /ADVERTISE_HOST/.test(e.message));
});

test("settings: every preset's settings pass", () => {
  assert.ok(presets.length >= 2);
  for (const [f, cfg] of presets) {
    assert.deepEqual(settingsErrors(cfg.settings), [], f);
    assert.deepEqual(validateSettings(cfg.settings), [], f);
  }
});

test('settings: absent and numeric strings pass; each bad value keeps its message, in order', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors({ client: 100, sysnr: '00', httpPort: '8000', rfcPort: 3300, updateFailureRate: '0.5', abapMessageType: '', sessionIdleS: '60', users: [] }), []);
  assert.deepEqual(settingsErrors({ abapMessageType: 'a' }), []);
  assert.deepEqual(settingsErrors({
    client: '1000', sysnr: '0', sid: 'e1', httpPort: 0, rfcPort: 70000, updateFailureRate: 2, abapMessageRate: -1, abapMessageType: 'W', sessionIdleS: 0
  }), [
    'client must be 3 digits', 'sysnr must be 2 digits', 'sid must be 3 characters, letter first', 'httpPort must be 1..65535', 'rfcPort must be 1..65535',
    'updateFailureRate must be 0..1', 'abapMessageRate must be 0..1', 'abapMessageType must be E, A or X', 'sessionIdleS must be > 0'
  ]);
  assert.deepEqual(settingsErrors({ httpPort: 'abc', sessionIdleS: 'x' }), ['httpPort must be 1..65535', 'sessionIdleS must be > 0']);
  assert.deepEqual(settingsErrors({ users: 'RFC_FUUZ' }), ['users must be a list']);
  assert.deepEqual(settingsErrors({ users: [{ user: 'RFC_FUUZ', role: 'full' }, null, { user: 'A_NAME_TOO_LONG', role: 'admin' }, { user: 'X' }] }),
    ['users[1].user must be 1-12 characters', 'users[2].user must be 1-12 characters', 'users[2].role must be full or display']);
});

test('settings: arrays or objects where a value was expected are refused (they passed before)', () => {
  assert.deepEqual(settingsErrors({ client: ['100'] }), ['client must be 3 digits']);
  assert.deepEqual(settingsErrors({ httpPort: [8000] }), ['httpPort must be 1..65535']);
  assert.deepEqual(settingsErrors({ sessionIdleS: { s: 1 } }), ['sessionIdleS must be > 0']);
});

test('addresses: every preset tag passes; a path that is not text is refused', () => {
  for (const [f, cfg] of presets) {
    for (const t of cfg.tags || []) { assert.deepEqual(validateAddress(t), [], `${f} ${t.id}`); }
  }
  assert.deepEqual(addressErrors(undefined), []);
  assert.deepEqual(addressErrors({}), []);
  assert.deepEqual(addressErrors({ path: 'Orders/Released' }), []);
  assert.deepEqual(addressErrors({ path: 5 }), ['path must be a string']);
});

test('Basic credentials: user and password (with colons), only for the case-sensitive Basic prefix', () => {
  const b = s => 'Basic ' + Buffer.from(s).toString('base64');
  assert.deepEqual(decodeBasicAuth(b('RFC_FUUZ:a:b')), { user: 'RFC_FUUZ', password: 'a:b' });
  assert.deepEqual(decodeBasicAuth(b('RFC_FUUZ')), { user: 'RFC_FUUZ', password: '' });
  assert.deepEqual(decodeBasicAuth('Basic '), { user: '', password: '' });
  assert.equal(decodeBasicAuth('basic ' + Buffer.from('a:b').toString('base64')), null);
  assert.equal(decodeBasicAuth('Bearer x'), null);
  assert.equal(decodeBasicAuth(undefined), null);
});

test('JSON RFC body: what the sapRfc driver sends decodes; wrong field types are refused', () => {
  const r = decodeRfcBody({ connection: { user: 'RFC_FUUZ', passwd: 'x', client: 100, lang: 'EN', ashost: 'h' }, functionName: 'bapi_prodord_get_detail', parameters: { NUMBER: '1' }, options: { notRequested: ['COMPONENT'] } });
  assert.ok(r.ok);
  assert.deepEqual(r.value, { functionName: 'BAPI_PRODORD_GET_DETAIL', parameters: { NUMBER: '1' }, options: { notRequested: ['COMPONENT'] }, connection: { user: 'RFC_FUUZ', passwd: 'x', client: 100, lang: 'EN' }, sessionId: undefined });
  assert.deepEqual(decodeRfcBody({}).ok && decodeRfcBody({}).value, { functionName: '', parameters: {}, options: {}, connection: {}, sessionId: undefined });
  assert.equal(decodeRfcBody({ connection: null, options: null, sessionId: 7 }).ok, true);
  const bad = u => { const d = decodeRfcBody(u); return d.ok ? null : d.error; };
  assert.equal(bad([]), 'body must be a JSON object');
  assert.equal(bad('x'), 'body must be a JSON object');
  assert.equal(bad({ connection: 'RFC_FUUZ' }), 'connection must be an object');
  assert.equal(bad({ connection: { user: ['x'] } }), 'connection.user must be a string');
  assert.equal(bad({ functionName: 5 }), 'functionName must be a string');
  assert.equal(bad({ options: [] }), 'options must be an object');
  assert.equal(bad({ options: { notRequested: 'RETURN' } }), 'options.notRequested must be a list of parameter names');
  assert.equal(bad({ sessionId: {} }), 'sessionId must be a string');
});

test('JSON RFC batch: calls must be an array of objects; stopOnError defaults to true', () => {
  const r = decodeBatch({ calls: [{ functionName: 'rfc_ping' }, { functionName: 'BAPI_TRANSACTION_COMMIT', parameters: { WAIT: 'X' } }] });
  assert.ok(r.ok);
  assert.deepEqual(r.value.calls.map(c => c.functionName), ['RFC_PING', 'BAPI_TRANSACTION_COMMIT']);
  assert.equal(r.value.stopOnError, true);
  assert.equal(decodeBatch({ calls: [], stopOnError: false }).value.stopOnError, false);
  const bad = u => { const d = decodeBatch(u); return d.ok ? null : d.error; };
  assert.equal(bad({}), 'calls must be an array');
  assert.equal(bad({ calls: 'x' }), 'calls must be an array');
  assert.equal(bad({ calls: [1] }), 'calls[0] must be an object');
  assert.equal(bad({ calls: [{}, { functionName: [] }] }), 'calls[1].functionName must be a string');
  assert.equal(bad({ calls: [], stopOnError: 'no' }), 'stopOnError must be true or false');
});

test('SOAP envelope: the function module and its parameters; the old faults keep their text', () => {
  const env = inner => `<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><soap-env:Body>${inner}</soap-env:Body></soap-env:Envelope>`;
  const c = parseCall(env('<urn:BAPI_PRODORD_GET_DETAIL xmlns:urn="urn:sap-com:document:sap:rfc:functions"><NUMBER>000001000001</NUMBER></urn:BAPI_PRODORD_GET_DETAIL>'));
  assert.equal(c.fname, 'BAPI_PRODORD_GET_DETAIL');
  assert.equal(String(c.args.NUMBER), '000001000001');
  assert.deepEqual(parseCall(env('<urn:RFC_PING/>')).args, {});
  assert.equal(parseCall('not xml at all').error, 'SOAP envelope with a Body expected');
  assert.equal(parseCall('<x/>').error, 'SOAP envelope with a Body expected');
  assert.equal(parseCall(env('')).error, 'SOAP envelope with a Body expected');
  assert.equal(decodeSoapCall({ Envelope: { Body: {} } }).error, 'the SOAP Body names no function module');
  assert.equal(decodeSoapCall({ Envelope: { Body: [] } }).error, 'SOAP envelope with a Body expected');
});

test('config UI: /api/ecc/call and /api/ecc/locks bodies', () => {
  assert.deepEqual(decodeUiCall({ functionName: 'RFC_PING' }).value, { functionName: 'RFC_PING', parameters: {}, commit: false });
  assert.equal(decodeUiCall({ functionName: 'X', commit: 1 }).value.commit, true);
  assert.equal(decodeUiCall({ functionName: {} }).error, 'functionName must be a string');
  assert.equal(decodeUiCall([]).error, 'body must be a JSON object');
  assert.deepEqual(decodeUiLock({ object: 'ESORDER', arg: '000001000003' }).value, { object: 'ESORDER', arg: '000001000003', user: 'PLANNER01' });
  assert.equal(decodeUiLock({ object: 'ESORDER', arg: 1, user: 'gui01' }).value.user, 'GUI01');
  for (const b of [{}, { object: 'ESORDER' }, { object: '', arg: 'x' }, { object: {}, arg: 'x' }, null]) {
    assert.equal(decodeUiLock(b).error, 'object and arg are required (e.g. ESORDER, 000001000003)');
  }
});
