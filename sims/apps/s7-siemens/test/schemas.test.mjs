/* The Effect Schemas at the edge: env, settings (every preset's), tag addresses. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addressErrors, decodeEnv, settingsErrors } from '../src/schemas.ts';
import { validateAddress, validateSettings } from '../src/main.ts';

const PRESETS = fs.readdirSync(new URL('../presets/', import.meta.url)).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5));
const preset = id => JSON.parse(fs.readFileSync(new URL(`../presets/${id}.json`, import.meta.url), 'utf8'));

test('env: defaults, ports, the launcher fallback to process.env, and a bad value refused at start', () => {
  const defaults = { protocolPort: 102, advertiseHost: 'localhost', advertisePort: 102, opcuaPort: 4840, opcuaAdvertisePort: 4840, altHosts: [], advertised: [], pkiDir: undefined };
  assert.deepEqual(decodeEnv({}, {}), defaults);
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', ADVERTISE_HOST: '', ADVERTISE_PORT: '', OPCUA_PORT: '', OPCUA_ADVERTISE_PORT: '', OPCUA_ALT_HOSTS: '', OPCUA_ADVERTISED_ENDPOINTS: '', PKI_DIR: '' }, {}), defaults);
  /* the S7-1215C's environment from install/sim.json (after src/launch.ts strips the S7_1215C_ prefix): ports as given on the Device page */
  assert.deepEqual(decodeEnv({ ADVERTISE_HOST: 'localhost', PROTOCOL_PORT: '10242', OPCUA_PORT: '4942', OTHER: 'x' }, {}),
    { ...defaults, protocolPort: 10242, advertisePort: '10242', opcuaPort: 4942, opcuaAdvertisePort: '4942' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '0', OPCUA_PORT: '0' }, {}), { ...defaults, protocolPort: 0, advertisePort: '0', opcuaPort: 0, opcuaAdvertisePort: '0' });
  assert.deepEqual(decodeEnv({ ADVERTISE_PORT: '1102', OPCUA_ADVERTISE_PORT: '14840' }, {}), { ...defaults, advertisePort: '1102', opcuaAdvertisePort: '14840' });
  /* keys the PLC's env leaves unset come from the base env (process.env), as before */
  assert.deepEqual(decodeEnv({}, { PROTOCOL_PORT: '1102', ADVERTISE_HOST: 'plc', OPCUA_PORT: '4841', OPCUA_ALT_HOSTS: 'ignored' }),
    { ...defaults, protocolPort: 1102, advertiseHost: 'plc', advertisePort: 1102, opcuaPort: 4841, opcuaAdvertisePort: 4841 });
  assert.deepEqual(decodeEnv({ OPCUA_ALT_HOSTS: ' plc1 , 10.0.0.5,', OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4941,opc.tcp://localhost:4941, opc.tcp://plc1:4840/', PKI_DIR: 'C:\\pki' }, {}),
    { ...defaults, altHosts: ['plc1', '10.0.0.5'], advertised: ['opc.tcp://localhost:4941', 'opc.tcp://plc1:4840/'], pkiDir: 'C:\\pki' });
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }, {}), /^Error: PROTOCOL_PORT must be a TCP port 0-65535$/);
  assert.throws(() => decodeEnv({ OPCUA_PORT: '70000' }, {}), /OPCUA_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: '10x' }, {}), /ADVERTISE_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ OPCUA_ADVERTISE_PORT: '-1' }, {}), /OPCUA_ADVERTISE_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }, {}), /ADVERTISE_HOST must be a host name or address/);
  assert.throws(() => decodeEnv({ OPCUA_ALT_HOSTS: 'plc1,http://x' }, {}), /OPCUA_ALT_HOSTS must be a comma list of host names or addresses/);
  assert.throws(() => decodeEnv({ OPCUA_ADVERTISED_ENDPOINTS: 'localhost:4941' }, {}), /OPCUA_ADVERTISED_ENDPOINTS must be a comma list of opc.tcp:\/\/ URLs/);
  assert.throws(() => decodeEnv({}, { PROTOCOL_PORT: 'x' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', OPCUA_PORT: 'y' }, {}), /^Error: PROTOCOL_PORT must be a TCP port 0-65535; OPCUA_PORT must be a TCP port 0-65535$/);
});

test('presets: there are three', () => { assert.deepEqual(PRESETS.sort(), ['siemens-1215c', 'siemens-1516-3pn', 'siemens-315-2dp']); });

for (const id of PRESETS) {
  test(`settings: the ${id} preset's settings pass, with its tag table; every tag address passes`, () => {
    const p = preset(id);
    assert.deepEqual(settingsErrors(p.settings), []);
    assert.deepEqual(validateSettings(p.settings, p), []);
    const ctx = { tags: () => p.tags, family: () => String(p.settings.family) };
    for (const t of p.tags) { assert.deepEqual(validateAddress(t, ctx), [], t.id); }
  });
}

test('settings: lenient where the old checks were (defaults, numeric strings, null flags)', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors(undefined), []);
  assert.deepEqual(settingsErrors(null), []);
  assert.deepEqual(settingsErrors({ family: 1200, opcua: null, writeRangeCheck: true, putGetWriteError: 8304, allowedSlots: ['1', 2], maxPdu: '480', amq: '3', maxConnections: '16', optimizedDbError: '10', other: 'kept' }), []);
  assert.deepEqual(settingsErrors({ dbs: [{ number: '1', size: '154' }, { number: 2 }] }), []);
});

test('settings: each bad value named in the old words and order', () => {
  assert.deepEqual(settingsErrors({
    dbs: 'DB1', optimizedDbError: 6, maxConnections: 0, amq: 1.5, maxPdu: 1000, allowedSlots: [32], wrongSlot: 'DR', putGetWriteError: '8204',
    writeRangeCheck: 'yes', opcua: 'false', family: '400'
  }), [
    'family must be 1500, 1200 or 300',
    'opcua must be true or false',
    'writeRangeCheck must be true or false',
    'putGetWriteError must be 8104 or 8304',
    'wrongSlot must be dr, close or accept',
    'allowedSlots must be a list of slot numbers 0..31',
    'maxPdu must be 240..960',
    'amq must be 1..16',
    'maxConnections must be 1..256',
    'optimizedDbError must be 5 or 10',
    'dbs must be a list'
  ]);
  assert.deepEqual(settingsErrors({ maxPdu: undefined }), ['maxPdu must be 240..960']);
  assert.deepEqual(settingsErrors({ allowedSlots: 1 }), ['allowedSlots must be a list of slot numbers 0..31']);
  assert.deepEqual(settingsErrors({ maxPdu: 100, dbs: [{ number: 0 }, { number: 3, size: 1 }, { number: 3 }, null] }), [
    'maxPdu must be 240..960',
    'dbs: number must be >= 1',
    'dbs: DB3 size must be 2..65536',
    'dbs: DB3 listed twice',
    'dbs: number must be >= 1'
  ]);
  /* the tag table: overlapping tags (an import) */
  const t = (id, offset, type = 'INT', dataType = 'int16') => ({ id, dataType, address: { area: 'DB', db: 1, offset, type } });
  assert.deepEqual(validateSettings({}, { tags: [t('a', 0, 'DINT', 'int32'), t('b', 2), t('c', 4)] }), ['tags a and b overlap (bytes 2..3)']);
  assert.deepEqual(validateSettings({ amq: 0 }, { tags: [t('a', 0), t('b', 0)] }), ['amq must be 1..16', 'tags a and b overlap (bytes 0..1)']);
});

test('addresses: area first, then the S7 type, then every field rule in the old order', () => {
  const tag = (address, dataType = 'float32') => ({ id: 'x', dataType, address });
  assert.deepEqual(addressErrors(tag({ area: 'DB', db: 1, offset: 4, type: 'REAL' })), []);
  assert.deepEqual(addressErrors(tag({ area: 'DB', db: '1', offset: '4', type: 'REAL', bit: '' })), []);
  assert.deepEqual(addressErrors(tag({ area: 'M', offset: 0, bit: 7, type: 'BOOL' }, 'bool')), []);
  assert.deepEqual(addressErrors(tag({ area: 'M', offset: 0, type: 'BOOL' }, 'bool')), []);
  assert.deepEqual(addressErrors(tag({ area: 'DB', db: 2, offset: 0, type: 'STRING', length: 20 }, 'string')), []);
  assert.deepEqual(addressErrors(tag({ area: 'T', offset: 3, type: 'TIMER' }, 'int32')), []);
  assert.deepEqual(addressErrors(tag({ area: 'SIM' })), []);
  assert.deepEqual(addressErrors(tag({ area: 'SIM', type: 'nonsense' })), []);
  assert.deepEqual(addressErrors({ id: 'x', dataType: 'bool' }), ['area must be one of DB, M, I, Q, PE, PA, T, C, SIM']);
  assert.deepEqual(addressErrors(tag({ area: 'X', type: 'nope' })), ['area must be one of DB, M, I, Q, PE, PA, T, C, SIM']);
  assert.deepEqual(addressErrors(tag({ area: 'DB', type: 'FLOAT' })), [
    'type must be one of BOOL, BYTE, USINT, SINT, CHAR, WORD, UINT, INT, DWORD, UDINT, DINT, REAL, LREAL, LINT, ULINT, LWORD, TIME, LTIME, TOD, LTOD, S5TIME, DATE, DT, DTL, STRING, WSTRING, TIMER, COUNTER, DATE_AND_TIME, TIME_OF_DAY'
  ]);
  assert.deepEqual(addressErrors(tag({ area: 'DB', type: 'toString' })).length, 1);
  assert.deepEqual(addressErrors(tag({ area: 'T', db: 0, offset: -1, type: 'STRING', bit: 3, length: 300 }, 'int16')), [
    'S7 type STRING needs core dataType string…, not int16',
    'offset must be an integer >= 0',
    'bit is only for BOOL',
    'length must be 1..254',
    'area T needs type TIMER (and TIMER needs area T)'
  ]);
  assert.deepEqual(addressErrors(tag({ area: 'DB', db: 70000, offset: 1.5, type: 'BOOL', bit: 8 }, 'int32')), [
    'S7 type BOOL needs core dataType bool…, not int32',
    'db must be 1..65535',
    'offset must be an integer >= 0',
    'bit must be 0..7'
  ]);
  assert.deepEqual(addressErrors(tag({ area: 'DB', offset: 0, type: 'INT' }, 'string')), [
    'S7 type INT needs core dataType int8 / int16 / int32 / int64…, not string',
    'db must be 1..65535'
  ]);
  assert.deepEqual(addressErrors(tag({ area: 'C', offset: 0, type: 'INT' }, 'int16')), ['area C needs type COUNTER (and COUNTER needs area C)']);
});

test('addresses: the running PLC checks (family, overlaps) come after the syntax', () => {
  const a = { id: 'a', dataType: 'int64', address: { area: 'DB', db: 1, offset: 0, type: 'LINT' } };
  const b = { id: 'b', dataType: 'int16', address: { area: 'DB', db: 1, offset: 6, type: 'INT' } };
  const bits = [{ id: 'm0', dataType: 'bool', address: { area: 'M', offset: 0, bit: 1, type: 'BOOL' } }, { id: 'm1', dataType: 'bool', address: { area: 'M', offset: 0, bit: 1, type: 'BOOL' } }];
  assert.deepEqual(validateAddress(a), []);
  assert.deepEqual(validateAddress(a, { family: () => '1200' }), ['LINT is not available on an S7-1200']);
  assert.deepEqual(validateAddress(a, { tags: () => [a, b] }), ['overlaps b (bytes 6..7)']);
  assert.deepEqual(validateAddress(a, { tags: () => [a, b], family: () => '1200' }), ['LINT is not available on an S7-1200', 'overlaps b (bytes 6..7)']);
  assert.deepEqual(validateAddress({ ...b, address: { ...b.address, db: 2 } }, { tags: () => [a] }), []);
  assert.deepEqual(validateAddress({ ...b, address: { ...b.address, area: 'PE', db: undefined } }, { tags: () => [{ ...a, address: { area: 'I', offset: 0, type: 'LINT' } }] }), ['overlaps a (bytes 6..7)']);
  assert.deepEqual(validateAddress(bits[0], { tags: () => bits }), ['overlaps m1 (same bits)']);
  /* a syntax error stops before the PLC checks */
  assert.deepEqual(validateAddress({ ...a, dataType: 'float32' }, { tags: () => [a, b], family: () => '1200' }), ['S7 type LINT needs core dataType int64…, not float32']);
  assert.deepEqual(validateAddress({ id: 's', dataType: 'bool', address: { area: 'SIM' } }, { tags: () => [a] }), []);
});
