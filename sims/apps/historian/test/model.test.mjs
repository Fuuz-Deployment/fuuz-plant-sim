/*
 * The history model: deterministic, chunk-independent, shaped like a plant (shifts, weekends, cleaning, stops,
 * excursions, gaps), inside the simulators' ranges; and the line protocol it is written with.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModel, minuteOf } from '../src/model.mjs';
import { line, historyLine, eventLine } from '../src/ilp.mjs';
import { parseIlp } from './lp.mjs';
import { model, catalog, M0, M1 } from './lib.mjs';

const day = iso => minuteOf(Date.parse(iso));
const at = (rows, tag, iso) => rows.find(r => r.tag === tag && r.ts === Date.parse(iso));

test('the same seed gives the same history, whatever the chunk size', () => {
  const whole = model.generate(M0, M0 + 1440);
  const parts = { rows: [], events: [] };
  for (let m = M0; m < M0 + 1440; m += 97) { const g = model.generate(m, Math.min(m + 97, M0 + 1440)); parts.rows.push(...g.rows); parts.events.push(...g.events); }
  const key = r => `${r.ts}|${r.site}|${r.tag}`;
  assert.deepEqual(new Map(parts.rows.map(r => [key(r), r])), new Map(whole.rows.map(r => [key(r), r])));
  assert.deepEqual(parts.events.map(e => `${e.ts}${e.asset}${e.tag}${e.state}`).sort(), whole.events.map(e => `${e.ts}${e.asset}${e.tag}${e.state}`).sort());
  const again = createModel({ catalog, seed: '20261203' }).generate(M0, M0 + 60);
  assert.deepEqual(again.rows, model.generate(M0, M0 + 60).rows);
  const other = createModel({ catalog, seed: 'another' }).generate(M0, M0 + 60);
  assert.notDeepEqual(other.rows.map(r => r.value), again.rows.map(r => r.value));
});

test('one row per tag per minute, values within the simulators\' ranges', () => {
  const { rows } = model.generate(M0, M1);
  const n = (M1 - M0);
  for (const t of catalog.tags) {
    const mine = rows.filter(r => r.tag === t.tag && r.site === t.site);
    assert.ok(mine.length <= n && mine.length > n * 0.8, `${t.tag}: ${mine.length}`);
    assert.ok(mine.every(r => r.ts % 60000 === 0 && Number.isFinite(r.value) && r.unit === t.unit), t.tag);
    if (t.range) { assert.ok(mine.every(r => r.value >= t.range.min && r.value <= t.range.max), `${t.tag} inside ${t.range.min}..${t.range.max}`); }
  }
});

test('shifts and weekends: the press runs Monday to Friday 06:00-23:00 local, with breaks', () => {
  /* 2026-11-24 is a Tuesday; local = UTC-5 */
  const { rows } = model.generate(day('2026-11-24T00:00:00Z'), day('2026-11-25T06:00:00Z'));
  assert.equal(at(rows, 'PL1/State', '2026-11-24T10:00:00Z').value, 0, '05:00 local: idle');
  assert.equal(at(rows, 'PL1/SPM', '2026-11-24T10:00:00Z').value, 0);
  const st = at(rows, 'PL1/State', '2026-11-24T14:00:00Z').value;
  assert.ok([1, 4].includes(st), '09:00 local: running (or an unplanned stop)');
  assert.equal(at(rows, 'PL1/State', '2026-11-24T15:05:00Z').value, 7, '10:05 local: break');
  assert.equal(at(rows, 'PL1/State', '2026-11-24T19:40:00Z').value, 6, '14:40 local: die change');
  assert.equal(at(rows, 'PL1/State', '2026-11-25T05:00:00Z').value, 0, 'midnight: idle');
  const sat = model.generate(day('2026-11-28T15:00:00Z'), day('2026-11-28T15:10:00Z')).rows;
  assert.ok(sat.filter(r => r.tag === 'PL1/State').every(r => r.value === 0), 'Saturday: idle');
  assert.ok(sat.filter(r => r.tag === 'ED-OVEN/Temperature').every(r => r.value < 170), 'the e-coat oven is set back at the weekend');
});

test('the dairy cleans the HTST every night 02:00-04:00 local: hot water, no product', () => {
  const { rows } = model.generate(day('2026-11-24T06:00:00Z'), day('2026-11-24T10:00:00Z'));
  assert.ok(at(rows, 'HTST01.HoldTubeTemp', '2026-11-24T08:30:00Z').value > 77, 'CIP hot water');
  assert.ok(at(rows, 'CIP01.SupplyTemp', '2026-11-24T08:30:00Z').value > 70);
  const before = at(rows, 'HTST01.HoldTubeTemp', '2026-11-24T06:30:00Z').value;
  assert.ok(before > 72 && before < 74, 'pasteurizing at about 72.9 °C');
});

test('events: alarms come in ACTIVE / CLEARED pairs on the limits of the presets, stops in START / END pairs', () => {
  const { rows, events } = model.generate(M0, M1);
  const alarms = events.filter(e => e.kind === 'alarm');
  assert.ok(alarms.length >= 6);
  for (const a of alarms.filter(e => e.state === 'ACTIVE')) {
    const t = catalog.tags.find(x => x.tag === a.tag && x.site === a.site);
    const lim = t.alarms.find(x => x.code === a.code);
    assert.ok(lim.type.startsWith('hi') ? a.value > lim.limit : a.value < lim.limit, `${a.tag} ${a.value} vs ${lim.type} ${lim.limit}`);
    assert.equal(a.message, lim.text || a.message);
  }
  const fv2 = alarms.filter(e => e.tag === 'FV2.Temperature');
  assert.deepEqual(fv2.map(e => e.state), ['ACTIVE', 'CLEARED']);
  assert.ok(fv2[1].ts - fv2[0].ts >= 30 * 60000, 'the cooling failure lasts most of an hour');
  const stops = events.filter(e => e.kind === 'downtime' && e.asset === 'PL1');
  assert.ok(stops.length >= 4);
  assert.ok(rows.filter(r => r.tag === 'PL1/State' && r.value === 4).length > 0);
});

test('a communication loss: one BAD row, no rows for six hours, LOST / RESTORED events', () => {
  const { rows, events } = model.generate(day('2026-11-27T06:00:00Z'), day('2026-11-27T14:00:00Z'));
  const wh = rows.filter(r => r.tag === 'Warehouse.RickhouseTemp');
  assert.equal(wh.length, 8 * 60 - 359);
  assert.deepEqual(wh.filter(r => r.quality === 'BAD').map(r => new Date(r.ts).toISOString()), ['2026-11-27T07:00:00.000Z']);
  assert.deepEqual(events.filter(e => e.kind === 'comm').map(e => [new Date(e.ts).toISOString(), e.state]),
    [['2026-11-27T07:00:00.000Z', 'LOST'], ['2026-11-27T13:00:00.000Z', 'RESTORED']]);
  const cw = model.generate(day('2026-11-28T19:00:00Z'), day('2026-11-28T20:30:00Z')).rows.filter(r => r.tag === 'CW01.ActualWeight');
  assert.ok(cw.every(r => r.quality === 'UNCERTAIN'), 'the checkweigher is overdue for calibration once a week');
});

test('line protocol: escaping, integers, strings, nanosecond timestamps', () => {
  assert.equal(line('t', { a: 'x y,z=1', b: '', c: null }, { v: 1.5, n: { int: 600 }, s: 'say "hi"' }, 1764547200000),
    't,a=x\\ y\\,z\\=1 v=1.5,n=600i,s="say \\"hi\\"" 1764547200000000000');
  const r = { ts: Date.parse('2026-11-24T00:00:00Z'), site: 'SPARTANBURG', asset: 'PL1', tag: 'PL1/SPM', value: 11.4, unit: 'SPM', quality: 'GOOD' };
  const [p] = parseIlp(historyLine(r, 'seed'));
  /* only the identity is tags (a re-write of the same time, site and tag replaces the row); unit, quality and source are fields */
  assert.deepEqual([p.table, p.tags, p.fields.value.v, p.fields.unit.v, p.fields.quality.v, p.fields.source.v, p.ts],
    ['tag_history', { site: 'SPARTANBURG', asset: 'PL1', tag: 'PL1/SPM' }, 11.4, 'SPM', 'GOOD', 'seed', r.ts]);
  const e = eventLine({ ts: r.ts, site: 'DETROIT', asset: 'COLD01', tag: null, kind: 'comm', state: 'LOST', severity: 700, code: 'COMM', message: 'Communication with COLD01 lost', value: null }, 'seed');
  assert.equal(e, `events,site=DETROIT,asset=COLD01,kind=comm,state=LOST code="COMM",severity=700i,message="Communication with COLD01 lost",source="seed" ${r.ts}000000`);
});
