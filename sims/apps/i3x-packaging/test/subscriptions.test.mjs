/* i3X 1.0 subscriptions over HTTP: clientId scoping, register, sync / ack, -1, overflow 206, SSE stream, TTL. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, client, openStream, sleep, vqtProblems } from './lib.mjs';

let app, c;
before(async () => { app = await startApp(); c = client(app.base); });
after(async () => { await app.stop(); });

const SP = 'cbus-l3-filler-speed-setpoint', FILLER = 'cbus-l3-filler';
const res = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.result; };
const newSub = async (clientId = 'fuuz-edge') => res(await c.post('/subscriptions', { clientId, displayName: 'test' }));
const write = v => c.put('/objects/value', { updates: [{ elementId: SP, value: { value: v } }] });

test('clientId is required; another client sees 404', async () => {
  assert.equal((await c.post('/subscriptions', {})).status, 400);
  const s = await newSub('a');
  assert.equal(s.clientId, 'a');
  assert.match(s.subscriptionId, /^[0-9a-f-]{36}$/);
  assert.equal(s.displayName, 'test');
  assert.equal((await c.post('/subscriptions/sync', { subscriptionId: s.subscriptionId })).status, 400);
  assert.equal((await c.post('/subscriptions/sync', { clientId: 'b', subscriptionId: s.subscriptionId })).status, 404);
  const list = await c.post('/subscriptions/list', { clientId: 'b', subscriptionIds: [s.subscriptionId] });
  assert.equal(list.body.results[0].responseDetail.status, 404);
  assert.equal(list.body.results[0].subscriptionId, s.subscriptionId);
});

test('register, sync, acknowledge, -1 clears', async () => {
  const s = await newSub();
  const body = { clientId: 'fuuz-edge', subscriptionId: s.subscriptionId };
  const reg = await c.post('/subscriptions/register', { ...body, elementIds: [SP, 'nope'], maxDepth: 1 });
  assert.equal(reg.body.success, false);
  assert.equal(reg.body.results[0].result, null);
  assert.equal(reg.body.results[1].responseDetail.status, 404);
  const twice = await c.post('/subscriptions/register', { ...body, elementIds: [SP] });
  assert.equal(twice.body.success, true, 'registering twice is fine');

  const first = res(await c.post('/subscriptions/sync', body));
  assert.equal(first.length, 1);
  assert.equal(first[0].sequenceNumber, 1);
  assert.deepEqual(first[0].updates.map(u => u.elementId), [SP], 'initial value, once');
  assert.deepEqual(vqtProblems(first[0].updates[0]), []);

  assert.deepEqual(res(await c.post('/subscriptions/sync', body)).map(b => b.sequenceNumber), [1], 'unacknowledged batches are re-sent');
  assert.deepEqual(res(await c.post('/subscriptions/sync', { ...body, lastSequenceNumber: 1 })), [], 'nothing new');

  await write(510); await write(520);
  const next = res(await c.post('/subscriptions/sync', { ...body, lastSequenceNumber: 1 }));
  assert.equal(next.length, 1);
  assert.equal(next[0].sequenceNumber, 2);
  assert.deepEqual(next[0].updates.map(u => u.value), [510, 520], 'every change, in order, in one batch');

  await write(530);
  assert.deepEqual(res(await c.post('/subscriptions/sync', { ...body, lastSequenceNumber: 99 })).map(b => b.sequenceNumber), [2, 3], 'an invalid sequence number clears nothing');
  await write(540);
  assert.deepEqual(res(await c.post('/subscriptions/sync', { ...body, lastSequenceNumber: -1 })), [], '-1 clears everything pending');

  const l = res(await c.post('/subscriptions/list', { clientId: 'fuuz-edge', subscriptionIds: [s.subscriptionId] }).then(r => ({ status: r.status, body: { result: r.body.results[0].result } })));
  assert.deepEqual(l.monitoredObjects, [{ elementId: SP, maxDepth: 1 }]);
  const un = await c.post('/subscriptions/unregister', { ...body, elementIds: [SP, SP] });
  assert.deepEqual(un.body.results.map(x => x.success), [true, false]);
  const del = await c.post('/subscriptions/delete', { clientId: 'fuuz-edge', subscriptionIds: [s.subscriptionId, 'nope'] });
  assert.deepEqual(del.body.results.map(x => x.success), [true, false]);
  assert.equal((await c.post('/subscriptions/sync', body)).status, 404);
  await write(600);
});

test('a composition subscription carries components to maxDepth', async () => {
  const s = await newSub();
  const body = { clientId: 'fuuz-edge', subscriptionId: s.subscriptionId };
  await c.post('/subscriptions/register', { ...body, elementIds: [FILLER], maxDepth: 0 });
  await c.post('/subscriptions/sync', { ...body, lastSequenceNumber: -1 });
  await write(555);
  const b = res(await c.post('/subscriptions/sync', body));
  const u = b.at(-1).updates.find(x => x.value?.speedSetpoint === 555);
  assert.ok(u, 'the filler update carries the new set point');
  assert.equal(u.components[SP].value, 555);
  assert.ok(u.components['cbus-l3-filler-drive'].components['cbus-l3-filler-drive-current']);
  await c.post('/subscriptions/delete', { clientId: 'fuuz-edge', subscriptionIds: [s.subscriptionId] });
  await write(600);
});

test('queue overflow drops the oldest and answers 206', async () => {
  app.sim.setSettings({ queueLimit: 3 });
  try {
    const s = await newSub();
    const body = { clientId: 'fuuz-edge', subscriptionId: s.subscriptionId };
    await c.post('/subscriptions/register', { ...body, elementIds: [SP] });
    for (const v of [601, 602, 603, 604, 605]) { await write(v); }
    const r = await c.post('/subscriptions/sync', body);
    assert.equal(r.status, 206);
    assert.equal(r.body.responseDetail.title, 'Updates dropped due to queue overflow');
    assert.deepEqual(r.body.result[0].updates.map(u => u.value), [603, 604, 605]);
    assert.equal((await c.post('/subscriptions/sync', body)).status, 200, 'reported once');
  } finally { app.sim.setSettings({ queueLimit: 1000 }); await write(600); }
});

test('SSE stream: queued updates first, then live; sync refused while open; one stream per subscription', async () => {
  const s = await newSub();
  const body = { clientId: 'fuuz-edge', subscriptionId: s.subscriptionId };
  await c.post('/subscriptions/register', { ...body, elementIds: [SP] });
  const st = openStream(app.base() + '/subscriptions/stream', body, { gzip: true });
  await st.ready;
  assert.equal(st.status, 200);
  assert.match(st.headers['content-type'], /text\/event-stream/);
  const queued = await st.next();
  assert.deepEqual(queued.map(u => u.elementId), [SP], 'the initial value queued before the stream opened');
  await write(612);
  const live = await st.next();
  assert.equal(live[0].value, 612);
  assert.deepEqual(vqtProblems(live[0]), []);
  assert.equal((await c.post('/subscriptions/sync', body)).status, 400);

  const st2 = openStream(app.base() + '/subscriptions/stream', body);
  await st2.ready;
  await st.closed;
  await write(613);
  assert.equal((await st2.next())[0].value, 613);
  st2.close();
  await sleep(100);
  assert.deepEqual(res(await c.post('/subscriptions/sync', { ...body, lastSequenceNumber: -1 })), [], 'sync works again once the stream is closed');
  await write(600);
});

test('an SSE client that stops reading is dropped instead of filling memory', async () => {
  const s = await newSub('slow'), ORDER = app.sim.tag('LineOrder');
  const id = [...app.ctx.server.space.objects.values()].find(o => o.tagId === ORDER.id || o.tag?.id === ORDER.id).elementId;
  const body = { clientId: 'slow', subscriptionId: s.subscriptionId };
  await c.post('/subscriptions/register', { ...body, elementIds: [id] });
  const st = openStream(app.base() + '/subscriptions/stream', body);
  (await st.ready).pause();
  const dropped = () => app.sim.log.entries.some(e => /the client does not read it/.test(e.summary));
  for (let i = 0; i < 40 && !dropped(); i++) { app.sim.write('LineOrder', String(i % 10).repeat(1 << 20), 'ui'); await sleep(20); }
  assert.ok(dropped());
  st.close();
  app.sim.write('LineOrder', 'x', 'ui');
});

test('subscriptions expire after the TTL without sync or stream', async () => {
  const s = await newSub();
  app.ctx.server.subs.sweep(Date.now() + 301000);
  assert.equal((await c.post('/subscriptions/sync', { clientId: 'fuuz-edge', subscriptionId: s.subscriptionId })).status, 404);
});

test('streaming can be refused (501), so clients fall back to sync', async () => {
  app.sim.setSettings({ stream: 'refuse' });
  try {
    const info = (await c.get('/info')).body.result;
    assert.equal(info.capabilities.subscribe.stream, false);
    const s = await newSub();
    const r = await c.post('/subscriptions/stream', { clientId: 'fuuz-edge', subscriptionId: s.subscriptionId });
    assert.equal(r.status, 501);
  } finally { app.sim.setSettings({ stream: 'allow' }); }
});
