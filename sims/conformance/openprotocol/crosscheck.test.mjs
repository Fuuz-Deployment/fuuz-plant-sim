/*
 * Cross-check: the Open Protocol torque simulator (sims/apps/openprotocol-torque) against an INDEPENDENT client library,
 * node-open-protocol (Smart-Tech / ST-One, GPL-3.0, implements Open Protocol R 2.8.0). Our simulator and our gateway
 * driver share one hand-written encoder / decoder; this test checks them against someone else's reading of the spec.
 *
 *   cd sims/conformance/openprotocol && npm install && node --test crosscheck.test.mjs
 *
 * Without `npm install` here (node_modules/node-open-protocol missing) every test SKIPS with that reason.
 *
 * This folder is not a workspace and is never copied into an image: the GPL library is a test tool here, not shipped.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { main } from '../../.sims/openprotocol-torque/src/main.mjs';
import { result0061, split, parseHeader } from '../../.sims/openprotocol-torque/src/server/openprotocol.mjs';

const require = createRequire(import.meta.url);
let openProtocol = null;
try { openProtocol = require('node-open-protocol'); } catch { /* not installed: every test skips */ }
const SKIP = openProtocol ? false : 'node-open-protocol is not installed: run `npm install` in sims/conformance/openprotocol';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-'));
let sim, base;

before(async () => {
  if (SKIP) { return; }
  sim = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0 });
  base = `http://127.0.0.1:${sim.port}`;
});
after(async () => { if (!SKIP) { await sim.server.close(); await sim.shutdown(); } fs.rmSync(tmp, { recursive: true, force: true }); });

const connect = (opts = {}) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('no MID 0002 within 10 s')), 10000);
  const op = openProtocol.createClient(sim.server.port, '127.0.0.1', { linkLayerActivate: false, keepAlive: 2000, ...opts }, data => { clearTimeout(t); res({ op, data }); });
  op.on('error', e => { clearTimeout(t); rej(e); });
});
const close = op => new Promise(r => { try { op.close(() => r()); } catch { r(); } setTimeout(r, 500); });
const tags = async () => Object.fromEntries((await (await fetch(base + '/api/tags')).json()).map(t => [t.id, t.value]));

test('the library starts a session: MID 0002 parses with our cell, channel and controller name', { skip: SKIP }, async () => {
  const { op, data } = await connect();
  assert.equal(data.mid, 2);
  assert.equal(data.payload.cellID, 1);
  assert.equal(data.payload.channelID, 1);
  assert.equal(String(data.payload.controllerName).trim(), 'TQ-ST10');
  await close(op);
});

test('subscribe to last tightening; a pushed MID 0061 parses to the values the simulator wrote to its tags', { skip: SKIP }, async () => {
  const { op } = await connect();
  await op.subscribe('lastTightening');
  const got = new Promise(r => op.once('lastTightening', r));
  sim.server.tighten();
  const m = await got;
  const p = m.payload;
  const t = await tags();
  assert.equal(m.mid, 61);
  assert.equal(p.tighteningID, t.TighteningId);
  /* the library converts the transmitted Nm x 100 back to Nm, as we do */
  assert.ok(Math.abs(p.torque - t.LastTorque) < 0.011, `torque ${p.torque} vs ${t.LastTorque}`);
  assert.equal(p.angle, t.LastAngle);
  assert.equal(p.torqueMinLimit, t.TorqueMin);
  assert.equal(p.torqueMaxLimit, t.TorqueMax);
  assert.equal(p.torqueFinalTarget, t.TorqueTarget);
  assert.equal(p.torqueControllerName, 'TQ-ST10');
  assert.equal(p.angleMin, t.AngleMin);
  assert.equal(p.angleMax, t.AngleMax);
  assert.equal(p.finalAngleTarget, t.AngleTarget);
  assert.equal(p.parameterSetID, t.Pset);
  assert.equal(p.batchSize, t.BatchSize);
  assert.equal(p.batchCounter, t.BatchCounter);
  assert.equal(String(p.numberVIN).trim(), t.VIN);
  /* the library names the codes (OK / NOK, LOW / OK / HIGH) and keeps the raw digit in _field */
  assert.equal(p.tighteningStatus, t.TighteningStatus);
  assert.equal(p.torqueStatus, t.TorqueStatus.toUpperCase());
  assert.equal(p.angleStatus, t.AngleStatus.toUpperCase());
  await op.unsubscribe('lastTightening');
  await close(op);
});

test('commands the library sends are accepted: select pset (MID 0018), disable / enable tool (0042 / 0043)', { skip: SKIP }, async () => {
  const { op } = await connect();
  await op.command('selectPset', { payload: { parameterSetID: 3 } });
  assert.equal((await tags()).Pset, 3);
  await op.command('disableTool');
  assert.equal((await tags()).ToolEnabled, false);
  await op.command('enableTool');
  assert.equal((await tags()).ToolEnabled, true);
  await op.command('selectPset', { payload: { parameterSetID: 1 } });
  await close(op);
});

test('the library\'s own MID 0061 parser reads every field our encoder writes', { skip: SKIP }, () => {
  const r = { cellId: 12, channelId: 3, controllerName: 'TQ-ST10', vin: '1FTFW1E50PFA00417', jobId: 7, pset: 42, batchSize: 4, batchCounter: 2,
    tighteningStatus: 0, torqueStatus: 2, angleStatus: 0, torqueMin: 18, torqueMax: 22, torqueTarget: 20, torque: 22.71, angleMin: 30, angleMax: 90,
    angleTarget: 60, angle: 21, timestamp: '2026-11-30:10:00:00', psetChangedAt: '2026-11-30:06:00:00', batchStatus: 0, tighteningId: 1234567 };
  const raw = split(result0061(r)).messages[0];
  const h = parseHeader(raw);
  const mid0061 = require('node-open-protocol/src/mid/0061.js');
  const msg = { mid: 61, revision: 1, payload: Buffer.from(h.data, 'latin1') };
  let p = null, err = null;
  mid0061.parser(msg, {}, (e, data) => { err = e; p = data && data.payload; });
  assert.equal(err, null);
  assert.equal(p.cellID, 12);
  assert.equal(p.channelID, 3);
  assert.equal(String(p.numberVIN).trim(), r.vin);
  assert.equal(p.torqueControllerName, 'TQ-ST10');
  assert.equal(p.jobID, 7);
  assert.equal(p.parameterSetID, 42);
  assert.equal(p.batchSize, 4);
  assert.equal(p.batchCounter, 2);
  assert.equal(p.tighteningStatus, 'NOK');
  assert.equal(p._tighteningStatus, 0);
  assert.equal(p.torqueStatus, 'HIGH');
  assert.equal(p.angleStatus, 'LOW');
  assert.equal(p._torqueStatus, 2);
  assert.equal(p._angleStatus, 0);
  assert.equal(p.torque, 22.71);
  assert.equal(p.torqueMinLimit, 18);
  assert.equal(p.torqueMaxLimit, 22);
  assert.equal(p.torqueFinalTarget, 20);
  assert.equal(p.angleMin, 30);
  assert.equal(p.finalAngleTarget, 60);
  assert.equal(p.timeStamp, r.timestamp);
  assert.equal(p.timeLastChange, r.psetChangedAt);
  assert.equal(p.angle, 21);
  assert.equal(p.batchStatus, 'NOK');
  assert.equal(p.tighteningID, 1234567);
});

test('with the library defaults (Link Layer auto-negotiation) the session still starts and results arrive', { skip: SKIP }, async () => {
  const { op } = await connect({ linkLayerActivate: undefined });
  await op.subscribe('lastTightening');
  const got = new Promise(r => op.once('lastTightening', r));
  sim.server.tighten();
  const m = await got;
  assert.equal(m.mid, 61);
  assert.ok(m.payload.tighteningID > 0);
  await close(op);
});
