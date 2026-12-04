/* flows.test.mjs: the five Bootcamp flows run node by node (test/engine.mjs) against an in-memory tenant, plus the
 * Fuuz flow rules (JS nodes, ids, JSONata that compiles). */
import test from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { runFlow, bootcampTenant } from './engine.mjs';
import { allFlows, PLAN_JS, MARKS, SLIDES_QUERY } from '../src/flows.mjs';
import { content, deck } from '../build.mjs';
import { cfg } from '../src/checks.mjs';

const C = content();
const D = deck();
const FLOWS = allFlows(C, D);
const byId = Object.fromEntries(FLOWS.map(f => [f.id, f]));
const NOW = '2026-12-03T14:05:00.000Z';

function tenant(facts) {
  const t = bootcampTenant({ now: NOW, facts });
  t.flows = byId;
  return t;
}
const api = (t, action, payload = {}) => runFlow(byId.bootcampApi, { action, userId: 'pat', ...payload }, t);

test('five flows in module bootcamp301; ids without a digit before a lowercase letter', () => {
  assert.deepEqual(FLOWS.map(f => f.id), ['bootcampCheck', 'bootcampRecord', 'bootcampSeed', 'bootcampSlideSeed', 'bootcampApi']);
  for (const f of FLOWS) {
    assert.equal(f.header.moduleId, 'bootcamp301');
    assert.doesNotMatch(f.id, /\d[a-z]/);
    assert.ok(f.header.description.length > 40, f.id);
    const ids = new Set(f.nodes.map(n => n.id));
    for (const n of f.nodes) {
      for (const k of ['nextNodes', 'onTrueNextNodes', 'onFalseNextNodes', 'tryNextNodes', 'catchNextNodes']) {
        for (const x of n.data[k] || []) { assert.ok(ids.has(x), `${f.id}.${n.id} -> ${x}`); }
      }
      for (const b of n.data.branches || []) { for (const x of b.nextNodes) { assert.ok(ids.has(x), `${f.id}.${n.id} -> ${x}`); } }
      if (n.type === 'executeFlow') { assert.ok(byId[n.data.flowId], `${f.id}.${n.id} calls ${n.data.flowId}`); }
    }
  }
  assert.equal(byId.bootcampApi.header.dataFlowTypeId, 'Screen');
});

test('every JSONata expression of every flow compiles', () => {
  for (const f of FLOWS) {
    for (const n of f.nodes) {
      for (const k of ['transform', 'variablesTransform', 'payloadTransform', 'responseTransform']) {
        if (n.type === 'javascriptTransform' && k === 'transform') { continue; }
        if (typeof n.data[k] === 'string') { assert.doesNotThrow(() => jsonata(n.data[k]), `${f.id}.${n.id}.${k}`); }
      }
      for (const b of n.data.branches || []) { assert.doesNotThrow(() => jsonata(b.transform), `${f.id}.${n.id}.${b.name}`); }
    }
  }
});

test('JavaScript nodes: ES5, no Map / Set / Date, no $state.payload, return their output', () => {
  const js = FLOWS.flatMap(f => f.nodes.filter(n => n.type === 'javascriptTransform').map(n => n.data.transform));
  assert.ok(js.length > 0);
  for (const s of js) {
    assert.doesNotMatch(s, /\bnew (Map|Set|Date)\b|\bDate\.|\bArray\.from\b|=>|\blet\b|\bconst\b|`/);
    assert.doesNotMatch(s, /\$state\.payload/);
    assert.match(s, /\breturn\b/);
  }
  assert.equal(PLAN_JS.includes('$state.context'), true);
});

test('bootcampSeed creates the content, then updates it in place', async () => {
  const t = tenant();
  const plain = x => JSON.parse(JSON.stringify(x));
  const a = plain(await runFlow(byId.bootcampSeed, {}, t));
  assert.deepEqual(a.created, { courses: 12, steps: C.stepRows.length });
  assert.equal(t.db.bootcampStep.length, C.stepRows.length);
  const b = plain(await runFlow(byId.bootcampSeed, {}, t));
  assert.deepEqual(b.created, { courses: 0, steps: 0 });
  assert.deepEqual(b.updated, { courses: 12, steps: C.stepRows.length });
  assert.equal(t.db.bootcampCourse.length, 12);
});

test('bootcampApi home: needsSeed until the content is there, then twelve courses', async () => {
  const t = tenant();
  const h0 = await api(t, 'home');
  assert.equal(h0.ok, true);
  assert.equal(h0.needsSeed, true);
  await api(t, 'seed');
  const h = await api(t, 'home');
  assert.equal(h.needsSeed, false);
  assert.equal(h.user, 'pat');
  assert.deepEqual(h.courses.map(c => c.id), C.courseRows.map(c => c.id));
  assert.equal(h.prereqs.courses.labels, 'labels.prereqs');
  t.db.bootcampCourse[0].contentVersion = 'old';
  assert.equal((await api(t, 'home')).needsSeed, true, 'older content asks for a reseed');
  assert.equal((await api(t, 'bogus')).ok, false);
});

test('bootcampApi course, check, attest: progress rows keyed <user>__<course>__<step>', async () => {
  const t = tenant({ gateways: { edges: [{ node: { id: 'plant-sim-gateway', socketActive: true } }] } });
  await api(t, 'seed');
  const c = await api(t, 'course', { courseId: 'oee' });
  assert.equal(c.ok, true);
  assert.equal(c.steps[0].key, 'overview');
  assert.equal(c.steps.length, C.courses.find(x => x.id === 'oee').steps.length);
  assert.equal((await api(t, 'course', { courseId: 'nope' })).ok, false);

  /* an auto check */
  const r = await api(t, 'check', { stepId: 'oee__build-flow' });
  assert.equal(r.ok, true);
  assert.equal(r.result.id, 'oee.flow');
  assert.equal(r.result.status, 'fail');
  assert.equal(r.progress.id, 'pat__oee__build-flow');
  assert.equal(t.db.bootcampProgress.length, 1);
  await api(t, 'check', { stepId: 'oee__build-flow' });
  assert.equal(t.db.bootcampProgress.length, 1, 're-check updates the row');

  /* an attest check: Mark as done, then the check passes */
  const before = await api(t, 'check', { stepId: 'oee__explore-inputs' });
  assert.equal(before.result.status, 'attest');
  const att = await api(t, 'attest', { stepId: 'oee__explore-inputs', done: true });
  assert.equal(att.progress.status, 'attested');
  const after = await api(t, 'check', { stepId: 'oee__explore-inputs' });
  assert.equal(after.result.status, 'pass');

  /* the prerequisites "all" check sees the gateway and reports its members */
  const pre = await api(t, 'check', { stepId: 'oee__prerequisites' });
  assert.equal(pre.result.kind, 'all');
  assert.equal(pre.result.members.find(m => m.id === 'gateway.online').status, 'pass');
  assert.equal(pre.result.status, 'fail');
  assert.equal((await api(t, 'check', { stepId: 'nope' })).ok, false);
});

test('bootcampApi prereqs: the landing checks plus each course, attested ones pass', async () => {
  const t = tenant();
  await api(t, 'seed');
  await api(t, 'attest', { stepId: 'labels__start-the-printer', done: true });
  const r = await api(t, 'prereqs');
  assert.equal(r.ok, true);
  const ids = r.results.map(x => x.id);
  for (const c of C.courses) { assert.ok(ids.includes(`${c.id}.prereqs`), c.id); }
  assert.ok(ids.includes('gateway.online'));
  const labels = r.results.find(x => x.id === 'labels.prereqs');
  assert.equal(labels.members.find(m => m.id === 'labels.printerRunning').status, 'pass');
});

test('bootcampRecord and mark: evidence rows; bad input refused', async () => {
  const t = tenant();
  const ok = await runFlow(byId.bootcampRecord, { course: 'oee', kind: 'oeeResult', data: { oee: 0.79 }, sourceTime: '2026-12-03T14:04:59.000Z' }, t);
  assert.equal(ok.ok, true);
  const row = t.db.bootcampEvidence[0];
  assert.equal(row.course, 'oee');
  assert.equal(row.ok, true);
  assert.equal(row.sourceTime, '2026-12-03T14:04:59.000Z');
  assert.equal(row.receivedAt, NOW);
  assert.equal((await runFlow(byId.bootcampRecord, { course: 'nope', kind: 'x' }, t)).ok, false);
  assert.equal((await runFlow(byId.bootcampRecord, { course: 'oee' }, t)).ok, false);
  const scalar = await runFlow(byId.bootcampRecord, { course: 'cord', kind: 'tick', ok: false, data: 5 }, t);
  assert.equal(scalar.ok, true);
  assert.deepEqual(t.db.bootcampEvidence[1].data, { value: 5 });
  assert.equal(t.db.bootcampEvidence[1].ok, false);

  for (const kind of MARKS) { assert.equal((await api(t, 'mark', { courseId: 'cord', kind })).ok, true, kind); }
  assert.equal((await api(t, 'mark', { courseId: 'cord', kind: 'other' })).ok, false);
  const e = await api(t, 'evidence', { courseId: 'cord' });
  assert.equal(e.ok, true);
  assert.deepEqual(e.rows.map(x => x.kind).sort(), ['cutEnd', 'cutStart', 'tick']);
});

test('bootcampCheck: probes only for devices that exist; a probe failure does not stop the checks', async () => {
  const facts = { devices: { edges: [{ node: { id: 'simsSapS4', active: true, deviceDriverId: 'HTTPClient', deviceGatewayDevices: { edges: [{ node: { deviceGatewayId: 'plant-sim-gateway', statusOk: true } }] } } }] } };
  const t = tenant(facts);
  t.deviceAnswers['simsSapS4.HTTPRequest'] = () => ({ response: { statusCode: 200, body: '{"d":{}}' } });
  const r = await runFlow(byId.bootcampCheck, { ids: ['erp.reachable', 'historian.reachable', 'nope'] }, t);
  assert.equal(r.ok, true);
  assert.deepEqual(r.unknown, ['nope']);
  assert.equal(r.results.find(x => x.id === 'erp.reachable').status, 'pass');
  assert.equal(r.results.find(x => x.id === 'historian.reachable').status, 'warn', 'simsHistorian does not exist: not asked');
  assert.deepEqual(t.calls.device.map(c => c.deviceId), ['simsSapS4']);

  const t2 = tenant(facts);
  t2.deviceAnswers['simsSapS4.HTTPRequest'] = () => { throw new Error('gateway unreachable'); };
  const r2 = await runFlow(byId.bootcampCheck, { ids: ['erp.reachable', 'gateway.registered'] }, t2);
  assert.match(r2.probeError, /gateway unreachable/);
  assert.equal(r2.results.length, 2);

  const landing = await runFlow(byId.bootcampCheck, {}, tenant());
  assert.ok(landing.results.length >= 15, 'no ids: the landing page prerequisites');
});

test('the shipped flows carry no tenant-specific secret and the content they seed', () => {
  const s = JSON.stringify(byId.bootcampSeed);
  assert.ok(s.includes(C.version));
  assert.doesNotMatch(JSON.stringify(FLOWS), /Basic [A-Za-z0-9+/=]{8,}/);
  assert.equal(cfg.flows.api, 'bootcampApi');
});

test('bootcampSlideSeed and the slides actions: needsSeed, then the deck without images, one image at a time', async () => {
  const t = tenant();
  const s0 = await api(t, 'slides');
  assert.equal(s0.ok, true);
  assert.equal(s0.needsSeed, true);
  assert.equal(s0.session, null);
  const seeded = await api(t, 'slideSeed');
  assert.equal(seeded.ok, true);
  assert.equal(seeded.created, D.rows.length);
  const again = await runFlow(byId.bootcampSlideSeed, {}, t);
  assert.deepEqual([again.created, again.updated], [0, D.rows.length]);
  const s = await api(t, 'slides');
  assert.equal(s.needsSeed, false);
  assert.equal(s.slides.length, D.rows.length);
  assert.deepEqual(s.slides.map(x => x.number), D.rows.map((_, i) => i + 1));
  assert.doesNotMatch(SLIDES_QUERY.match(/slides: bootcampSlide\([^)]*\) \{([^}]*\}){2}/)[0], /\bimage\b/, 'the deck comes without images (the engine returns whole rows)');
  assert.ok(s.followSeconds >= 1);
  const img = await api(t, 'slide', { number: 7 });
  assert.equal(img.ok, true);
  assert.equal(img.number, 7);
  assert.match(img.image, /^data:image\/webp;base64,/);
  assert.equal((await api(t, 'slide', { number: 999 })).ok, false);
  t.db.bootcampSlide.forEach(r => { r.deckVersion = 'old'; });
  assert.equal((await api(t, 'slides')).needsSeed, true, 'an older deck asks for a reseed');
});

test('present, session, take over and stop: one live session per tenant', async () => {
  const t = tenant();
  assert.equal((await api(t, 'session')).session, null);
  const p = await api(t, 'present', { slide: 5 });
  assert.equal(p.ok, true);
  assert.deepEqual([p.session.presenterId, p.session.slide, p.session.mine], ['pat', 5, true]);
  const lee = (action, payload = {}) => runFlow(byId.bootcampApi, { action, userId: 'lee', ...payload }, t);
  const seen = (await lee('session')).session;
  assert.deepEqual([seen.slide, seen.active, seen.mine, seen.idleSeconds], [5, true, false, 0]);
  await api(t, 'present', { slide: 6 });
  assert.equal(t.db.bootcampSlideSession.length, 1);
  assert.equal(t.db.bootcampSlideSession[0].slide, 6);
  const busy = await lee('present', { slide: 2 });
  assert.deepEqual([busy.ok, busy.busy, busy.session.presenterId], [false, true, 'pat']);
  assert.equal((await lee('stopPresenting')).ok, true);
  assert.equal(t.db.bootcampSlideSession[0].active, true, 'only the presenter stops the session');
  const took = await lee('present', { slide: 2, takeOver: true });
  assert.deepEqual([took.ok, took.session.presenterId, took.session.slide], [true, 'lee', 2]);
  assert.equal((await api(t, 'session')).session.mine, false);
  /* idle past takeOverMinutes: anyone may present without taking over */
  t.db.bootcampSlideSession[0].updatedAt = new Date(Date.parse(NOW) - (cfg.slideSession.takeOverMinutes * 60 + 1) * 1000).toISOString();
  assert.equal((await api(t, 'present', { slide: 99 })).session.slide, 1, 'an out-of-range slide shows the first');
  await api(t, 'stopPresenting');
  assert.equal(t.db.bootcampSlideSession[0].active, false);
});
