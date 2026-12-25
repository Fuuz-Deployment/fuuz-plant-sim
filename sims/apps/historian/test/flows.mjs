/*
 * The Fuuz package's flows (fuuz/flows.mjs), each "call" transform evaluated with JSONata against a real InfluxDB
 * through the HTTP Client device, checked against the history model (the model is the answer key).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { DEVICE, transformOf, FAIL_TRANSFORM, deviceConfiguration } from '../fuuz/flows.mjs';
import { model, catalog, M0, M1, FROM, TO, httpClientDevice } from './lib.mjs';

export const device = { id: DEVICE, deviceDriverId: 'HTTPClient', configuration: deviceConfiguration('http://host.docker.internal:9124') };

export function flowSuite(label, startBackend, { skip = false } = {}) {
  let b;
  const truth = skip ? null : model.generate(M0, M1);
  before(async () => { if (!skip) { b = await startBackend(); } });
  after(async () => { if (b) { await b.stop(); } });

  async function run(id, input, opts = {}) {
    const calls = [];
    const e = jsonata(transformOf(id));
    e.registerFunction('executeDeviceFunction', httpClientDevice(b.url, device, { calls, ...opts }));
    try { return { out: await e.evaluate(input), calls }; } catch (err) {
      return { out: await jsonata(FAIL_TRANSFORM).evaluate({}, { state: { lastError: { message: err.message } } }), calls, thrown: err.message };
    }
  }
  const t = (name, fn) => test(`${label}: ${name}`, { skip }, fn);
  const rowsOf = (tag, site = 'BARDSTOWN') => truth.rows.filter(r => r.tag === tag && r.site === site);

  t('tags: the catalog, filtered by site and by a search', async () => {
    const all = (await run('simsHistorianTags', {})).out;
    assert.equal(all.ok, true, JSON.stringify(all));
    assert.equal(all.count, catalog.tags.length);
    const fv2 = all.tags.find(x => x.tag === 'FV2.Temperature');
    assert.equal(fv2.site, 'BARDSTOWN');
    assert.equal(fv2.alarm_hi, 34);
    assert.equal(fv2.source_protocol, 'Modbus TCP');
    assert.ok('alarm_lo' in fv2 && fv2.alarm_lo === null, 'a column InfluxDB leaves out comes back as null');
    const d = (await run('simsHistorianTags', { site: 'DETROIT' })).out;
    assert.equal(d.count, catalog.tags.filter(x => x.site === 'DETROIT').length);
    const s = (await run('simsHistorianTags', { search: 'fv' })).out;
    assert.deepEqual(s.tags.map(x => x.tag).sort(), ['FV1.ABV', 'FV1.SpecificGravity', 'FV1.Temperature', 'FV2.Temperature', 'FV3.Temperature']);
  });

  t('history: raw samples are the model\'s, one a minute', async () => {
    const { out, calls } = await run('simsHistorianHistory', { tag: 'FV2.Temperature', site: 'BARDSTOWN', from: FROM, to: '2026-11-24T06:00:00Z' });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual(calls, ['GET /api/v3/query_sql']);
    const want = rowsOf('FV2.Temperature').filter(r => r.ts < Date.parse('2026-11-24T06:00:00Z'));
    assert.equal(out.count, 360);
    assert.equal(out.unit, 'degC');
    assert.deepEqual(out.points.map(p => [Date.parse(p.ts), p.value, p.quality]), want.map(r => [r.ts, r.value, r.quality]));
    assert.match(out.points[0].ts, /Z$/);
    assert.equal(out.points[0].source, 'seed');
  });

  t('history: hourly aggregates, the alarm excursion in the maximum', async () => {
    const out = (await run('simsHistorianHistory', { tag: 'FV2.Temperature', from: FROM, to: '2026-11-25T00:00:00Z', interval: '1h' })).out;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.points.length, 24);
    assert.equal(Date.parse(out.points[1].ts), Date.parse(FROM) + 3600000, 'intervals on the UTC calendar');
    const day = rowsOf('FV2.Temperature').filter(r => r.ts < Date.parse('2026-11-25T00:00:00Z'));
    const h0 = day.filter(r => r.ts < Date.parse(FROM) + 3600000);
    assert.ok(Math.abs(out.points[0].value - h0.reduce((a, r) => a + r.value, 0) / h0.length) < 1e-9);
    assert.equal(out.points[0].samples, 60);
    const top = Math.max(...out.points.map(p => p.max));
    assert.equal(top, Math.max(...day.map(r => r.value)));
    assert.ok(top > 34, 'FV2 cooling failure on 2026-11-24 goes over the 34 °C alarm');
  });

  t('history: a communication loss is a gap; fill NULL shows it, PREV and LINEAR fill it', async () => {
    const q = { tag: 'Warehouse.RickhouseTemp', site: 'BARDSTOWN', from: '2026-11-27T05:00:00Z', to: '2026-11-27T15:00:00Z', interval: '1h' };
    const plain = (await run('simsHistorianHistory', q)).out;
    const filled = (await run('simsHistorianHistory', { ...q, fill: 'null' })).out;
    assert.equal(filled.ok, true, JSON.stringify(filled));
    assert.equal(filled.points.length, 10);
    const empty = filled.points.filter(p => p.value === null);
    assert.equal(empty.length, 10 - plain.points.length);
    assert.ok(empty.length >= 5, 'six hours without values from 07:00Z');
    const prev = (await run('simsHistorianHistory', { ...q, fill: 'PREV' })).out;
    assert.equal(prev.ok, true, JSON.stringify(prev));
    assert.equal(prev.points.length, 10);
    assert.ok(prev.points.every(p => p.value !== null));
    const lin = (await run('simsHistorianHistory', { ...q, fill: 'linear' })).out;
    assert.equal(lin.ok, true, JSON.stringify(lin));
    assert.ok(lin.points.every(p => p.value !== null));
    const none = (await run('simsHistorianHistory', { ...q, fill: 'none' })).out;
    assert.equal(none.points.length, plain.points.length);
    const raw = (await run('simsHistorianHistory', { ...q, interval: undefined })).out;
    assert.equal(raw.points.find(p => p.quality === 'BAD')?.ts.slice(0, 16), '2026-11-27T07:00');
  });

  t('history: input checks and an empty range', async () => {
    assert.match((await run('simsHistorianHistory', {})).thrown, /tag is required/);
    assert.match((await run('simsHistorianHistory', { tag: 'FV1.ABV', interval: '1 hour' })).thrown, /interval must/);
    assert.match((await run('simsHistorianHistory', { tag: 'FV1.ABV', interval: '1h', fill: 'zero' })).thrown, /fill must/);
    const none = (await run('simsHistorianHistory', { tag: 'FV1.ABV', from: '-1h' })).out;
    assert.equal(none.ok, true, JSON.stringify(none));
    assert.deepEqual([none.count, none.points], [0, []]);
    const quote = (await run('simsHistorianHistory', { tag: "it's", from: FROM, to: TO })).out;
    assert.equal(quote.ok, true, 'a quote in the tag is escaped');
  });

  t('latest: the newest value of every tag', async () => {
    const out = (await run('simsHistorianLatest', {})).out;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.count, catalog.tags.length);
    const last = new Map();
    for (const r of truth.rows) { last.set(r.site + r.tag, r); }
    for (const v of out.values) { assert.equal(v.value, last.get(v.site + v.tag).value, v.tag); assert.equal(Date.parse(v.ts), last.get(v.site + v.tag).ts); }
    const some = (await run('simsHistorianLatest', { site: 'SPARTANBURG', tags: ['PL1/SPM', 'PL1/State'] })).out;
    assert.deepEqual(some.values.map(v => v.tag), ['PL1/SPM', 'PL1/State']);
  });

  t('events: alarms, stops and communication losses, newest first', async () => {
    const out = (await run('simsHistorianEvents', { from: FROM, to: TO })).out;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.count, truth.events.length);
    assert.ok(Date.parse(out.events[0].ts) >= Date.parse(out.events[out.count - 1].ts));
    const al = (await run('simsHistorianEvents', { from: FROM, to: TO, kind: 'alarm', tag: 'FV2.Temperature' })).out;
    assert.deepEqual(al.events.map(e => e.state).reverse(), ['ACTIVE', 'CLEARED']);
    assert.equal(al.events[1].severity, catalog.tags.find(x => x.tag === 'FV2.Temperature').alarms[0].severity);
    const comm = (await run('simsHistorianEvents', { from: FROM, to: TO, kind: ['comm'] })).out;
    assert.deepEqual(comm.events.map(e => [e.asset, e.state]).reverse(), [['Warehouse', 'LOST'], ['Warehouse', 'RESTORED']]);
    assert.equal(comm.events[0].tag, null);
  });

  t('query: read-only SQL, other databases, a limit, refusals, an InfluxDB error', async () => {
    const n = (await run('simsHistorianQuery', { query: 'SELECT count(*) AS n FROM tag_history' })).out;
    assert.equal(n.ok, true, JSON.stringify(n));
    assert.equal(n.rows[0].n, truth.rows.length);
    const lim = (await run('simsHistorianQuery', { query: "SELECT tag FROM tags WHERE site = 'DETROIT'", database: 'historian_catalog', limit: 3 })).out;
    assert.equal(lim.ok, true, JSON.stringify(lim));
    assert.equal(lim.rows.length, 3);
    assert.equal(lim.total, catalog.tags.filter(x => x.site === 'DETROIT').length);
    const t1 = (await run('simsHistorianQuery', { query: "SELECT time, value FROM tag_history WHERE tag = 'FV1.ABV' ORDER BY time LIMIT 1" })).out;
    assert.equal(t1.rows[0].time, FROM.replace('.000Z', 'Z'));
    assert.equal((await run('simsHistorianQuery', { query: 'SHOW TABLES' })).out.ok, true);
    assert.match((await run('simsHistorianQuery', { query: 'DROP TABLE tag_history' })).thrown, /read-only/);
    assert.match((await run('simsHistorianQuery', { query: 'SELECT 1; DROP TABLE tags' })).thrown, /read-only/);
    const bad = (await run('simsHistorianQuery', { query: 'SELECT * FROM nope' })).out;
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);
    assert.match(bad.error.message, /not found/);
    const nodb = (await run('simsHistorianQuery', { query: 'SELECT 1', database: 'nope' })).out;
    assert.equal(nodb.ok, false);
    assert.match(nodb.error.message, /database not found/);
  });

  t('write: one value, a batch, the same timestamp again replaces it', async () => {
    const one = await run('simsHistorianWrite', { site: 'BARDSTOWN', tag: 'FV1.Temperature', value: 31.25, unit: 'degC', ts: '2026-11-25T12:00:30Z' });
    assert.equal(one.out.ok, true, JSON.stringify(one.out));
    assert.deepEqual(one.calls, ['POST /api/v3/write_lp']);
    assert.equal(one.out.rows[0].asset, 'FV1');
    const batch = (await run('simsHistorianWrite', { site: 'FUUZ-LAB', ts: '2026-11-25T12:00:00Z', values: [
      { tag: 'Line 1, Speed=fast', value: '12.5', unit: 'm/"min"' }, { tag: 'Pump/Running', value: true, quality: 'uncertain' }, { tag: 'Tank.Level', value: 0 }] })).out;
    assert.equal(batch.ok, true, JSON.stringify(batch));
    assert.equal(batch.written, 3);
    await run('simsHistorianWrite', { site: 'FUUZ-LAB', tag: 'Tank.Level', value: 42, ts: '2026-11-25T12:00:00Z' });
    await b.settle();
    const h = (await run('simsHistorianHistory', { tag: 'FV1.Temperature', site: 'BARDSTOWN', from: '2026-11-25T12:00:00Z', to: '2026-11-25T12:01:00Z' })).out;
    assert.deepEqual(h.points.map(p => [p.ts.slice(0, 19), p.source]), [['2026-11-25T12:00:00', 'seed'], ['2026-11-25T12:00:30', 'fuuz']]);
    assert.equal(h.points[1].value, 31.25);
    const lab = (await run('simsHistorianLatest', { site: 'FUUZ-LAB' })).out;
    assert.deepEqual(lab.values.map(v => [v.tag, v.asset, v.value, v.quality, v.unit]),
      [['Line 1, Speed=fast', 'Line 1, Speed=fast', 12.5, 'GOOD', 'm/"min"'], ['Pump/Running', 'Pump', 1, 'UNCERTAIN', null], ['Tank.Level', 'Tank', 42, 'GOOD', null]]);
    const tl = (await run('simsHistorianHistory', { tag: 'Tank.Level', site: 'FUUZ-LAB', from: '2026-11-25T11:00:00Z', to: '2026-11-25T13:00:00Z' })).out;
    assert.equal(tl.count, 1, 'one row per (time, site, asset, tag)');
  });

  t('write: input checks', async () => {
    assert.match((await run('simsHistorianWrite', { tag: 'X', value: 1 })).thrown, /site is required/);
    assert.match((await run('simsHistorianWrite', { site: 'S', tag: 'X' })).thrown, /value is required/);
    assert.match((await run('simsHistorianWrite', { site: 'S', tag: 'X', value: 1, quality: 'meh' })).thrown, /quality must/);
    assert.ok((await run('simsHistorianWrite', { site: 'S', tag: 'X', value: 'abc' })).thrown, 'a value that is not a number');
  });

  t('request refused or historian not reachable: the flow throws, the catch path answers ok false', async () => {
    const r = await run('simsHistorianLatest', {}, { status: 401 });
    assert.match(r.thrown, /refused the request \(HTTP 401\)/);
    assert.deepEqual({ ...r.out }, { ok: false, error: r.thrown });
    const u = await run('simsHistorianTags', {}, { unreachable: true });
    assert.match(u.thrown, /ECONNREFUSED host\.docker\.internal:9124/);
  });
  return () => b;
}
