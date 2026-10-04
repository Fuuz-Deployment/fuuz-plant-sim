/*
 * rings.mjs — consume the mailbox rings (plc-interface.md § Facts, data-classes.md § Event ring).
 *
 * Each WorkUnit publishes a JSON array of its last N records (64 facts / 128 events), oldest first.
 * The same record arrives in many snapshots. The consumer rule:
 *   - per WorkUnit, keep the last applied seq; apply only records with seq > lastSeq, in seq order;
 *     a record whose id is not the deterministic `<WU>:<seq>` (facts) / `<WU>:E<seq>` (events) is
 *     rejected and counted;
 *   - if the first new seq is more than lastSeq + 1, records were lost (the ring wrapped between
 *     two snapshots, or the consumer was down too long): a GAP. Loud, counted, never silent.
 *     A hole between consecutive records inside one snapshot is a gap too;
 *   - if the newest seq in a snapshot is BELOW lastSeq, the producer restarted its sequence (plant
 *     re-applied): log it, re-baseline and apply the whole snapshot. QuestDB dedup keys make
 *     re-applying already-stored records harmless.
 *
 * Pure state machine: no I/O. The caller turns the returned records into points.
 */
export class RingTracker {
  /* kind: 'fact' | 'event' (selects the id format and the gap label) */
  constructor(kind, { log = console } = {}) {
    this.kind = kind;
    this.gapLabel = kind === 'fact' ? 'FactGap' : 'EventGap';
    this.log = log;
    this.units = new Map();   /* workunit → {lastSeq, applied, gaps, missing, lastGap, resets, rejected} */
    this.totals = { snapshots: 0, applied: 0, duplicates: 0, gaps: 0, missing: 0, rejected: 0, resets: 0, parseErrors: 0 };
    this.lastGap = null;
  }

  unit(wu) {
    let u = this.units.get(wu);
    if (!u) { u = { lastSeq: null, applied: 0, gaps: 0, missing: 0, lastGap: null, resets: 0, rejected: 0 }; this.units.set(wu, u); }
    return u;
  }

  /* Seed the last applied seq (e.g. max(seq) from plc_fact at startup), so a gap that happened
     while the collector was down is still detected. */
  seed(wu, lastSeq) {
    const u = this.unit(wu);
    if (u.lastSeq === null || lastSeq > u.lastSeq) { u.lastSeq = lastSeq; }
  }

  reset() { this.units.clear(); }

  expectedId(wu, seq) { return this.kind === 'fact' ? wu + ':' + seq : wu + ':E' + seq; }

  /* snapshot: the ring as received (JSON string or array). Returns the NEW records in seq order. */
  ingest(wu, snapshot, now = new Date()) {
    this.totals.snapshots++;
    let ring = snapshot;
    if (typeof ring === 'string') {
      if (!ring.trim()) { return []; }
      try { ring = JSON.parse(ring); } catch (e) {
        this.totals.parseErrors++;
        this.log.error(`[collector] ${this.kind} ring of ${wu} is not JSON: ${e.message}`);
        return [];
      }
    }
    if (!Array.isArray(ring) || !ring.length) { return []; }
    const u = this.unit(wu);
    const valid = [];
    for (const r of ring) {
      if (!r || !Number.isInteger(r.seq) || r.id !== this.expectedId(wu, r.seq)) {
        u.rejected++; this.totals.rejected++;
        continue;
      }
      valid.push(r);
    }
    valid.sort((a, b) => a.seq - b.seq);
    if (!valid.length) { return []; }
    const newest = valid[valid.length - 1].seq;
    if (u.lastSeq !== null && newest < u.lastSeq) {
      u.resets++; this.totals.resets++;
      this.log.warn(`[collector] ${this.kind} seq of ${wu} went backwards (${u.lastSeq} → ${newest}): producer restarted, re-baselining`);
      u.lastSeq = null;
    }
    const fresh = [];
    let prev = u.lastSeq;
    for (const r of valid) {
      if (prev !== null && r.seq <= prev) { this.totals.duplicates++; continue; }
      if (prev !== null && r.seq > prev + 1) { this.gap(wu, u, prev + 1, r.seq - 1, now); }
      fresh.push(r);
      prev = r.seq;
    }
    if (fresh.length) {
      u.lastSeq = prev;
      u.applied += fresh.length;
      this.totals.applied += fresh.length;
    }
    return fresh;
  }

  gap(wu, u, from, to, now) {
    const n = to - from + 1;
    const g = { workunit: wu, from, to, missing: n, at: now.toISOString() };
    u.gaps++; u.missing += n; u.lastGap = g;
    this.totals.gaps++; this.totals.missing += n;
    this.lastGap = g;
    this.log.error(`[collector] *** ${this.gapLabel} *** ${wu}: seq ${from}..${to} (${n} record${n === 1 ? '' : 's'}) never seen — the ring wrapped before it was read`);
  }

  snapshot() {
    return {
      ...this.totals,
      lastGap: this.lastGap,
      perWorkUnit: Object.fromEntries([...this.units].map(([wu, u]) => [wu, { ...u }]))
    };
  }
}
