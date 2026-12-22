/*
 * aging.ts: the committed data (data/*.json, tools/make-mockdata.mjs) was made on one day, with dates relative to
 * that day (orders due this week). service/mockdata.json records that day ("madeOn", YYYY-MM-DD). On start the
 * server copies data/ into a temporary folder with every /Date(ms)/ moved by the whole days (UTC) from madeOn to
 * now, and gives the mock server that folder, so the orders stay due this week however old the commit is.
 * The record lives in service/, not in data/, so the mock server never takes it for an entity set.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DAY = 864e5;
const DATE = /\/Date\((-?\d+)([+-]\d{4})?\)\//g;

/* the day the data was made, from service/mockdata.json ('' when there is no such record) */
export function madeOn(file: string): string {
  try {
    const j: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    const d = j && typeof j === 'object' ? (j as { madeOn?: unknown }).madeOn : undefined;
    return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '';
  } catch { return ''; }
}

/* whole UTC days from the day the data was made (YYYY-MM-DD) to now's day (0 when the day is unknown) */
export function ageDays(made: string, now: number): number {
  const at = Date.parse(made + 'T00:00:00Z');
  return Number.isFinite(at) ? Math.floor(now / DAY) - Math.floor(at / DAY) : 0;
}

/* a JSON text with every /Date(ms)/ moved by `days` */
export const shiftDates = (text: string, days: number): string => (days ? text.replace(DATE, (_m, ms: string, off: string | undefined) => `/Date(${+ms + days * DAY}${off || ''})/`) : text);

/* a temporary copy of the data folder, aged by `days`; remove() takes it away again */
export function agedCopy(dataPath: string, days: number): { dir: string; remove: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sap-odata-mock-data-'));
  for (const f of fs.readdirSync(dataPath)) {
    const src = path.join(dataPath, f);
    if (!fs.statSync(src).isFile()) { continue; }
    if (f.endsWith('.json')) { fs.writeFileSync(path.join(dir, f), shiftDates(fs.readFileSync(src, 'utf8'), days)); } else { fs.copyFileSync(src, path.join(dir, f)); }
  }
  return { dir, remove: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone already */ } } };
}
