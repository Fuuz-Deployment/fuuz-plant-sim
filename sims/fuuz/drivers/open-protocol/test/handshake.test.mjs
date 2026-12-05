/*
 * The Open Protocol handshake flow (handshake.mjs) against the simulator's own frames, and then against the running
 * simulator logic over a real socket: a client that does only what the standard TCP Socket driver does (connect, hand
 * each chunk to the flow, write back its answer) gets started, subscribed and receives a tightening.
 *   node --test sims/fuuz/drivers/open-protocol/test/handshake.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRequire } from 'node:module';
import { HANDSHAKE_JSONATA, handshakeFlow, handshakeDeviceConfig } from '../handshake.mjs';
import { start0002, result0061, accept0005 } from '../../../../apps/openprotocol-torque/src/server/openprotocol.mjs';

const jsonata = createRequire(import.meta.url)('jsonata');
const expr = jsonata(HANDSHAKE_JSONATA);
const run = value => expr.evaluate({ data: { value }, metadata: {} });
const b64 = s => Buffer.from(s, 'latin1').toString('base64');
const mids = s => (s || '').split('\u0000').filter(Boolean).map(f => f.slice(4, 8));
const RES = { cellId: 1, channelId: 1, controllerName: 'TQ-ST10', vin: 'V1', jobId: 0, pset: 1, batchSize: 1, batchCounter: 1, tighteningStatus: 1,
  torqueStatus: 1, angleStatus: 1, torqueMin: 1, torqueMax: 3, torqueTarget: 2, torque: 2, angleMin: 1, angleMax: 3, angleTarget: 2, angle: 2,
  timestamp: '2026-12-05:12:00:00', psetChangedAt: '2026-12-05:08:00:00', batchStatus: 1, tighteningId: 1 };

test('connect sends MID 0001; the start acknowledge gets MID 0060; each result gets MID 0062; others get nothing', async () => {
  const start = await run(null);
  assert.deepEqual(mids(start), ['0001']);
  assert.equal(start.length, 21, '20-character header and NUL');
  /* on the gateway the connect call's null value can arrive missing or empty: still a connect */
  assert.deepEqual(mids(await expr.evaluate({ data: {}, metadata: {} })), ['0001']);
  assert.deepEqual(mids(await run('')), ['0001']);
  assert.deepEqual(mids(await run(b64(start0002({ controllerName: 'TQ-ST10' })))), ['0060']);
  assert.deepEqual(mids(await run(b64(result0061(RES)))), ['0062']);
  assert.equal(await run(b64(accept0005(60))), null);
  assert.deepEqual(mids(await run(b64(result0061(RES) + result0061({ ...RES, tighteningId: 2 })))), ['0062', '0062'], 'two results in one chunk');
});

test('the flow is an Edge flow bound to the gateway; the device names it', () => {
  const f = handshakeFlow();
  assert.equal(f.header.dataFlowTypeId, 'Edge');
  assert.equal(f.bindToGateway, true);
  assert.deepEqual(handshakeDeviceConfig('172.30.0.101'), { host: '172.30.0.101', port: 4545, dataFlowId: f.id, writeOnConnect: true });
});

test('against the simulator: a driver-like client is started, subscribed and receives a tightening', async t => {
  const port = +(process.env.OP_PORT || 0);
  if (!port) { t.skip('set OP_PORT to a running openprotocol-torque (4545 on plant-floor, published as 4545 by the installer)'); return; }
  const sock = net.connect(port, process.env.OP_HOST || '127.0.0.1');
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  const seen = [];
  const got = new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('no MID 0061 within 30 s; seen ' + seen.join(','))), 30000);
    sock.on('data', async d => {
      seen.push(...mids(d.toString('latin1')));
      const answer = await run(d.toString('base64'));
      if (answer) { sock.write(answer); }
      if (seen.includes('0061')) { clearTimeout(timer); res(); }
    });
  });
  sock.write(await run(null));
  try { await got; } finally { sock.destroy(); }
  assert.ok(seen.includes('0002') && seen.includes('0005') && seen.includes('0061'), seen.join(','));
});
