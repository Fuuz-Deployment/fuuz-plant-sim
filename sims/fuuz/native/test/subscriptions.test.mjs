/* The Subscriptions flow of a package (subscriptions-via-flow.mjs): creates the missing subscriptions, puts the package's
   configuration back on changed ones, and does nothing when all is as shipped. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { subscriptionFlow } from '../../subscriptions-via-flow.mjs';

const row = (id, dev, configuration) => ({ id, name: id, description: '', configuration, deviceGatewayDeviceId: 'g.' + dev, deviceSubscriptionTypeId: 'nodeValues', publishLocalOnly: false });
const SUBS = [row('sims.a.x', 'a', { nodes: ['ns=1;s=x'], storeAndForward: false }), row('sims.a.y', 'a', { nodes: ['ns=1;s=y'], storeAndForward: false, opts: { p: 1, q: 2 } }), row('sims.b.z', 'b', { nodes: ['z'] })];
const flow = subscriptionFlow({ flowId: 'tSubscriptions', moduleId: 't', packageName: 'T', subscriptions: SUBS }).version.flow;

/* runs the flow for one link event against the stored rows; returns the mutations it sent */
async function run(link, stored) {
  const context = {}, sent = [];
  const ev = (x, input) => jsonata(x).evaluate(input, { state: { context } }).then(v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v))));
  const go = async (id, value) => {
    const { type, data } = flow.nodes.find(n => n.id === id);
    let out = value;
    if (type === 'when') { if (!(await ev(data.transform, id === 'mine' ? { value } : value))) { return; } }
    if (type === 'setContext') { Object.assign(context, await jsonata(data.transform).evaluate({ value })); }
    if (type === 'query') { const { ids } = await ev(data.variablesTransform, value); out = { deviceSubscription: { edges: stored.filter(s => ids.includes(s.id)).map(({ id, configuration }) => ({ node: { id, configuration } })) } }; }
    if (type === 'transform') { out = await ev(data.transform, value); }
    if (type === 'mutate') { sent.push([/(create|update)DeviceSubscription/.exec(data.mutation)[1], (await ev(data.variablesTransform, value)).p]); return; }
    for (const n of data.nextNodes) { await go(n, out); }
  };
  await go('link', { after: { id: link } });
  return sent;
}

test('nothing there: creates this link\'s subscriptions; another link: nothing', async () => {
  assert.deepEqual(await run('g.a', []), [['create', SUBS.slice(0, 2).map(create => ({ create }))]]);
  assert.deepEqual(await run('g.b', []), [['create', [{ create: SUBS[2] }]]], 'one row is still a list');
  assert.deepEqual(await run('g.other', []), []);
});

test('as shipped, also with fields the platform added and another key order: no mutation', async () => {
  const stored = [SUBS[0], { ...SUBS[1], configuration: { added: null, opts: { q: 2, p: 1 }, storeAndForward: false, nodes: ['ns=1;s=y'] } }];
  assert.deepEqual(await run('g.a', stored), []);
});

test('another or a missing configuration value is put back; a missing row is created next to it', async () => {
  const update = i => ({ where: { id: SUBS[i].id }, update: { configuration: SUBS[i].configuration } });
  assert.deepEqual(await run('g.a', [{ ...SUBS[0], configuration: { nodes: ['old'], storeAndForward: false } }]), [['create', [{ create: SUBS[1] }]], ['update', [update(0)]]]);
  assert.deepEqual(await run('g.b', [{ ...SUBS[2], configuration: null }]), [['update', [update(2)]]]);
  assert.deepEqual(await run('g.a', [SUBS[0], { ...SUBS[1], configuration: { ...SUBS[1].configuration, storeAndForward: true } }]), [['update', [update(1)]]]);
});
