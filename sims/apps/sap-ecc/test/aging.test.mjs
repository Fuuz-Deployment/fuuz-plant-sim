/* Aging (src/ecc/aging.ts): a database that lives on has its dates moved to today on start, by the days since they
 * were last current; initial and open-ended dates and document years stay; ECC_AGE=0 turns it off. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/ecc/store.ts';
import { seed } from '../src/ecc/seed.ts';
import { DATE_FIELDS, ageStore, agedTo, keepCurrent } from '../src/ecc/aging.ts';
import { addDays, today } from '../src/ecc/abap.ts';
import { main } from '../src/main.ts';

/* noon (local) of 10 January 2026 plus n days: whole local days apart, whatever the time zone */
const day = n => new Date(2026, 0, 10 + n, 12);
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sap-ecc-aging-'));
const isDate = v => /^\d{8}$/.test(v) && !/^0+$/.test(v) && !v.startsWith('9999');
/* every date of every table: "TABLE|key|FIELD" -> value */
const dates = store => {
  const out = new Map();
  for (const [tab, fields] of Object.entries(DATE_FIELDS)) {
    for (const [k, r] of store.rows(tab)) { for (const f of fields) { out.set(`${tab}|${k}|${f}`, r[f]); } }
  }
  return out;
};
const years = store => [...store.rows('MKPF').values()].map(r => r.MJAHR);

test('ageStore moves every date by the days since agedTo, keeps initial / open-ended dates and keys, persists', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'ecc.sqlite');
  try {
    let store = new Store(file);
    seed(store, { now: day(0) });
    assert.equal(store.meta('agedTo'), today(day(0)));
    /* an open-ended date, as a validity end would have it */
    const mara = [...store.rows('MARA').values()][0];
    store.bulk({ MARA: [{ ...mara, LAEDA: '99991231' }] });
    const before = dates(store);
    const mjahr = years(store);
    assert.ok([...before.values()].some(v => v === '00000000'), 'the seed has initial dates');
    assert.ok([...before.values()].filter(isDate).length > 100);

    assert.deepEqual(ageStore(store, day(0)), { from: today(day(0)), to: today(day(0)), days: 0, rows: 0 });
    const r = ageStore(store, day(10));
    assert.equal(r.days, 10);
    assert.ok(r.rows > 50);
    const check = s => {
      const after = dates(s);
      assert.equal(after.size, before.size, 'no row lost or added');
      for (const [k, v] of before) { assert.equal(after.get(k), isDate(v) ? addDays(v, 10) : v, k); }
      assert.deepEqual(years(s), mjahr, 'material document years stay');
      assert.equal(s.meta('agedTo'), today(day(10)));
    };
    check(store);
    /* the same day again, or a clock set back: nothing moves */
    assert.equal(ageStore(store, day(10)).rows, 0);
    assert.equal(ageStore(store, day(3)).rows, 0);
    check(store);
    store.close();
    /* it is in the database, not only in memory */
    store = new Store(file);
    check(store);
    /* the simulator running into the next day: agedTo follows, data does not move */
    keepCurrent(store, day(12));
    assert.equal(store.meta('agedTo'), today(day(12)));
    const after = dates(store);
    for (const [k, v] of before) { assert.equal(after.get(k), isDate(v) ? addDays(v, 10) : v, k); }
    /* a database from before aging has only seededAt: its day is where aging starts */
    store.meta('agedTo', '');
    assert.equal(agedTo(store), today(day(0)));
    store.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('main ages a database that lives on, on start; ECC_AGE=0 leaves it', async () => {
  const dir = tmpDir();
  const run = async (n, env = {}) => main({
    env: { PRESET: 'ecc-plant-1000', STATE_FILE: path.join(dir, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', ...env },
    dbFile: path.join(dir, 'ecc.sqlite'), protocolPort: 0, rfcPort: 0, protocolHost: '127.0.0.1', handleSignals: false, now: () => day(n)
  });
  try {
    let ctx = await run(0);
    const k = [...ctx.store.rows('AFKO').values()][0];
    const before = { GSTRP: k.GSTRP, GLTRP: k.GLTRP };
    await ctx.shutdown();

    ctx = await run(5);
    let a = ctx.store.rows('AFKO').get([...ctx.store.rows('AFKO').keys()][0]);
    assert.equal(a.GSTRP, addDays(before.GSTRP, 5));
    assert.equal(a.GLTRP, addDays(before.GLTRP, 5));
    assert.equal(ctx.store.meta('agedTo'), today(day(5)));
    await ctx.shutdown();

    ctx = await run(9, { ECC_AGE: '0' });
    a = ctx.store.rows('AFKO').get([...ctx.store.rows('AFKO').keys()][0]);
    assert.equal(a.GSTRP, addDays(before.GSTRP, 5), 'ECC_AGE=0: not moved');
    await ctx.shutdown();

    /* back on: the days since agedTo (day 5), not since seeding */
    ctx = await run(9);
    a = ctx.store.rows('AFKO').get([...ctx.store.rows('AFKO').keys()][0]);
    assert.equal(a.GSTRP, addDays(before.GSTRP, 9));
    await ctx.shutdown();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
