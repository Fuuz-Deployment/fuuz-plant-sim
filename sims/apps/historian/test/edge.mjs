/*
 * The edge data reduction package (fuuz-edge/build.mjs): the edge flow's steps run the way the gateway runs them
 * (the window transform, the HTTP Client's GET /exec, the shape transform) against a backend holding ten minutes of
 * raw 10 Hz data, and the answer checked against the high-rate model; then the cloud flows' transforms on that batch.
 * Run on the stub by edge.test.mjs and on a real QuestDB by questdb.e2e.test.mjs.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { createHfModel } from '../../../.sims/historian/src/hf-model.mjs';
import { rawLine } from '../../../.sims/historian/src/hf-feeder.mjs';
import { startStub, writeIlp } from '../../../.sims/historian/test/stub.mjs';
import { httpClientDevice } from '../../../.sims/historian/test/lib.mjs';
import {
  build, historianDevice, QUERY_TRANSFORM, SHAPE_TRANSFORM, EDGE_FAIL_TRANSFORM, PARSE_TRANSFORM, AGG_VARIABLES, BATCH_VARIABLES,
  LOG_TRANSFORM, VOLUME_TRANSFORM, VOLUME_VARIABLES, FLOW_EDGE, BACKFILL_TRANSFORM, BACKFILL_RESPONSE
} from '../fuuz-edge/build.mjs';

/* 4 assets (48 tags) at 10 Hz, 2026-12-01 10:00 to 10:10 UTC: two 5-minute windows, 288 000 rows */
export const edgeModel = createHfModel({ seed: '20261203', assets: 4, rateHz: 10 });
export const RAW_FROM = Date.parse('2026-12-01T10:00:00Z'), RAW_TO = Date.parse('2026-12-01T10:10:00Z');

export async function edgeStub() {
  const s = await startStub();
  const rows = edgeModel.generate(RAW_FROM, RAW_TO);
  for (let i = 0; i < rows.length; i += 20000) { writeIlp(s.db, rows.slice(i, i + 20000).map(rawLine).join('\n')); }
  return { url: s.url, password: 'quest', stop: s.close };
}

/* JSONata builds objects without a prototype; compare plain JSON */
const plain = x => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const ev = async (expr, input, bindings) => plain(await jsonata(expr).evaluate(input, bindings));
/* a device function as the cloud answers it: error is there, null, on success */
const nullError = f => async (...args) => { const r = await f(...args); return r && typeof r === 'object' && !('error' in r) ? { error: null, ...r } : r; };

/* one executeDeviceFunction V2 node: each requestTransform field evaluated on the payload, then the device call */
async function deviceNode(node, payload, call) {
  const d = node.data;
  const request = {};
  for (const [k, expr] of Object.entries(d.requestTransform)) { request[k] = await ev(expr, payload); }
  return call({ deviceId: await ev(d.deviceIdTransform, payload), functionId: await ev(d.functionIdTransform, payload), request });
}

export function edgeSuite(label, startBackend, { skip = false } = {}) {
  let b;
  const truth = skip ? null : edgeModel.generate(RAW_FROM, RAW_TO);
  before(async () => { if (!skip) { b = await startBackend(); } });
  after(async () => { if (b?.stop) { await b.stop(); } });
  const t = (name, fn) => test(`${label}: ${name}`, { skip }, fn);
  const pkg = build({ passwd: 'quest' });
  const edge = pkg.flows.find(f => f.id === FLOW_EDGE);
  const node = id => edge.nodes.find(x => x.id === id);

  /* the edge flow, try path: win -> get -> shape; a throw goes down the catch path (fail) */
  async function runEdge(input, { passwd } = {}) {
    const dev = historianDevice(passwd ?? b.password);
    const call = httpClientDevice(b.url, dev);
    try {
      const q = await ev(node('win').data.transform, input);
      const res = await deviceNode(node('get'), q, call);
      return { batch: await ev(node('shape').data.transform, res), path: q.path };
    } catch (e) {
      return { batch: await ev(node('fail').data.transform, { message: e.message }), failed: e.message };
    }
  }

  const rawOf = (tag, from, to) => truth.filter(r => r.tag === tag && r.ts >= from && r.ts < to);
  const W0 = RAW_FROM, W1 = RAW_FROM + 300000;

  t('edge flow: one row per tag for the window, the aggregates the raw data\'s', async () => {
    const { batch, failed } = await runEdge({ windowEnd: '2026-12-01T10:05:00Z' });
    assert.equal(failed, undefined, failed);
    assert.equal(batch.windowStart, '2026-12-01T10:00:00.000Z');
    assert.equal(batch.windowEnd, '2026-12-01T10:05:00.000Z');
    assert.equal(batch.tags, 48);
    assert.equal(batch.aggregateRows, 48);
    assert.equal(batch.rawRows, 48 * 3000);
    assert.equal(batch.reduction, 3000);
    assert.equal(batch.rawRatePerSecond, 480);
    assert.equal(batch.gateway, 'sims-gateway');
    for (const a of batch.aggregates) {
      const raw = rawOf(a.tag, W0, W1);
      const v = raw.map(r => r.value);
      const mean = v.reduce((x, y) => x + y, 0) / v.length;
      const sd = Math.sqrt(v.reduce((x, y) => x + (y - mean) ** 2, 0) / (v.length - 1));
      const good = raw.filter(r => r.quality === 'GOOD').length;
      assert.equal(a.id, `SPARTANBURG.${a.tag.replace('/', '.')}.2026-12-01T10:00:00.000Z`);
      assert.equal(a.samples, 3000);
      assert.equal(a.goodSamples, good, a.tag);
      assert.equal(a.quality, good === 3000 ? 'GOOD' : good / 3000 >= 0.8 ? 'UNCERTAIN' : 'BAD');
      assert.ok(Math.abs(a.avg - mean) < 1e-4, `${a.tag} avg ${a.avg} vs ${mean}`);
      assert.ok(Math.abs(a.stddev - sd) < 1e-4, `${a.tag} stddev ${a.stddev} vs ${sd}`);
      assert.equal(a.min, Math.min(...v));
      assert.equal(a.max, Math.max(...v));
      assert.equal(a.first, v[0]);
      assert.equal(a.last, v[v.length - 1]);
      assert.equal(a.unit, raw[0].unit);
      assert.equal(a.bucketSeconds, 300);
      assert.equal(a.windowEnd, '2026-12-01T10:05:00.000Z');
    }
  });

  t('edge flow: a windowEnd inside a window aggregates the window before it; an empty window sends no rows', async () => {
    const { batch } = await runEdge({ windowEnd: '2026-12-01T10:07:42Z' });
    assert.equal(batch.windowStart, '2026-12-01T10:00:00.000Z');
    const next = (await runEdge({ windowEnd: '2026-12-01T10:10:00Z' })).batch;
    assert.equal(next.windowStart, '2026-12-01T10:05:00.000Z');
    assert.equal(next.rawRows, 48 * 3000);
    const empty = (await runEdge({ windowEnd: '2026-12-01T12:00:00Z' })).batch;
    assert.equal(empty.error, undefined);
    assert.equal(empty.windowStart, '2026-12-01T11:55:00.000Z');
    assert.equal(empty.aggregateRows, 0);
    assert.equal(empty.rawRows, 0);
    assert.deepEqual(empty.aggregates, []);
  });

  t('edge flow: a refused logon goes down the catch path and reaches the cloud as { error }', async () => {
    const { batch, failed } = await runEdge({ windowEnd: '2026-12-01T10:05:00Z' }, { passwd: 'wrong' });
    assert.match(failed, /HTTP 401/);
    assert.match(batch.error, /historian query failed \(HTTP 401\)/);
    assert.deepEqual(batch.aggregates, []);
    assert.equal(batch.gateway, 'sims-gateway');
  });

  t('cloud: the batch parsed from the subscription message, upsert variables for both models, the log line', async () => {
    const { batch } = await runEdge({ windowEnd: '2026-12-01T10:05:00Z' });
    /* the HTTP Server hands the POSTed JSON on as the subscription's value, as a string or as { body } */
    assert.deepEqual(await ev(PARSE_TRANSFORM, { value: JSON.stringify(batch) }), [batch]);
    assert.deepEqual(await ev(PARSE_TRANSFORM, { value: { body: batch } }), [batch]);
    const state = { context: { batches: [batch] } };
    const agg = await ev(AGG_VARIABLES, {}, { state });
    assert.equal(agg.p.length, 48);
    const one = agg.p[0];
    assert.deepEqual(one.where, { id: one.create.id });
    assert.equal(one.update.id, undefined);
    assert.equal(one.create.gatewayId, 'sims-gateway');
    assert.match(one.create.receivedAt, /^\d{4}-\d\d-\d\dT/);
    const run = await ev(BATCH_VARIABLES, {}, { state });
    assert.equal(run.p.length, 1);
    assert.equal(run.p[0].create.id, 'sims-gateway.2026-12-01T10:00:00.000Z');
    assert.equal(run.p[0].create.rawRows, 144000);
    assert.equal(run.p[0].create.aggregateRows, 48);
    assert.equal(run.p[0].create.error, undefined);
    assert.match(await ev(LOG_TRANSFORM, {}, { state }), /144000 raw rows on-prem -> 48 aggregate rows stored \(3000:1\)/);
    const failed = (await runEdge({ windowEnd: '2026-12-01T10:05:00Z' }, { passwd: 'wrong' })).batch;
    const fr = await ev(BATCH_VARIABLES, {}, { state: { context: { batches: [failed] } } });
    assert.match(fr.p[0].create.id, /^sims-gateway\.error\./);
    assert.equal(fr.p[0].create.windowStart, undefined);
    assert.match(fr.p[0].create.error, /401/);
  });

  t('cloud: after a cut, every held batch arrives in one message (an array) and each is stored', async () => {
    const w1 = (await runEdge({ windowEnd: '2026-12-01T10:05:00Z' })).batch;
    const w2 = (await runEdge({ windowEnd: '2026-12-01T10:10:00Z' })).batch;
    const w3 = (await runEdge({ windowEnd: '2026-12-01T10:15:00Z' })).batch;
    /* bootcamp-gw, 2026-12-04: the third cut's three batches came as one value, an array of the batches */
    for (const value of [[w1, w2, w3], [JSON.stringify(w1), { body: w2 }, w3], JSON.stringify([w1, w2, w3])]) {
      const batches = await ev(PARSE_TRANSFORM, { value });
      assert.deepEqual(batches.map(b => b.windowStart), [w1, w2, w3].map(b => b.windowStart));
      const state = { context: { batches } };
      const agg = await ev(AGG_VARIABLES, {}, { state });
      const rows = w1.aggregates.length + w2.aggregates.length + w3.aggregates.length;
      assert.ok(w1.aggregates.length > 0 && w2.aggregates.length > 0);
      assert.equal(agg.p.length, rows);
      assert.ok(agg.p.every(r => r.create.gatewayId === 'sims-gateway'));
      assert.equal(new Set(agg.p.map(r => r.where.id)).size, rows);
      const run = await ev(BATCH_VARIABLES, {}, { state });
      assert.deepEqual(run.p.map(r => r.create.id), [w1, w2, w3].map(b => `sims-gateway.${b.windowStart}`));
      assert.equal((await ev(LOG_TRANSFORM, {}, { state })).split('; ').length, 3);
    }
  });

  t('volume: raw vs aggregated over the stored windows, and what the on-prem table holds', async () => {
    const w1 = (await runEdge({ windowEnd: '2026-12-01T10:05:00Z' })).batch;
    const w2 = (await runEdge({ windowEnd: '2026-12-01T10:10:00Z' })).batch;
    const node = b => ({ ...b, aggregateRows: (b.aggregates || []).length, aggregates: undefined });
    const answer = { batches: { edges: [w2, w1, { error: 'x', aggregatedAt: '2026-12-01T10:15:00Z' }].map(b => ({ node: node(b) })) } };
    assert.deepEqual(await ev(VOLUME_VARIABLES, {}), { n: 288 });
    assert.deepEqual(await ev(VOLUME_VARIABLES, { windows: 12 }), { n: 12 });
    const e = jsonata(VOLUME_TRANSFORM);
    e.registerFunction('executeDeviceFunction', httpClientDevice(b.url, historianDevice(b.password)));
    const out = await e.evaluate(answer);
    assert.equal(out.windows, 2);
    assert.equal(out.failedRuns, 1);
    assert.equal(out.rawRows, 288000);
    assert.equal(out.aggregateRows, 96);
    assert.equal(out.reduction, 3000);
    assert.equal(out.from, '2026-12-01T10:00:00.000Z');
    assert.equal(out.to, '2026-12-01T10:10:00.000Z');
    assert.equal(out.rawRowsPerDay, 288000 * 144);
    assert.equal(out.onPrem.rows, 288000);
    assert.equal(Date.parse(out.onPrem.oldest), RAW_FROM);
    assert.equal(Date.parse(out.onPrem.newest), RAW_TO - 100);
    const down = jsonata(VOLUME_TRANSFORM);
    down.registerFunction('executeDeviceFunction', httpClientDevice(b.url, historianDevice(b.password), { unreachable: true }));
    assert.match((await down.evaluate(answer)).onPrem.error, /ECONNREFUSED/);
    /* the cloud's $executeDeviceFunction answers { error: null, response } on success (bootcamp301Sandbox, 2026-12-04) */
    const cloud = jsonata(VOLUME_TRANSFORM);
    cloud.registerFunction('executeDeviceFunction', nullError(httpClientDevice(b.url, historianDevice(b.password))));
    const ok = (await cloud.evaluate(answer)).onPrem;
    assert.equal(ok.error, undefined, ok.error);
    assert.equal(ok.rows, 288000);
  });

  t('backfill: windows redone from the historian through the gateway, stored with the store flow upserts', async () => {
    const e = jsonata(BACKFILL_TRANSFORM);
    e.registerFunction('executeDeviceFunction', nullError(httpClientDevice(b.url, historianDevice(b.password))));
    /* two windows with raw rows, one long before the data (as past the TTL): it is skipped, not stored empty */
    const context = plain(await e.evaluate({ windowEnds: ['2026-12-01T10:05:00Z', '2026-12-01T10:10:00Z', '2026-12-01T08:00:00Z'] }));
    assert.deepEqual(context.batches.map(x => x.windowStart), ['2026-12-01T10:00:00.000Z', '2026-12-01T10:05:00.000Z']);
    assert.deepEqual(context.skipped, ['2026-12-01T07:55:00.000Z']);
    const direct = (await runEdge({ windowEnd: '2026-12-01T10:05:00Z' })).batch;
    assert.deepEqual(context.batches[0].aggregates.map(a => [a.id, a.avg, a.samples]), direct.aggregates.map(a => [a.id, a.avg, a.samples]));
    const state = { context };
    const agg = await ev(AGG_VARIABLES, {}, { state });
    assert.equal(agg.p.length, 96);
    const run = await ev(BATCH_VARIABLES, {}, { state });
    assert.deepEqual(run.p.map(r => r.create.id), ['sims-gateway.2026-12-01T10:00:00.000Z', 'sims-gateway.2026-12-01T10:05:00.000Z']);
    const resp = await ev(BACKFILL_RESPONSE, {}, { state });
    assert.deepEqual(resp.data.stored.map(x => x.aggregateRows), [48, 48]);
    assert.match(resp.data.note, /skipped/);
    /* one ISO string is one window; no windowEnds is an error; an unreachable historian fails the run */
    assert.equal(plain(await e.evaluate({ windowEnds: '2026-12-01T10:05:00Z' })).batches.length, 1);
    await assert.rejects(e.evaluate({}), x => /windowEnds/.test(x.message));
    const down = jsonata(BACKFILL_TRANSFORM);
    down.registerFunction('executeDeviceFunction', httpClientDevice(b.url, historianDevice(b.password), { unreachable: true }));
    await assert.rejects(down.evaluate({ windowEnds: ['2026-12-01T10:05:00Z'] }), x => /historian call failed/.test(x.message));
  });

  return () => b;
}

export { EDGE_FAIL_TRANSFORM };
