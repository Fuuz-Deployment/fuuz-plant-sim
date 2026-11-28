/*
 * The real cppagent path, in the built image (FANUC lathe preset): SHDR adapter → mtcagent → our
 * HTTP front. Skipped unless docker and the image plant-sim/mtconnect-cnc:0.1.0 are available
 * (build it from sims/: docker build -f apps/mtconnect-cnc/Dockerfile -t plant-sim/mtconnect-cnc:0.1.0 .).
 * Set MTC_DOCKER_TEST=0 to skip it anyway.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { get, api, sleep, observations, header, parser } from './lib.mjs';

const IMAGE = 'plant-sim/mtconnect-cnc:0.1.0';
const NAME = 'mtc-test-npm-' + process.pid;
const UIP = 17391, AGP = 15391;

function dockerReady() {
  if (process.env.MTC_DOCKER_TEST === '0') { return 'MTC_DOCKER_TEST=0'; }
  try { execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore', timeout: 15000 }); return null; } catch { return `docker or the image ${IMAGE} is not available`; }
}
const skip = dockerReady() || false;   /* node:test treats skip: null as "skip" */
const U = `http://127.0.0.1:${UIP}`, A = `http://127.0.0.1:${AGP}`;

before(async () => {
  if (skip) { return; }
  execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
  execFileSync('docker', ['run', '-d', '--name', NAME, '-e', 'PRESET=fanuc-0i-tf-lathe', '-e', 'PROTOCOL_PORT=5000', '-p', `127.0.0.1:${UIP}:8080`, '-p', `127.0.0.1:${AGP}:5000`, IMAGE], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { const r = await get(A + '/current', { timeout: 1000 }); if (r.status === 200 && /dataItemId="avail"[^>]*>AVAILABLE</.test(r.text)) { break; } } catch { /* starting */ } await sleep(500); }
});
after(() => { if (!skip) { execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' }); } });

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
