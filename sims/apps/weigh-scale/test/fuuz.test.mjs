/* The Fuuz package against the running simulator: the committed .fuuz matches its builder and lints clean, the shared
 * flows are the repo's copies, the poll flow's shape transform turns a real GET /api/scale into the snapshot the
 * dashboard reads, and the write-back flow (simsScaleWrite) writes, reads back and confirms against the live scale,
 * with the gateway's HTTPRequest device function played by fetch. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/main.ts';
import { build, readFuuz, SHAPE, WHITELIST, CALL, SHARED_FLOWS, SHARED_SOURCE, VALUES, LAYOUT, FORM_REQUEST, SETTINGS_FORM, settingsTab, writeFlow as writeNodes } from '../fuuz/build.mjs';
import { lint, FILE } from '../fuuz/package.mjs';
import { liveFlow } from '../../../fuuz/native/generic.mjs';

let jsonata = null;
try { jsonata = (await import('jsonata')).default; } catch { /* not installed: the transform tests skip */ }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scale-fuuz-'));
let ctx, base;
const api = async (m, p, b) => (await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined })).json();
async function until(fn, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) { return v; } await new Promise(r => setTimeout(r, 50)); } }

/* the gateway's HTTP Client device, as $executeDeviceFunction answers: { response: { status, body } } or { error } */
const device = async ({ deviceId, functionId, request }) => {
  assert.equal(deviceId, 'simsScaleRest');
  assert.equal(functionId, 'HTTPRequest');
  const r = await fetch(base + request.path, { method: request.type, headers: { 'content-type': 'application/json' }, body: request.type === 'GET' ? undefined : JSON.stringify(request.data ?? {}) });
  const body = await r.json();
  return r.ok ? { response: { status: r.status, body } } : { error: { name: 'HttpError', message: `Request failed with status code ${r.status}`, jse_info: { response: { statusCode: r.status, body } } } };
};
async function writeFlow(payload) {
  const context = await jsonata(WHITELIST).evaluate(payload);
  return jsonata(CALL).evaluate({}, { state: { context }, executeDeviceFunction: device });
}

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 's.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, ports: { sics: 0, continuous: 0, sharedData: 0 }, rng: () => 0.5 });
  base = `http://127.0.0.1:${ctx.port}`;
  await api('PUT', '/api/settings', { powerUpZero: false });
  await until(async () => (await api('GET', '/api/scale')).stable);
});
after(async () => { await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('the committed package is what the builder makes, lints clean, and carries the shared flows unchanged', () => {
  const p = build();
  assert.deepEqual(lint(p), []);
  const have = readFuuz(FILE);
  assert.deepEqual(have.manifest, p.manifest);
  assert.deepEqual(have.definition, p.definition);
  assert.equal(JSON.stringify(have.data), JSON.stringify(p.data), 'run node apps/weigh-scale/fuuz/package.mjs');
  const install = JSON.parse(fs.readFileSync(new URL('../install/sim.json', import.meta.url), 'utf8'));
  assert.equal(p.manifest.version, install.fuuz.packageVersion, 'install/sim.json names the package that ships');
  const src = fs.readdirSync(path.join(import.meta.dirname, '..', '..', SHARED_SOURCE)).find(f => f.endsWith('.fuuz'));
  const theirs = readFuuz(path.join(import.meta.dirname, '..', '..', SHARED_SOURCE, src)).data.dataFlows;
  for (const id of SHARED_FLOWS) { assert.deepEqual(p.data.dataFlows.find(f => f.header.id === id), theirs.find(f => f.header.id === id), id); }
  const ids = p.data.dataFlows.map(f => f.header.id);
  assert.deepEqual(ids, ['simsScalePoll', 'simsIngestHealth', 'simsDeviceDashboard', 'simsNativeSeed', 'simsScaleRestLive', 'simsScaleWrite', 'simsScaleRead', 'simsScaleSubscriptions']);
  assert.deepEqual(p.data.screens[0].version.design.components.map(c => c.tabTitle), ['Native', 'Scale settings', 'Event Console']);
  const [view, operate] = p.data.data.find(e => e.modelName === 'AccessControlPolicy').payload.map(x => JSON.stringify(x.policy));
  assert.ok(view.includes('screen:plantSimWeighScaleDashboard') && view.includes('dataFlow:simsScaleRead') && !view.includes('simsScaleWrite'));
  assert.ok(operate.includes('dataFlow:simsScaleWrite'));
  const bound = p.data.data.find(e => e.modelName === 'DeviceGatewayDataFlow').payload.map(x => x.id);
  assert.deepEqual(bound, ['sims-gateway.simsScalePoll', 'sims-gateway.simsIngestHealth']);
});

test('poll shape: GET /api/scale becomes the flat snapshot the dashboard decodes', { skip: !jsonata && 'jsonata not installed' }, async () => {
  await api('POST', '/api/scale/load', { set: 24.98 });
  await until(async () => (await api('GET', '/api/scale')).stable);
  const reply = await api('GET', '/api/scale');
  const snap = await jsonata(SHAPE).evaluate({ response: { status: 200, body: reply } });
  assert.equal(snap.status, 'ok');
  assert.deepEqual(Object.keys(snap.values).sort(), VALUES.map(v => v[0]).sort());
  assert.deepEqual([snap.values.gross, snap.values.net, snap.values.unit, snap.values.stable, snap.values.inTolerance, snap.values.produce, snap.values.fillCount],
    [24.98, 24.98, 'kg', true, true, true, 1]);
  assert.equal(snap.values.band, '24.95 to 25.05 kg');
  assert.equal(snap.values.tolerance, '-0.05 / +0.05 kg');
  assert.equal(snap.values.fillPct, 99.9);
  assert.match(snap.values.ev1, /^\d\d:\d\d:\d\d produce: in tolerance/);
  assert.deepEqual({ ...snap.quality }, { scale: 'Good' });
  /* a reply the HTTP Client hands over as text decodes the same */
  assert.deepEqual((await jsonata(SHAPE).evaluate({ response: { body: JSON.stringify(reply) } })).values.net, 24.98);
  /* the Native tab's live flow decodes the subscription message into value rows (as fuuz/native/test/decode.test.mjs runs it) */
  const body = liveFlow(LAYOUT).nodes.find(n => n.id === 'decode').data.transform;
  const msg = { topic: 'mfgx.tenant.x.deviceSubscription.server.HTTPServer.simsScaleIngestServer.sims-gateway.httpEndpoint.sims.simsScaleIngestServer.scale', value: { body: JSON.parse(JSON.stringify(snap)), query: {}, parameters: {} } };
  const G = ['Date', 'isNaN', 'isFinite', 'parseFloat', 'parseInt', 'Infinity', 'NaN', 'Boolean', 'Buffer', 'console'];
  const rows = JSON.parse(JSON.stringify(vm.runInContext('(function(' + G.join(',') + '){' + body + '\n})()', vm.createContext({ $state: { context: { msg } } })))).rows;
  const by = Object.fromEntries(rows.map(x => [x.id, x]));
  assert.equal(by.net.num, 24.98);
  assert.equal(by.stable.state, 'Stable');
  assert.equal(by.phase.state, 'Idle');
  assert.equal(by['q:scale'].state, 'Good');
  assert.match(by.scale.state, /^\d+ values · all Good$/);
  for (const w of LAYOUT.sections.flatMap(s => s.widgets)) { for (const k of [w.key, ...(w.series || []).map(s => s.key)].filter(Boolean)) { assert.ok(k in snap.values, `widget key ${k}`); } }
  await api('POST', '/api/scale/unload');
});

test('write-back: settings are written through the device, read back and confirmed', { skip: !jsonata && 'jsonata not installed' }, async () => {
  const r = await writeFlow({ action: 'settings', target: '20', fineFeed: '1.5', spill: 0.15, tolPlus: '0.1', tolMinus: '0.08', tolMode: 'weight', unit: 'kg', motionBand: '2', motionPeriod: '0.5', junk: 'x' });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.confirmed, true, r.text);
  assert.deepEqual(r.mismatches, []);
  assert.match(r.text, /^Written and confirmed by read-back: target 20, fineFeed 1.5/);
  const s = await api('GET', '/api/scale');
  assert.deepEqual([s.target, s.fineFeed, s.spill, s.tolPlus, s.tolMinus, s.motionBandD, s.motionPeriodS], [20, 1.5, 0.15, 0.1, 0.08, 2, 0.5]);
  assert.deepEqual({ ...r.form }, { target: 20, fineFeed: 1.5, spill: 0.15, tolPlus: 0.1, tolMinus: 0.08, tolMode: 'weight', unit: 'kg', motionBand: 2, motionPeriod: 0.5, latchMode: true, presetTare: 0 });
  /* the unit and a target in that unit in one write */
  const lb = await writeFlow({ action: 'settings', unit: 'lb', target: 44 });
  assert.equal(lb.confirmed, true, lb.text);
  assert.equal((await api('GET', '/api/scale')).unitLabel, 'lb');
  assert.ok(Math.abs((await api('GET', '/api/scale')).targetKg - 44 * 0.45359237) < 1e-9);
  /* percent tolerance */
  const pc = await writeFlow({ action: 'settings', tolMode: 'percent', tolPlus: 1, tolMinus: 0.5 });
  assert.equal(pc.confirmed, true, pc.text);
  /* refused: the scale's own validation answers and nothing changes */
  const bad = await writeFlow({ action: 'settings', motionPeriod: 99 });
  assert.deepEqual([bad.ok, bad.confirmed], [false, false]);
  assert.match(bad.text, /^Refused by the scale: settings: motionPeriod[^{]*$/, "the scale's own sentence, not the raw error");
  const down = error => jsonata(CALL).evaluate({}, { state: { context: { action: 'read' } }, executeDeviceFunction: async () => ({ error }) });
  assert.equal((await down('timed out')).text, 'The scale did not answer: timed out');
  assert.equal((await down({ message: 'connect ECONNREFUSED' })).text, 'The scale did not answer: connect ECONNREFUSED');
  assert.equal((await down(JSON.stringify({ message: 'x', jse_info: { response: { body: { error: 'no' } } } }))).text, 'Refused by the scale: no');
  assert.equal((await api('GET', '/api/scale')).motionPeriodS, 0.5);
  const none = await writeFlow({ action: 'settings', unit: 'stone' });
  assert.deepEqual([none.ok, none.text], [false, 'Nothing to write']);
  await writeFlow({ action: 'settings', unit: 'kg', target: 25, fineFeed: 2, spill: 0.2, tolMode: 'weight', tolPlus: 0.05, tolMinus: 0.05, motionBand: 1, motionPeriod: 0.3 });
});

test('write-back: the buttons send an action, and the flow reads the form when it runs', { skip: !jsonata && 'jsonata not installed' }, async () => {
  const buttons = Object.values(settingsTab().props.design).filter(n => n.displayName === 'FlowButton').map(n => n.props.payload);
  assert.deepEqual(buttons.map(p => JSON.parse(p.__transform).action).sort(), ['clearTare', 'presetTare', 'read', 'resetLatch', 'settings', 'tare', 'zero']);
  for (const p of buttons) { assert.deepEqual([Object.keys(JSON.parse(p.__transform)), p.__dynamicFields.context], [['action'], []], 'no form value in a payload'); }
  const nodes = settingsTab().props.inlineWebFlows[0].flowDefinition.nodes, node = id => nodes.find(n => n.id === id);
  const pathOf = async action => { const path = []; for (let n = nodes[0]; n;) { path.push(n.data.flowId ?? n.type); const next = n.data.nextNodes ?? n.data.tryNextNodes ?? (await jsonata(n.data.transform).evaluate({ action }) ? n.data.onTrueNextNodes : n.data.onFalseNextNodes); n = node(next[0]); } return path.slice(0, 7); };
  assert.deepEqual(await pathOf('settings'), ['request', 'setFieldValue', 'delay', 'transform', 'ifElse', 'tryCatch', 'simsScaleWrite'], 'the form is read after a wait, right before the write');
  assert.equal((await pathOf('read'))[5], 'simsScaleRead', 'reading needs no right to write');
  const refused = node(node('try').data.catchNextNodes[0]);
  assert.equal(await jsonata(refused.data.valueTransform).evaluate({}, { state: { lastError: { message: 'access denied' } } }), '✖ Failed: access denied. Only the Plant Simulators Operator role may do this.');
  const data = { target: '24', unit: 'kg', tolMode: 'weight', presetTare: 0.5, reply: 'Read from the scale' };
  const sent = await jsonata(FORM_REQUEST).evaluate({ action: 'settings' }, { components: { [SETTINGS_FORM]: { data } } });
  assert.deepEqual({ ...sent }, { action: 'settings', target: '24', unit: 'kg', tolMode: 'weight', presetTare: 0.5 });
  const r = await writeFlow(sent);
  assert.deepEqual([r.confirmed, (await api('GET', '/api/scale')).target], [true, 24], r.text);
  await writeFlow({ action: 'settings', target: 25 });
});

test('write-back: a failed run gives the reason, not the data it stopped at', { skip: !jsonata && 'jsonata not installed' }, async () => {
  const fail = jsonata(writeNodes().nodes.find(n => n.id === 'fail').data.transform);
  assert.equal((await fail.evaluate({ action: 'settings' }, { state: { lastError: { message: 'gateway offline' } } })).text, 'Write failed: gateway offline');
  assert.equal((await fail.evaluate({ action: 'settings' }, { state: {} })).text, 'Write failed: no reason given');
});

test('write-back: tare, preset tare, clear tare, zero and reset latch, each confirmed by the read-back', { skip: !jsonata && 'jsonata not installed' }, async () => {
  await api('POST', '/api/scale/load', { set: 1 });
  await until(async () => (await api('GET', '/api/scale')).stable);
  const t = await writeFlow({ action: 'tare' });
  assert.deepEqual([t.ok, t.code, t.confirmed], [true, 'S', true], t.text);
  assert.equal(t.readBack.tare, 1);
  const p = await writeFlow({ action: 'presetTare', presetTare: '0.75' });
  assert.deepEqual([p.code, p.confirmed, p.readBack.tare], ['A', true, 0.75], p.text);
  const c = await writeFlow({ action: 'clearTare' });
  assert.deepEqual([c.confirmed, c.readBack.tare], [true, 0]);
  const z = await writeFlow({ action: 'zero' });
  assert.deepEqual([z.code, z.confirmed, z.readBack.gross], ['A', true, 0], z.text);
  await api('POST', '/api/scale/load', { add: 25 });
  await until(async () => (await api('GET', '/api/scale')).latched);
  /* move the load out of tolerance first (the latch holds): in tolerance, the next 50 ms tick latches again, before the read-back */
  await api('POST', '/api/scale/load', { add: 1 });
  const l = await writeFlow({ action: 'resetLatch' });
  assert.deepEqual([l.ok, l.confirmed, l.readBack.latched], [true, true, false], l.text);
  await api('POST', '/api/scale/load', { add: 9 });
  await until(async () => (await api('GET', '/api/scale')).stable);
  const far = await writeFlow({ action: 'zero' });
  assert.deepEqual([far.ok, far.confirmed], [false, false], 'zero outside the zero range is refused');
  assert.equal(far.text, 'Refused by the scale (code +)');
  const read = await writeFlow({ action: 'read' });
  assert.equal(read.ok, true);
  assert.match(read.now, /^Net \*\*35\.00 kg\*\* · gross 35\.00 · tare 0\.00 · stable/);
  const nothing = await writeFlow({ action: 'presetTare' });
  assert.equal(nothing.text, 'Preset tare needs a weight');
  await api('POST', '/api/scale/unload');
});

test('write-back: a refusal without a sentence gives the code, and an unknown action is refused', { skip: !jsonata && 'jsonata not installed' }, async () => {
  const answer = (statusCode, body) => jsonata(CALL).evaluate({}, { state: { context: { action: 'tare' } }, executeDeviceFunction: async () => ({ error: { message: `Request failed with status code ${statusCode}`, jse_info: { response: { statusCode, body } } } }) });
  assert.deepEqual({ ...await answer(409, { code: 'I', gross: 1 }) }, { ok: false, confirmed: false, text: 'Refused by the scale (code I)' });
  assert.equal((await answer(409, JSON.stringify({ code: 'I' }))).text, 'Refused by the scale (code I)', 'a body handed over as text');
  assert.equal((await answer(500, 'oops')).text, 'Refused by the scale (HTTP 500)');
  const calls = [];
  for (const action of ['clear_tare', 'Tare', 7]) {
    const context = await jsonata(WHITELIST).evaluate({ action });
    const r = await jsonata(CALL).evaluate({}, { state: { context }, executeDeviceFunction: async x => { calls.push(x); return device(x); } });
    assert.deepEqual([r.ok, r.confirmed], [false, false]);
    assert.match(r.text, new RegExp(`^Unknown action "${action}": use read, settings, tare, `));
  }
  assert.deepEqual(calls, [], 'nothing is sent to the scale');
  for (const payload of [{}, { action: '' }, { action: null }]) { assert.equal((await writeFlow(payload)).text, 'Read from the scale', 'no action still reads'); }
});
