/* The Effect Schemas at the edge: each controller's env, settings (every preset's), tag addresses and the Modbus write requests. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decodeAt, decodeCoilValue, decodeEnv, flagErrors, settingsErrors, typeError, varErrors, writeMultipleOk } from '../src/schemas.ts';
import { validateAddress, validateSettings } from '../src/main.ts';
import { instanceEnvs } from '../src/launch.ts';

const PRESETS = ['omron-nx102-9000', 'omron-nj501-1500', 'omron-nx1p2-9024dt', 'omron-cp2e-n30dt'];
const preset = id => JSON.parse(fs.readFileSync(new URL(`../presets/${id}.json`, import.meta.url), 'utf8'));
const TYPE_MSG = 'type must be one of BOOL, SINT, USINT, BYTE, INT, UINT, WORD, DINT, UDINT, DWORD, LINT, ULINT, LWORD, REAL, LREAL, TIME, DATE_AND_TIME, DATE, TIME_OF_DAY, STRING, ENUM';
const VAR_MSG = 'var must be a variable name: letters, digits, _ (not starting with a digit)';
const AT_MSG = 'at must be D<word>, D<word>.<bit> or W<word>.<bit> (e.g. D100, W0.03)';

test('env: defaults, ports, the Device page ports as given, OPCUA_ANONYMOUS', () => {
  assert.deepEqual(decodeEnv({}), {
    modbusPort: 502, opcuaPort: 4840, advertiseHost: 'localhost', advertiseModbusPort: 502, advertiseOpcuaPort: 4840,
    altHosts: [], advertised: [], pkiDir: null, anonymous: null, anonymousRole: null
  });
  const e = decodeEnv({
    MODBUS_PORT: '5545', OPCUA_PORT: '4945', ADVERTISE_HOST: '198.18.0.40', ADVERTISE_MODBUS_PORT: '15545', OPCUA_ADVERTISE_PORT: '',
    OPCUA_ALT_HOSTS: ' plc1, ,plc2 ', OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://host:14945/,opc.tcp://host:14945/', PKI_DIR: 'C:/pki',
    OPCUA_ANONYMOUS: 'true', OPCUA_ANONYMOUS_ROLE: 'Administrator'
  });
  assert.deepEqual(e, {
    modbusPort: 5545, opcuaPort: 4945, advertiseHost: '198.18.0.40', advertiseModbusPort: '15545', advertiseOpcuaPort: 4945,
    altHosts: ['plc1', 'plc2'], advertised: ['opc.tcp://host:14945/'], pkiDir: 'C:/pki', anonymous: true, anonymousRole: 'Administrator'
  });
  assert.equal(decodeEnv({ OPCUA_ANONYMOUS: 'false' }).anonymous, false);
  assert.equal(decodeEnv({ OPCUA_ANONYMOUS: 'yes' }).anonymous, null, 'anything but true / false leaves the setting alone, as before');
  assert.equal(decodeEnv({ MODBUS_PORT: '', OPCUA_PORT: '' }).modbusPort, 502);
});

test('env: a bad value stops the start, naming the variable', () => {
  assert.throws(() => decodeEnv({ MODBUS_PORT: 'abc' }), /MODBUS_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ OPCUA_PORT: '70000' }), /OPCUA_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ ADVERTISE_MODBUS_PORT: '-1' }), /ADVERTISE_MODBUS_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ OPCUA_ADVERTISE_PORT: 'x' }), /OPCUA_ADVERTISE_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST must be a host name or address/);
  assert.throws(() => decodeEnv({ OPCUA_ALT_HOSTS: 'ok,not ok' }), /OPCUA_ALT_HOSTS must be a comma list/);
  assert.throws(() => decodeEnv({ OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://[bad' }), /OPCUA_ADVERTISED_ENDPOINTS must be a comma list of opc.tcp/);
  assert.throws(() => decodeEnv({ MODBUS_PORT: 'x', OPCUA_PORT: 'y' }), /MODBUS_PORT .*; OPCUA_PORT /);
});

test('env: both controllers of install/sim.json decode', () => {
  const sim = JSON.parse(fs.readFileSync(new URL('../install/sim.json', import.meta.url), 'utf8'));
  const [nx, cp] = instanceEnvs(sim.env).map(i => decodeEnv(i.env));
  assert.deepEqual([nx.modbusPort, nx.opcuaPort, nx.anonymous, nx.anonymousRole], [5545, 4945, true, 'Administrator']);
  assert.deepEqual([cp.modbusPort, cp.opcuaPort, cp.anonymous], [5546, 4840, null]);
});

for (const id of PRESETS) {
  test(`settings and addresses: the ${id} preset passes`, () => {
    const p = preset(id);
    assert.deepEqual(settingsErrors(p.settings), []);
    assert.deepEqual(validateSettings(p.settings), []);
    for (const t of p.tags) { assert.deepEqual(validateAddress(t, { tags: p.tags.filter(o => o.id !== t.id), settings: p.settings }), [], t.id); }
  });
}

test('settings: lenient where the old checks were', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors(null), []);
  assert.deepEqual(settingsErrors({ maxSessions: '5', unitId: '0', dmWords: '16000', serverFb: null, other: 'kept' }), []);
  assert.deepEqual(settingsErrors({ family: 'CP2E', opcua: false, serverFb: 'CP2E003' }), []);
  assert.deepEqual(settingsErrors({ opcua: 'true', securityPolicies: ['None'], securityModes: [] }), ['opcua must be true or false']);
});

test('settings: each bad value named in the old words and order', () => {
  assert.deepEqual(settingsErrors({ family: 'S7' }), ['family must be one of NX102, NJ501, NX1P2, CP2E']);
  assert.deepEqual(settingsErrors({ family: 'NX1P2' }), ['an NX1P2 has no OPC UA server']);
  assert.deepEqual(settingsErrors({ securityPolicies: ['Basic256Sha256'], securityModes: [] }), ['enable None or at least one of Sign / SignAndEncrypt']);
  assert.deepEqual(settingsErrors({ users: 'admin' }), ['users: a list of up to 20']);
  assert.deepEqual(settingsErrors({ users: Array.from({ length: 21 }, (_, i) => ({ name: 'user' + i, password: 'longenough', role: 'Operator' })) }), ['users: a list of up to 20']);
  assert.deepEqual(settingsErrors({
    family: 'CP2E', opcua: 'yes', securityPolicies: ['Basic256Sha256', 'Foo'], securityModes: [], anonymousRole: 'Guest',
    users: [{ name: 'abc', password: 'short', role: 'Boss' }, { name: 'Operator', password: 'longenough', role: 'Operator' }],
    maxSessions: 0, unitId: '256', serverFb: 'x', whenStopped: 'never'
  }), [
    'opcua must be true or false',
    'securityPolicies: any of None, Basic128Rsa15, Basic256, Basic256Sha256, Aes128Sha256RsaOaep, Aes256Sha256RsaPss',
    'anonymousRole must be Observer or Administrator',
    'user "abc": 4-32 characters 0-9 a-z A-Z',
    'user "abc": password 8-32 characters',
    'user "abc": role must be one of Observer, Operator, Maintainer, Designer, Administrator',
    'user name Operator is reserved',
    'maxSessions must be 1..50',
    'unitId must be 0..255',
    'serverFb must be CP2E003 or program',
    'whenStopped must be silent or serve'
  ]);
  /* the same message for two users is reported twice, as before */
  assert.deepEqual(settingsErrors({ users: [{ name: 'ab', password: 'longenough', role: 'Operator' }, { name: 'ab', password: 'longenough', role: 'Operator' }] }),
    ['user "ab": 4-32 characters 0-9 a-z A-Z', 'user "ab": 4-32 characters 0-9 a-z A-Z']);
  /* a role or policy name is looked up among the table's own names only */
  assert.match(settingsErrors({ users: [{ name: 'abcd', password: 'longenough', role: 'toString' }] }).join(), /role must be one of/);
  assert.match(settingsErrors({ securityPolicies: ['constructor'] }).join(), /securityPolicies: any of/);
});

test('addresses: the field schemas', () => {
  assert.equal(typeError('REAL'), null);
  assert.equal(typeError('FOO'), TYPE_MSG);
  assert.equal(typeError('toString'), TYPE_MSG);
  assert.deepEqual(varErrors({}), []);
  assert.deepEqual(varErrors({ var: '' }), []);
  assert.deepEqual(varErrors({ var: 'FW_PackRate' }), []);
  assert.deepEqual(varErrors({ var: '1abc' }), [VAR_MSG]);
  assert.deepEqual(decodeAt({}), { ok: true, value: null });
  assert.deepEqual(decodeAt({ at: '' }), { ok: true, value: null });
  assert.deepEqual(decodeAt({ at: '%w3.7' }), { ok: true, value: { area: 'W', word: 3, bit: 7 } });
  assert.deepEqual(decodeAt({ at: 'X1' }), { ok: false, error: AT_MSG });
  assert.deepEqual(decodeAt({ at: null }), { ok: false, error: AT_MSG });
  assert.deepEqual(flagErrors({ publish: false, constant: 'true' }), []);
  assert.deepEqual(flagErrors({ publish: '', constant: '' }), []);
  assert.deepEqual(flagErrors({ publish: 'no', constant: 1 }), ['publish must be true or false', 'constant must be true or false']);
});

test('addresses: validateAddress keeps its messages, order and early ends', () => {
  const tag = (id, dataType, address, x = {}) => ({ id, name: id, dataType, address, ...x });
  assert.deepEqual(validateAddress(tag('a', 'float32', { type: 'FOO', var: '1x' })), [TYPE_MSG]);
  assert.deepEqual(validateAddress(tag('a', 'int16', { type: 'REAL', var: '1abc', at: 'X1', publish: 'maybe' })),
    ['Omron type REAL needs dataType float32, not int16', VAR_MSG, AT_MSG]);
  assert.deepEqual(validateAddress(tag('a', 'float32', { at: 'D32767' })), ['D32767 .. D32768 is beyond D32767']);
  assert.deepEqual(validateAddress(tag('a', 'float32', { at: 'D16383' }), { settings: { dmWords: 16384 } }), ['D16383 .. D16384 is beyond D16383']);
  assert.deepEqual(validateAddress(tag('a', 'bool', { at: 'W0' })), ['BOOL needs a bit address, e.g. W0.03']);
  assert.deepEqual(validateAddress(tag('a', 'string', { at: 'D0' })), ['STRING variables have no AT address here (not on Modbus)']);
  assert.deepEqual(validateAddress(tag('a', 'int16', { at: 'D1.02', publish: 'x', constant: 'y' })),
    ['a bit address (.bb) is for BOOL only', 'publish must be true or false', 'constant must be true or false']);
  const others = [tag('b', 'int32', { at: 'D101' }), tag('c', 'bool', { at: 'W0.03' }), tag('d', 'bool', { at: 'D100.01' })];
  assert.deepEqual(validateAddress(tag('a', 'float32', { at: 'D100' }), { tags: others }), ['overlaps b (D101)']);
  assert.deepEqual(validateAddress(tag('a', 'bool', { at: 'W0.02' }, { arrayLength: 2 }), { tags: others }), ['overlaps c (same bits)']);
  assert.deepEqual(validateAddress(tag('a', 'bool', { at: 'D101.00' }), { tags: others }), [], 'a BOOL may sit on a bit of a word variable');
});

test('Modbus write requests: FC 05 value, FC 15 / 16 quantity and byte count', () => {
  assert.deepEqual(decodeCoilValue(0xFF00), { ok: true, value: true });
  assert.deepEqual(decodeCoilValue(0), { ok: true, value: false });
  assert.deepEqual(decodeCoilValue(0x0001), { ok: false, error: 'coil value must be FF00 or 0000' });
  assert.equal(writeMultipleOk({ qty: 10, byteCount: 2, pduLength: 8, limit: 1968, bits: true }), true);
  assert.equal(writeMultipleOk({ qty: 10, byteCount: 1, pduLength: 7, limit: 1968, bits: true }), false);
  assert.equal(writeMultipleOk({ qty: 0, byteCount: 0, pduLength: 6, limit: 1968, bits: true }), false);
  assert.equal(writeMultipleOk({ qty: 2, byteCount: 4, pduLength: 10, limit: 123, bits: false }), true);
  assert.equal(writeMultipleOk({ qty: 2, byteCount: 4, pduLength: 9, limit: 123, bits: false }), false);
  assert.equal(writeMultipleOk({ qty: 124, byteCount: 248, pduLength: 254, limit: 123, bits: false }), false);
});
