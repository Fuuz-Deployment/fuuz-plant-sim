/*
 * jsonata.test.mjs — the JSONata transforms with fixed inputs (no QuestDB needed).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { transform } from '../harness/files.mjs';
import { toIlp } from '../../collector/src/points.mjs';
import { DETECTORS } from '../tools/build-config.mjs';

const T0 = Date.parse('2026-09-28T12:00:00Z');
const H = 3600000;
const iso = ms => new Date(ms).toISOString();

const mon = (over = {}) => ({
  id: 'P#level', path: 'P', workunit: 'WU', module: 'M1', equipmentCode: 'M1', signal: 'PumpVibration', unit: 'mm/s', lo: 0, hi: 20,
  archetype: 'hydraulicPowerUnit', kind: 'level', algo: 'baseline', signalType: 'BaselineDeviation', indicator: 'baseline.PumpVibration',
  dir: 1, mag: 2.5, magMode: 'add', conditional: false, modes: ['pumpWear'], ...over
});
/* a features_level row: baseline 1.5 ± 0.05, current deviation dev on all three hours */
const lvl = (dev, over = {}) => ({
  path: 'P', workunit: 'WU', module: 'M1', signal: 'PumpVibration', n7: '500', n24: '200', n0: '12', lvl: 1.5 + dev, bm: 1.5, bsd: 0.05, bn: '400',
  d0: dev, d1: dev, d2: dev, ewma: dev, ageh: 0.1,
  s24_n: '0', s24_x: 0, s24_y: 0, s24_xx: 0, s24_xy: 0, s24_yy: 0, s7_n: '0', s7_x: 0, s7_y: 0, s7_xx: 0, s7_xy: 0, s7_yy: 0, ...over
});
const indicators = async (cfg, level = [], scatter = [], counters = []) =>
  transform('indicators', { ctx: { tEval: iso(T0), tEvalMs: T0 }, cfg: { detectors: DETECTORS, monitors: [], usage: [], ...cfg }, level, scatter, counters });

test('baseline deviation: thresholds are fractions of the at-F magnitude, gated by z', async () => {
  const cases = [[0.0, 0], [0.2, 0], [0.35, 1], [0.7, 2], [1.6, 3]];
  for (const [dev, want] of cases) {
    const [i] = await indicators({ monitors: [mon()] }, [lvl(dev)]);
    assert.equal(i.enter, want, 'dev ' + dev);
    assert.equal(i.indicator, 'baseline.PumpVibration');
  }
  /* the same deviation on a noisy baseline (z < 3) stays Good */
  const [n] = await indicators({ monitors: [mon()] }, [lvl(0.35, { bsd: 0.5 })]);
  assert.equal(n.enter, 0);
});

test('learning and no-data are never alerts', async () => {
  const [a] = await indicators({ monitors: [mon()] }, [lvl(2, { bn: '3' })]);
  assert.equal(a.learning, true); assert.equal(a.enter, 0); assert.equal(a.confidence, 0);
  const [b] = await indicators({ monitors: [mon()] }, [lvl(2, { n24: '2' })]);
  assert.equal(b.noData, true); assert.equal(b.enter, 0);
  const [c] = await indicators({ monitors: [mon()] }, []);
  assert.equal(c.noData, true);
});

test('multiplicative magnitude scales with the baseline level; direction is respected', async () => {
  const m = mon({ dir: -1, mag: 0.1, magMode: 'mul', signal: 'SystemPressure', indicator: 'hydraulic.SystemPressure' });
  const [down] = await indicators({ monitors: [m] }, [lvl(-0.1, { bm: 160, bsd: 0.5, d0: -6, d1: -6, d2: -6 })]);
  assert.equal(down.enter, 2);   /* 6 bar = 0.375 × (0.1 × 160 bar): Alert */
  const [up] = await indicators({ monitors: [m] }, [lvl(0.1, { bm: 160, bsd: 0.5, d0: 10, d1: 10, d2: 10 })]);
  assert.equal(up.enter, 0);
});

test('vibration zone (ISO 10816) raises the status on the absolute RMS', async () => {
  const v = mon({ algo: 'vibration_zone', indicator: 'vibration_zone.PumpVibration', isoClass: 'II', mag: 100 });
  const [i] = await indicators({ monitors: [v] }, [lvl(1.5, { lvl: 3.0 })]);   /* 3.0 mm/s ≥ B/C 2.8 in class II */
  assert.equal(i.evidence.zone, 'C');
  assert.equal(i.enter, 2);
});

test('median of the last three hours ignores one spiked hour', async () => {
  const [i] = await indicators({ monitors: [mon()] }, [lvl(0, { d0: 5, d1: 0.01, d2: -0.01 })]);
  assert.equal(i.enter, 0);
});

test('RUL only when the trend fit passes R²', async () => {
  /* y = 0.02·x + 1 over the last 24 h (x in hours ≤ 0), perfect fit → slope 0.02/h */
  const xs = Array.from({ length: 48 }, (_, k) => -k * 0.5);
  const ys = xs.map(x => 1 + 0.02 * x);
  const sum = a => a.reduce((p, c) => p + c, 0);
  const s = { s24_n: String(xs.length), s24_x: sum(xs), s24_y: sum(ys), s24_xx: sum(xs.map(x => x * x)), s24_xy: sum(xs.map((x, k) => x * ys[k])), s24_yy: sum(ys.map(y => y * y)) };
  const [i] = await indicators({ monitors: [mon()] }, [lvl(1, { ...s, ewma: 1 })]);
  /* alarm limit 0.6 × 2.5 = 1.5; (1.5 − 1) / 0.02 = 25 h */
  assert.equal(i.rulH, 25);
  const noisy = { ...s, s24_yy: s.s24_yy * 3 };
  const [j] = await indicators({ monitors: [mon()] }, [lvl(1, { ...noisy, ewma: 1 })]);
  assert.equal(j.rulH, undefined);
});

test('scatter ratio against the baseline spread and its hour-to-hour variability', async () => {
  const sm = { ...mon({ kind: 'scatter', algo: 'scatter', indicator: 'scatter.BendAngle', mag: 3 }) };
  const row = (h, over = {}) => ({ path: 'P', bsd: 0.15, bsdv: 0.01, bh: '72', h0: h, h1: h, h2: h, a0: -0.5, ...over });
  assert.equal((await indicators({ monitors: [sm] }, [], [row(0.16)]))[0].enter, 0);
  assert.equal((await indicators({ monitors: [sm] }, [], [row(0.3)]))[0].enter, 2);
  assert.equal((await indicators({ monitors: [sm] }, [], [row(0.3, { bsdv: 0.1 })]))[0].enter, 0, 'a spread that wanders hour to hour needs more');
  assert.equal((await indicators({ monitors: [sm] }, [], [row(0.3, { bh: '5' })]))[0].learning, true);
});

test('usage-based PM % from the counter vs the failure mode P point', async () => {
  const u = { id: 'C#toolWear', path: 'C', workunit: 'WU', module: '', equipmentCode: 'WU', signal: 'ToolCutMinutes', failureMode: 'toolWear', pAt: 300, fAt: 420, unit: 'min' };
  const at = async (v, v24) => (await indicators({ usage: [u] }, [], [], [{ path: 'C', v, v24 }]))[0];
  assert.equal((await at(100, 50)).enter, 0);
  assert.equal((await at(240, 200)).enter, 1);
  const a = await at(280, 220);
  assert.equal(a.enter, 2); assert.equal(a.value, 93.3); assert.equal(a.rulH, 56);   /* (420 − 280) / 2.5 per h */
  assert.equal((await at(370, 300)).enter, 3);
  assert.equal((await at(5, 280)).reset, true);
});

/* ── health_state: hysteresis, dwell, signals ── */
const ind = (enter, stay = enter, over = {}) => ({
  workunit: 'WU', module: 'M1', equipmentCode: 'M1', indicator: 'baseline.PumpVibration', algo: 'baseline', signalType: 'BaselineDeviation',
  signal: 'PumpVibration', path: 'P', kind: 'level', unit: 'mm/s', value: 1, s: enter, enter, stay, score: 50, confidence: 0.8,
  modes: ['pumpWear'], noData: false, learning: false, evidence: {}, ...over
});
const assets = [{ site: 'S', area: 'A', line: 'L', workunit: 'WU', module: 'M1', equipmentCode: 'M1', archetype: 'hydraulicPowerUnit' }];
async function sequence(steps) {
  let prev = [];
  const out = [];
  for (let k = 0; k < steps.length; k++) {
    const t = T0 + k * H;
    const r = await transform('health_state', { ctx: { tEval: iso(t), tEvalMs: t, runId: 't' }, cfg: { detectors: DETECTORS, assets }, indicators: [steps[k]], prev });
    out.push(r);
    prev = r.rows.map(x => ({ workunit: x.workunit, module: x.module, indicator: x.indicator, status: x.status, detail: JSON.stringify(x.detail) }));
  }
  return out;
}

test('hysteresis: Alert needs its up-dwell, then min dwell and down-dwell before it clears', async () => {
  const seq = await sequence([ind(2), ind(2), ind(2), ind(0, 1), ind(0, 0), ind(0, 0), ind(0, 0), ind(0, 0), ind(0, 0), ind(0, 0)]);
  const st = seq.map(r => r.rows.find(x => x.indicator !== 'health_index').status);
  /* up-dwell Alert 1.5 h: hour 0 Watch (Watch has no dwell), hour 1 still Watch (1 h < 1.5 h), hour 2 Alert */
  assert.deepEqual(st.slice(0, 3), ['Watch', 'Watch', 'Alert']);
  /* min dwell 6 h from hour 2 and 4 h below the exit threshold → back to Good at hour 8 */
  assert.equal(st[3], 'Alert');
  assert.equal(st[7], 'Alert');
  assert.equal(st[8], 'Good');
  const actions = seq.map(r => r.signals.map(s => s.action).join(','));
  assert.equal(actions[2], 'open');
  assert.equal(actions[5], 'update');
  assert.equal(actions[8], 'resolve');
  const ids = new Set(seq.flatMap(r => r.signals.map(s => s.signal.id)));
  assert.equal(ids.size, 1, 'one signal id for the whole episode');
  assert.match([...ids][0], /^ps:WU:M1:baseline\.PumpVibration:2026-09-28T14:00:00\.000Z$/);
  const opened = seq[2].signals[0].signal;
  assert.equal(opened.severity, 3); assert.equal(opened.state, 'Open'); assert.equal(opened.equipmentCode, 'M1');
  assert.equal(seq[8].signals[0].signal.state, 'Resolved');
});

test('no data holds the status; a usage reset drops at once', async () => {
  const seq = await sequence([ind(3), ind(3, 3, { noData: true }), ind(0, 0, { noData: true })]);
  assert.deepEqual(seq.map(r => r.rows[0].status), ['Watch', 'Watch', 'Watch']);
  const u = (e, reset = false) => ind(e, e, { indicator: 'usage_pm.ToolCutMinutes', algo: 'usage_pm', reset });
  const s2 = await sequence([u(2), u(2), u(2), u(0, true)]);
  assert.deepEqual(s2.map(r => r.rows[0].status), ['Watch', 'Watch', 'Alert', 'Good']);
});

test('health index = worst indicator per asset', async () => {
  const r = await transform('health_state', {
    ctx: { tEval: iso(T0), tEvalMs: T0, runId: 't' }, cfg: { detectors: DETECTORS, assets },
    indicators: [ind(1, 1, { score: 70 }), ind(0, 0, { indicator: 'baseline.OilTemp', score: 95 })], prev: []
  });
  const hi = r.rows.find(x => x.indicator === 'health_index');
  assert.equal(hi.status, 'Watch'); assert.equal(hi.score, 70); assert.equal(hi.area, 'A');
  assert.equal(r.snapshots.length, 1); assert.equal(r.snapshots[0].id, 'M1:' + iso(T0));
});

/* ── ILP: identical to collector/src/points.mjs ── */
test('ilp_asset_health matches points.mjs toIlp byte for byte', async () => {
  const rows = [
    { ts: iso(T0), site: 'SITE-X', area: 'A 1', line: 'L,1', workunit: 'WU', module: '', indicator: 'baseline.P=1', status: 'Alert', failure_mode: 'pumpWear',
      value: 1.25, score: 50, rul_h: 12.5, confidence: 0.8, detail: { a: 'quote " and \\ back', n: [1, 2] }, run_id: 'r1' },
    { ts: iso(T0 + 1), site: 'S', area: 'A', line: 'L', workunit: 'WU', module: 'M', indicator: 'health_index', status: 'Good', value: 100, score: 100, confidence: 0, detail: {}, run_id: 'r1' }
  ];
  const j = await transform('ilp_asset_health', { rows });
  const points = rows.map(r => ({
    measurement: 'asset_health',
    tags: { site: r.site, area: r.area, line: r.line, workunit: r.workunit, module: r.module, indicator: r.indicator, status: r.status, failure_mode: r.failure_mode },
    fields: { value: r.value, score: r.score, rul_h: r.rul_h, confidence: r.confidence, detail: JSON.stringify(r.detail), run_id: r.run_id },
    timestamp: Date.parse(r.ts)
  }));
  for (const p of points) { for (const k of Object.keys(p.tags)) { if (p.tags[k] === undefined) { delete p.tags[k]; } } }
  assert.equal(j.data, toIlp(points).text);
  assert.equal(j.lines, 2);
});

test('ilp_sync_state matches points.mjs toIlp', async () => {
  const input = { ts: iso(T0), stream: 'aggregate', windowStart: iso(T0 - H), windowEnd: iso(T0), rows: 120, ok: true, message: 'a "b"', runId: 'r9' };
  const j = await transform('ilp_sync_state', input);
  const p = { measurement: 'sync_state', tags: { stream: 'aggregate' }, fields: { window_start: (T0 - H) * 1000, window_end: T0 * 1000, rows: 120, ok: true, message: 'a "b"', run_id: 'r9' }, timestamp: T0 };
  assert.equal(j.data, toIlp([p]).text);
});

/* ── push payloads ── */
test('aggregate_push: pushed tags only, counter deltas across the window edge and over a reset', async () => {
  const cfg = { push5m: [{ path: 'C', equipmentCode: 'WU', workunit: 'WU', module: '', signal: 'BendCount', class: 'COUNTER', unit: 'bends' }, { path: 'S', equipmentCode: 'WU', workunit: 'WU', module: '', signal: 'Status/Speed', class: 'PROCESS', unit: 'cpm' }] };
  const rows = [
    { k: 'p', ts: iso(T0 - 600000), path: 'C', last_v: 100, n: '3', n_bad: '0' },
    { k: 'w', ts: iso(T0), path: 'C', avg_v: 110, min_v: 105, max_v: 120, last_v: 120, n: '4', n_bad: '0' },
    { k: 'w', ts: iso(T0 + 300000), path: 'C', avg_v: 10, min_v: 4, max_v: 16, last_v: 16, n: '4', n_bad: '0' },
    { k: 'w', ts: iso(T0), path: 'S', avg_v: 2, min_v: 2, max_v: 2, last_v: 2, n: '1', n_bad: '0' },
    { k: 'w', ts: iso(T0), path: 'X', avg_v: 1, min_v: 1, max_v: 1, last_v: 1, n: '1', n_bad: '0' }
  ];
  const r = await transform('aggregate_push', { ctx: { windowStart: iso(T0), windowEnd: iso(T0 + 600000) }, cfg, rows });
  const by = Object.fromEntries(r.records.map(x => [x.id, x]));
  assert.equal(r.records.length, 3);
  assert.equal(by['C:' + iso(T0)].delta, 20);
  assert.equal(by['C:' + iso(T0 + 300000)].delta, 16, 'a counter that went down restarts from 0');
  assert.equal(by['S:' + iso(T0)].delta, undefined);
  assert.equal(by['C:' + iso(T0)].windowEnd, iso(T0 + 300000));
});

test('health_push collapses a signal to its latest state and builds snapshots', async () => {
  const sig = (state, at) => ({ id: 'ps:WU:M1:x:2026', state, updatedAt: at });
  const rows = [
    { ts: iso(T0), workunit: 'WU', module: 'M1', indicator: 'x', status: 'Alert', detail: JSON.stringify({ action: 'open', signal: sig('Open', iso(T0)) }) },
    { ts: iso(T0 + H), workunit: 'WU', module: 'M1', indicator: 'x', status: 'Good', detail: JSON.stringify({ action: 'resolve', signal: sig('Resolved', iso(T0 + H)) }) },
    { ts: iso(T0 + H), workunit: 'WU', module: 'M1', indicator: 'health_index', status: 'Good', score: 100, rul_h: null, confidence: 0, failure_mode: null, detail: JSON.stringify({ worst: 'x', counts: {}, indicators: [] }) }
  ];
  const r = await transform('health_push', { ctx: { windowStart: iso(T0 - H), windowEnd: iso(T0 + H) }, cfg: { assets }, rows });
  assert.equal(r.signals.length, 1);
  assert.equal(r.signals[0].state, 'Resolved');
  assert.equal(r.snapshots.length, 1);
  assert.equal(r.snapshots[0].id, 'M1:' + iso(T0 + H));
});

test('quality_push and usage_push shapes and ids', async () => {
  const q = await transform('quality_push', { ctx: { windowEnd: iso(T0) }, rows: [{ workunit: 'WU', uow: 'U1', characteristic: 'bendAngle', n: '10', mean: 90.1, min_v: 89.8, max_v: 90.6, oos: '1', first_ts: iso(T0 - H), last_ts: iso(T0), target: 90, lsl: 89.5, usl: 90.5, job: null }] });
  assert.equal(q.records[0].id, 'WU:U1:bendAngle'); assert.equal(q.records[0].outOfSpecPct, 10);
  const u = await transform('usage_push', {
    ctx: { windowEnd: iso(T0) },
    cfg: { counters: [{ path: 'R', equipmentCode: 'WU', workunit: 'WU', module: '', signal: 'Status/RunHours', unit: 'h' }], usage: [{ path: 'C', equipmentCode: 'WU', workunit: 'WU', module: '', signal: 'BendCount', unit: 'bends', failureMode: 'toolingWear', pAt: 80000, fAt: 120000 }] },
    rows: [{ path: 'R', v: 1234.5 }, { path: 'C', v: 40000 }, { path: 'Z', v: 1 }]
  });
  const by = Object.fromEntries(u.records.map(x => [x.id, x]));
  assert.equal(u.records.length, 2);
  assert.equal(by['WU:BendCount'].pmPct, 50);
  assert.equal(by['WU:Status/RunHours'].value, 1234.5);
});
