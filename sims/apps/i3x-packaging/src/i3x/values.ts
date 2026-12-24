/*
 * VQT (value, quality, timestamp) for every object, and the in-memory history.
 *
 *   leaf          the tag's value; core quality good / uncertain / bad → Good / Uncertain / Bad
 *                 (Bad carries value null, as the guide requires); not yet sampled → GoodNoData null
 *   composition   { <attribute>: <component value> } built from its HasComponent children; quality Good when
 *                 every component is Good, Bad (null) when every one is Bad, else Uncertain; timestamp = newest
 *   other         null, GoodNoData (organizational objects: enterprise, site, area, work cell)
 *   source lost   (core commLoss / flap) every leaf is Bad: the API keeps answering, its PLC does not
 *
 * History: a ring buffer per element (leaves on each change; compositions once per change batch),
 * trimmed to settings.historyMinutes and settings.historyMaxPoints.
 */
import { jsonValue } from '@fuuz-sims/sdk';
import type { Sim } from '@fuuz-sims/sdk';
import type { Quality, Vqt } from '../schemas.ts';
import type { I3xObject, Space } from './space.ts';

export type { Quality, Vqt } from '../schemas.ts';
interface HistoryPoint extends Vqt { ms: number }
/* an entry of a `components` map: what `pick` gives for the component, and its own components below it */
export interface ComponentEntry { [k: string]: unknown; components?: Record<string, ComponentEntry> }

export const iso = (ms: number) => new Date(ms).toISOString();
const Q: Partial<Record<string, Quality>> = { good: 'Good', uncertain: 'Uncertain', bad: 'Bad' };

export class Values {
  sim: Sim;
  space: () => Space;
  history: Map<string, HistoryPoint[]>;     /* elementId -> [{ value, quality, timestamp, ms }] oldest first */
  startedAt: number;

  constructor(sim: Sim, getSpace: () => Space) {
    this.sim = sim;
    this.space = getSpace;
    this.history = new Map();
    this.startedAt = Date.now();
  }

  sourceUp(): boolean { return this.sim.link().up; }

  leaf(o: I3xObject): Vqt {
    const v = this.sim.get(o.tagId as string);
    const ts = v?.ts || this.startedAt;
    if (!this.sourceUp()) { return { value: null, quality: 'Bad', timestamp: iso(Date.now()) }; }
    if (!v || v.value === undefined || v.ts === undefined || v.ts === null) { return { value: null, quality: 'GoodNoData', timestamp: iso(ts) }; }
    const quality = Q[v.quality] || 'Bad';
    let value = jsonValue(v.tag, v.value);
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) { value = null; }
      /* float32 tags hold single-precision values: send what a client would show, not 31.700000762939453 */
      else if (v.tag.decimals !== undefined) { value = +value.toFixed(+v.tag.decimals); }
      else if (v.tag.dataType === 'float32') { value = +value.toPrecision(7); }
    }
    if (quality === 'Bad' || value === null || value === undefined) { return { value: null, quality: 'Bad', timestamp: iso(ts) }; }
    return { value, quality, timestamp: iso(ts) };
  }

  /* own VQT of any object */
  vqt(id: string, seen: Set<string> = new Set()): Vqt | null {
    const space = this.space();
    const o = space.objects.get(id);
    if (!o) { return null; }
    if (o.tagId) { return this.leaf(o); }
    if (!o.isComposition || seen.has(id)) { return { value: null, quality: 'GoodNoData', timestamp: iso(this.startedAt) }; }
    seen.add(id);
    const value: Record<string, unknown> = {};
    let good = 0, bad = 0, n = 0, newest = 0;
    for (const cid of o.rel['HasComponent'] || []) {
      const c = space.objects.get(cid);
      const cv = this.vqt(cid, seen);
      if (!c || !cv) { continue; }
      n++;
      value[c.attribute || cid] = cv.value;
      if (cv.quality === 'Good') { good++; } else if (cv.quality === 'Bad') { bad++; } else if (cv.quality === 'GoodNoData') { good++; }
      newest = Math.max(newest, Date.parse(cv.timestamp));
    }
    const timestamp = iso(newest || this.startedAt);
    if (n && bad === n) { return { value: null, quality: 'Bad', timestamp }; }
    return { value, quality: good === n ? 'Good' : 'Uncertain', timestamp };
  }

  /* the `components` map for maxDepth (0 = infinite, 1 = none, N = N-1 more levels) */
  components(id: string, maxDepth: number, pick: (cid: string) => object | null = cid => this.vqt(cid)): Record<string, ComponentEntry> | undefined {
    if (maxDepth === 1) { return undefined; }
    const space = this.space();
    const walk = (oid: string, remaining: number, seen: Set<string>): Record<string, ComponentEntry> | undefined => {
      const o = space.objects.get(oid);
      if (!o?.isComposition || remaining === 0) { return undefined; }
      const out: Record<string, ComponentEntry> = {};
      for (const cid of o.rel['HasComponent'] || []) {
        if (seen.has(cid)) { continue; }
        const entry: ComponentEntry = { ...pick(cid) };
        const sub = walk(cid, remaining < 0 ? -1 : remaining - 1, new Set([...seen, cid]));
        if (sub) { entry.components = sub; }
        out[cid] = entry;
      }
      return out;
    };
    const o = space.objects.get(id);
    if (!o?.isComposition) { return undefined; }
    return walk(id, maxDepth === 0 ? -1 : maxDepth - 1, new Set([id]));
  }

  /* ── history ── */
  record(id: string, vqt: Vqt): void {
    const last = this.history.get(id)?.at(-1);
    if (last && last.timestamp === vqt.timestamp && last.quality === vqt.quality && JSON.stringify(last.value) === JSON.stringify(vqt.value)) { return; }
    this.insert(id, vqt, false);
  }

  /* a historical write: replaces a record with the same timestamp; false when it is older than the history kept */
  put(id: string, vqt: Vqt): boolean { return this.insert(id, vqt, true); }

  /* in time order, then trimmed to the limits; false when the point itself was trimmed */
  insert(id: string, vqt: Vqt, replace: boolean): boolean {
    let h = this.history.get(id);
    if (!h) { h = []; this.history.set(id, h); }
    const rec: HistoryPoint = { ...vqt, ms: Date.parse(vqt.timestamp) };
    let at = h.length, same = 0;
    while (at > 0 && h[at - 1]!.ms > rec.ms) { at--; }
    if (replace) { while (at > 0 && h[at - 1]!.ms === rec.ms) { at--; same++; } }
    h.splice(at, same, rec);
    const s = this.sim.cfg.settings || {};
    const maxPts = Math.max(10, Number(s['historyMaxPoints']) || 7200);
    const cutoff = Date.now() - Math.max(1, Number(s['historyMinutes']) || 120) * 60000;
    let drop = Math.max(0, h.length - maxPts);
    while (drop < h.length && h[drop]!.ms < cutoff) { drop++; }
    if (drop) { h.splice(0, drop); }
    return at >= drop;
  }

  range(id: string, lo: number, hi: number): Vqt[] {
    /* an object that never holds data (enterprise, site, area, work cell) answers GoodNoData for the range, as the guide asks */
    const o = this.space().objects.get(id);
    if (o && !o.tagId && !o.isComposition) {
      if (hi < this.startedAt) { return []; }
      return [{ value: null, quality: 'GoodNoData', timestamp: iso(Math.min(hi, Math.max(lo, this.startedAt))) }];
    }
    const h = this.history.get(id) || [];
    const out: Vqt[] = [];
    for (let i = h.length - 1; i >= 0; i--) {          /* newest first, as the guide and the demo return */
      const p = h[i] as HistoryPoint;
      if (p.ms > hi) { continue; }
      if (p.ms < lo) { break; }
      out.push({ value: p.value, quality: p.quality, timestamp: p.timestamp });
    }
    return out;
  }

  forget(keep: Set<string>): void { for (const id of this.history.keys()) { if (!keep.has(id)) { this.history.delete(id); } } }
}
