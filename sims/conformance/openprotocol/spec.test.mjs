/*
 * Open Protocol spec conformance: the torque simulator (sims/apps/openprotocol-torque), its codec
 * (src/server/openprotocol.mjs) and the Fuuz side's copies of it (the flows in sims/fuuz/drivers/open-protocol/flows.mjs
 * and the dashboards' MID 0061 decoder in sims/fuuz/native/decode.js and sims/fuuz/dashboards/page.js) against the
 * Atlas Copco Open Protocol documents.
 *
 *   cd sims/conformance/openprotocol && node --test spec.test.mjs
 *
 * No dependencies: the sim starts in-process and is spoken to over raw TCP. Two optional checks SKIP with a reason:
 * agreement with node-open-protocol's error-code table (needs `npm install` here) and the SHA-256 of the cached
 * Atlas Copco PDFs (needs them in sims/conformance/.cache/openprotocol/).
 *
 * SOURCES. The documents are copyrighted by Atlas Copco Industrial Technique AB and are not vendored; only the facts
 * checked are encoded below, each with its citation.
 *   [APX] "Open Protocol — Appendix for Power Focus 6000", Appendix Specification release 2.8 Rev. 2, valid from
 *         PF6000 2.8.14. Official: servaid.atlascopco.com document 10268853.
 *   [MTF] "Open Protocol MT Focus 6000", Printed Matter No. 9839 0732 01, publication date 2026-04-22.
 *         Official: servaid.atlascopco.com document 28551388. Product supplement to the base spec.
 *   [OPS] "Open Protocol Specification", Atlas Copco Industrial Technique AB, 9836 4415 01 (the base spec; the PF6000
 *         appendix and MT Focus supplement build on it). Atlas Copco does not publish it on a public official URL
 *         (it is distributed through Atlas Copco's customer portal), so it was NOT downloaded for this suite. Facts
 *         marked [OPS] are cited by the spec's own chapter for that MID (the spec is organized one chapter per MID,
 *         stable across releases) and, where node-open-protocol (an independent implementation of R 2.8.0) encodes the
 *         same fact, the optional test below checks that the two agree.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { main } from '../../apps/openprotocol-torque/src/main.mjs';
import * as codec from '../../apps/openprotocol-torque/src/server/openprotocol.mjs';
import { HANDSHAKE_JSONATA, COMMAND_JSONATA, keepAliveFlow } from '../../fuuz/drivers/open-protocol/flows.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
/* the dashboards' Open Protocol helper (ES5, inside each decoder's closure): cut it out of decode.js and run it alone */
const OP_HELPER = file => { const src = fs.readFileSync(path.join(HERE, '..', '..', 'fuuz', file), 'utf8'); return src.slice(src.indexOf('var OP_B64'), src.indexOf('function opResult')); };
const decoder = vm.runInNewContext(OP_HELPER('native/decode.js') + '({ op0061: op0061, opFrames: opFrames })', { Math, String });
const jsonata = require('jsonata');

export const SOURCES = {
  APX: { title: 'Open Protocol Appendix for Power Focus 6000, release 2.8 Rev. 2', url: 'https://servaid.atlascopco.com/AssertWeb/en-US/AtlasCopco/Document/10268853/GetFile',
    cache: 'atlascopco-op-appendix-pf6000-r2.8rev2.pdf', sha256: '4d7d9eef9b98fb57ba2f4b1a5566f193808056535a52bd0bb2ea8edc04a8809c' },
  MTF: { title: 'Open Protocol MT Focus 6000, 9839 0732 01 (2026-04-22)', url: 'https://servaid.atlascopco.com/AssertWeb/en-US/AtlasCopco/Document/28551388/DownloadConvertedFileAsPdf',
    cache: 'atlascopco-op-mtfocus6000-9839073201.pdf', sha256: 'cce608eb27a7f80cc259cd86c168da7ecc666ef149e287c58a2c632819f1f4c8' },
  OPS: { title: 'Open Protocol Specification, 9836 4415 01 (base spec)', url: null }
};

/* ---------------------------------------------------------------------------------------------------------------
 * The header: 20 bytes, every field ASCII. Offsets are 0-based byte offsets from the start of the message.
 * Message = header + data + one NUL (0x00); the length field counts header + data, not the NUL.
 *   cite: [OPS] "Header" (message structure chapter); [MTF] "Communication" (the Ethernet example
 *         "002000010060" + eight spaces + $00 = a 20-byte MID 0001 header, then NUL) and "Special MT Focus 6000
 *         considerations, general" ("The message header length field expresses length in bytes").
 * ------------------------------------------------------------------------------------------------------------- */
export const HEADER = [
  /* field       offset len  type   justification / blank handling                                range           cite */
  ['length',        0,  4, 'num', 'zero-padded; header + data in bytes, NUL excluded',            [20, 9999],     '[OPS] Header; [MTF] Communication, general'],
  ['mid',           4,  4, 'num', 'zero-padded',                                                  [1, 9999],      '[OPS] Header; [MTF] Communication'],
  ['revision',      8,  3, 'num', 'zero-padded; three spaces or 000 = revision 1',                [0, 999],       '[OPS] Header'],
  ['noAck',        11,  1, 'num', '0 or space = acknowledge wanted, 1 = no acknowledge',          [0, 1],         '[OPS] Header'],
  ['station',      12,  2, 'num', 'zero-padded; spaces = 1',                                      [0, 99],        '[OPS] Header'],
  ['spindle',      14,  2, 'num', 'zero-padded; spaces = 1',                                      [0, 99],        '[OPS] Header'],
  ['sequence',     16,  2, 'sp',  'link-level sequence number; spaces when link level is not used', null,         '[OPS] Header, Link level acknowledgement; [MTF] Communication (not used: spaces)'],
  ['parts',        18,  1, 'sp',  'number of message parts; space when not used',                null,           '[OPS] Header'],
  ['part',         19,  1, 'sp',  'message part number; space when not used',                     null,           '[OPS] Header']
];
export const HEADER_LEN = 20;
export const MTF_EXAMPLE_0001 = '002000010060' + ' '.repeat(8) + '\u0000';     /* [MTF] Communication, Ethernet example */

/* ---------------------------------------------------------------------------------------------------------------
 * Every MID and revision the simulator sends (tx) or accepts (rx). Data parameters: [parameter id or null for an
 * unnumbered field, key, offset of the value (0-based, from message start), length, type, justification, range].
 * Types: num = ASCII digits, zero-padded on the left; str = ASCII, left-justified, padded with spaces on the right.
 * ------------------------------------------------------------------------------------------------------------- */
const num = (lo, hi) => [lo, hi];
const t100 = 'torque in Nm x 100 as an integer';
const P0061 = [
  ['01', 'cellId', 4, 'num', num(0, 9999)], ['02', 'channelId', 2, 'num', num(0, 20)], ['03', 'controllerName', 25, 'str'], ['04', 'vin', 25, 'str'],
  ['05', 'jobId', 2, 'num', num(0, 99)], ['06', 'pset', 3, 'num', num(0, 999)], ['07', 'batchSize', 4, 'num', num(0, 9999)], ['08', 'batchCounter', 4, 'num', num(0, 9999)],
  ['09', 'tighteningStatus', 1, 'num', num(0, 1), '0 = NOK, 1 = OK'], ['10', 'torqueStatus', 1, 'num', num(0, 2), '0 = low, 1 = OK, 2 = high'],
  ['11', 'angleStatus', 1, 'num', num(0, 2), '0 = low, 1 = OK, 2 = high'],
  ['12', 'torqueMin', 6, 'num', num(0, 999999), t100], ['13', 'torqueMax', 6, 'num', num(0, 999999), t100], ['14', 'torqueTarget', 6, 'num', num(0, 999999), t100],
  ['15', 'torque', 6, 'num', num(0, 999999), t100],
  ['16', 'angleMin', 5, 'num', num(0, 99999), 'degrees'], ['17', 'angleMax', 5, 'num', num(0, 99999), 'degrees'], ['18', 'angleTarget', 5, 'num', num(0, 99999), 'degrees'],
  ['19', 'angle', 5, 'num', num(0, 99999), 'degrees'],
  ['20', 'timestamp', 19, 'ts'], ['21', 'psetChangedAt', 19, 'ts'],
  ['22', 'batchStatus', 1, 'num', num(0, 2), '0 = NOK, 1 = OK, 2 = batch not used'], ['23', 'tighteningId', 10, 'num', num(0, 4294967295)]
];
/* lay a list of [id, key, len, type, range, note] out from offset 20, two id characters before each value */
function layout(params) {
  let off = HEADER_LEN;
  return params.map(([id, key, len, type, range = null, note = '']) => {
    const p = { id, key, idOffset: id ? off : null, offset: id ? off + 2 : off, len, type, range, note };
    off = p.offset + len;
    return p;
  });
}
const endOf = ps => (ps.length ? ps[ps.length - 1].offset + ps[ps.length - 1].len : HEADER_LEN);

export const MIDS = [
  /* mid, rev, dir, name, data parameters, cite */
  { mid: 1, rev: 1, dir: 'rx', name: 'Communication start', params: [], cite: '[OPS] MID 0001; [APX] 2.1 Table 1 (PF6000: rev 0-6); [MTF] Communication (example)' },
  { mid: 2, rev: 1, dir: 'tx', name: 'Communication start acknowledge',
    params: layout([['01', 'cellId', 4, 'num', num(0, 9999)], ['02', 'channelId', 2, 'num', num(0, 20)], ['03', 'controllerName', 25, 'str']]),
    cite: '[OPS] MID 0002 revision 1 (cell id, channel id, controller name); [APX] 2.1 Table 1 (PF6000: rev 0-6)' },
  { mid: 3, rev: 1, dir: 'rx', name: 'Communication stop', params: [], cite: '[OPS] MID 0003; [APX] 2.1 Table 1 (rev 1)' },
  { mid: 4, rev: 1, dir: 'tx', name: 'Command error',
    params: layout([[null, 'failedMid', 4, 'num', num(1, 9999)], [null, 'errorCode', 2, 'num', num(0, 99)]]),
    cite: '[OPS] MID 0004 revision 1 (MID of the failed request, error code); [APX] 2.1 Table 1 (rev 1)' },
  { mid: 5, rev: 1, dir: 'tx', name: 'Command accepted', params: layout([[null, 'acceptedMid', 4, 'num', num(1, 9999)]]),
    cite: '[OPS] MID 0005 revision 1 (MID of the accepted request); [APX] 2.1 Table 1 (rev 1)' },
  { mid: 18, rev: 1, dir: 'rx', name: 'Select parameter set', params: layout([[null, 'pset', 3, 'num', num(0, 999)]]),
    cite: '[OPS] MID 0018 revision 1; [APX] 2.1 Table 1 (rev 1), 2.5' },
  { mid: 19, rev: 1, dir: 'rx', name: 'Set parameter set batch size', params: layout([[null, 'pset', 3, 'num', num(0, 999)], [null, 'batchSize', 2, 'num', num(0, 99)]]),
    cite: '[OPS] MID 0019 revision 1 (batch size 2 digits; 4 digits from revision 2); [APX] 2.1 Table 1 (rev 1), 2.6' },
  { mid: 42, rev: 1, dir: 'rx', name: 'Disable tool', params: [], cite: '[OPS] MID 0042; [APX] 2.1 Table 1 (rev 1)' },
  { mid: 43, rev: 1, dir: 'rx', name: 'Enable tool', params: [], cite: '[OPS] MID 0043; [APX] 2.1 Table 1 (rev 1)' },
  { mid: 60, rev: 1, dir: 'rx', name: 'Last tightening result data subscribe', params: [], cite: '[OPS] MID 0060; [APX] 2.1 Table 1 (PF6000: rev 0-8)' },
  { mid: 61, rev: 1, dir: 'tx', name: 'Last tightening result data', params: layout(P0061),
    cite: '[OPS] MID 0061 revision 1 (23 parameters; torques x 100; time stamps YYYY-MM-DD:HH:MM:SS); [APX] 2.1 Table 1 (PF6000: rev 0-8, partly), 2.5 (pset id = tightening-menu index)' },
  { mid: 62, rev: 1, dir: 'rx', name: 'Last tightening result data acknowledge', params: [], cite: '[OPS] MID 0062 (no reply); [APX] 2.1 Table 1 (rev 0-8)' },
  { mid: 63, rev: 1, dir: 'rx', name: 'Last tightening result data unsubscribe', params: [], cite: '[OPS] MID 0063; [APX] 2.1 Table 1 (rev 0-8)' },
  { mid: 9999, rev: 1, dir: 'both', name: 'Keep alive', params: [], cite: '[OPS] MID 9999 (controller mirrors it; 15 s timeout); [APX] 2.1 Table 1; [MTF] Notes on mid 9999 (15 s)' }
];
for (const m of MIDS) { m.length = endOf(m.params); }
/* data lengths the spec fixes: 0002 rev 1 = 57, 0004 = 26, 0005 = 24, 0061 rev 1 = 231 (all [OPS] for that MID) */
const EXPECTED_LENGTH = { 1: 20, 2: 57, 3: 20, 4: 26, 5: 24, 18: 23, 19: 25, 42: 20, 43: 20, 60: 20, 61: 231, 62: 20, 63: 20, 9999: 20 };

/* MID 0004 error codes the simulator uses or the tests rely on */
export const ERROR_CODES = {
  1: { text: 'Invalid data', cite: '[OPS] MID 0004 error codes' },
  2: { text: 'Parameter set ID not present', cite: '[OPS] MID 0004 error codes' },
  3: { text: 'Parameter set can not be set', cite: '[APX] 2.5 ("MID 0004, status 03")' },
  9: { text: 'Last tightening result subscription already exists', cite: '[OPS] MID 0004 error codes; MID 0060' },
  10: { text: 'Last tightening result subscription does not exist', cite: '[OPS] MID 0004 error codes; MID 0063' },
  20: { text: 'Job can not be set', cite: '[APX] 2.7 ("MID 0004, status 20 - Job can not be set")' },
  79: { text: 'Command failed', cite: '[APX] 2.6 (MID 0019 for an unknown pset: "MID 0004 with status 79"); [OPS] error codes' },
  96: { text: 'Client already connected', cite: '[OPS] MID 0004 error codes; MID 0001' },
  97: { text: 'MID revision unsupported', cite: '[OPS] MID 0004 error codes' },
  99: { text: 'Unknown MID', cite: '[OPS] MID 0004 error codes' }
};

/* ---------------------------------------------------------------------------------------------------------------
 * Validators
 * ------------------------------------------------------------------------------------------------------------- */
const TS = /^\d{4}-\d{2}-\d{2}:\d{2}:\d{2}:\d{2}$/;   /* [OPS] MID 0061 parameters 20 / 21 */

/* one message as bytes (latin1 string), NUL included; returns the parsed header. The sim always writes digits in the
   header; lenient accepts the blanks the spec allows from other senders (revision, no-ack, station, spindle). */
const BLANK_DEFAULT = { revision: 1, noAck: 0, station: 1, spindle: 1 };
function checkFrame(msg, ctx = '', { lenient = false } = {}) {
  assert.equal(msg.at(-1), '\u0000', `${ctx}: ends with NUL`);
  assert.equal(msg.indexOf('\u0000'), msg.length - 1, `${ctx}: exactly one NUL, at the end`);
  const body = msg.slice(0, -1);
  assert.ok(body.length >= HEADER_LEN, `${ctx}: at least a 20-byte header`);
  assert.equal(Buffer.byteLength(body, 'latin1'), body.length, `${ctx}: single-byte characters`);
  const h = {};
  for (const [field, off, len, type, , range] of HEADER) {
    const raw = body.slice(off, off + len);
    if (type === 'num' && lenient && field in BLANK_DEFAULT && raw === ' '.repeat(len)) {
      h[field] = BLANK_DEFAULT[field];
    } else if (type === 'num') {
      assert.match(raw, new RegExp(`^\\d{${len}}$`), `${ctx}: header ${field} "${raw}" is ${len} ASCII digits`);
      h[field] = +raw;
      if (range) { assert.ok(h[field] >= range[0] && h[field] <= range[1], `${ctx}: header ${field} ${h[field]} in ${range}`); }
    } else {
      assert.equal(raw, ' '.repeat(len), `${ctx}: header ${field} is spaces (no link-level acknowledging)`);
    }
  }
  assert.equal(h.length, body.length, `${ctx}: length field ${h.length} = header + data bytes ${body.length}`);
  h.data = body.slice(HEADER_LEN);
  h.body = body;
  return h;
}

/* check a frame's data against the MID table entry; returns the decoded values */
function checkData(h, ctx = '') {
  const spec = MIDS.find(m => m.mid === h.mid && (m.dir === 'tx' || m.dir === 'both'));
  assert.ok(spec, `${ctx}: MID ${h.mid} is in the table of MIDs the sim sends`);
  assert.equal(h.revision, spec.rev, `${ctx}: MID ${h.mid} sent as revision ${spec.rev}`);
  assert.equal(h.length, spec.length, `${ctx}: MID ${h.mid} rev ${spec.rev} is ${spec.length} bytes`);
  const out = {};
  for (const p of spec.params) {
    if (p.id) { assert.equal(h.body.slice(p.idOffset, p.idOffset + 2), p.id, `${ctx}: parameter id ${p.id} at byte ${p.idOffset}`); }
    const raw = h.body.slice(p.offset, p.offset + p.len);
    assert.equal(raw.length, p.len, `${ctx}: ${p.key} is ${p.len} bytes`);
    if (p.type === 'num') {
      assert.match(raw, new RegExp(`^\\d{${p.len}}$`), `${ctx}: ${p.key} "${raw}" is ${p.len} digits, zero-padded`);
      out[p.key] = +raw;
      if (p.range) { assert.ok(out[p.key] >= p.range[0] && out[p.key] <= p.range[1], `${ctx}: ${p.key} ${out[p.key]} in [${p.range}]`); }
    } else if (p.type === 'ts') {
      assert.match(raw, TS, `${ctx}: ${p.key} "${raw}" is YYYY-MM-DD:HH:MM:SS`);
      out[p.key] = raw;
    } else {
      assert.match(raw, /^[\x20-\x7e]*$/, `${ctx}: ${p.key} is printable ASCII`);
      assert.doesNotMatch(raw, /^ +\S/, `${ctx}: ${p.key} "${raw}" is left-justified`);
      out[p.key] = raw.trimEnd();
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------------------------------------------
 * The table itself
 * ------------------------------------------------------------------------------------------------------------- */
test('table: header fields tile the 20 bytes; MID lengths match the lengths the spec fixes', () => {
  let off = 0;
  for (const [field, o, len] of HEADER) { assert.equal(o, off, `header ${field} at ${off}`); off += len; }
  assert.equal(off, HEADER_LEN);
  for (const m of MIDS) { assert.equal(m.length, EXPECTED_LENGTH[m.mid], `MID ${m.mid} rev ${m.rev} length`); }
  assert.equal(MIDS.find(m => m.mid === 61).params.length, 23, 'MID 0061 rev 1 has 23 parameters');
});

test('[MTF] the Ethernet example of MID 0001 parses with the header table', () => {
  const h = checkFrame(MTF_EXAMPLE_0001, 'MTF example', { lenient: true });
  assert.deepEqual([h.length, h.mid, h.revision, h.noAck, h.station, h.spindle], [20, 1, 6, 0, 1, 1]);
});

/* ---------------------------------------------------------------------------------------------------------------
 * The codec and the Fuuz side's copies, offline
 * ------------------------------------------------------------------------------------------------------------- */
const SAMPLE = { cellId: 12, channelId: 3, controllerName: 'TQ-ST10', vin: '1FTFW1E50PFA00417', jobId: 7, pset: 42, batchSize: 4, batchCounter: 2,
  tighteningStatus: 0, torqueStatus: 2, angleStatus: 0, torqueMin: 18, torqueMax: 22, torqueTarget: 20, torque: 22.71, angleMin: 30, angleMax: 90,
  angleTarget: 60, angle: 21, timestamp: '2026-11-30:10:00:00', psetChangedAt: '2026-11-30:06:00:00', batchStatus: 0, tighteningId: 1234567 };

test('codec: every frame it builds has the spec header, length and NUL (sim defaults: rev 001, ack wanted, station / spindle 01)', () => {
  for (const msg of [codec.frame(1), codec.frame(9999), codec.start0002({ cellId: 1, channelId: 1, controllerName: 'X' }), codec.error0004(60, 9), codec.accept0005(60), codec.result0061(SAMPLE)]) {
    const h = checkFrame(msg, msg.slice(4, 8));
    assert.deepEqual([h.revision, h.noAck, h.station, h.spindle], [1, 0, 1, 1]);
  }
});

test('codec: MID 0002, 0004, 0005 and 0061 rev 1 encode byte-for-byte to the table', () => {
  assert.deepEqual(checkData(checkFrame(codec.start0002({ cellId: 7, channelId: 2, controllerName: 'TQ-ST10' }))), { cellId: 7, channelId: 2, controllerName: 'TQ-ST10' });
  assert.equal(codec.start0002({ cellId: 7, channelId: 2, controllerName: 'TQ-ST10' }).slice(20, -1), '010007' + '0202' + '03' + 'TQ-ST10'.padEnd(25, ' '));
  assert.deepEqual(checkData(checkFrame(codec.error0004(60, 9))), { failedMid: 60, errorCode: 9 });
  assert.deepEqual(checkData(checkFrame(codec.accept0005(18))), { acceptedMid: 18 });
  const d = checkData(checkFrame(codec.result0061(SAMPLE)));
  assert.equal(d.torque, 2271, 'torque 22.71 Nm sent as 002271 (x 100)');
  assert.equal(d.torqueMin, 1800);
  assert.equal(d.controllerName, 'TQ-ST10');
  assert.equal(d.tighteningId, 1234567);
  /* over-long strings are cut to the field, never shifting later parameters */
  checkData(checkFrame(codec.result0061({ ...SAMPLE, vin: 'V'.repeat(40), controllerName: 'C'.repeat(40) })));
});

test('codec: the header parser applies the spec\'s blank rules (revision / station / spindle spaces = 1)', () => {
  const h = codec.parseHeader('00200060' + '   ' + ' ' + '  ' + '  ' + '    ');
  assert.deepEqual([h.length, h.mid, h.rev, h.noAck, h.station, h.spindle], [20, '0060', 1, false, 1, 1]);
  assert.equal(codec.parseHeader('002000600000000000    ').rev, 1, 'revision 000 = 1');
  assert.equal(codec.parseHeader(MTF_EXAMPLE_0001.slice(0, -1)).rev, 6);
});

test('codec: the error-code constants mean what the spec says', () => {
  const want = { CLIENT_ALREADY_CONNECTED: 96, SUBSCRIPTION_EXISTS: 9, SUBSCRIPTION_MISSING: 10, UNKNOWN_MID: 99, PSET_UNKNOWN: 2, TOOL_DISABLED: 79, INVALID_DATA: 1, REVISION_UNSUPPORTED: 97 };
  for (const [k, v] of Object.entries(want)) { assert.equal(codec.ERR[k], v, `ERR.${k} = ${v} (${ERROR_CODES[v].text}, ${ERROR_CODES[v].cite})`); }
});

test('codec: "not started" has no spec error code; the sim answers 97, which the spec defines as MID revision unsupported',
  { todo: '[OPS] defines no MID 0004 code for a request before MID 0001; 97 is "MID revision unsupported" and makes revision-negotiating clients downgrade. Behavior left unchanged pending a decision.' }, () => {
    assert.notEqual(codec.ERR.NOT_STARTED, 97);
  });

test('Fuuz copies: the dashboards MID 0061 decoder agrees with the spec table; the flows build spec frames', async () => {
  assert.equal(OP_HELPER('native/decode.js'), OP_HELPER('dashboards/page.js'), 'the two decoders carry the same helper');
  const spec61 = MIDS.find(m => m.mid === 61).params;
  const raw = codec.result0061(SAMPLE);
  const r = decoder.op0061(raw.slice(20, -1));
  for (const p of spec61) { assert.equal(r[p.key], SAMPLE[p.key], `decoder reads ${p.key} (parameter ${p.id})`); }
  /* the decoder checks each parameter id at its table offset: a frame with one id wrong is refused */
  const bad = raw.slice(20, -1).split('');
  const p15 = spec61.find(p => p.id === '15');
  bad.splice(p15.idOffset - 20, 2, '9', '9');
  assert.equal(decoder.op0061(bad.join('')), null, 'parameter 15 wrong');
  const b64 = s => Buffer.from(s, 'latin1').toString('base64');
  const session = v => jsonata(HANDSHAKE_JSONATA).evaluate({ data: { value: v } });
  const sent = [await session(null), await session(b64(codec.start0002({ controllerName: 'X' }))), await session(b64(raw)),
    await jsonata(keepAliveFlow().nodes.find(n => n.id === 'write').data.requestTransform.data).evaluate({})];
  for (const [msg, mid] of sent.map((m, i) => [m, [1, 60, 62, 9999][i]])) {
    const h = checkFrame(msg, `flow ${mid}`);
    assert.deepEqual([h.mid, h.revision, h.length], [mid, 1, 20]);
  }
  const cmd = (await jsonata(COMMAND_JSONATA).evaluate({ command: 'selectPset', pset: 7 })).frame;
  assert.equal(checkFrame(cmd, 'flow 0018').length, EXPECTED_LENGTH[18]);
});

/* ---------------------------------------------------------------------------------------------------------------
 * The running simulator over raw TCP
 * ------------------------------------------------------------------------------------------------------------- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opspec-'));
let sim;
before(async () => { sim = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0 }); });
after(async () => { await sim.server.close(); await sim.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

/* a raw client: write exact bytes, receive every message exactly as sent (NUL included) */
function rawClient() {
  const s = net.connect(sim.server.port, '127.0.0.1');
  let buf = Buffer.alloc(0);
  const inbox = [], waiters = [];
  s.on('data', d => {
    buf = Buffer.concat([buf, d]);
    let i;
    while ((i = buf.indexOf(0)) >= 0) {
      const msg = buf.subarray(0, i + 1).toString('latin1'); buf = buf.subarray(i + 1);
      const w = waiters.shift();
      if (w) { clearTimeout(w.t); w.res(msg); } else { inbox.push(msg); }
    }
  });
  s.on('error', () => {});
  const ready = new Promise(r => s.once('connect', r));
  const next = (ms = 3000) => inbox.length ? Promise.resolve(inbox.shift()) : new Promise(res => { const w = { res, t: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); res(null); }, ms) }; waiters.push(w); });
  /* header with explicit revision text (3 chars) */
  const send = (mid, data = '', rev = '001') => s.write(String(20 + data.length).padStart(4, '0') + String(mid).padStart(4, '0') + rev + '0' + '01' + '01' + '    ' + data + '\u0000', 'latin1');
  return { ready, next, send, raw: t => s.write(t, 'latin1'), close: () => s.destroy() };
}
/* send, then check the one reply against the spec and return it decoded */
async function exchange(c, mid, data, rev, ctx) {
  c.send(mid, data, rev);
  const msg = await c.next();
  assert.ok(msg, `${ctx}: a reply`);
  const h = checkFrame(msg, ctx);
  return { h, d: checkData(h, ctx) };
}
const expectError = async (c, mid, data, rev, code, ctx) => {
  const { h, d } = await exchange(c, mid, data, rev, ctx);
  assert.equal(h.mid, 4, `${ctx}: MID 0004`);
  assert.deepEqual(d, { failedMid: mid, errorCode: code }, `${ctx}: error ${code} (${ERROR_CODES[code].text}; ${ERROR_CODES[code].cite})`);
};
const expectAccept = async (c, mid, data, ctx) => {
  const { h, d } = await exchange(c, mid, data, '001', ctx);
  assert.equal(h.mid, 5, `${ctx}: MID 0005`);
  assert.equal(d.acceptedMid, mid);
};

test('sim: session start — MID 0001 in an unsupported revision gets 0004/97; blank revision gets 0002 rev 1 byte-for-byte; a second start gets 96', async () => {
  const c = rawClient();
  await c.ready;
  /* the MT Focus example asks for revision 6; the sim implements 0002 rev 1 only */
  c.raw(MTF_EXAMPLE_0001);
  let msg = await c.next();
  let d = checkData(checkFrame(msg, '0001 rev 6'), '0001 rev 6');
  assert.deepEqual(d, { failedMid: 1, errorCode: 97 }, '0001 rev 6 -> 0004 error 97 MID revision unsupported ([OPS] error codes)');
  /* a request before MID 0001 is refused with a well-formed MID 0004 for that MID (the code is the todo above) */
  const early = await exchange(c, 60, '', '001', '0060 before start');
  assert.deepEqual([early.h.mid, early.d.failedMid], [4, 60]);
  const { h, d: start } = await exchange(c, 1, '', '   ', '0001 blank rev');
  assert.equal(h.mid, 2);
  assert.equal(start.controllerName, 'TQ-ST10');
  assert.equal(h.body.slice(20), '01' + String(start.cellId).padStart(4, '0') + '02' + String(start.channelId).padStart(2, '0') + '03' + 'TQ-ST10'.padEnd(25, ' '));
  await expectError(c, 1, '', '001', 96, 'second 0001');
  /* keep alive: the controller mirrors MID 9999, header only */
  const ka = await exchange(c, 9999, '', '001', '9999');
  assert.deepEqual([ka.h.mid, ka.h.length], [9999, 20]);
  await expectAccept(c, 3, '', '0003 stop');
  c.close();
});

test('sim: subscription — 0060 → 0005; duplicate → 0004/09; 0061 rev 1 byte-for-byte; 0062 gets no reply; 0063 → 0005; again → 0004/10; rev 2 → 0004/97', async () => {
  const c = rawClient();
  await c.ready;
  await exchange(c, 1, '', '001', 'start');
  await expectError(c, 60, '', '002', 97, '0060 rev 2');
  await expectAccept(c, 60, '', '0060');
  await expectError(c, 60, '', '001', 9, 'duplicate 0060');
  sim.server.tighten();
  const msg = await c.next();
  const h = checkFrame(msg, '0061');
  const r = checkData(h, '0061');
  assert.equal(h.mid, 61);
  assert.equal(r.controllerName, 'TQ-ST10');
  assert.ok(r.tighteningId >= 1);
  assert.equal(r.tighteningStatus, r.torqueStatus === 1 && r.angleStatus === 1 ? 1 : 0, 'tightening OK only when torque and angle are OK');
  assert.deepEqual(codec.parse0061(h.data).tighteningId, r.tighteningId);
  c.send(62);
  assert.equal(await c.next(400), null, '0062 is not answered ([OPS] MID 0062)');
  await expectAccept(c, 63, '', '0063');
  await expectError(c, 63, '', '001', 10, '0063 without a subscription');
  c.close();
});

test('sim: commands — 0018 / 0019 / 0042 / 0043 → 0005; bad 0019 data → 0004/01; unknown MID → 0004/99; rev 2 of a command → 0004/97', async () => {
  const c = rawClient();
  await c.ready;
  await exchange(c, 1, '', '001', 'start');
  await expectAccept(c, 18, '007', '0018 pset 7');
  await expectAccept(c, 19, '00705', '0019 pset 7 batch 5');
  await expectError(c, 19, '007ab', '001', 1, '0019 with a non-numeric batch size');
  await expectError(c, 18, '007', '002', 97, '0018 rev 2');
  await expectAccept(c, 42, '', '0042');
  await expectAccept(c, 43, '', '0043');
  await expectError(c, 123, '', '001', 99, 'MID 0123 (not implemented)');
  await expectAccept(c, 18, '001', '0018 pset 1');
  c.close();
});

/* ---------------------------------------------------------------------------------------------------------------
 * Optional checks
 * ------------------------------------------------------------------------------------------------------------- */
let nop = null;
try { nop = require('node-open-protocol/src/constants.json'); } catch { /* not installed */ }
test('[OPS] error-code texts agree with node-open-protocol (an independent R 2.8.0 implementation)',
  { skip: nop ? false : 'node-open-protocol is not installed: run `npm install` in sims/conformance/openprotocol' }, () => {
    for (const [code, { text }] of Object.entries(ERROR_CODES)) {
      const theirs = nop.ERROR[String(code).padStart(2, '0')];
      assert.ok(theirs && theirs.toLowerCase().includes(text.toLowerCase().slice(0, 18)), `code ${code}: ours "${text}", theirs "${theirs}"`);
    }
  });

const CACHE = path.join(HERE, '..', '.cache', 'openprotocol');
for (const k of ['APX', 'MTF']) {
  const f = path.join(CACHE, SOURCES[k].cache);
  test(`[${k}] the cached source matches the recorded SHA-256`, { skip: fs.existsSync(f) ? false : `${SOURCES[k].cache} is not cached: download ${SOURCES[k].url} to sims/conformance/.cache/openprotocol/` }, () => {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'), SOURCES[k].sha256);
  });
}
