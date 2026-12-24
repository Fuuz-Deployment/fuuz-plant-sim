/*
 * memory.ts — the controller's memory used for CJ-series Units (DM and Work areas) as the Modbus
 * TCP server sees it, built from the tags' AT addresses (address.at).
 *
 *   D area   words D0 .. settings.dmWords-1   (NJ/NX102: D0-D32767, NX1P2: D0-D15999, CP2E: D0-D16383)
 *   W area   words W0 .. settings.wrWords-1   (NJ/NX: W0-W511, CP2E: W0-W127)
 *
 * A word is composed from the word tag that covers it (lower word first for 32/64-bit types) and any
 * BOOL tags AT one of its bits; words no tag covers are plain memory: a write is kept and read back.
 * Writes reach the program's variables: a writable tag takes the value (sim.write as a client), a
 * read-only tag is the program's own output and keeps its value (the next scan overwrites the
 * memory), as with any PLC memory a client writes into.
 */
import type { Simulator, Tag, Value } from '@fuuz-sims/sdk';
import { OMRON_TYPES, omronTypeOf, parseAt, encodeWords, decodeWords } from './types.ts';
import type { Area } from './types.ts';

export class ModbusError extends Error {
  code: number;
  constructor(code: number, msg?: string) { super(msg || 'exception ' + code); this.code = code; }
}

export const AREA_DEFAULTS = { dmWords: 32768, wrWords: 512 };

/* where a tag sits (to = last word); BOOL spans also have bitFrom / bitTo, word spans w (words per element) */
export interface Span { area: Area; type: string; from: number; to: number; bitFrom?: number; bitTo?: number; w?: number }

/* the settings the memory reads (numbers may be numeric strings, as saved) */
export interface MemorySettings { dmWords?: unknown; wrWords?: unknown; [k: string]: unknown }

/* the area sizes in words of the settings (a missing or 0 value: the default) */
export const areaSizes = (s: MemorySettings): Record<Area, number> =>
  ({ D: Number(s.dmWords) || AREA_DEFAULTS.dmWords, W: Number(s.wrWords) || AREA_DEFAULTS.wrWords });

/* where a tag sits, or null when it has no AT address */
export function spanOf(tag: Tag): Span | null {
  const p = parseAt(tag.address?.['at']);
  if (!p) { return null; }
  const type = omronTypeOf(tag);
  const n = tag.arrayLength || 1;
  if (type === 'BOOL') {
    const startBit = p.word * 16 + (p.bit ?? 0);
    return { area: p.area, type, bitFrom: startBit, bitTo: startBit + n - 1, from: p.word, to: Math.floor((startBit + n - 1) / 16) };
  }
  const w = OMRON_TYPES[type]?.words || 1;
  return { area: p.area, type, from: p.word, to: p.word + n * w - 1, w };
}

interface WordRef { id: string; idx: number; k: number; type: string; w: number }
interface BitRef { id: string; idx: number; bit: number }
interface Slot { word?: WordRef; bits: BitRef[] }
export interface WriteResult { applied: string[]; ignored: string[] }

export class CjMemory {
  sim: Simulator;
  settings: () => MemorySettings;
  plain = new Map<string, number>();   /* 'D123' → last written word where no tag covers it */
  words!: Record<Area, Map<number, Slot>>;

  constructor(sim: Simulator, settings: () => MemorySettings) {
    this.sim = sim;
    this.settings = settings;
    this.rebuild();
  }

  get size(): Record<Area, number> { return areaSizes(this.settings()); }

  rebuild(): void {
    this.words = { D: new Map(), W: new Map() };   /* word → { word?: {id, idx, k, type, w}, bits: [{id, idx, bit}] } */
    const slot = (area: Area, n: number): Slot => { let e = this.words[area].get(n); if (!e) { e = { bits: [] }; this.words[area].set(n, e); } return e; };
    for (const t of this.sim.tags()) {
      const s = spanOf(t);
      if (!s || !this.words[s.area]) { continue; }
      if (s.type === 'BOOL') {
        for (let b = s.bitFrom as number, i = 0; b <= (s.bitTo as number); b++, i++) { slot(s.area, b >> 4).bits.push({ id: t.id, idx: t.arrayLength ? i : -1, bit: b & 15 }); }
        continue;
      }
      const w = s.w as number;
      for (let i = 0; i < (t.arrayLength || 1); i++) {
        for (let k = 0; k < w; k++) { slot(s.area, s.from + i * w + k).word = { id: t.id, idx: t.arrayLength ? i : -1, k, type: s.type, w }; }
      }
    }
  }

  _val(id: string): Value | undefined { return this.sim.get(id)?.value; }
  _elem(id: string, idx: number): unknown { const v = this._val(id); return idx >= 0 && Array.isArray(v) ? v[idx] : v; }

  check(area: Area, start: number, qty: number): void {
    const max = this.size[area];
    if (start + qty > max) { throw new ModbusError(2, `${area}${start}..${area}${start + qty - 1} beyond ${area}${max - 1}`); }
  }

  /* qty words from area at start */
  readWords(area: Area, start: number, qty: number): number[] {
    this.check(area, start, qty);
    const cache = new Map<string, number[]>();
    const out: number[] = new Array<number>(qty);
    for (let i = 0; i < qty; i++) {
      const n = start + i;
      const e = this.words[area].get(n);
      let w = this.plain.get(area + n) || 0;
      if (e?.word) {
        const key = e.word.id + '#' + e.word.idx;
        let enc = cache.get(key);
        if (!enc) { enc = encodeWords(e.word.type, this._elem(e.word.id, e.word.idx)); cache.set(key, enc); }
        w = enc[e.word.k] ?? 0;
      }
      for (const b of e?.bits || []) { w = this._elem(b.id, b.idx) ? (w | (1 << b.bit)) : (w & ~(1 << b.bit)); }
      out[i] = w & 0xFFFF;
    }
    return out;
  }

  /* bits (coil n = W(n div 16) bit (n mod 16)) */
  readBits(area: Area, startBit: number, qty: number): boolean[] {
    const w0 = startBit >> 4, w1 = (startBit + qty - 1) >> 4;
    if ((startBit + qty) > this.size[area] * 16) { throw new ModbusError(2, `bit ${startBit + qty - 1} beyond ${area}${this.size[area] - 1}.15`); }
    const words = this.readWords(area, w0, w1 - w0 + 1);
    return Array.from({ length: qty }, (_, i) => { const b = startBit + i; return !!((words[(b >> 4) - w0] ?? 0) & (1 << (b & 15))); });
  }

  /*
   * Write words; returns { applied: [ids], ignored: [ids] }. The range is checked first, so a refused
   * request changes nothing.
   */
  writeWords(area: Area, start: number, values: readonly number[]): WriteResult {
    this.check(area, start, values.length);
    const pending = new Map<string, unknown>();                                /* id → new value (whole tag) */
    const patch = new Map<string, { e: WordRef; set: Array<[number, number]> }>();   /* id#idx → { e, set: [[k, w]] } */
    values.forEach((w, i) => {
      const n = start + i;
      const e = this.words[area].get(n);
      if (!e || (!e.word && e.bits.length === 0)) { this.plain.set(area + n, w & 0xFFFF); return; }
      if (e.word) {
        const key = e.word.id + '#' + e.word.idx;
        let p = patch.get(key);
        if (!p) { p = { e: e.word, set: [] }; patch.set(key, p); }
        p.set.push([e.word.k, w]);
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

  writeBits(area: Area, startBit: number, bits: readonly boolean[]): WriteResult {
    const w0 = startBit >> 4, w1 = (startBit + bits.length - 1) >> 4;
    if ((startBit + bits.length) > this.size[area] * 16) { throw new ModbusError(2, `bit ${startBit + bits.length - 1} beyond ${area}${this.size[area] - 1}.15`); }
    const words = this.readWords(area, w0, w1 - w0 + 1);
    bits.forEach((v, i) => { const b = startBit + i; const j = (b >> 4) - w0; words[j] = v ? ((words[j] ?? 0) | (1 << (b & 15))) : ((words[j] ?? 0) & ~(1 << (b & 15))); });
    return this.writeWords(area, w0, words);
  }

  _setElem(pending: Map<string, unknown>, id: string, idx: number, v: unknown): void {
    if (idx < 0) { pending.set(id, v); return; }
    const arr = (pending.get(id) as unknown[] | undefined) || [...((this._val(id) || []) as unknown[])];
    arr[idx] = v;
    pending.set(id, arr);
  }

  /* all or nothing: a value the core refuses (not a finite number) puts back the tags already written */
  apply(pending: Map<string, unknown>): WriteResult {
    const applied: string[] = [], ignored: string[] = [], before: unknown[] = [];
    for (const [id, v] of pending) {
      const cur = this._val(id);
      if (JSON.stringify(cur) === JSON.stringify(v)) { continue; }
      if (!this.sim.tag(id)?.writable) { ignored.push(id); continue; }
      try { this.sim.write(id, v, 'client'); } catch (e) {
        applied.forEach((x, i) => this.sim.write(x, before[i], 'model'));
        throw new ModbusError(3, (e as Error).message);
      }
      applied.push(id); before.push(cur);
    }
    return { applied, ignored };
  }
}
