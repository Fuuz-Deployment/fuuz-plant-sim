/*
 * memory.mjs — the controller's memory used for CJ-series Units (DM and Work areas) as the Modbus
 * TCP server sees it, built from the tags' AT addresses (address.at).
 *
 *   D area   words D0 .. settings.dmWords-1   (NJ/NX102: D0-D32767, NX1P2: D0-D15999, W501-E1-49
 *            §6-3-8 p.6-61; CP2E N-type: D0-D16383, W614-E1-03 §5-1-3)
 *   W area   words W0 .. settings.wrWords-1   (NJ/NX: W0-W511, W501 §6-3-8; CP2E: W0-W127, W614 §5-1-3)
 *
 * A word is composed from the word tag that covers it (lower word first for 32/64-bit types) and any
 * BOOL tags AT one of its bits; words no tag covers are plain memory: a write is kept and read back.
 * Writes reach the program's variables: a writable tag takes the value (sim.write as a client), a
 * read-only tag is the program's own output and keeps its value (the next scan overwrites the
 * memory), as with any PLC memory a client writes into.
 */
import { OMRON_TYPES, defaultOmronType, parseAt, encodeWords, decodeWords } from './types.mjs';

export class ModbusError extends Error { constructor(code, msg) { super(msg || 'exception ' + code); this.code = code; } }

export const AREA_DEFAULTS = { dmWords: 32768, wrWords: 512 };

/* where a tag sits: { area, from, to, bit?, type, w } (to = last word), or null when it has no AT address */
export function spanOf(tag) {
  const p = parseAt(tag.address?.at);
  if (!p) { return null; }
  const type = tag.address?.type || defaultOmronType(tag.dataType);
  const n = tag.arrayLength || 1;
  if (type === 'BOOL') {
    const startBit = p.word * 16 + (p.bit ?? 0);
    return { area: p.area, type, bitFrom: startBit, bitTo: startBit + n - 1, from: p.word, to: Math.floor((startBit + n - 1) / 16) };
  }
  const w = OMRON_TYPES[type]?.words || 1;
  return { area: p.area, type, from: p.word, to: p.word + n * w - 1, w };
}

export class CjMemory {
  constructor(sim, settings) {
    this.sim = sim;
    this.settings = settings;
    this.plain = new Map();   /* 'D123' → last written word where no tag covers it */
    this.rebuild();
  }

  get size() { const s = this.settings(); return { D: +s.dmWords || AREA_DEFAULTS.dmWords, W: +s.wrWords || AREA_DEFAULTS.wrWords }; }

  rebuild() {
    this.words = { D: new Map(), W: new Map() };   /* word → { word?: {id, idx, k, type, w}, bits: [{id, idx, bit}] } */
    const slot = (area, n) => { let e = this.words[area].get(n); if (!e) { e = { bits: [] }; this.words[area].set(n, e); } return e; };
    for (const t of this.sim.tags()) {
      const s = spanOf(t);
      if (!s || !this.words[s.area]) { continue; }
      if (s.type === 'BOOL') {
        for (let b = s.bitFrom, i = 0; b <= s.bitTo; b++, i++) { slot(s.area, b >> 4).bits.push({ id: t.id, idx: t.arrayLength ? i : -1, bit: b & 15 }); }
        continue;
      }
      for (let i = 0; i < (t.arrayLength || 1); i++) {
        for (let k = 0; k < s.w; k++) { slot(s.area, s.from + i * s.w + k).word = { id: t.id, idx: t.arrayLength ? i : -1, k, type: s.type, w: s.w }; }
      }
    }
  }

  _val(id) { return this.sim.get(id)?.value; }
  _elem(id, idx) { const v = this._val(id); return idx >= 0 && Array.isArray(v) ? v[idx] : v; }

  check(area, start, qty) {
    const max = this.size[area];
    if (start + qty > max) { throw new ModbusError(2, `${area}${start}..${area}${start + qty - 1} beyond ${area}${max - 1}`); }
  }

  /* qty words from area at start */
  readWords(area, start, qty) {
    this.check(area, start, qty);
    const cache = new Map();
    const out = new Array(qty);
    for (let i = 0; i < qty; i++) {
      const n = start + i;
      const e = this.words[area].get(n);
      let w = this.plain.get(area + n) || 0;
      if (e?.word) {
        const key = e.word.id + '#' + e.word.idx;
        if (!cache.has(key)) { cache.set(key, encodeWords(e.word.type, this._elem(e.word.id, e.word.idx))); }
        w = cache.get(key)[e.word.k] ?? 0;
      }
      for (const b of e?.bits || []) { w = this._elem(b.id, b.idx) ? (w | (1 << b.bit)) : (w & ~(1 << b.bit)); }
      out[i] = w & 0xFFFF;
    }
    return out;
  }

  /* bits (coil n = W(n div 16) bit (n mod 16)) */
  readBits(area, startBit, qty) {
    const w0 = startBit >> 4, w1 = (startBit + qty - 1) >> 4;
    if ((startBit + qty) > this.size[area] * 16) { throw new ModbusError(2, `bit ${startBit + qty - 1} beyond ${area}${this.size[area] - 1}.15`); }
    const words = this.readWords(area, w0, w1 - w0 + 1);
    return Array.from({ length: qty }, (_, i) => { const b = startBit + i; return !!(words[(b >> 4) - w0] & (1 << (b & 15))); });
  }

  /*
   * Write words; returns { applied: [ids], ignored: [ids] }. The range is checked first, so a refused
   * request changes nothing.
   */
  writeWords(area, start, values) {
    this.check(area, start, values.length);
    const pending = new Map();            /* id → new value (whole tag) */
    const patch = new Map();              /* id#idx → { e, set: [[k, w]] } */
    values.forEach((w, i) => {
      const n = start + i;
      const e = this.words[area].get(n);
      if (!e || (!e.word && e.bits.length === 0)) { this.plain.set(area + n, w & 0xFFFF); return; }
      if (e.word) {
        const key = e.word.id + '#' + e.word.idx;
        if (!patch.has(key)) { patch.set(key, { e: e.word, set: [] }); }
        patch.get(key).set.push([e.word.k, w]);
      } else {
        this.plain.set(area + n, w & 0xFFFF);
      }
      for (const b of e.bits) { this._setElem(pending, b.id, b.idx, !!(w & (1 << b.bit))); }
    });
    for (const { e, set } of patch.values()) {
      const cur = encodeWords(e.type, this._elem(e.id, e.idx));
      for (const [k, w] of set) { cur[k] = w & 0xFFFF; }
      this._setElem(pending, e.id, e.idx, decodeWords(e.type, cur));
    }
    return this.apply(pending);
  }

  writeBits(area, startBit, bits) {
    const w0 = startBit >> 4, w1 = (startBit + bits.length - 1) >> 4;
    if ((startBit + bits.length) > this.size[area] * 16) { throw new ModbusError(2, `bit ${startBit + bits.length - 1} beyond ${area}${this.size[area] - 1}.15`); }
    const words = this.readWords(area, w0, w1 - w0 + 1);
    bits.forEach((v, i) => { const b = startBit + i; const j = (b >> 4) - w0; words[j] = v ? (words[j] | (1 << (b & 15))) : (words[j] & ~(1 << (b & 15))); });
    return this.writeWords(area, w0, words);
  }

  _setElem(pending, id, idx, v) {
    if (idx < 0) { pending.set(id, v); return; }
    const arr = pending.get(id) || [...(this._val(id) || [])];
    arr[idx] = v;
    pending.set(id, arr);
  }

  apply(pending) {
    const applied = [], ignored = [];
    for (const [id, v] of pending) {
      const t = this.sim.tag(id);
      if (!t?.writable) { ignored.push(id); continue; }
      const cur = this._val(id);
      if (JSON.stringify(cur) === JSON.stringify(v)) { continue; }
      try { this.sim.write(id, v, 'client'); applied.push(id); } catch { ignored.push(id); }
    }
    return { applied, ignored };
  }
}
