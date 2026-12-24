/*
 * The high-rate model (src/hf-model.ts) and the high-rate feeder's line protocol and table.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHfModel, HF_ASSETS, HF_SIGNALS } from '../src/hf-model.ts';
import { fillRaw, rawLine } from '../src/hf-feeder.ts';
import { parseIlp } from './lp.mjs';

const m = createHfModel({ seed: '20261203' });
const T0 = Date.parse('2026-12-01T10:00:00Z');

test('96 tags at 10 Hz by default: 960 rows a second on a 100 ms grid', () => {
  assert.equal(m.tags.length, 96);
  assert.equal(new Set(m.tags.map(t => t.tag)).size, 96);
  assert.equal(m.rateHz, 10);
  const rows = m.generate(T0 + 50, T0 + 1050);
  assert.equal(rows.length, 960);
  assert.ok(rows.every(r => r.ts % 100 === 0 && r.site === 'SPARTANBURG'));
  assert.equal(rows[0].ts, T0 + 100);
  assert.deepEqual(m.tags.find(t => t.tag === 'BIW-CV03/VibX'), { site: 'SPARTANBURG', asset: 'BIW-CV03', tag: 'BIW-CV03/VibX', unit: 'mm/s', signal: 'VibX', decimals: 3,
    description: 'Body shop conveyor 3 drive (drive-end bearing failing): vibration velocity RMS, horizontal' });
});

test('assets and rate are settings: 16 assets is 192 tags, 1 Hz is one sample a second', () => {
  assert.equal(createHfModel({ assets: 16 }).tags.length, HF_ASSETS.length * HF_SIGNALS.length);
  assert.equal(createHfModel({ assets: 99 }).tags.length, 192);
  assert.equal(createHfModel({ assets: 1, rateHz: 1 }).generate(T0, T0 + 10000).length, 12 * 10);
});

test('a pure function of seed, tag and instant: chunks give the same rows, another seed other values', () => {
  const whole = m.generate(T0, T0 + 20000);
  const parts = [...m.generate(T0, T0 + 7300), ...m.generate(T0 + 7300, T0 + 20000)];
  assert.deepEqual(parts, whole);
  const other = createHfModel({ seed: 'x' }).generate(T0, T0 + 1000);
  assert.notDeepEqual(other.map(r => r.value), whole.slice(0, 960).map(r => r.value));
});

test('values stay physical; vibration impulses show in the max, not the average', () => {
  const rows = m.generate(T0, T0 + 600000);
  for (const r of rows) {
    assert.ok(Number.isFinite(r.value), r.tag);
    if (/Vib|Current|Speed|Power|Load/.test(r.tag)) { assert.ok(r.value >= 0, `${r.tag} ${r.value}`); }
  }
  const vib = rows.filter(r => r.tag === 'PL1-MAIN/VibX' && r.value > 0.2).map(r => r.value);
  const avg = vib.reduce((a, b) => a + b, 0) / vib.length;
  assert.ok(vib.length > 3000, 'the press motor runs most of these ten minutes');
  assert.ok(Math.max(...vib) > 1.6 * avg, `max ${Math.max(...vib)} vs avg ${avg}`);
});

test('BIW-CV03 bearing fault: vibration and DE temperature climb over each 2-hour cycle', () => {
  const cycle = Math.floor(T0 / 7200000) * 7200000;
  /* while the asset runs (its speed above zero) */
  const mean = (tag, a, b) => {
    const rows = m.generate(a, b);
    const running = new Set(rows.filter(r => r.tag === tag.split('/')[0] + '/Speed' && r.value > 0).map(r => r.ts));
    const v = rows.filter(r => r.tag === tag && running.has(r.ts)).map(r => r.value);
    return v.reduce((x, y) => x + y, 0) / v.length;
  };
  const early = mean('BIW-CV03/VibX', cycle + 60000, cycle + 240000), late = mean('BIW-CV03/VibX', cycle + 7000000, cycle + 7180000);
  assert.ok(late > 2 * early, `${early} -> ${late}`);
  const healthy = [mean('BIW-CV02/VibX', cycle + 60000, cycle + 240000), mean('BIW-CV02/VibX', cycle + 7000000, cycle + 7180000)];
  assert.ok(healthy[1] < 1.5 * healthy[0], `CV02 stays level: ${healthy}`);
  assert.ok(mean('BIW-CV03/BrgTempDE', cycle + 7000000, cycle + 7180000) > mean('BIW-CV03/BrgTempDE', cycle + 60000, cycle + 240000) + 8);
});

test('quality: a few BAD dropouts and some UNCERTAIN stretches, mostly GOOD', () => {
  const rows = m.generate(T0, T0 + 3600000).filter((_, i) => i % 7 === 0);
  const share = q => rows.filter(r => r.quality === q).length / rows.length;
  assert.ok(share('BAD') > 0.0005 && share('BAD') < 0.01, `BAD ${share('BAD')}`);
  assert.ok(share('UNCERTAIN') > 0.002 && share('UNCERTAIN') < 0.03, `UNCERTAIN ${share('UNCERTAIN')}`);
  assert.ok(share('GOOD') > 0.97);
});

test('a long catch-up is split into requests InfluxDB accepts (10 MB), oldest first, nothing lost', async () => {
  const big = createHfModel({ assets: 16 }), writes = [];
  const n = await fillRaw({ write: async (_db, lines) => { writes.push(lines); } }, big, T0, T0 + 60000, { chunkMs: 60000 });
  assert.equal(n, 192 * 600);
  assert.ok(writes.every(w => w.join('\n').length < 5e6));
  assert.deepEqual(writes.flat(), big.generate(T0, T0 + 60000).map(rawLine));
  const ts = writes.flat().map(l => +l.slice(l.lastIndexOf(' ') + 1, -6));
  assert.ok(ts.every((t, i) => i === 0 || t >= ts[i - 1]));
});

test('line protocol into tag_raw: site, asset and tag are the identity, value, unit and quality fields', () => {
  const r = m.generate(T0, T0 + 100)[3];
  const l = rawLine(r);
  assert.match(l, new RegExp(String.raw`^tag_raw,site=SPARTANBURG,asset=PL1-MAIN,tag=PL1-MAIN/BrgTempDE value=[\d.]+,unit="degC",quality="\w+" ${T0}000000$`));
  const [p] = parseIlp(l);
  assert.equal(p.fields.value.v, r.value);
  assert.equal(p.ts, T0);
  assert.deepEqual(Object.keys(p.tags), ['site', 'asset', 'tag']);
});
