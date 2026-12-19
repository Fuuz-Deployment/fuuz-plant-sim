/*
 * The Open Protocol flows (flows.mjs): the session, the keep-alive and the commands, against the simulator's own codec
 * (its frame builder is the reference for every frame), and then against the running simulator over a real socket: a
 * client that does only what the standard TCP Socket driver does (connect, hand each chunk to the session flow, write back
 * its answer; tcpWrite for the other two) gets started, subscribed, receives a tightening and has its commands accepted.
 *   node --test sims/fuuz/drivers/open-protocol/test/flows.test.mjs        (OP_PORT=4545 for the live test)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRequire } from 'node:module';
import { HANDSHAKE_JSONATA, COMMAND_JSONATA, handshakeFlow, keepAliveFlow, commandFlow, handshakeDeviceConfig, OP_DEVICE } from '../flows.mjs';
import { frame, start0002, result0061, accept0005 } from '../../../../.sims/openprotocol-torque/src/server/openprotocol.mjs';

const jsonata = createRequire(import.meta.url)('jsonata');
const session = jsonata(HANDSHAKE_JSONATA);
const run = value => session.evaluate({ data: { value }, metadata: {} });
const command = async p => ({ ...(await jsonata(COMMAND_JSONATA).evaluate(p)) });
const keepAliveFrame = () => jsonata(keepAliveFlow().nodes.find(n => n.id === 'write').data.requestTransform.data).evaluate({});
const b64 = s => Buffer.from(s, 'latin1').toString('base64');
const mids = s => (s || '').split('\u0000').filter(Boolean).map(f => f.replace(/^[\r\n]+/, '').slice(4, 8));
const RES = { cellId: 1, channelId: 1, controllerName: 'TQ-ST10', vin: 'V1', jobId: 0, pset: 1, batchSize: 1, batchCounter: 1, tighteningStatus: 1,
  torqueStatus: 1, angleStatus: 1, torqueMin: 1, torqueMax: 3, torqueTarget: 2, torque: 2, angleMin: 1, angleMax: 3, angleTarget: 2, angle: 2,
  timestamp: '2026-12-05:12:00:00', psetChangedAt: '2026-12-05:08:00:00', batchStatus: 1, tighteningId: 1 };

test('session: connect (missing, null or empty value) sends MID 0001; 0002 gets 0060; each 0061 gets 0062; others nothing', async () => {
  assert.equal(await run(null), frame(1), 'byte for byte the simulator\'s own MID 0001');
  assert.equal(await session.evaluate({ data: {}, metadata: {} }), frame(1), 'on the gateway the value arrives missing');
  assert.equal(await run(''), frame(1));
  assert.equal(await run(b64(start0002({ controllerName: 'TQ-ST10' }))), frame(60));
  assert.equal(await run(b64(result0061(RES))), frame(62));
  assert.equal(await run(b64(accept0005(60))), null);
  assert.equal(await run(b64(result0061(RES) + result0061({ ...RES, tighteningId: 2 }))), frame(62) + frame(62), 'two results in one chunk');
});

test('commands and keep-alive build the simulator\'s own frames', async () => {
  assert.deepEqual(await command({ command: 'disableTool' }), { mid: '0042', frame: frame(42) });
  assert.deepEqual(await command({ command: 'enableTool' }), { mid: '0043', frame: frame(43) });
  assert.deepEqual(await command({ command: 'selectPset', pset: 7 }), { mid: '0018', frame: frame(18, '007') });
  assert.deepEqual(await command({ command: 'batchSize', pset: 7, size: 4 }), { mid: '0019', frame: frame(19, '00704') });
  assert.deepEqual(await command({ mid: '19', data: '00712' }), { mid: '0019', frame: frame(19, '00712') });
  await assert.rejects(command({ command: 'explode' }), e => /command must be/.test(e.message));
  assert.equal(await keepAliveFrame(), frame(9999));
});

test('flow shapes: session and keep-alive are Edge flows on the gateway, the command flow is a System flow; all write to the device', () => {
  const h = handshakeFlow(), k = keepAliveFlow(), c = commandFlow({ deviceId: 'dev1' });
  assert.equal(h.header.dataFlowTypeId, 'Edge'); assert.equal(h.bindToGateway, true);
  assert.equal(k.header.dataFlowTypeId, 'Edge'); assert.equal(k.bindToGateway, true);
  assert.equal(c.header.dataFlowTypeId, 'System'); assert.equal(c.bindToGateway, false);
  for (const f of [h, k, c]) {
    const ids = new Set(f.nodes.map(n => n.id));
    for (const n of f.nodes) { for (const x of [...(n.data.nextNodes || []), ...(n.data.tryNextNodes || []), ...(n.data.catchNextNodes || [])]) { assert.ok(ids.has(x), `${f.id}: ${n.id} -> ${x}`); } }
    for (const n of f.nodes) { assert.equal(typeof n.logging, 'object', `${f.id}: ${n.id} logging is an object (the platform refuses a boolean)`); }
  }
  assert.equal(keepAliveFlow().nodes.filter(n => n.id === 'try' || n.id.startsWith('wait')).length, 6, 'every 10 s: the minute plus five delays, into one try');
  const w = c.nodes.find(n => n.id === 'write').data;
  assert.equal(w.deviceIdTransform, '"dev1"'); assert.equal(w.functionIdTransform, '"tcpWrite"');
  assert.equal(keepAliveFlow().nodes.find(n => n.id === 'write').data.deviceIdTransform, JSON.stringify(OP_DEVICE));
  assert.deepEqual(handshakeDeviceConfig('host.docker.internal'), { host: 'host.docker.internal', port: 4545, dataFlowId: h.id, writeOnConnect: true });
});

test('against the simulator: a driver-like client is started, subscribed, kept alive, commanded and receives a tightening', async t => {
  const port = +(process.env.OP_PORT || 0);
  if (!port) { t.skip('set OP_PORT to a running openprotocol-torque (4545, published by the installer)'); return; }
  const sock = net.connect(port, process.env.OP_HOST || '127.0.0.1');
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  const seen = [];
  let commanded = false;
  const got = new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('no MID 0061 and command answers within 30 s; seen ' + seen.join(','))), 30000);
    sock.on('data', async d => {
      seen.push(...mids(d.toString('latin1')));
      const answer = await run(d.toString('base64'));
      if (answer) { sock.write(answer); }
      if (seen.includes('0005') && !commanded) {
        commanded = true;
        /* enableTool is harmless on a running station; keep-alive is echoed */
        sock.write((await command({ command: 'enableTool' })).frame);
        sock.write(await keepAliveFrame());
      }
      if (seen.includes('0061') && seen.includes('9999') && seen.filter(m => m === '0005').length >= 2) { clearTimeout(timer); res(); }
    });
  });
  sock.write(await run(null));
  try { await got; } finally { sock.destroy(); }
  assert.ok(seen.includes('0002') && seen.includes('0061') && seen.includes('9999'), seen.join(','));
});

test('recovery and edge cases: a session that never started is started; split frames are not misread; bad commands fail', async () => {
  const { error0004 } = await import('../../../../.sims/openprotocol-torque/src/server/openprotocol.mjs');
  /* the keep-alive's MID 0060 on a session that never started: 0004 not started (97) -> start it */
  assert.equal(await run(b64(error0004(60, 97))), frame(1));
  assert.equal(await run(b64(error0004(62, 97))), frame(1));
  /* a live session: "subscription exists" is ignored, and so is a refused 0001 (no loop) */
  assert.equal(await run(b64(error0004(60, 9))), null);
  assert.equal(await run(b64(error0004(1, 96))), null);
  /* a 0061 split across two chunks: neither half is a frame, so nothing is answered for either (no false 0060 or 0062) */
  const r = result0061(RES);
  for (const cut of [10, 30, 128, 136, 159, 166]) {
    if (cut >= r.length) { continue; }
    assert.equal(await run(b64(r.slice(0, cut))), null, `head of a split at ${cut}`);
    assert.equal(await run(b64(r.slice(cut))), null, `tail of a split at ${cut}`);
  }
  assert.equal(await run(b64('\u0000')), null, 'nothing but a NUL: null, not undefined');
  assert.equal(await run(b64('junk')), null);
  /* commands: out of range or not whole numbers are refused, never truncated into another valid value */
  for (const bad of [{ command: 'selectPset', pset: 1007 }, { command: 'selectPset', pset: 7.5 }, { command: 'selectPset', pset: -7 },
    { command: 'selectPset' }, { command: 'selectPset', pset: 'abc' }, { command: 'batchSize', pset: 7, size: 100 }, { command: 'batchSize', pset: 7 },
    { mid: 10000 }, { mid: '19', data: 704 }, { mid: '19', data: 'é' }]) {
    await assert.rejects(command(bad), e => /must be/.test(e.message), JSON.stringify(bad));
  }
  assert.deepEqual(await command({ command: 'selectPset', pset: '12' }), { mid: '0018', frame: frame(18, '012') }, 'digits as text are fine');
  assert.deepEqual(await command({ mid: 43 }), { mid: '0043', frame: frame(43) });
  /* keep-alive: the minute sends 0060, the delays 9999; no gap over everyS, whatever everyS */
  const k = keepAliveFlow();
  assert.equal(await jsonata(k.nodes.find(n => n.id === 'writeSub').data.requestTransform.data).evaluate({}), frame(60));
  for (const s of [5, 7, 10, 11, 13, 14]) {
    const waits = keepAliveFlow({ everyS: s }).nodes.filter(n => n.id.startsWith('wait')).length;
    assert.ok(60 - waits * s <= s, `everyS ${s}: last gap ${60 - waits * s} s`);
  }
  assert.throws(() => keepAliveFlow({ everyS: 20 }), /under 15/);
});
