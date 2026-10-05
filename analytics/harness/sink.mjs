/*
 * sink.mjs — stands in for mesIsa95. In memory (latest record per id, per stream) plus an append-only
 * JSONL file of every delivery. offline=true makes every push fail, exactly like the WAN being cut:
 * the harness then holds its watermarks and catches up when the sink is back.
 *
 * Delivery log entries: { at (wall), stream, windowStart, windowEnd, runId, count, ids }.
 * `windows` keeps every successfully delivered stream window so the catch-up test can prove that
 * each window is delivered exactly once and that no window is skipped.
 */
import fs from 'node:fs';
import path from 'node:path';

export class Sink {
  constructor({ file = null } = {}) {
    this.file = file;
    if (file) { fs.mkdirSync(path.dirname(file), { recursive: true }); }
    this.offline = false;
    this.since = null;
    this.reset();
  }

  reset() {
    this.records = { health: new Map(), usage: new Map(), aggregate: new Map(), quality: new Map(), snapshot: new Map(), facts: new Map() };
    this.recent = [];        /* last payloads, newest last: { stream, at, record } */
    this.windows = [];       /* delivered windows: { stream, windowStart, windowEnd, runId, count } */
    this.pushCount = new Map(); /* id → deliveries (an upsert per delivery) */
  }

  setOffline(off) {
    const v = !!off;
    if (v !== this.offline) { this.since = new Date().toISOString(); }
    this.offline = v;
    return { offline: this.offline, since: this.since };
  }

  /* push({stream, windowStart, windowEnd, runId, records:[{id,…}], snapshots?}) → {ok, count} or throws */
  push({ stream, windowStart, windowEnd, runId, records = [], snapshots = [] }) {
    if (this.offline) { throw new Error('sink offline (cloud link down)'); }
    const at = new Date().toISOString();
    const store = this.records[stream];
    for (const r of records) {
      store.set(r.id, r);
      this.pushCount.set(stream + '|' + r.id, (this.pushCount.get(stream + '|' + r.id) || 0) + 1);
      this.recent.push({ stream, at, record: r });
    }
    for (const s of snapshots) {
      this.records.snapshot.set(s.id, s);
      this.recent.push({ stream: 'snapshot', at, record: s });
    }
    if (this.recent.length > 5000) { this.recent.splice(0, this.recent.length - 5000); }
    const entry = { at, stream, windowStart, windowEnd, runId, count: records.length + snapshots.length };
    this.windows.push(entry);
    if (this.file) { fs.appendFileSync(this.file, JSON.stringify({ ...entry, ids: records.map(r => r.id), snapshots: snapshots.length }) + '\n'); }
    return { ok: true, count: entry.count };
  }

  last(stream, limit = 100) {
    const list = stream ? this.recent.filter(x => x.stream === stream) : this.recent;
    return list.slice(-limit).reverse();
  }

  openSignals() {
    return [...this.records.health.values()].filter(s => s.state === 'Open');
  }

  status() { return { offline: this.offline, since: this.since }; }
}
