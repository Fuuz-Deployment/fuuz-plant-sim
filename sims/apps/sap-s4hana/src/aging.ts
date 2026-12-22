/*
 * aging.ts: the committed seed (data/ecc-plant-1000.json) was made on one day (its seededAt) with dates relative to
 * that day: orders due this week, deliveries next week, confirmations and goods movements over the last month. Read
 * as it is, that story slides into the past day by day. So on start and on /sim/reset the seed is aged first: every
 * date in AGED_FIELDS moves by the whole days (UTC) between seededAt and now, which puts the plant back where it was
 * on the day the seed was made.
 *
 * Initial ('00000000', '') and open-ended ('9999…', e.g. '99991231') dates stay. Document keys stay too: the material
 * document year MKPF/MSEG/AFRU MJAHR is part of the material document's key (and AFRU points at it), so it keeps the
 * year the document was numbered in, even when the posting date moves into the next year (a real system has
 * documents like that around every new year as well).
 */
import type { Seed, SeedRow } from './world.ts';

/* every DATS field of the seed, per table (the sap-ecc DDIC's 'D' fields of the tables the seed carries) */
export const AGED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  MARA: ['ERSDA', 'LAEDA'],
  AUFK: ['ERDAT', 'AEDAT', 'IDAT2'],
  AFKO: ['GSTRP', 'GLTRP', 'GSTRS', 'GLTRS', 'FTRMI', 'GSTRI', 'GETRI'],
  AFPO: ['LTRMI', 'DGLTP'],
  AFVV: ['FSAVD', 'FSEDD', 'ISDD', 'IEDD'],
  RESB: ['BDTER'],
  AFRU: ['ERSDA', 'BUDAT', 'ISDD', 'IEDD'],
  MKPF: ['BLDAT', 'BUDAT', 'CPUDT'],
  VBAK: ['ERDAT', 'AUDAT', 'VDATU'],
  VBAP: ['ERDAT']
};

const DAY = 864e5;
const utcDay = (ms: number): number => Math.floor(ms / DAY);

/* whole UTC days from the seed's day to now's day (0 when seededAt is not a date) */
export function ageDays(seededAt: string, now: number): number {
  const at = Date.parse(seededAt);
  return Number.isFinite(at) ? utcDay(now) - utcDay(at) : 0;
}

/* a YYYYMMDD date moved by `days`; initial, open-ended and malformed values come back as they are */
export function shiftDate(value: string | number, days: number): string | number {
  if (!days || typeof value !== 'string' || !/^\d{8}$/.test(value) || /^0+$/.test(value) || value.startsWith('9999')) { return value; }
  const ms = Date.UTC(+value.slice(0, 4), +value.slice(4, 6) - 1, +value.slice(6, 8));
  if (!Number.isFinite(ms)) { return value; }
  return new Date(ms + days * DAY).toISOString().slice(0, 10).replace(/-/g, '');
}

/* the seed as of `now`: a copy with every AGED_FIELDS date moved by ageDays(seed.seededAt, now); seededAt stays */
export function ageSeed(seed: Seed, now: number): Seed {
  const days = ageDays(seed.seededAt, now);
  if (!days) { return seed; }
  const tables: Record<string, readonly SeedRow[]> = { ...seed.tables };
  for (const [tab, fields] of Object.entries(AGED_FIELDS)) {
    const rows = seed.tables[tab];
    if (!rows) { continue; }
    tables[tab] = rows.map(r => {
      const out: Record<string, string | number> = { ...r };
      for (const f of fields) { const v = r[f]; if (v !== undefined) { out[f] = shiftDate(v, days); } }
      return out;
    });
  }
  return { ...seed, tables: tables as Seed['tables'] };
}
