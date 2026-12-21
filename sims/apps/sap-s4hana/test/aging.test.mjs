/* The committed seed is aged to the clock (src/aging.ts): every date field is listed, every listed date moves by the
 * whole days since seededAt, initial and open-ended dates stay, and the OData APIs show the aged dates. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AGED_FIELDS, ageDays, ageSeed, shiftDate } from '../src/aging.ts';
import { SEED_FILE } from '../src/server.ts';
import { TABLES } from '@fuuz-sims/sap-ecc/src/ecc/ddic.ts';
import { start, S } from './lib.mjs';

const DAY = 864e5;
const seed = () => JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));
/* a YYYYMMDD text that is a real calendar date (not '00000000', not a NUMC counter like '10000001') */
const isDate = v => {
  if (typeof v !== 'string' || !/^\d{8}$/.test(v)) { return false; }
  const y = +v.slice(0, 4), m = +v.slice(4, 6), d = +v.slice(6, 8);
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 1900 && t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const ms = v => Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8));
const odataMs = v => +/\/Date\((-?\d+)/.exec(v)[1];
/* noon UTC, `days` whole days after the seed's day */
const after = (seededAt, days) => Math.floor(Date.parse(seededAt) / DAY) * DAY + days * DAY + 12 * 3600e3;

test('every date in the committed seed is in an aged field, and every DDIC date field of its tables is listed', () => {
  const s = seed();
  const missed = new Set();
  for (const [tab, rows] of Object.entries(s.tables)) {
    for (const r of rows) {
      for (const [f, v] of Object.entries(r)) { if (isDate(v) && !(AGED_FIELDS[tab] || []).includes(f)) { missed.add(`${tab}-${f} (${v})`); } }
    }
  }
  assert.deepEqual([...missed], [], 'date values in fields src/aging.ts does not age');
  for (const tab of Object.keys(s.tables)) {
    const dats = (TABLES[tab]?.fields || []).filter(f => f.type === 'D').map(f => f.name);
    assert.deepEqual([...(AGED_FIELDS[tab] || [])].sort(), dats.sort(), `${tab}: AGED_FIELDS = the sap-ecc DDIC's date fields`);
  }
  for (const tab of Object.keys(AGED_FIELDS)) { assert.ok(s.tables[tab], `${tab} is in the seed`); }
});

test('N days after seededAt every listed date moves by N days; initial and open-ended dates and keys stay', () => {
  const s = seed();
  for (const n of [0, 1, 45, 400, -3]) {
    const now = after(s.seededAt, n);
    assert.equal(ageDays(s.seededAt, now), n);
    const aged = ageSeed(s, now);
    assert.equal(aged.seededAt, s.seededAt);
    let moved = 0;
    for (const [tab, rows] of Object.entries(s.tables)) {
      rows.forEach((r, i) => {
        const a = aged.tables[tab][i];
        for (const [f, v] of Object.entries(r)) {
          if ((AGED_FIELDS[tab] || []).includes(f) && isDate(v)) { assert.equal(ms(a[f]), ms(v) + n * DAY, `${tab}-${f} ${v} + ${n}`); moved++; } else { assert.equal(a[f], v, `${tab}-${f} stays`); }
        }
      });
    }
    assert.ok(moved > 200, 'the seed has dates to move');
  }
  /* the seed itself is not changed */
  assert.deepEqual(s, seed());
  for (const v of ['00000000', '', '99991231', '99990101']) { assert.equal(shiftDate(v, 30), v); }
  assert.equal(shiftDate('20261231', 1), '20270101');
  assert.equal(shiftDate('20240301', -1), '20240229');
});

test('through OData, a fixed clock: planned order dates and delivery dates are relative to that clock', async () => {
  const s = seed();
  const n = 100;
  const now = after(s.seededAt, n);
  const t = await start({ clock: () => now });
  try {
    const root = await (await fetch(t.host + '/')).json();
    assert.equal(root.agedDays, n);
    assert.equal(root.seededAt, s.seededAt);
    for (const k of s.tables.AFKO) {
      const o = await t.get(S.PO, `/A_ProductionOrder_2('${k.AUFNR}')`);
      assert.equal(odataMs(o.MfgOrderPlannedStartDate), ms(k.GSTRP) + n * DAY, `${k.AUFNR} planned start`);
      assert.equal(odataMs(o.MfgOrderPlannedEndDate), ms(k.GLTRP) + n * DAY, `${k.AUFNR} planned end`);
    }
    /* the seed's newest sales order is delivered next week: its open delivery is due after the clock, as on seed day */
    const newest = [...s.tables.VBAK].sort((a, b) => (a.ERDAT < b.ERDAT ? 1 : -1))[0];
    const d = await t.get(S.DLV, "/A_OutbDeliveryHeader?$filter=OverallGoodsMovementStatus eq 'A'");
    const due = d.results.map(h => odataMs(h.DeliveryDate));
    assert.ok(due.includes(ms(newest.VDATU) + n * DAY), 'the newest order\'s delivery date, aged');
    assert.ok(ms(newest.VDATU) > Date.parse(s.seededAt) && Math.max(...due) > now, 'still due after the clock');
    const docs = await t.get(S.MD, '/A_MaterialDocumentHeader?$select=MaterialDocumentYear,MaterialDocument,PostingDate');
    const first = s.tables.MKPF[0];
    const md = docs.results.find(x => x.MaterialDocument === first.MBLNR);
    assert.equal(md.MaterialDocumentYear, first.MJAHR, 'document keys stay');
    assert.equal(odataMs(md.PostingDate), ms(first.BUDAT) + n * DAY);
    /* reset ages again, to the clock of the reset */
    const r = await fetch(t.host + '/sim/reset', { method: 'POST', headers: { authorization: 'Basic ' + Buffer.from('RFC_FUUZ:Fuuz-Sim-1').toString('base64') } });
    assert.equal(r.status, 200);
    const o = await t.get(S.PO, `/A_ProductionOrder_2('${s.tables.AFKO[0].AUFNR}')`);
    assert.equal(odataMs(o.MfgOrderPlannedStartDate), ms(s.tables.AFKO[0].GSTRP) + n * DAY);
  } finally { await t.stop(); }
  /* age: false keeps the committed dates */
  const u = await start({ clock: () => now, age: false });
  try {
    const k = s.tables.AFKO[0];
    const o = await u.get(S.PO, `/A_ProductionOrder_2('${k.AUFNR}')`);
    assert.equal(odataMs(o.MfgOrderPlannedStartDate), ms(k.GSTRP));
  } finally { await u.stop(); }
});
