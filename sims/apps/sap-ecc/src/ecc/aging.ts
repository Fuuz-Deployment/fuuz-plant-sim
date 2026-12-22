/*
 * Aging: the seed's dates are relative to the day of seeding (orders due this week, deliveries next week), but the
 * database lives on, so a store seeded weeks ago would show every open order overdue. On start, src/main.ts ages the
 * store: every non-initial date ('D' field of every table) moves forward by the whole days (local, like today())
 * from SIM_META 'agedTo' (the day the data was last current; the seededAt day for a store older than aging) to today,
 * and 'agedTo' becomes today, all in one transaction. While the simulator runs, keepCurrent() moves 'agedTo' along
 * with the calendar without moving data, so a restart shifts by the days it was off: time stands still while the
 * simulator is not running, and the whole history (seeded and posted alike) keeps its distance to today.
 *
 * Open-ended validity dates ('9999…', e.g. '99991231') stay. A 'D' key field (none today) is moved by deleting the
 * old row and inserting the new one in the same transaction. Document years (MJAHR, number range years) are NUMC
 * key fields, not dates, and stay. ECC_AGE=0 turns aging off.
 */
import { TABLES } from './ddic.ts';
import type { Row, TableName, Value } from './ddic.ts';
import type { Overlay, Store } from './store.ts';
import { keyOf } from './store.ts';
import { addDays, dateToJs, today } from './abap.ts';

/* the date fields of every table */
export const DATE_FIELDS = Object.fromEntries(
  (Object.keys(TABLES) as TableName[]).map((t): [TableName, string[]] => [t, TABLES[t].fields.filter(f => f.type === 'D').map(f => f.name)]).filter(([, f]) => f.length)
) as Partial<Record<TableName, string[]>>;

/* whole calendar days from a to b (YYYYMMDD, local) */
export const daysBetween = (a: string, b: string): number => Math.round((dateToJs(b).getTime() - dateToJs(a).getTime()) / 864e5);
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{8}$/.test(v) && !/^0+$/.test(v) && !v.startsWith('9999');

/* the day the store's dates were last current: 'agedTo', else the day of 'seededAt', else null (nothing seeded) */
export function agedTo(store: Store): string | null {
  const a = store.meta('agedTo');
  if (a && /^\d{8}$/.test(a)) { return a; }
  const s = store.meta('seededAt');
  const t = s ? new Date(s) : null;
  return t && Number.isFinite(t.getTime()) ? today(t) : null;
}

export interface AgeResult { from: string | null; to: string; days: number; rows: number }

/* move the store's dates forward to `now`'s day; never backwards (a clock set back leaves the data as it is) */
export function ageStore(store: Store, now: Date = new Date()): AgeResult {
  const to = today(now);
  const from = agedTo(store);
  const days = from ? daysBetween(from, to) : 0;
  if (!from || days <= 0) {
    if (!from || from < to) { store.meta('agedTo', to); }
    return { from, to, days: Math.max(days, 0), rows: 0 };
  }
  const ov: Overlay = new Map();
  let rows = 0;
  for (const [tab, fields] of Object.entries(DATE_FIELDS) as [TableName, string[]][]) {
    const def = TABLES[tab];
    const keyDates = def.fields.slice(0, def.key).some(f => f.type === 'D');
    const dels = new Map<string, Row | null>();
    const puts: [string, Row][] = [];
    for (const [k, r] of store.rows(tab)) {
      let out: Record<string, Value> | null = null;
      for (const f of fields) {
        const v = r[f];
        if (isDate(v)) { (out ||= { ...r })[f] = addDays(v, days); }
      }
      if (!out) { continue; }
      const row: Row = out;
      const nk = keyOf(tab, row);
      if (keyDates && nk !== k) { dels.set(k, null); }
      puts.push([nk, row]);
      rows++;
    }
    /* deletes first, then the moved rows: a moved row may take the key another row had before it moved */
    const m = new Map<string, Row | null>(dels);
    for (const [k, row] of puts) { m.set(k, row); }
    if (m.size) { ov.set(tab, m); }
  }
  store.apply(ov, { agedTo: to });
  return { from, to, days, rows };
}

/* the data is current as of `now`: 'agedTo' follows the calendar while the simulator runs (no data moves) */
export function keepCurrent(store: Store, now: Date = new Date()): void {
  const to = today(now);
  const a = store.meta('agedTo');
  if (!a || a < to) { store.meta('agedTo', to); }
}
