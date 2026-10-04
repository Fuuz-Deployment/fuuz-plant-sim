/*
 * deadband.mjs — exception reporting per tag, the same rule the sim's backfill applies
 * (control-api.md § Backfill) so live and backfilled history look alike.
 *
 * A sample is stored when ANY of these holds:
 *   1. it is the first sample of the tag since (re)subscription;
 *   2. its quality (the full signed StatusCode) differs from the last STORED sample. A deadband
 *      never hides a Good→Bad (or Bad→Good, or Good→Uncertain) edge;
 *   3. strings / booleans / deadband 0: the value differs from the last stored value;
 *   4. numerics with a deadband: |value − last stored value| >= deadband (absolute, engineering
 *      units). Comparing against the last STORED value (not the last received) means a slow drift
 *      is still recorded once it has moved a full deadband.
 *   5. optional heartbeat: it has been >= heartbeatMs since the last stored sample (0 = off).
 */
export class Deadband {
  constructor({ heartbeatMs = 0 } = {}) {
    this.heartbeatMs = heartbeatMs;
    this.last = new Map();     /* path → {value, q, ts} of the last STORED sample */
    this.stats = { seen: 0, stored: 0, suppressed: 0, qualityEdges: 0 };
  }

  reset() { this.last.clear(); }

  /* tag: resolver tag {path, deadband, dataType}; value: number|string|boolean|null; q: signed status. */
  accept(tag, value, q, ts = Date.now()) {
    this.stats.seen++;
    const prev = this.last.get(tag.path);
    let store = false;
    if (!prev) {
      store = true;
    } else if (prev.q !== q) {
      store = true;
      this.stats.qualityEdges++;
    } else if (this.heartbeatMs > 0 && ts - prev.ts >= this.heartbeatMs) {
      store = true;
    } else if (typeof value === 'number' && typeof prev.value === 'number') {
      const db = Number(tag.deadband) || 0;
      store = db > 0 ? Math.abs(value - prev.value) >= db : value !== prev.value;
    } else {
      store = value !== prev.value;
    }
    if (store) {
      this.last.set(tag.path, { value, q, ts });
      this.stats.stored++;
    } else {
      this.stats.suppressed++;
    }
    return store;
  }
}
