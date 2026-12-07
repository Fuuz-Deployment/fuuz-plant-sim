/* The Haas-style Node agent end to end over HTTP (preset haas-vf2-ngc). */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startApp, get, api, sleep, observations, header, probeItems } from './lib.mjs';

let app, A, U;
before(async () => { app = await startApp('haas-vf2-ngc'); A = app.agent; U = app.ui; await sleep(1500); });
after(async () => { await app.stop(); });

const current = async (q = '') => { const r = await get(A() + '/current' + q); assert.equal(r.status, 200, r.text.slice(0, 300)); return r; };
const valueOf = (r, id) => observations(r.xml).find(o => o.id === id);

test('probe has the real Haas NGC shape', async () => {
  const r = await get(A() + '/probe');
  assert.equal(r.status, 200);
  assert.match(r.text, /urn:mtconnect\.org:MTConnectDevices:1\.2/);
  const h = header(r.xml);
  assert.equal(h.sender, 'NGC');
  assert.equal(h.version, '1.2.0.1.2');
  assert.equal(h.bufferSize, '333');
  assert.equal(h.assetBufferSize, '0');
  assert.match(h.instanceId, /^\d{10}$/);
  const dev = r.xml.MTConnectDevices.Devices.Device[0];
  assert.deepEqual([dev.id, dev.name, dev.uuid, dev.sampleInterval], ['dev1', 'VF-2', '000', '1000']);
  assert.equal(dev.Description.manufacturer, 'Haas');
  assert.equal(dev.Description.machineType, 'MILL');
  assert.ok(dev.Description.softwareVersion.startsWith('REL-100.'));
  assert.equal(r.xml.MTConnectDevices.Devices.Agent, undefined, 'no Agent device');
  const items = probeItems(r.xml);
  const by = id => items.find(i => i.id === id);
  for (const [id, type] of [['rstat', 'EXECUTION'], ['mode', 'CONTROLLER_MODE'], ['ncprog', 'PROGRAM'], ['m30c1', 'MESSAGE'], ['sspeed', 'SPINDLE_SPEED'], ['xyzact', 'PATH_POSITION'], ['aalarms', 'MESSAGE'], ['estop', 'EMERGENCY_STOP']]) {
    assert.equal(by(id)?.type, type, id);
  }
  assert.equal(items.filter(i => i.category === 'CONDITION').map(i => i.id).join(), 'mcond', 'mcond is the only condition');
  assert.equal(by('mcond').Source, 'Any Non Operational Condition');
  const elements = new Set(items.flatMap(i => i.chain));
  for (const el of ['Contourcontrol', 'Linearrotary', 'Pathposition', 'Toolinformation', 'Activecodes']) { assert.ok(elements.has(el), el); }
  for (const el of ['Path', 'Linear', 'Door']) { assert.ok(!elements.has(el), 'Haas has no ' + el); }
});

test('current: live values, device prefix, path filter', async () => {
  const r = await current();
  assert.equal(valueOf(r, 'avail').text, 'AVAILABLE');
  assert.equal(valueOf(r, 'rstat').text, 'ACTIVE');
  assert.equal(valueOf(r, 'aalarms').text, 'OK');
  assert.equal(valueOf(r, 'estop').text, 'ARMED');
  assert.equal(valueOf(r, 'xyzact').text.split(' ').length, 3);
  assert.ok(+valueOf(r, 'sspeed').text > 7000);
  assert.equal(observations(r.xml).find(o => o.id === 'mcond').el, 'Normal');
  const pre = await get(A() + '/VF-2/current');
  assert.equal(pre.status, 200);
  const f = await get(A() + '/current?path=' + encodeURIComponent('//DataItem[@type="EXECUTION"]|//Pathposition'));
  assert.deepEqual(observations(f.xml).map(o => o.id).sort(), ['rstat', 'xyzact']);
  const bad = await get(A() + '/current?path=' + encodeURIComponent('DataItem['));
  assert.equal(bad.status, 400);
  assert.equal(bad.xml.MTConnectError.Errors.Error[0].errorCode, 'INVALID_XPATH');
  const nodev = await get(A() + '/MILL-9/current');
  assert.equal(nodev.status, 404);
  assert.equal(nodev.xml.MTConnectError.Errors.Error[0].errorCode, 'NO_DEVICE');
});

test('sample: contiguous sequences, next / first / last, OUT_OF_RANGE, the 333 ring wraps', async () => {
  const h0 = header((await current()).xml);
  const r = await get(A() + `/sample?from=${h0.firstSequence}&count=20`);
  const obs = observations(r.xml).map(o => o.seq).sort((a, b) => a - b);
  assert.equal(obs.length, 20);
  for (let i = 1; i < obs.length; i++) { assert.equal(obs[i], obs[i - 1] + 1); }
  assert.equal(+header(r.xml).nextSequence, obs[19] + 1);
  /* speed the motion group (spindle, position) up to 50 ms so the 333 ring wraps in a few seconds */
  const groups = await api(U, 'GET', '/api/groups');
  await api(U, 'PUT', '/api/groups', groups.map(g => (g.id === 'motion' ? { ...g, updateMs: 50 } : g)));
  let h;
  for (let i = 0; i < 40; i++) { await sleep(500); h = header((await current()).xml); if (+h.firstSequence > 1) { break; } }
  await api(U, 'PUT', '/api/groups', groups);
  assert.ok(+h.firstSequence > 1, 'buffer wrapped: firstSequence ' + h.firstSequence);
  assert.equal(+h.lastSequence - +h.firstSequence + 1, 333);
  const oor = await get(A() + '/sample?from=1');
  assert.equal(oor.status, 400);
  assert.equal(oor.xml.MTConnectError.Errors.Error[0].errorCode, 'OUT_OF_RANGE');
  assert.equal((await get(A() + '/sample?count=0')).status, 400);
  /* current?at= inside the buffer: near its newest end, read fresh, as the oldest entries keep being evicted (a slow
     runner took long enough between reading h and asking that firstSequence + 5 had already left the ring) */
  const at = +header((await current()).xml).lastSequence - 5;
  const atDoc = await get(A() + '/current?at=' + at);
  assert.equal(atDoc.status, 200);
  assert.ok(observations(atDoc.xml).every(o => o.seq <= at));
});

function readStream(url, ms) {
  return new Promise((res, rej) => {
    const r = http.get(url, resp => {
      let b = '';
      resp.setEncoding('utf8');
      resp.on('data', d => { b += d; });
      setTimeout(() => { r.destroy(); res({ status: resp.statusCode, type: resp.headers['content-type'], body: b }); }, ms);
    });
    r.on('error', e => (e.code === 'ECONNRESET' ? res({ status: 0, body: '' }) : rej(e)));
  });
}

test('streaming: multipart parts with Content-length, or refused like the reported Haas', async () => {
  const s = await readStream(A() + '/sample?interval=200&count=50', 1500);
  assert.equal(s.status, 200);
  const boundary = s.type.match(/boundary=(\w+)/)[1];
  const parts = s.body.split('--' + boundary).filter(p => p.includes('Content-length'));
  assert.ok(parts.length >= 2, 'several parts: ' + parts.length);
  const len = +parts[0].match(/Content-length: (\d+)/)[1];
  const doc = parts[0].split('\r\n\r\n')[1];
  assert.equal(Buffer.byteLength(doc.slice(0, len)), len);
  assert.ok(doc.startsWith('<?xml'));
  const clients = await api(U, 'GET', '/api/clients');
  assert.ok(clients.length >= 0);
  await api(U, 'PUT', '/api/settings', { streaming: 'refuse' });
  const refused = await readStream(A() + '/sample?interval=200', 500);
  assert.equal(refused.body, '', 'connection closed without a reply');
  await api(U, 'PUT', '/api/settings', { streaming: 'allow' });
  await sleep(600);    /* settings change rebuilds the model → new buffer */
});

test('alarms become mcond Faults with the Haas code, aalarms text, and stop the machine', async () => {
  await api(U, 'POST', '/api/alarms/A1_108/raise', {});
  await sleep(1300);
  let r = await current();
  const f = observations(r.xml).find(o => o.id === 'mcond');
  assert.equal(f.el, 'Fault');
  assert.equal(f.nativeCode, '1.108');
  assert.equal(f.text, 'X AXIS SERVO OVERLOAD');
  assert.equal(valueOf(r, 'aalarms').text, '1.108 X AXIS SERVO OVERLOAD');
  assert.equal(valueOf(r, 'rstat').text, 'STOPPED');
  await api(U, 'POST', '/api/alarms/A1_108/clear', {});
  await api(U, 'POST', '/api/alarms/ack-all', {});
  await sleep(1300);
  r = await current();
  assert.equal(observations(r.xml).find(o => o.id === 'mcond').el, 'Normal');
  assert.equal(valueOf(r, 'aalarms').text, 'OK');
  assert.notEqual(valueOf(r, 'rstat').text, 'STOPPED');
});

test('E-stop (controller not running) triggers EMERGENCY_STOP and stops execution', async () => {
  const fl = await api(U, 'POST', '/api/faults', { target: 'device', type: 'notRunning' });
  await sleep(1300);
  let r = await current();
  assert.equal(valueOf(r, 'estop').text, 'TRIGGERED');
  assert.equal(valueOf(r, 'rstat').text, 'STOPPED');
  await api(U, 'DELETE', '/api/faults/' + fl.id);
  await sleep(1300);
  r = await current();
  assert.equal(valueOf(r, 'estop').text, 'ARMED');
});

test('adapter link drop: the agent answers, every item UNAVAILABLE; restore brings values back', async () => {
  const fl = await api(U, 'POST', '/api/faults', { target: 'device', type: 'commLoss' });
  await sleep(300);
  let r = await current();
  const obs = observations(r.xml);
  assert.ok(obs.every(o => o.text === 'UNAVAILABLE' || o.el === 'Unavailable'), 'all UNAVAILABLE');
  await api(U, 'DELETE', '/api/faults/' + fl.id);
  await sleep(300);
  r = await current();
  assert.equal(valueOf(r, 'avail').text, 'AVAILABLE');
});

test('rename → new device name, new instanceId; latency and protocol errors', async () => {
  const i0 = header((await current()).xml).instanceId;
  await api(U, 'PUT', '/api/device', { name: 'VF-2SS' });
  await sleep(1400);
  const p = await get(A() + '/probe');
  assert.equal(p.xml.MTConnectDevices.Devices.Device[0].name, 'VF-2SS');
  assert.notEqual(header(p.xml).instanceId, i0);
  assert.equal((await get(A() + '/VF-2SS/current')).status, 200);
  const lat = await api(U, 'POST', '/api/faults', { target: 'device', type: 'latency', params: { ms: 400 } });
  const t0 = Date.now(); await current(); assert.ok(Date.now() - t0 >= 380);
  await api(U, 'DELETE', '/api/faults/' + lat.id);
  const pe = await api(U, 'POST', '/api/faults', { target: 'device', type: 'protocolError', params: { rate: 1 } });
  const e = await get(A() + '/current');
  assert.equal(e.status, 500);
  assert.equal(e.xml.MTConnectError.Errors.Error[0].errorCode, 'INTERNAL_ERROR');
  await api(U, 'DELETE', '/api/faults/' + pe.id);
});

test('power off closes the agent port; power on = new instanceId; requests are logged', async () => {
  const i0 = header((await current()).xml).instanceId;
  const fl = await api(U, 'POST', '/api/faults', { target: 'device', type: 'powerOff' });
  await sleep(300);
  await assert.rejects(get(A() + '/current', { timeout: 1500 }));
  await api(U, 'DELETE', '/api/faults/' + fl.id);
  await sleep(1200);
  const r = await current();
  assert.notEqual(header(r.xml).instanceId, i0);
  const log = await api(U, 'GET', '/api/log');
  assert.ok(log.some(e => e.dir === 'in' && e.summary.startsWith('GET /current')));
  assert.ok(log.some(e => /power off/.test(e.summary)));
});
