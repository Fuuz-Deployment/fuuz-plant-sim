/*
 * The persona facts against the Omron documents they are taken from (PROTOCOL.md §1-§4). The tables are
 * typed in here from the manuals, independently of src/, so a change to either side shows up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { OMRON_TYPES, encodeWords, decodeWords, parseAt } from '../src/omron/types.mjs';
import { validateSettings, validateAddress } from '../src/main.mjs';

const preset = id => JSON.parse(fs.readFileSync(new URL(`../presets/${id}.json`, import.meta.url), 'utf8'));

/* W588-E1-13 §6-2-2 p.6-6 "Data Type of Variables Published to the OPC UA Client" */
const W588_TYPES = {
  BOOL: 'Boolean', SINT: 'SByte', USINT: 'Byte', BYTE: 'Byte', INT: 'Int16', UINT: 'UInt16', WORD: 'UInt16', DINT: 'Int32', UDINT: 'UInt32', DWORD: 'UInt32',
  LINT: 'Int64', ULINT: 'UInt64', LWORD: 'UInt64', REAL: 'Float', LREAL: 'Double', TIME: 'Double', STRING: 'String',
  DATE_AND_TIME: 'DateTime', DATE: 'DateTime', TIME_OF_DAY: 'DateTime', ENUM: 'Int32'
};

test('W588 §6-2-2: every Omron data type maps to the OPC UA type of the manual table', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(OMRON_TYPES).map(([k, v]) => [k, v.ua])), W588_TYPES);
});

test('personas: CPU model, unit version, OPC UA availability (W588 §1-2-1, W501-E1-49 App. A-20/A-21)', () => {
  const nx = preset('omron-nx102-9000'), nj = preset('omron-nj501-1500'), p2 = preset('omron-nx1p2-9024dt'), cp = preset('omron-cp2e-n30dt');
  assert.deepEqual([nx.device.identity.model, nx.device.identity.unitVersion, nx.settings.opcua], ['NX102-9000', '1.68', true]);   /* NX102 OPC UA from 1.30 */
  assert.deepEqual([nj.device.identity.model, nj.device.identity.unitVersion, nj.settings.opcua], ['NJ501-1500', '1.67', true]);   /* NJ501 OPC UA from 1.17 */
  assert.ok(+nx.device.identity.unitVersion >= 1.30 && +nj.device.identity.unitVersion >= 1.17);
  assert.deepEqual([p2.device.identity.model, p2.device.identity.unitVersion, p2.settings.opcua], ['NX1P2-9024DT', '1.64', false]);   /* NX1P2 not in W588 §1-2-1 */
  assert.deepEqual([cp.device.identity.model, cp.settings.opcua], ['CP2E-N30DT-D', false]);
  assert.match(validateSettings({ family: 'NX1P2', opcua: true }).join(), /no OPC UA server/);
  assert.match(validateSettings({ family: 'CP2E', opcua: true }).join(), /no OPC UA server/);
});

test('W588 p.1-4/1-5 limits and §3-2-6 security defaults on the OPC UA personas', () => {
  for (const id of ['omron-nx102-9000', 'omron-nj501-1500']) {
    const s = preset(id).settings;
    assert.deepEqual([s.maxSessions, s.maxSubscriptions, s.maxMonitoredItems], [5, 100, 2000], id);
    assert.deepEqual([...s.securityPolicies].sort(), ['Aes128Sha256RsaOaep', 'Aes256Sha256RsaPss', 'Basic256Sha256'], id);
    assert.deepEqual([...s.securityModes].sort(), ['Sign', 'SignAndEncrypt'], id);
    assert.equal(s.anonymous, false, 'anonymous login: Prohibit');
    assert.equal(s.anonymousRole, 'Observer', 'anonymous = Observer from NJ501 1.62 / NX102 1.63');
    assert.ok(s.users.length <= 20);
  }
  /* W588 p.3-27: user names 4-32 alphanumerics, passwords 8-32, reserved names */
  assert.match(validateSettings({ users: [{ name: 'abc', password: 'longenough', role: 'Operator' }] }).join(), /4-32/);
  assert.match(validateSettings({ users: [{ name: 'Operator', password: 'longenough', role: 'Operator' }] }).join(), /reserved/);
  assert.match(validateSettings({ users: [{ name: 'abcd', password: 'short', role: 'Operator' }] }).join(), /8-32/);
  assert.deepEqual(validateSettings({ users: [{ name: 'abcd', password: 'longenough', role: 'Maintainer' }] }), []);
});

test('memory areas: NJ/NX102 D0-D32767 W0-W511 (W501 §6-3-8), NX1P2 D0-D15999, CP2E N-type D0-D16383 W0-W127 (W614 §5-1-3)', () => {
  const s = id => preset(id).settings;
  assert.deepEqual([s('omron-nx102-9000').dmWords, s('omron-nx102-9000').wrWords], [32768, 512]);
  assert.deepEqual([s('omron-nj501-1500').dmWords, s('omron-nj501-1500').wrWords], [32768, 512]);
  assert.equal(s('omron-nx1p2-9024dt').dmWords, 16000);
  assert.deepEqual([s('omron-cp2e-n30dt').dmWords, s('omron-cp2e-n30dt').wrWords], [16384, 128]);
  assert.equal(s('omron-cp2e-n30dt').maxConnections, 3, 'CP2E socket services: three ports (W614 §15-5-1)');
  /* every AT address of the shared program fits the smallest persona */
  const cp = preset('omron-cp2e-n30dt');
  for (const t of cp.tags) { assert.deepEqual(validateAddress(t, { tags: cp.tags.filter(o => o.id !== t.id), settings: cp.settings }), [], t.id); }
});

test('word order: 32-bit values lower word at the lower address (W614 App. A-1-13 "S+1 | S")', () => {
  assert.deepEqual(encodeWords('DINT', 0x12345678), [0x5678, 0x1234]);
  assert.deepEqual(encodeWords('UDINT', 70000), [70000 & 0xFFFF, 1]);
  assert.deepEqual(encodeWords('REAL', 1), [0x0000, 0x3F80]);
  assert.equal(decodeWords('REAL', [0x0000, 0x3F80]), 1);
  assert.equal(decodeWords('DINT', [0xFFFF, 0xFFFF]), -1);
  assert.equal(decodeWords('LREAL', encodeWords('LREAL', 18342.5)), 18342.5);
  assert.deepEqual(parseAt('W3.07'), { area: 'W', word: 3, bit: 7 });
  assert.deepEqual(parseAt('%D100'), { area: 'D', word: 100, bit: null });
  assert.equal(parseAt('W3.16'), null);
});
