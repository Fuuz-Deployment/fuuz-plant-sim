/*
 * Open Protocol wire checks: the torque simulator (sims/apps/openprotocol-torque), its codec
 * (src/server/openprotocol.mjs) and the Fuuz side's copies of it (the flows in sims/fuuz/drivers/open-protocol/flows.mjs
 * and the dashboards' MID 0061 decoder in sims/fuuz/native/decode.js and sims/fuuz/dashboards/page.js) agree with each
 * other, and the running simulator answers as the codec says.
 *
 *   cd sims/conformance/openprotocol && node --test wire.test.mjs
 *
 * The codec is the one reference here; crosscheck.test.mjs checks it against an independent implementation
 * (node-open-protocol). One optional check below also uses that library (needs `npm install` here) and SKIPS without it.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { main } from '../../.sims/openprotocol-torque/src/main.mjs';
import * as codec from '../../.sims/openprotocol-torque/src/server/openprotocol.mjs';
import { HANDSHAKE_JSONATA, COMMAND_JSONATA, keepAliveFlow } from '../../fuuz/drivers/open-protocol/flows.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
/* the dashboards' Open Protocol helper (ES5, inside each decoder's closure): cut it out of decode.js and run it alone */
const OP_HELPER = file => { const src = fs.readFileSync(path.join(HERE, '..', '..', 'fuuz', file), 'utf8'); return src.slice(src.indexOf('var OP_B64'), src.indexOf('function opResult')); };
const decoder = vm.runInNewContext(OP_HELPER('native/decode.js') + '({ op0061: op0061, opFrames: opFrames })', { Math, String });
const jsonata = require('jsonata');

const HEADER_LEN = 20;

/* one message as bytes (latin1 string), NUL included: the frame shape the codec writes (4-digit length counting
   everything but the NUL, 4-digit MID, 3-digit revision, no-ack flag, station, spindle, four spaces). Returns the header. */
function checkFrame(msg, ctx = '') {
  assert.equal(msg.at(-1), '\u0000', `${ctx}: ends with NUL`);
  assert.equal(msg.indexOf('\u0000'), msg.length - 1, `${ctx}: exactly one NUL, at the end`);
  const body = msg.slice(0, -1);
  assert.ok(body.length >= HEADER_LEN, `${ctx}: at least a 20-byte header`);
  assert.match(body.slice(0, 16), /^\d{16}$/, `${ctx}: length, MID, revision, no-ack, station, spindle are digits`);
  assert.equal(body.slice(16, 20), '    ', `${ctx}: four spaces close the header`);
  const h = codec.parseHeader(body);
  assert.equal(h.length, body.length, `${ctx}: length field ${h.length} = header + data bytes ${body.length}`);
  return { ...h, mid: +h.mid, data: body.slice(HEADER_LEN), body };
}
/* the short replies' data fields, as the codec writes them */
const d0004 = h => ({ failedMid: +h.data.slice(0, 4), errorCode: +h.data.slice(4, 6) });
const d0005 = h => ({ acceptedMid: +h.data.slice(0, 4) });
const d0002 = h => {
  const m = /^01(\d{4})02(\d{2})03(.{25})$/.exec(h.data);
  assert.ok(m, `MID 0002 data "${h.data}" is 01 cell, 02 channel, 03 name`);
  return { cellId: +m[1], channelId: +m[2], controllerName: m[3].trimEnd() };
};
/* the byte offset of each MID 0061 parameter id, laid out from the codec's own field list */
const OFFSETS_0061 = (() => { let off = HEADER_LEN; return Object.fromEntries(codec.MID0061_FIELDS.map(([id, , w]) => { const o = off; off += 2 + w; return [id, o]; })); })();

/* ---------------------------------------------------------------------------------------------------------------
 * The codec and the Fuuz side's copies, offline
 * ------------------------------------------------------------------------------------------------------------- */
const SAMPLE = { cellId: 12, channelId: 3, controllerName: 'TQ-ST10', vin: '1FTFW1E50PFA00417', jobId: 7, pset: 42, batchSize: 4, batchCounter: 2,
  tighteningStatus: 0, torqueStatus: 2, angleStatus: 0, torqueMin: 18, torqueMax: 22, torqueTarget: 20, torque: 22.71, angleMin: 30, angleMax: 90,
  angleTarget: 60, angle: 21, timestamp: '2026-11-30:10:00:00', psetChangedAt: '2026-11-30:06:00:00', batchStatus: 0, tighteningId: 1234567 };

test('codec: every frame it builds is well formed (rev 001, ack wanted, station / spindle 01)', () => {
  for (const msg of [codec.frame(1), codec.frame(9999), codec.start0002({ cellId: 1, channelId: 1, controllerName: 'X' }), codec.error0004(60, 9), codec.accept0005(60), codec.result0061(SAMPLE)]) {
    const h = checkFrame(msg, msg.slice(4, 8));
    assert.deepEqual([h.rev, h.noAck, h.station, h.spindle], [1, false, 1, 1]);
  }
});

test('codec: MID 0002, 0004, 0005 and 0061 round-trip; MID 0061 holds every field at a fixed width', () => {
  assert.deepEqual(d0002(checkFrame(codec.start0002({ cellId: 7, channelId: 2, controllerName: 'TQ-ST10' }))), { cellId: 7, channelId: 2, controllerName: 'TQ-ST10' });
  assert.deepEqual(d0004(checkFrame(codec.error0004(60, 9))), { failedMid: 60, errorCode: 9 });
  assert.deepEqual(d0005(checkFrame(codec.accept0005(18))), { acceptedMid: 18 });
  const h = checkFrame(codec.result0061(SAMPLE));
  assert.equal(h.length, HEADER_LEN + codec.MID0061_FIELDS.reduce((n, [, , w]) => n + 2 + w, 0));
  for (const [id] of codec.MID0061_FIELDS) { assert.equal(h.body.slice(OFFSETS_0061[id], OFFSETS_0061[id] + 2), id, `parameter id ${id} at byte ${OFFSETS_0061[id]}`); }
  const d = codec.parse0061(h.data);
  for (const k of Object.keys(SAMPLE)) { assert.equal(d[k], SAMPLE[k], `0061 ${k}`); }
  assert.equal(h.body.slice(OFFSETS_0061['15'] + 2, OFFSETS_0061['15'] + 8), '002271', 'torque 22.71 Nm sent as 002271 (x 100)');
  /* over-long strings are cut to the field, never shifting later parameters */
  const long = checkFrame(codec.result0061({ ...SAMPLE, vin: 'V'.repeat(40), controllerName: 'C'.repeat(40) }));
  assert.equal(long.length, h.length);
  assert.equal(codec.parse0061(long.data).tighteningId, SAMPLE.tighteningId);
});

test('codec: the header parser reads blank revision / station / spindle as 1, and revision 000 as 1', () => {
  const h = codec.parseHeader('00200060' + '   ' + ' ' + '  ' + '  ' + '    ');
  assert.deepEqual([h.length, h.mid, h.rev, h.noAck, h.station, h.spindle], [20, '0060', 1, false, 1, 1]);
  assert.equal(codec.parseHeader('002000600000000000    ').rev, 1, 'revision 000 = 1');
  assert.equal(codec.parseHeader('002000010060000000    ').rev, 6);
});

test('codec: "not started" shares code 97 with "revision unsupported"',
  { todo: 'Open Protocol has no MID 0004 code for a request before MID 0001; 97 means "MID revision unsupported" and makes revision-negotiating clients downgrade. Behavior left unchanged pending a decision.' }, () => {
    assert.notEqual(codec.ERR.NOT_STARTED, codec.ERR.REVISION_UNSUPPORTED);
  });

test('Fuuz copies: the dashboards MID 0061 decoder agrees with the codec; the flows build well-formed frames', async () => {
  assert.equal(OP_HELPER('native/decode.js'), OP_HELPER('dashboards/page.js'), 'the two decoders carry the same helper');
  const raw = codec.result0061(SAMPLE);
  const r = decoder.op0061(raw.slice(20, -1));
  for (const [id, key] of codec.MID0061_FIELDS) { assert.equal(r[key], SAMPLE[key], `decoder reads ${key} (parameter ${id})`); }
  /* the decoder checks each parameter id at its offset: a frame with one id wrong is refused */
  const bad = raw.slice(20, -1).split('');
  bad.splice(OFFSETS_0061['15'] - 20, 2, '9', '9');
  assert.equal(decoder.op0061(bad.join('')), null, 'parameter 15 wrong');
  const b64 = s => Buffer.from(s, 'latin1').toString('base64');
  const session = v => jsonata(HANDSHAKE_JSONATA).evaluate({ data: { value: v } });
  const sent = [await session(null), await session(b64(codec.start0002({ controllerName: 'X' }))), await session(b64(raw)),
    await jsonata(keepAliveFlow().nodes.find(n => n.id === 'write').data.requestTransform.data).evaluate({})];
  for (const [msg, mid] of sent.map((m, i) => [m, [1, 60, 62, 9999][i]])) {
    const h = checkFrame(msg, `flow ${mid}`);
    assert.deepEqual([h.mid, h.rev, h.length], [mid, 1, 20]);
    assert.equal(msg, codec.frame(mid), `flow ${mid} byte-for-byte as the codec builds it`);
  }
  const cmd = (await jsonata(COMMAND_JSONATA).evaluate({ command: 'selectPset', pset: 7 })).frame;
  assert.equal(cmd, codec.frame(18, '007'), 'flow 0018 byte-for-byte as the codec builds it');
});

/* ---------------------------------------------------------------------------------------------------------------
 * The running simulator over raw TCP
 * ------------------------------------------------------------------------------------------------------------- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opwire-'));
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
async function exchange(c, mid, data, rev, ctx) {
  c.send(mid, data, rev);
  const msg = await c.next();
  assert.ok(msg, `${ctx}: a reply`);
  return checkFrame(msg, ctx);
}
const expectError = async (c, mid, data, rev, code, ctx) => {
  const h = await exchange(c, mid, data, rev, ctx);
  assert.equal(h.mid, 4, `${ctx}: MID 0004`);
  assert.deepEqual(d0004(h), { failedMid: mid, errorCode: code }, `${ctx}: error ${code}`);
};
const expectAccept = async (c, mid, data, ctx) => {
  const h = await exchange(c, mid, data, '001', ctx);
  assert.equal(h.mid, 5, `${ctx}: MID 0005`);
  assert.equal(d0005(h).acceptedMid, mid);
};

test('sim: session start — MID 0001 rev 6 gets 0004/97; blank revision gets 0002 rev 1; a second start gets 96', async () => {
  const c = rawClient();
  await c.ready;
  /* a client asking for a newer revision than the sim implements (rev 1 only) */
  await expectError(c, 1, '', '006', codec.ERR.REVISION_UNSUPPORTED, '0001 rev 6');
  /* a request before MID 0001 is refused with a well-formed MID 0004 for that MID (the code is the todo above) */
  const early = await exchange(c, 60, '', '001', '0060 before start');
  assert.deepEqual([early.mid, d0004(early).failedMid], [4, 60]);
  const h = await exchange(c, 1, '', '   ', '0001 blank rev');
  assert.equal(h.mid, 2);
  const start = d0002(h);
  assert.equal(start.controllerName, 'TQ-ST10');
  assert.equal(h.body, codec.start0002(start).slice(0, -1), '0002 as the codec builds it');
  await expectError(c, 1, '', '001', codec.ERR.CLIENT_ALREADY_CONNECTED, 'second 0001');
  /* keep alive: the controller mirrors MID 9999, header only */
  const ka = await exchange(c, 9999, '', '001', '9999');
  assert.deepEqual([ka.mid, ka.length], [9999, 20]);
  await expectAccept(c, 3, '', '0003 stop');
  c.close();
});

test('sim: subscription — 0060 → 0005; duplicate → 0004/09; 0061 pushed; 0062 gets no reply; 0063 → 0005; again → 0004/10; rev 2 → 0004/97', async () => {
  const c = rawClient();
  await c.ready;
  await exchange(c, 1, '', '001', 'start');
  await expectError(c, 60, '', '002', codec.ERR.REVISION_UNSUPPORTED, '0060 rev 2');
  await expectAccept(c, 60, '', '0060');
  await expectError(c, 60, '', '001', codec.ERR.SUBSCRIPTION_EXISTS, 'duplicate 0060');
  sim.server.tighten();
  const h = checkFrame(await c.next(), '0061');
  assert.equal(h.mid, 61);
  const r = codec.parse0061(h.data);
  assert.equal(r.controllerName, 'TQ-ST10');
  assert.ok(r.tighteningId >= 1);
  assert.equal(r.tighteningStatus, r.torqueStatus === 1 && r.angleStatus === 1 ? 1 : 0, 'tightening OK only when torque and angle are OK');
  assert.match(r.timestamp, /^\d{4}-\d{2}-\d{2}:\d{2}:\d{2}:\d{2}$/);
  c.send(62);
  assert.equal(await c.next(400), null, '0062 is not answered');
  await expectAccept(c, 63, '', '0063');
  await expectError(c, 63, '', '001', codec.ERR.SUBSCRIPTION_MISSING, '0063 without a subscription');
  c.close();
});

test('sim: commands — 0018 / 0019 / 0042 / 0043 → 0005; bad 0019 data → 0004/01; unknown MID → 0004/99; rev 2 of a command → 0004/97', async () => {
  const c = rawClient();
  await c.ready;
  await exchange(c, 1, '', '001', 'start');
  await expectAccept(c, 18, '007', '0018 pset 7');
  await expectAccept(c, 19, '00705', '0019 pset 7 batch 5');
  await expectError(c, 19, '007ab', '001', codec.ERR.INVALID_DATA, '0019 with a non-numeric batch size');
  await expectError(c, 18, '007', '002', codec.ERR.REVISION_UNSUPPORTED, '0018 rev 2');
  await expectAccept(c, 42, '', '0042');
  await expectAccept(c, 43, '', '0043');
  await expectError(c, 123, '', '001', codec.ERR.UNKNOWN_MID, 'MID 0123 (not implemented)');
  await expectAccept(c, 18, '001', '0018 pset 1');
  c.close();
});

/* ---------------------------------------------------------------------------------------------------------------
 * Optional: the codec's error codes mean the same in an independent implementation
 * ------------------------------------------------------------------------------------------------------------- */
let nop = null;
try { nop = require('node-open-protocol/src/constants.json'); } catch { /* not installed */ }
test('error codes the sim uses mean the same in node-open-protocol',
  { skip: nop ? false : 'node-open-protocol is not installed: run `npm install` in sims/conformance/openprotocol' }, () => {
    const want = { CLIENT_ALREADY_CONNECTED: /already connected/i, SUBSCRIPTION_EXISTS: /subscription already exists/i, SUBSCRIPTION_MISSING: /subscription does not exist/i,
      UNKNOWN_MID: /unknown mid/i, PSET_UNKNOWN: /parameter set id not present/i, INVALID_DATA: /invalid data/i, REVISION_UNSUPPORTED: /revision unsupported/i };
    for (const [k, re] of Object.entries(want)) {
      const theirs = nop.ERROR[String(codec.ERR[k]).padStart(2, '0')];
      assert.match(String(theirs), re, `ERR.${k} = ${codec.ERR[k]}: theirs "${theirs}"`);
    }
  });
