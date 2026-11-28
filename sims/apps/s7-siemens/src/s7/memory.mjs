/*
 * memory.mjs — the CPU's memory image, built from the tag table.
 *
 * Areas: DB<n> (one Buffer per data block), M, I, Q, T, C. PE / PA in a tag address are the
 * peripheral views of the I / Q images (area 0x80 on the wire reads I and writes Q).
 * Every core value change is encoded into its bytes, so a client read is a plain buffer copy and
 * a byte-range read spanning several tags (as Optix and Kepware do) returns exactly what a CPU
 * would. A client write lands in the buffer, then every tag it touches is decoded and handed to
 * the core (sim.write(id, v, 'client')). Bytes no tag covers keep whatever was written, like
 * unused DB space on a real CPU.
 */
import { encodeTag, decodeTag, extentOf } from './types.mjs';

export const AREA_OF = { DB: 'DB', M: 'M', I: 'I', Q: 'Q', PE: 'I', PA: 'Q', T: 'T', C: 'C' };
export const DEFAULT_AREAS = { M: 1024, I: 1024, Q: 1024, T: 256, C: 256 };

const keyOf = (area, db) => (area === 'DB' ? 'DB' + db : area);

export class Memory {
  constructor(sim) { this.sim = sim; this.rebuild(); }

  settings() { return this.sim.cfg.settings || {}; }

  rebuild() {
    const s = this.settings();
    const sizes = { ...DEFAULT_AREAS, ...(s.areas || {}) };
    const fam = s.family || '1500';
    this.areas = new Map();
    for (const k of ['M', 'I', 'Q']) { this.areas.set(k, { key: k, buf: Buffer.alloc(+sizes[k]) }); }
    if (fam === '300') { this.areas.set('T', { key: 'T', buf: Buffer.alloc(+sizes.T * 2), words: true }); this.areas.set('C', { key: 'C', buf: Buffer.alloc(+sizes.C * 2), words: true }); }
    this.wire = [];                               /* tags with a wire address */
    const dbEnd = new Map();
    for (const t of this.sim.tags()) {
      const a = t.address || {};
      if (!AREA_OF[a.area]) { continue; }
      const e = extentOf(t);
      const area = AREA_OF[a.area];
      const key = keyOf(area, a.db);
      /* T / C are addressed by number: one word each */
      const start = area === 'T' || area === 'C' ? e.start * 2 : e.start;
      const end = area === 'T' || area === 'C' ? e.start * 2 + (t.arrayLength || 1) * 2 : e.end;
      this.wire.push({ tag: t, key, start, end });
      if (area === 'DB') { dbEnd.set(+a.db, Math.max(dbEnd.get(+a.db) || 0, end)); }
    }
    this.dbs = new Map();
    for (const d of s.dbs || []) { this.dbs.set(+d.number, { ...d }); }
    for (const [n, end] of dbEnd) { if (!this.dbs.has(n)) { this.dbs.set(n, { number: n, name: 'DB' + n }); } this.dbs.get(n)._end = end; }
    for (const d of this.dbs.values()) {
      const size = d.size ? +d.size : Math.max(2, ((d._end || 0) + 1) & ~1);
      this.areas.set('DB' + d.number, { key: 'DB' + d.number, buf: Buffer.alloc(size), db: d });
    }
    for (const w of this.wire) { this.encode(w.tag.id); }
  }

  /* T/C tags are stored as words at number*2; their address offset is the number. */
  _bufFor(w) {
    const area = this.areas.get(w.key);
    if (!area) { return null; }
    if (area.words) { return { buf: area.buf, tag: { ...w.tag, address: { ...w.tag.address, offset: w.start } } }; }
    return { buf: area.buf, tag: w.tag };
  }

  encode(id) {
    for (const w of this.wire) {
      if (w.tag.id !== id) { continue; }
      const v = this.sim.get(id);
      const b = this._bufFor(w);
      if (b && v) { try { encodeTag(b.buf, b.tag, v.value); } catch { /* value the type cannot hold: leave bytes */ } }
    }
  }

  /*
   * Resolve a wire request to bytes. area: 'DB'|'M'|'I'|'Q'|'T'|'C'; start/len in bytes.
   * Returns { buf, off } or { code } with the S7 item return code.
   */
  resolve(area, db, start, len, { write = false } = {}) {
    const key = keyOf(area, db);
    const a = this.areas.get(key);
    if (!a) { return { code: 0x0A }; }                         /* object does not exist */
    const s = this.settings();
    if (a.db?.optimized) { return { code: +(s.optimizedDbError ?? 0x05) }; }
    if (write && a.db?.writeProtected) { return { code: 0x03 }; }
    if (start < 0 || start + len > a.buf.length) { return { code: 0x05 }; }
    return { buf: a.buf, off: start, key };
  }

  tagsIn(key, start, end) { return this.wire.filter(w => w.key === key && w.start < end && w.end > start); }

  /*
   * Apply a client write. Refuses (0x03) when it touches a tag the device marks read-only.
   * bit: undefined for byte writes, else the bit number (len 1).
   */
  write(area, db, start, data, bit) {
    const len = bit === undefined ? data.length : 1;
    const r = this.resolve(area, db, start, len, { write: true });
    if (r.code) { return r.code; }
    const hit = this.tagsIn(r.key, start, start + len).filter(w => bit === undefined || w.tag.address.type !== 'BOOL' || this._bitTouches(w.tag, start, bit));
    if (hit.some(w => !w.tag.writable)) { return 0x03; }
    if (bit === undefined) { data.copy(r.buf, r.off); } else { const m = 1 << bit; r.buf[r.off] = data[0] & 1 ? (r.buf[r.off] | m) : (r.buf[r.off] & ~m); }
    for (const w of hit) {
      const b = this._bufFor(w);
      try { this.sim.write(w.tag.id, decodeTag(b.buf, b.tag), 'client'); } catch { return 0x03; }
    }
    return 0xFF;
  }

  _bitTouches(tag, byte, bit) {
    const e = extentOf(tag); const b = byte * 8 + bit;
    return b >= e.bitStart && b < e.bitEnd;
  }

  dbList() { return [...this.dbs.values()].map(d => ({ number: d.number, name: d.name, size: this.areas.get('DB' + d.number).buf.length, optimized: !!d.optimized, writeProtected: !!d.writeProtected })); }
}
