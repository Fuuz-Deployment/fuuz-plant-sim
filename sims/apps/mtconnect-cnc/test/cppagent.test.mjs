/*
 * The real cppagent path (FANUC lathe preset): SHDR adapter → mtcagent → our HTTP front. Runs when the
 * cppagent binary (mtconnect/agent 2.8) is installed at MTCAGENT_BIN (default /usr/bin/mtcagent); skipped
 * otherwise, where the Node agent serves every preset (haas-agent.test.mjs, shdr.test.mjs).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cppagentAvailable } from '../src/mtc/cppagent.mjs';
import { startApp, get, api, sleep, observations, header, parser } from './lib.mjs';

const skip = cppagentAvailable() ? false : `cppagent is not installed (MTCAGENT_BIN, default /usr/bin/mtcagent)`;
let app, U, A;

before(async () => {
  if (skip) { return; }
  app = await startApp('fanuc-0i-tf-lathe', { backend: 'cppagent' });
  U = app.ui; A = app.agentUrl;
  for (let i = 0; i < 60; i++) { try { const r = await get(A + '/current', { timeout: 1000 }); if (r.status === 200 && /dataItemId="avail"[^>]*>AVAILABLE</.test(r.text)) { break; } } catch { /* starting */ } await sleep(500); }
});
after(async () => { if (app) { await app.stop(); } });

test('cppagent serves the FANUC lathe (schema 2.0, Agent device, live values)', { skip }, async () => {
  const p = await get(A + '/probe');
  assert.equal(p.status, 200);
  const dev = parser.parse(p.text).MTConnectDevices;
  assert.match(p.text, /MTConnectDevices:2\.0/);
  assert.ok(dev.Devices.Agent, 'cppagent 2.x Agent device');
  assert.equal(dev.Devices.Device[0].name, 'LATHE-01');
  assert.equal(dev.Header.sender, 'fanuc-mtc-pc');
  const c = await get(A + '/current');
  const obs = observations(c.xml);
  assert.equal(obs.find(o => o.id === 'avail').text, 'AVAILABLE');
  assert.equal(obs.find(o => o.id === 'execution').text, 'ACTIVE');
  assert.ok(/^-?\d/.test(obs.find(o => o.id === 'Xact').text));
});

test('alarm → Fault nativeCode 500; adapter drop → UNAVAILABLE; rename → new instanceId', { skip }, async () => {
  await api(U, 'POST', '/api/alarms/OT0500/raise', {});
  await sleep(1500);
  let obs = observations((await get(A + '/current')).xml);
  const f = obs.find(o => o.id === 'Xtravel');
  assert.equal(f.el, 'Fault');
  assert.equal(f.nativeCode, '500');
  await api(U, 'POST', '/api/alarms/OT0500/clear', {});
  const fl = await api(U, 'POST', '/api/faults', { target: 'device', type: 'commLoss' });
  await sleep(1500);
  obs = observations((await get(A + '/current')).xml);
  assert.equal(obs.find(o => o.id === 'avail').text, 'UNAVAILABLE');
  await api(U, 'DELETE', '/api/faults/' + fl.id);
  await sleep(2500);
  obs = observations((await get(A + '/current')).xml);
  assert.equal(obs.find(o => o.id === 'avail').text, 'AVAILABLE');
  const i0 = header((await get(A + '/current')).xml).instanceId;
  await api(U, 'PUT', '/api/device', { name: 'LATHE-02' });
  let i1 = i0;
  for (let i = 0; i < 30 && i1 === i0; i++) { await sleep(500); try { i1 = header((await get(A + '/current', { timeout: 1000 })).xml).instanceId; } catch { /* restarting */ } }
  assert.notEqual(i1, i0);
  assert.equal((await get(A + '/LATHE-02/current')).status, 200);
});
