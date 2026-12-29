/*
 * The history model: one value per tag per minute, and the events (alarms, unplanned stops, communication losses)
 * that go with them. Every value is a pure function of (seed, tag, minute): generating a day in one piece or minute by
 * minute gives the same numbers, so the backfill, the live feed and the tests all agree.
 *
 *   const m = createModel({ catalog, seed });
 *   const { rows, events } = m.generate(fromMinute, toMinute);   // epoch minutes (UTC), [from, to)
 *
 * rows:   { ts (epoch ms), site, asset, tag, value, unit, quality: GOOD | UNCERTAIN | BAD }
 * events: { ts, site, asset, tag, kind: alarm | downtime | comm, state, severity, code, message, value }
 */
import { hashStr, u01, gauss, wander } from './noise.ts';
import { TZ_OFFSET_MIN, SCHEDULES, ALWAYS, TAGS, GAPS, STOP_REASONS } from './plants.ts';
import type { AnalogSpec, AssetState, Gap, Level, Recurring, Schedule, TagSpec } from './plants.ts';
import type { Catalog, CatalogAlarm, CatalogTag } from './schemas.ts';

export type Quality = 'GOOD' | 'UNCERTAIN' | 'BAD';
/* a row of tag_history (and, with the 10 Hz model, of tag_raw) */
export interface Row { ts: number; site: string; asset: string; tag: string; value: number; unit: string; quality: Quality }
/* a row of events */
export interface HistEvent {
  ts: number; site: string; asset: string; tag: string | null; kind: 'alarm' | 'downtime' | 'comm' | 'system'; state: string;
  severity: number; code: string; message: string; value: number | null;
}
interface Stop { a: number; b: number; reason: string; day: number }
interface AssetModel {
  key: string; site: string; asset: string; sched: Schedule; k: number;
  windows: { from: string; to: string; state: AssetState; days?: number[]; a: number; b: number }[];
  gaps: Gap[];
}
interface StateAt { state: AssetState; stop?: Stop }
export type ModelTag = CatalogTag & {
  spec: TagSpec; A: AssetModel; k1: number; k2: number; K: number; weights: number[]; wsum: number; decimals: number;
};

export const MINUTE = 60000;
const ALARM_LOOKBACK = 240;
const hm = (s: string): number => { const [h = NaN, m = NaN] = s.split(':').map(Number); return h * 60 + m; };
const localOf = (m: number): number => m + TZ_OFFSET_MIN;
const weekday = (day: number): number => ((day + 4) % 7 + 7) % 7; /* local day 0 = Thursday 1970-01-01 */
const mod = (a: number, n: number): number => ((a % n) + n) % n;

function interp(points: readonly [number, number][], x: number): number {
  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i]!;
    if (x <= x1) {
      const [x0, y0] = points[i - 1]!;
      return x1 === x0 ? y1 : y0 + (y1 - y0) * (x - x0) / (x1 - x0);
    }
  }
  return points[points.length - 1]![1];
}

/* windows that recur every `every` days (offset = day mod every) at a local time, for some minutes: is m inside one? */
function inRecurring<E extends Recurring>(list: readonly E[] | undefined, m: number): { e: E; t: number } | null {
  if (!list) { return null; }
  const local = localOf(m);
  const d = Math.floor(local / 1440);
  for (const e of list) {
    for (const day of [d, d - 1]) {
      if (mod(day, e.every) !== e.offset) { continue; }
      const t = local - (day * 1440 + hm(e.at));
      if (t >= 0 && t < e.minutes) { return { e, t }; }
    }
  }
  return null;
}

/* No two batches take the same time over their steps: how far batch n is ahead of (or behind) the profile at `phase`.
   It starts and ends on time, so the batches stay on their schedule; 5 % of the cycle at most, in between. */
const ownTiming = (key: number, n: number, phase: number, cycle: number): number => 0.1 * cycle * (u01(key ^ 0x5bd1e9, n) - 0.5) * Math.sin(Math.PI * phase / cycle);

export function createModel({ catalog, seed = '20261203' }: { catalog: Pick<Catalog, 'tags'>; seed?: string | number }) {
  const S = String(seed);
  const assets = new Map<string, AssetModel>();
  const tags = catalog.tags.map((t): ModelTag => {
    const spec = TAGS[t.site]?.[t.id];
    if (!spec) { throw new Error(`no model for ${t.site} ${t.id}`); }
    const key = `${t.site}/${t.asset}`;
    if (!assets.has(key)) {
      const sched = SCHEDULES[key] || ALWAYS;
      assets.set(key, {
        key, site: t.site, asset: t.asset, sched, k: hashStr(`${S}|${key}|stops`),
        windows: sched.windows.map(x => ({ ...x, a: hm(x.from), b: hm(x.to) })),
        gaps: (GAPS[t.site] || []).filter(g => g.asset === t.asset)
      });
    }
    const tau = (spec.kind === 'analog' ? spec.tau : undefined) ?? 1;
    const K = tau <= 1 ? 1 : Math.ceil(3 * tau);
    const weights = Array.from({ length: K }, (_, k) => Math.exp(-k / Math.max(tau, 1e-9)));
    return { ...t, spec, A: assets.get(key)!, k1: hashStr(`${S}|${t.site}|${t.tag}|1`), k2: hashStr(`${S}|${t.site}|${t.tag}|2`), K, weights,
      wsum: weights.reduce((a, b) => a + b, 0), decimals: spec.kind === 'state' ? 0 : t.decimals };
  });
  const KMAX = Math.max(...tags.map(t => t.K));
  const stopCache = new Map<string, Stop[]>();

  /* the unplanned stops of an asset on a local day: [{ a, b, reason }] in minutes of that day */
  function stopsOn(A: AssetModel, day: number): Stop[] {
    const st = A.sched.stops;
    if (!st) { return []; }
    const ck = A.key + day;
    let list = stopCache.get(ck);
    if (!list) {
      list = [];
      for (let i = 0; i < 8; i++) {
        if (u01(A.k, day * 32 + i) >= st.perDay / 8) { continue; }
        const a = Math.floor(u01(A.k ^ 0x51ed27, day * 32 + i) * 1440);
        const len = st.min + Math.floor(u01(A.k ^ 0x2f1b3c, day * 32 + i) * (st.max - st.min + 1));
        const reasons = STOP_REASONS[A.site]!;
        list.push({ a, b: Math.min(1440, a + len), reason: reasons[Math.floor(u01(A.k ^ 0x7e3a11, day * 32 + i) * reasons.length)]!, day });
      }
      if (stopCache.size > 5000) { stopCache.clear(); }
      stopCache.set(ck, list);
    }
    return list;
  }

  /* { state, stop? } of an asset at minute m */
  function stateAt(A: AssetModel, m: number): StateAt {
    const local = localOf(m);
    const day = Math.floor(local / 1440);
    const t = local - day * 1440;
    const wd = weekday(day);
    let state = A.sched.base;
    for (const x of A.windows) {
      if ((!x.days || x.days.includes(wd)) && t >= x.a && t < x.b) { state = x.state; }
    }
    if (state === 'RUN') {
      for (const s of stopsOn(A, day)) { if (t >= s.a && t < s.b) { return { state: 'DOWN', stop: s }; } }
    }
    return { state };
  }

  const target = (spec: AnalogSpec, state: AssetState): Level => spec.states?.[state] ?? (state === 'RUN' ? spec.run : (spec.idle ?? spec.run));

  /* the value of a tag at minute m (index i into the asset's state array st, which starts at minute base) */
  function valueAt(T: ModelTag, m: number, st: readonly StateAt[], base: number): number {
    const sp = T.spec;
    const i = m - base;
    let v: number, sigma = 0;
    if (sp.kind === 'state') {
      v = sp.codes[st[i]!.state] ?? 0;
    } else if (sp.kind === 'analog') {
      let acc = 0;
      for (let k = 0; k < T.K; k++) { acc += T.weights[k]! * target(sp, st[i - k]!.state)[0]; }
      const tg = target(sp, st[i]!.state);
      sigma = tg[1];
      v = acc / T.wsum + sigma * wander(T.k1, m) + (sp.jitter ?? sigma * 0.15) * (sigma ? gauss(T.k2, m) : 0);
      if (sp.daily) { v += sp.daily.amp * Math.cos(2 * Math.PI * (mod(localOf(m), 1440) / 60 - sp.daily.peak) / 24); }
    } else if (sp.kind === 'profile') {
      const at = localOf(m) - sp.offset, phase = mod(at, sp.cycle);
      sigma = sp.noise;
      if (sp.gate && stateAt(T.A, m - phase).state !== 'RUN') {
        const idle = sp.idle ?? [0, 0];
        v = idle[0] + idle[1] * wander(T.k1, m);
      } else {
        v = interp(sp.points, phase + ownTiming(T.A.k, Math.floor(at / sp.cycle), phase, sp.cycle)) + sp.noise * (0.7 * wander(T.k1, m) + 0.3 * gauss(T.k2, m));
      }
    } else {
      const at = m + Math.floor(u01(T.k1, 0) * sp.period), x = mod(at, sp.period), n = Math.floor(at / sp.period);
      const p = (x + ownTiming(T.k1, n, x, sp.period)) / sp.period;
      v = sp.low + (sp.high - sp.low) * (1 - 0.12 * u01(T.k2 ^ 0x3c6ef3, n)) * (p < 0.5 ? p * 2 : 2 - p * 2) + sp.noise * wander(T.k1, m);
      sigma = sp.noise;
    }
    const ex = inRecurring(sp.excursions, m);
    if (ex) {
      const L = ex.e.minutes, r = Math.max(1, Math.round(L * 0.2));
      const w = Math.min(1, ex.t < r ? (ex.t + 1) / r : ex.t >= L - r ? (L - ex.t) / r : 1);
      v = v * (1 - w) + (ex.e.to + 0.3 * (sigma || 0.1) * gauss(T.k2 ^ 0x1234, m)) * w;
    }
    if (sp.min !== undefined) { v = Math.max(sp.min, v); }
    if (sp.max !== undefined) { v = Math.min(sp.max, v); }
    const f = 10 ** T.decimals;
    return Math.round(v * f) / f;
  }

  /* rows and events for minutes [m0, m1) */
  function generate(m0: number, m1: number): { rows: Row[]; events: HistEvent[] } {
    const rows: Row[] = [], events: HistEvent[] = [];
    const base = m0 - ALARM_LOOKBACK - KMAX;
    const states = new Map<string, StateAt[]>();
    for (const A of assets.values()) {
      const arr = new Array<StateAt>(m1 - base);
      for (let m = base; m < m1; m++) { arr[m - base] = stateAt(A, m); }
      states.set(A.key, arr);
      /* downtime and communication events of the asset */
      for (let m = m0; m < m1; m++) {
        const cur = arr[m - base]!, prev = arr[m - base - 1]!;
        const ts = m * MINUTE;
        const ev = { ts, site: A.site, asset: A.asset, tag: null, value: null };
        if (cur.state === 'DOWN' && prev.state !== 'DOWN') {
          events.push({ ...ev, kind: 'downtime', state: 'START', severity: 300, code: 'STOP', message: cur.stop!.reason });
        } else if (prev.state === 'DOWN' && cur.state !== 'DOWN') {
          let n = 1; while (n < 1440 && arr[m - base - 1 - n]?.state === 'DOWN') { n++; }
          events.push({ ...ev, kind: 'downtime', state: 'END', severity: 300, code: 'STOP', message: `${prev.stop!.reason} (${n} min)` });
        }
        if (A.gaps.length) {
          const g = inRecurring(A.gaps, m), gp = inRecurring(A.gaps, m - 1);
          if (g && !gp) { events.push({ ...ev, kind: 'comm', state: 'LOST', severity: 700, code: 'COMM', message: `Communication with ${A.asset} lost` }); }
          if (!g && gp) { events.push({ ...ev, kind: 'comm', state: 'RESTORED', severity: 700, code: 'COMM', message: `Communication with ${A.asset} restored after ${gp.e.minutes} min` }); }
        }
      }
    }
    for (const T of tags) {
      const st = states.get(T.A.key)!;
      const from = m0 - ALARM_LOOKBACK;
      const vals = new Array<number>(m1 - from);
      for (let m = from; m < m1; m++) { vals[m - from] = valueAt(T, m, st, base); }
      const when = T.A.sched.alarmsWhen;
      const al = T.alarms.map((a: CatalogAlarm) => ({ a, active: false, pending: 0, delay: Math.ceil(a.delayS / 60) }));
      for (let m = from; m < m1; m++) {
        const v = vals[m - from]!;
        const gap = T.A.gaps.length ? inRecurring(T.A.gaps, m) : null;
        const ts = m * MINUTE;
        if (m >= m0 && (!gap || gap.t === 0)) {
          const uq = inRecurring(T.spec.uncertain, m);
          rows.push({ ts, site: T.site, asset: T.asset, tag: T.tag, value: gap ? vals[m - from - 1]! : v, unit: T.unit, quality: gap ? 'BAD' : uq ? 'UNCERTAIN' : 'GOOD' });
        }
        /* alarms on the values the historian holds, suppressed while the asset is stopped or not reporting */
        const live = !gap && (!when || when.includes(st[m - base]!.state));
        for (const x of al) {
          const hi = x.a.type.startsWith('hi');
          const over = live && (hi ? v > x.a.limit : v < x.a.limit);
          const back = !live || (hi ? v < x.a.limit - x.a.deadband : v > x.a.limit + x.a.deadband);
          const ev = { ts, site: T.site, asset: T.asset, tag: T.tag, kind: 'alarm' as const, severity: x.a.severity, code: x.a.code };
          if (!x.active) {
            x.pending = over ? x.pending + 1 : 0;
            if (over && x.pending > x.delay) {
              x.active = true;
              if (m >= m0) { events.push({ ...ev, state: 'ACTIVE', message: x.a.text || `${T.tag} ${x.a.type} ${x.a.limit}`, value: v }); }
            }
          } else if (back) {
            x.active = false; x.pending = 0;
            if (m >= m0) { events.push({ ...ev, state: 'CLEARED', message: (x.a.text || `${T.tag} ${x.a.type} ${x.a.limit}`) + (live ? '' : ' (suppressed: unit stopped or not reporting)'), value: live ? v : null }); }
          }
        }
      }
    }
    events.sort((a, b) => a.ts - b.ts || (a.site + a.asset + (a.tag || '')).localeCompare(b.site + b.asset + (b.tag || '')));
    return { rows, events };
  }

  return { tags, assets: [...assets.values()], generate, stateAt: (siteAsset: string, m: number) => stateAt(assets.get(siteAsset)!, m) };
}
export type Model = ReturnType<typeof createModel>;

export const minuteOf = (ms: number): number => Math.floor(ms / MINUTE);
