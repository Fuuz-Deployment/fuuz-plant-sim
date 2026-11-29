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
import { jsonValue } from '@plant-sim/sim-core';

export const iso = ms => new Date(ms).toISOString();
const Q = { good: 'Good', uncertain: 'Uncertain', bad: 'Bad' };

export class Values {
  constructor(sim, getSpace) {
    this.sim = sim;
    this.space = getSpace;
    this.history = new Map();     /* elementId -> [{ value, quality, timestamp, ms }] oldest first */
    this.startedAt = Date.now();
  }

  sourceUp() { return this.sim.link().up; }

  leaf(o) {
    const v = this.sim.get(o.tagId);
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
  vqt(id, seen = new Set()) {
    const space = this.space();
    const o = space.objects.get(id);
    if (!o) { return null; }
    if (o.tagId) { return this.leaf(o); }
    if (!o.isComposition || seen.has(id)) { return { value: null, quality: 'GoodNoData', timestamp: iso(this.startedAt) }; }
    seen.add(id);
    const value = {};
    let good = 0, bad = 0, n = 0, newest = 0;
    for (const cid of o.rel.HasComponent || []) {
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
  components(id, maxDepth, pick = cid => this.vqt(cid)) {
    if (maxDepth === 1) { return undefined; }
    const space = this.space();
    const walk = (oid, remaining, seen) => {
      const o = space.objects.get(oid);
      if (!o?.isComposition || remaining === 0) { return undefined; }
      const out = {};
      for (const cid of o.rel.HasComponent || []) {
        if (seen.has(cid)) { continue; }
        const entry = { ...pick(cid) };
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
  record(id, vqt) {
    let h = this.history.get(id);
    if (!h) { h = []; this.history.set(id, h); }
    const last = h[h.length - 1];
    if (last && last.timestamp === vqt.timestamp && last.quality === vqt.quality && JSON.stringify(last.value) === JSON.stringify(vqt.value)) { return; }
    h.push({ ...vqt, ms: Date.parse(vqt.timestamp) });
    const s = this.sim.cfg.settings || {};
    const maxPts = Math.max(10, +s.historyMaxPoints || 7200);
    const cutoff = Date.now() - Math.max(1, +s.historyMinutes || 120) * 60000;
    let drop = Math.max(0, h.length - maxPts);
    while (drop < h.length && h[drop].ms < cutoff) { drop++; }
    if (drop) { h.splice(0, drop); }
  }

  /* a historical write: insert in time order, replacing a record with the same timestamp */
  put(id, vqt) {
    let h = this.history.get(id);
    if (!h) { h = []; this.history.set(id, h); }
    const ms = Date.parse(vqt.timestamp);
    const at = h.findIndex(p => p.ms >= ms);
    const rec = { ...vqt, ms };
    if (at < 0) { h.push(rec); } else if (h[at].ms === ms) { h[at] = rec; } else { h.splice(at, 0, rec); }
  }

  range(id, lo, hi) {
    /* an object that never holds data (enterprise, site, area, work cell) answers GoodNoData for the range, as the guide asks */
    const o = this.space().objects.get(id);
    if (o && !o.tagId && !o.isComposition) {
      if (hi < this.startedAt) { return []; }
      return [{ value: null, quality: 'GoodNoData', timestamp: iso(Math.min(hi, Math.max(lo, this.startedAt))) }];
    }
    const h = this.history.get(id) || [];
    const out = [];
    for (let i = h.length - 1; i >= 0; i--) {          /* newest first, as the guide and the demo return */
      const p = h[i];
      if (p.ms > hi) { continue; }
      if (p.ms < lo) { break; }
      out.push({ value: p.value, quality: p.quality, timestamp: p.timestamp });
    }
    return out;
  }

  forget(keep) { for (const id of this.history.keys()) { if (!keep.has(id)) { this.history.delete(id); } } }
}
