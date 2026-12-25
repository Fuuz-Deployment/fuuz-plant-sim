/* The AMR missions in Fuuz (fuuz/dashboards/amr-flow.mjs, amr-missions.mjs): the flows run node by node, with their real
   JSONata, against a small stand-in for the Fuuz records and the fleet manager's real message decoders. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import jsonata from 'jsonata';
import { ackFlow, historyFlow, needFlow, requestFlow, AMR_FLOWS } from '../../dashboards/amr-flow.mjs';
import { KEEP_ORDER, LISTS, MODELS } from '../../dashboards/amr-missions.mjs';
import { missionAck, missionOffer } from '../../../apps/mqtt-amr-fleet/src/server/schemas.ts';

const plain = x => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FIELDS = Object.fromEntries(MODELS.map(m => [m.definition.name, new Set(m.definition.fields.map(f => f.name))]));

/* before(update, id): waits, or throws, before an update of a mission reaches the database */
function fuuz({ fleet = () => false, times = null, before: hold = () => {} } = {}) {
  const db = { missions: [], events: [] }, calls = [];
  let n = 0;
  const known = (model, o) => { for (const k of Object.keys(o)) { assert.ok(FIELDS[model].has(k), `${model}.${k} is a field`); } return o; };
  const evaluate = async (expr, input, context) => {
    const e = jsonata(expr);
    return plain(await e.evaluate(input, { state: { context } }));
  };
  /* the Execute Device Function node, with the checks Fuuz makes */
  function publish(deviceId, functionId, request) {
    assert.deepEqual([deviceId, functionId], ['simsAmrFleetMqtt', 'mqttPublish']);
    for (const m of request) {
      assert.deepEqual([Object.keys(m).sort(), m.encoding], [['encoding', 'payload', 'topic'], 'UTF8'], 'Fuuz refuses any qualityOfService');
      const r = { topic: m.topic.replace('acme/columbus-dc/fleet-', ''), data: JSON.parse(m.payload) };
      calls.push(r);
      if (fleet(r) === false) { throw new Error('timeout'); }
    }
    return { success: true };
  }
  async function api(statement, v) {
    if (/createSimsAmrMissionEvent/.test(statement)) {
      for (const { create } of v.e) { if (db.events.some(x => x.id === create.id)) { throw new Error('id is not unique'); } db.events.push(known('SimsAmrMissionEvent', create)); }
      return { createSimsAmrMissionEvent: v.e.map(x => ({ id: x.create.id })) };
    }
    if (/createSimsAmrMission\(/.test(statement)) {
      const made = v.p.map(({ create }) => ({ id: 'id' + ++n, number: 'F-' + String(n).padStart(5, '0'), ...known('SimsAmrMission', create) }));
      db.missions.push(...made);
      return { createSimsAmrMission: made };
    }
    if (/updateSimsAmrMission\(/.test(statement)) {
      for (const e of v.e || []) { const x = db.events.find(y => y.id === e.where.id); if (x) { Object.assign(x, e.update); } else { db.events.push(known('SimsAmrMissionEvent', e.create)); } }
      const out = [];
      for (const p of v.p) {
        await hold(p.update, p.where.id);
        const before = db.missions.find(m => m.id === p.where.id);
        assert.ok(before, 'the mission to update exists');
        Object.assign(before, plain(await jsonata(KEEP_ORDER).evaluate(known('SimsAmrMission', p.update), { before: plain(before) })));
        out.push(plain(before));
      }
      return { updateSimsAmrMission: out };
    }
    const edges = l => ({ total: l.length, edges: l.map(node => ({ node })) }), W = db.missions.filter(m => m.status === 'WAITING');
    if (/\$need: String!/.test(statement)) { return { simsAmrMission: edges(db.missions.filter(m => m.id === v.id && m.needId === v.need && m.status === 'SENT')) }; }
    if (/claim:/.test(statement)) { return { claim: edges(db.events.filter(e => e.id === v.event)), simsAmrMission: edges(db.missions.filter(m => m.id === v.id)) }; }
    if (/dataFlowExecutionMetric/.test(statement)) {
      if (!times) { throw new Error('not allowed'); }
      return { dataFlowExecutionMetric: edges(times) };
    }
    if (/simsAmrMissionEvent/.test(statement)) { return { sent: edges(db.missions.filter(m => m.status !== 'WAITING')), waiting: edges(W), simsAmrMissionEvent: edges(db.events) }; }
    if (/unanswered:/.test(statement)) {
      assert.doesNotMatch(statement, /total/, 'nothing is counted for a robot');
      assert.deepEqual(statement.match(/first: \d+/g), ['first: 1', 'first: 1', 'first: 50'], 'only the next mission, and what the robot still has');
      const fits = m => v.types.includes(m.missionType) && v.robots.includes(m.requestedRobot);
      return { next: edges(W.filter(fits).sort((a, b) => Date.parse(a.queueAt) - Date.parse(b.queueAt)).slice(0, 1)),
        unanswered: edges(db.missions.filter(m => m.status === 'SENT' && m.robot === v.robot).slice(0, 1)),
        open: edges(db.missions.filter(m => m.robot === v.robot && ['RECEIVED', 'ACKNOWLEDGED', 'STARTED', 'IN_PROCESS'].includes(m.status))) };
    }
    return { simsAmrMission: edges(W.slice(0, +/first: (\d+)/.exec(statement)[1])) };
  }
  async function run(flow, input) {
    const byId = new Map(flow.nodes.map(x => [x.id, x]));
    let response;
    const go = async (ids, data, ctx) => { for (const id of ids) { await step(byId.get(id), data, ctx); } };
    async function step(x, data, ctx) {
      const d = x.data, ev = t => evaluate(t, data, ctx);
      switch (x.type) {
        case 'request': case 'deviceSubscription': return go(d.nextNodes, data, ctx);
        case 'setContext': return go(d.nextNodes, data, await ev(d.transform));
        case 'mergeContext': return go(d.nextNodes, data, { ...ctx, ...await ev(d.transform) });
        case 'transform': return go(d.nextNodes, await ev(d.transform), ctx);
        case 'when': return await ev(d.transform) ? go(d.nextNodes, data, ctx) : undefined;
        case 'ifElse': return go(await ev(d.transform) ? d.onTrueNextNodes : d.onFalseNextNodes, data, ctx);
        case 'switch': for (const b of d.branches) { if (await ev(b.transform)) { return go(b.nextNodes, data, ctx); } } return undefined;
        case 'executeDeviceFunction V2': {
          assert.equal(typeof d.requestTransform, 'string', 'Fuuz cannot evaluate a list of expressions');
          return go(d.nextNodes, publish(await ev(d.deviceIdTransform), await ev(d.functionIdTransform), await ev(d.requestTransform)), ctx);
        }
        case 'tryCatch': try { return await go(d.tryNextNodes, data, ctx); } catch { return go(d.catchNextNodes, data, ctx); }
        case 'query': return go(d.nextNodes, await api(d.query, await ev(d.variablesTransform)), ctx);
        case 'mutate': return go(d.nextNodes, await api(d.mutation, await ev(d.variablesTransform)), ctx);
        case 'javascriptTransform': return go(d.nextNodes, vm.runInNewContext(`(function ($, $state) {${d.transform}})`)(data, { context: ctx }), ctx);
        case 'response': response = (await ev(d.responseTransform)).data; return undefined;
        default: throw new Error('node type ' + x.type);
      }
    }
    await go([flow.nodes[0].id], input, {});
    return response;
  }
  const needs = (robot, type, more = {}) => run(needFlow(), { value: { topic: 'acme/columbus-dc/fleet-needs', parsedValue: { needId: 'n' + ++n, robot, type, runId: 'run1', sentAt: new Date().toISOString(), ...more } } });
  const step = (m, seq, phase, more = {}) => run(ackFlow(), { value: { topic: 'acme/columbus-dc/fleet-steps', parsedValue: { missionId: m.number, fuuzId: m.id, seq, phase, robot: 'PM-01', route: 'RCV-1 → RK-01', sentAt: new Date(1e12 + seq * 1000).toISOString(), ...more } } });
  const update = (id, u) => api('mutation { updateSimsAmrMission(payload: $p) }', { p: [{ where: { id }, update: u }] });
  return { db, calls, needs, step, update, request: b => run(requestFlow(), b), history: b => run(historyFlow(), b) };
}
const ACCEPT = r => {
  /* what the simulator would refuse to read fails here */
  const d = { orders: missionOffer, acks: missionAck }[r.topic]?.(r.data);
  assert.ok(!d || d.ok, d?.error);
  assert.ok(['orders', 'acks', 'news'].includes(r.topic), r.topic);
};
const MOVE = { action: 'request', type: 'transport', from: 'RCV-1', to: 'RK-01', robot: 'any', load: 'Seat frame' };

test('every node a flow points at exists', () => {
  for (const f of AMR_FLOWS) {
    const nodes = f.flow().nodes, ids = new Set(nodes.map(x => x.id));
    const next = x => [...(x.data.nextNodes || []), ...(x.data.onTrueNextNodes || []), ...(x.data.onFalseNextNodes || []), ...(x.data.tryNextNodes || []), ...(x.data.catchNextNodes || []), ...(x.data.branches || []).flatMap(b => b.nextNodes)];
    assert.deepEqual(nodes.flatMap(next).filter(i => !ids.has(i)), [], f.id);
  }
});

test('a mission: created by a user, given to the robot that asks, followed to the end', async () => {
  const f = fuuz({ fleet: ACCEPT });
  const r = await f.request(MOVE);
  assert.equal(r.accepted, true, r.reason);
  assert.equal(r.missionId, 'F-00001');
  assert.deepEqual(r.mission.stops, ['RCV-1', 'RK-01']);
  assert.match(r.note, /waiting in Fuuz until a robot asks/);
  const m = f.db.missions[0];
  assert.deepEqual([m.status, m.priority, m.requestedRobot], ['WAITING', 2, 'ANY']);
  await f.needs('CB-01', 'cart', { needId: 'cart' });
  await f.needs('PM-01', 'pallet', { needId: 'x1' });
  const offers = f.calls.filter(c => c.topic === 'orders').map(c => c.data);
  const got = offers.find(o => o.mission);
  assert.deepEqual([got.mission.id, got.mission.fuuzId, got.mission.from, got.mission.to, got.mission.load], ['F-00001', m.id, 'RCV-1', 'RK-01', 'Seat frame']);
  assert.deepEqual([m.status, m.attempt], ['SENT', 1]);
  for (const [i, p] of ['QUEUED', 'ASSIGNED', 'TO_SOURCE', 'LOADING', 'TO_DESTINATION', 'UNLOADING', 'DONE'].entries()) { await f.step(m, i + 1, p); }
  assert.equal(m.status, 'COMPLETED');
  const at = k => Date.parse(m[k]) - 1e12;
  assert.deepEqual([at('receivedAt'), at('acknowledgedAt'), at('startedAt'), at('inProcessAt'), at('completedAt')], [1000, 2000, 3000, 4000, 7000]);
  assert.equal(f.db.events.length, 8, 'sent, then the seven steps');
  assert.equal(f.calls.filter(c => c.topic === 'acks').length, 7);
});

test('steps out of order and steps sent twice: the status never goes back', async () => {
  const f = fuuz({ fleet: ACCEPT });
  await f.request(MOVE); await f.needs('PM-01', 'pallet');
  const m = f.db.missions[0];
  await f.step(m, 3, 'TO_SOURCE'); await f.step(m, 1, 'QUEUED'); await f.step(m, 2, 'ASSIGNED'); await f.step(m, 3, 'TO_SOURCE');
  assert.deepEqual([m.status, m.phase, m.lastSeq], ['STARTED', 'TO_SOURCE', 3]);
  assert.ok(m.receivedAt && m.acknowledgedAt, 'the late ones still fill in their time');
  assert.equal(f.db.events.length, 4);
});

test('the best mission: urgent first, waiting time counts, only what the robot can do', async () => {
  const f = fuuz({ fleet: ACCEPT });
  await f.request({ ...MOVE, priority: '3' }); await f.request({ ...MOVE, priority: '1' }); await f.request({ action: 'request', type: 'park', robot: 'PM-02' });
  await f.needs('PM-01', 'pallet');
  assert.equal(f.db.missions[1].status, 'SENT', 'the urgent one');
  await f.step(f.db.missions[1], 1, 'QUEUED');
  f.db.missions[0].queueAt = new Date(Date.parse(f.db.missions[0].queueAt) - 2 * 3600e3).toISOString();
  await f.request({ ...MOVE, priority: '1' });
  await f.needs('PM-01', 'pallet');
  assert.equal(f.db.missions[0].status, 'SENT', 'low priority, but two hours old');
  assert.equal(f.db.missions[2].status, 'WAITING', 'the one for PM-02 waits for PM-02');
  await f.needs('PM-02', 'pallet'); await f.step(f.db.missions[3], 1, 'QUEUED', { robot: 'PM-02' }); await f.needs('PM-02', 'pallet');
  assert.deepEqual([f.db.missions[3].robot, f.db.missions[2].robot], ['PM-02', 'PM-02'], 'the urgent one, then its own');
});

test('two robots that ask at once never get the same mission', async () => {
  const f = fuuz({ fleet: ACCEPT });
  await f.request(MOVE);
  await Promise.all([f.needs('PM-01', 'pallet'), f.needs('PM-02', 'pallet')]);
  const offers = f.calls.filter(c => c.topic === 'orders').map(c => c.data);
  assert.equal(offers.length, 2, 'both get an answer');
  assert.equal(offers.filter(o => o.mission).length, 1);
});

const offered = f => f.calls.filter(c => c.data?.mission);

test('three robots that ask while the first one is still being assigned: one mission, one robot', async () => {
  const f = fuuz({ fleet: ACCEPT, before: async u => { if (u.robot === 'PM-01') { await sleep(200); } } });
  await f.request(MOVE);
  const ask = async (robot, after) => { await sleep(after); await f.needs(robot, 'pallet'); };
  await Promise.all([ask('PM-01', 0), ask('PM-02', 40), ask('PM-03', 90)]);
  const m = f.db.missions[0];
  assert.deepEqual([offered(f).length, m.status, m.robot, m.attempt], [1, 'SENT', 'PM-01', 1]);
  assert.equal(f.calls.filter(c => c.topic === 'orders').length, 3, 'all three get an answer');
});

test('a claim whose assignment never came: another robot gets the mission after a minute, and a late assignment changes nothing', async () => {
  let lose = true;
  const f = fuuz({ fleet: ACCEPT, before: u => { if (lose && u.robot === 'PM-01') { lose = 'lost'; throw new Error('timeout'); } if (lose === 'lost' && 'attempt' in u) { throw new Error('timeout'); } } });
  await f.request(MOVE);
  const m = f.db.missions[0];
  await f.needs('PM-01', 'pallet').catch(() => {});
  lose = false;
  await f.needs('PM-02', 'pallet');
  assert.deepEqual([offered(f).length, m.status, m.attempt], [0, 'WAITING', 0], 'the claim is fresh: hands off');
  f.db.events[0].recordedAt = new Date(Date.now() - 61e3).toISOString();
  await f.needs('PM-02', 'pallet'); await f.needs('PM-02', 'pallet', { needId: 'second' });
  assert.deepEqual([offered(f).length, m.status, m.robot, m.attempt], [1, 'SENT', 'PM-02', 2]);
  const [late] = (await f.update(m.id, { status: 'SENT', robot: 'PM-01', needId: 'first', attempt: 1, lastSeq: 0 })).updateSimsAmrMission;
  assert.deepEqual([late.robot, late.needId, late.attempt], ['PM-02', 'second', 2]);
  await f.update(m.id, { attempt: 1 });
  assert.equal(m.attempt, 2, 'the number of attempts never goes down');
});

test('an assignment the database refused is not offered', async () => {
  const f = fuuz({ fleet: ACCEPT, before: async (u, id) => { if (u.status === 'SENT') { Object.assign(f.db.missions.find(m => m.id === id), { status: 'CANCELLED', completedAt: new Date().toISOString() }); } } });
  await f.request(MOVE);
  await f.needs('PM-01', 'pallet');
  assert.deepEqual([offered(f).length, f.db.missions[0].status, f.db.missions[0].robot], [0, 'CANCELLED', undefined]);
  assert.equal(f.calls.filter(c => c.topic === 'orders').length, 1, 'the robot is told there is none');
});

test('cancel waiting ones: one a robot got in the meantime keeps running, one the fleet manager cancels ends', async () => {
  const f = fuuz({ fleet: ACCEPT, before: async (u, id) => { if (u.status === 'CANCELLED' && id === 'id1' && !('lastSeq' in u)) { Object.assign(f.db.missions[0], { status: 'SENT', robot: 'PM-01' }); } } });
  for (let i = 0; i < 3; i++) { await f.request(MOVE); }
  assert.equal((await f.request({ action: 'cancelWaiting' })).note, '2 waiting missions cancelled');
  const m = f.db.missions[0];
  assert.deepEqual([m.status, m.completedAt, m.result], ['SENT', undefined, undefined]);
  await f.step(m, 1, 'CANCELLED');
  assert.equal(m.status, 'CANCELLED');
});

test('cancel waiting ones: all of them, also when there are more than one page', async () => {
  const f = fuuz();
  for (let i = 0; i < 8; i++) { await f.request({ action: 'samples', count: 300 }); }
  assert.equal((await f.request({ action: 'cancelWaiting' })).note, '2400 waiting missions cancelled');
  assert.equal(f.db.missions.filter(m => m.status !== 'CANCELLED').length, 0);
});

test('refused: back to waiting for another robot, or rejected for good', async () => {
  let retry = true;
  const f = fuuz({ fleet: ACCEPT });
  await f.request(MOVE);
  const m = f.db.missions[0];
  const refuse = needId => f.step(m, 0, 'REFUSED', { needId, retry, reason: 'the queue is full' });
  await f.needs('PM-01', 'pallet', { needId: 'a1' });
  await refuse('an earlier offer');
  assert.equal(m.status, 'SENT', 'a late refusal of another offer changes nothing');
  await refuse('a1');
  assert.deepEqual([m.status, m.result], ['WAITING', 'PM-01: the queue is full']);
  retry = false; await f.needs('PM-01', 'pallet', { needId: 'a2' }); await refuse('a2');
  assert.equal(m.status, 'REJECTED');
  assert.equal(m.attempt, 2);
  assert.equal(f.calls.filter(c => c.topic === 'acks').length, 0, 'a refusal is no step');
});

test('an offer that never arrived: only the robot it was for gets it again, when it asks again', async () => {
  let down = true;
  const f = fuuz({ fleet: r => !(down && r.topic === 'orders') && ACCEPT(r) });
  await f.request(MOVE);
  const m = f.db.missions[0], offered = () => f.calls.filter(c => c.data?.mission).length;
  await f.needs('PM-01', 'pallet').catch(() => {});
  down = false;
  const before = offered();
  m.sentAt = new Date(Date.now() - 3600e3).toISOString();
  await f.needs('PM-02', 'pallet');
  assert.equal(offered(), before, 'never to another robot');
  await f.needs('PM-01', 'pallet');
  assert.deepEqual([offered(), m.status, m.robot], [before + 1, 'SENT', 'PM-01']);
  await f.step(m, 1, 'QUEUED');
  await f.needs('PM-01', 'pallet');
  assert.equal(offered(), before + 1, 'it has it: not again');
});

test('a restarted simulator: the missions of its earlier run are closed', async () => {
  const f = fuuz({ fleet: ACCEPT });
  await f.request(MOVE); await f.needs('PM-01', 'pallet');
  const m = f.db.missions[0];
  await f.step(m, 1, 'QUEUED');
  await f.needs('PM-01', 'pallet');
  assert.equal(m.status, 'RECEIVED', 'the same run');
  await f.needs('PM-01', 'pallet', { runId: 'run2' });
  assert.equal(m.status, 'FAILED');
  assert.match(m.result, /restarted/);
});

test('requests that make no sense are answered with the reason, and nothing is created', async () => {
  const f = fuuz({ fleet: ACCEPT });
  for (const [b, why] of [[{ ...MOVE, type: 'fly' }, /mission type/], [{ ...MOVE, from: 'CHG-1' }, /source station/], [{ ...MOVE, to: 'RCV-1' }, /same station/], [{ ...MOVE, robot: 'X-1' }, /Unknown robot/],
    [{ action: 'request', type: 'park', robot: 'any' }, /Choose a robot/], [{ action: 'request', type: 'milkrun', robot: 'PM-01' }, /tugger/], [{ ...MOVE, load: '<b>' }, /Load/], [{ ...MOVE, priority: '9' }, /Priority/]]) {
    const r = await f.request(b);
    assert.equal(r.accepted, false); assert.match(r.reason, why);
  }
  assert.equal(f.db.missions.length, 0);
});

test('samples: as many as asked for, all of them can run, every robot type gets some; then cancelled', async () => {
  const f = fuuz();
  const r = await f.request({ action: 'samples', count: 200 });
  assert.match(r.note, /^200 sample missions added, waiting in Fuuz; the gateway is not reachable/);
  assert.equal(f.db.missions.length, 200);
  const station = new Map(LISTS.stations.map(s => [s.id, s])), type = new Map(LISTS.types.map(t => [t.id, t]));
  for (const m of f.db.missions) {
    assert.ok(type.has(m.missionType) && [1, 2, 3].includes(m.priority) && LISTS.loads.includes(m.load), JSON.stringify(m));
    if (m.missionType === 'transport') { assert.ok(station.get(m.fromStation).pickDrop && station.get(m.toStation).pickDrop && m.fromStation !== m.toStation); }
  }
  assert.ok(new Set(f.db.missions.map(m => m.missionType)).size >= 4);
  assert.equal((await f.request({ action: 'samples', count: 1 })).note.startsWith('1 '), true);
  assert.equal((await f.request({ action: 'cancelWaiting' })).note, '201 waiting missions cancelled');
  assert.ok(f.db.missions.every(m => m.status === 'CANCELLED' && m.completedAt));
  assert.equal((await f.request({ action: 'cancelWaiting' })).note, 'No mission is waiting');
});

test('the pick lists are the site\'s own', async () => {
  const { ok, options } = await fuuz().request({ action: 'options' });
  assert.equal(ok, true);
  assert.deepEqual(options, plain(LISTS));
});

test('the history: a page, and the missions as rows', async () => {
  const f = fuuz({ fleet: ACCEPT });
  await f.request(MOVE); await f.request(MOVE); await f.needs('PM-01', 'pallet'); await f.step(f.db.missions[0], 1, 'QUEUED');
  const page = await f.history({ page: true, theme: 'dark"><' });
  assert.match(page.markdown, /^<iframe [^>]*srcdoc="[^"]*"><\/iframe>$/);
  assert.ok(page.markdown.includes('__THEME__=&quot;dark&quot;'));
  const h = JSON.parse((await f.history({})).history);
  assert.equal(h.rows.length, 2);
  assert.ok(h.rows.every(x => x.r.length === 20));
  assert.equal(h.events.length, 2);
  const one = fuuz({ fleet: ACCEPT }); await one.request(MOVE);
  const h1 = JSON.parse((await one.history({})).history);
  assert.deepEqual([h1.rows.length, h1.rows[0].r.length, h1.events.length], [1, 20, 0]);
});

test('the data models use only the change-capture settings Fuuz accepts', () => {
  /* the installer refuses a model with any other key here */
  for (const m of MODELS) { assert.deepEqual(Object.keys(m.definition.metadata.mfgx.dataChangeCapture).sort(), ['exposed', 'retentionDays'], m.definition.name); }
});

test('the queries use only what Fuuz GraphQL has: no _ne, and no fragments (output types have other names)', () => {
  for (const f of AMR_FLOWS) {
    for (const x of f.flow().nodes) { assert.doesNotMatch((x.data.query ?? '') + (x.data.mutation ?? ''), /_ne\b|\bfragment\b/, `${f.id}: ${x.name}`); }
  }
});

test('the history has the time of each flow node, and works for a user who may not see them', async () => {
  const at = (nodeId, ...ms) => ms.map(executionTimeMs => ({ dataFlowId: 'simsAmrMissionNeed', nodeId, errored: false, executionTimeMs }));
  const flows = async times => JSON.parse((await fuuz({ times }).history({})).history).flows;
  assert.deepEqual((await flows([...at('find', 90, 30, 40), ...at('need', 5), { ...at('need', 900)[0], errored: true }]))[0].nodes, [{ name: 'Read the Request', runs: 1, median: 5, p90: 5 }, { name: 'The Next Mission for It', runs: 3, median: 40, p90: 40 }]);
  assert.deepEqual((await flows(null)).map(f => f.nodes.length), [0, 0]);
});

test('the Missions page: durations, and counts that hold for missions it has no row for', async () => {
  const src = readFileSync(new URL('../../dashboards/amr-history.js', import.meta.url), 'utf8');
  const pick = (from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
  const page = vm.runInNewContext(`(function () { var COLS = ['id', 'status', 'route', 'phase'], TIMES = ['requestedAt', 'sentAt', 'completedAt'], M = {}, events = {}, waitingTotal = 0, loaded, loadedAt = 0, skew = 0;
    function draw() {}
    ${pick('function dur(', 'function two(')} ${pick('function fromRow(', 'function onMission(')} function flows() {} ${src.slice(src.indexOf('function onMission('), src.indexOf('M[m.id] = m; draw();'))} M[m.id] = m; }
    return { dur, onHistory, onMission, counts: function () { return waitingTotal; } }; })()`);
  assert.deepEqual([999, 59960, 119800, 3599900, 7199000].map(page.dur), ['999 ms', '1 min 0 s', '2 min 0 s', '1 h 0 min', '2 h 0 min']);
  const T = Date.now(), iso = ms => new Date(T + ms).toISOString();
  page.onHistory({ at: T, waiting: 205, rows: [], events: [] });
  page.onMission({ id: 'a', status: 'WAITING', requestedAt: iso(-500) });
  assert.deepEqual(page.counts(), 205, 'its change arrives after the count that includes it');
  page.onMission({ id: 'b', status: 'WAITING', requestedAt: iso(500) });
  assert.deepEqual(page.counts(), 206, 'a new one');
  page.onMission({ id: 'c', status: 'SENT', requestedAt: iso(-9000), sentAt: iso(800) });
  page.onMission({ id: 'a', status: 'CANCELLED', requestedAt: iso(-500), completedAt: iso(900) });
  assert.deepEqual(page.counts(), 204);
});

test('every query of the flows has an index: its fields with one value or a list first, then the one it sorts by', () => {
  const at = Object.fromEntries(MODELS.map(m => [m.definition.name[0].toLowerCase() + m.definition.name.slice(1), m.definition.metadata.mfgx.indices.map(i => i.fields.join())]));
  const queries = AMR_FLOWS.flatMap(f => f.flow().nodes).filter(x => x.type === 'query').flatMap(x => [...x.data.query.matchAll(/(simsAmrMission(?:Event)?)\((.*?), first:/g)]);
  assert.ok(queries.length >= 6);
  for (const [text, name, args] of queries) {
    const eq = [...args.matchAll(/(\w+): \{ _(?:eq|in):/g)].map(m => m[1]), sort = [...args.matchAll(/field: (\w+)/g)].map(m => m[1]);
    if (eq.includes('id')) { continue; }
    assert.ok(at[name].some(i => (i + ',').startsWith([...eq, ...sort].join() + ',')), text);
  }
});
