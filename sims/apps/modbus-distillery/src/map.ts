/*
 * map.ts — the PLC's Modbus address space, built from the tags.
 *
 * A tag's address block:  { table: 'coil' | 'discrete' | 'input' | 'holding',
 *                           address: <0-based wire address>,
 *                           type: 'bool' | 'int16' | 'uint16' | 'int32' | 'uint32' | 'float32' | 'string',
 *                           length: <characters, type string>, wordOrder: '' | 'lowFirst' | 'highFirst',
 *                           scale: <integer types: value x scale on the wire> }
 * Array tags fill consecutive addresses. Tags may not overlap (validateAddress checks it).
 *
 * Unmapped addresses follow settings.unmapped:
 *   'range' (default)  inside a table's configured extent (0 .. highest mapped address) gaps read 0
 *                      and writes to them are refused with 02; beyond it every request gets 02
 *                      (a PLC's data image ends where its tag database ends)
 *   'zero'             everything reads 0, writes to unmapped addresses are ignored
 *   'exception'        every unmapped address gets exception 02
 */
import type { Sim, Tag, TagAddress } from '@fuuz-sims/sdk';
import { encode, decode, wordsOf, REGISTER_TYPES, isRegisterType } from './encoding.ts';
import { TABLES, isTable, decodeAddressHead, scaleErrors, wordOrderErrors } from './schemas.ts';
import type { Settings, Table } from './schemas.ts';

export { TABLES };
export type { Table };

export class ModbusError extends Error {
  code: number;
  /* the register a rejection is about, for the rejected-write log */
  address?: number;
  constructor(code: number, msg?: string) { super(msg || 'exception ' + code); this.code = code; }
}
const at = (err: ModbusError, address: number): ModbusError => Object.assign(err, { address });

const BIT_TABLES = new Set<Table>(['coil', 'discrete']);

/* default register type for a tag's dataType */
const DEFAULT_TYPES: Record<string, string> = { bool: 'bool', float32: 'float32', float64: 'float32', int8: 'int16', int16: 'int16', uint8: 'uint16', uint16: 'uint16', int32: 'int32', uint32: 'uint32', string: 'string', int64: 'int32', uint64: 'uint32' };
export function defaultType(dataType: string): string { return DEFAULT_TYPES[dataType] || 'uint16'; }

export interface Span { table: Table; from: number; to: number; type: string; w: number }

const addressOf = (tag: Tag): TagAddress => tag.address || {};
/* the register type a register-table tag uses: its own type, else its data type's default */
const typeOf = (a: TagAddress, tag: Tag): string => (a['type'] ? String(a['type']) : defaultType(tag.dataType));

/* the wire span of a tag: { table, from, to, type, w } or null */
export function spanOf(tag: Tag): Span | null {
  const a = addressOf(tag);
  const table = a['table'], address = a['address'];
  if (!isTable(table) || address === '' || address === null || !Number.isInteger(+(address as number))) { return null; }
  const n = tag.arrayLength || 1;
  const type = BIT_TABLES.has(table) ? 'bool' : typeOf(a, tag);
  const w = BIT_TABLES.has(table) ? 1 : wordsOf(type, a['length']);
  return { table, from: +(address as number), to: +(address as number) + n * w - 1, type, w };
}

const NUMERIC = new Set(['int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64', 'float32', 'float64']);

export function validateAddress(tag: Tag, ctx: { tags?: readonly Tag[] } = {}): string[] {
  const a = addressOf(tag);
  const head = decodeAddressHead(a);
  if (!head.ok) { return [head.error]; }
  const { table } = head.value;
  const e: string[] = [];
  const type = typeOf(a, tag);
  if (BIT_TABLES.has(table)) {
    if (type !== 'bool' || tag.dataType !== 'bool') { e.push(`${table} tags must be dataType bool (type bool)`); }
  } else {
    if (!isRegisterType(type)) { e.push('type must be one of ' + REGISTER_TYPES.join(', ') + ' in register tables'); }
    if (type === 'string') {
      if (tag.dataType !== 'string') { e.push('type string needs dataType string'); }
      const len = +(a['length'] as number);
      if (!(Number.isInteger(len) && len >= 1 && len <= 240)) { e.push('type string needs length 1..240 (characters)'); }
    } else if (!NUMERIC.has(tag.dataType) && tag.dataType !== 'bool') { e.push(`type ${type} needs a numeric (or bool) dataType, not ${tag.dataType}`); }
    const scale = a['scale'];
    const hasScale = scale !== undefined && scale !== '' && scale !== null;
    e.push(...scaleErrors(a));
    if (hasScale && (type === 'float32' || type === 'string') && +(scale as number) !== 1) { e.push('scale applies to integer types only'); }
  }
  e.push(...wordOrderErrors(a));
  if (e.length) { return e; }
  const s = spanOf(tag);
  if (!s) { return e; }
  if (s.to > 65535) { e.push(`address range ${s.from}-${s.to} ends beyond 65535`); }
  for (const o of ctx.tags || []) {
    const os = spanOf(o);
    if (os && os.table === s.table && os.from <= s.to && s.from <= os.to) { e.push(`${s.table} ${s.from}-${s.to} overlaps tag ${o.id} (${os.from}-${os.to})`); }
  }
  return e;
}

/* one register (or bit) of a tag */
interface Entry { id: string; idx: number; type: string; w: number; k: number; length: number; scale: number; wordOrder: string }

export class AddressSpace {
  sim: Sim;
  settings: () => Settings;
  map!: Record<Table, Map<number, Entry>>;
  extent!: Record<Table, number>;

  constructor(sim: Sim, settings: () => Settings) { this.sim = sim; this.settings = settings; this.rebuild(); }

  rebuild(): void {
    this.map = { coil: new Map(), discrete: new Map(), input: new Map(), holding: new Map() };
    this.extent = { coil: -1, discrete: -1, input: -1, holding: -1 };
    for (const t of this.sim.tags()) {
      const s = spanOf(t);
      if (!s) { continue; }
      const a = t.address;
      const n = t.arrayLength || 1;
      for (let i = 0; i < n; i++) {
        for (let k = 0; k < s.w; k++) {
          this.map[s.table].set(s.from + i * s.w + k, { id: t.id, idx: t.arrayLength ? i : -1, type: s.type, w: s.w, k, length: +(a['length'] as number) || 2, scale: +(a['scale'] as number) || 1, wordOrder: (a['wordOrder'] as string) || '' });
        }
      }
      this.extent[s.table] = Math.max(this.extent[s.table], s.to);
    }
  }

  policy(): string { return this.settings().unmapped || 'range'; }
  lowFirst(e: Entry): boolean { return (e.wordOrder || this.settings().wordOrder || 'lowFirst') !== 'highFirst'; }

  _unmapped(table: Table, addr: number, write: boolean): void {
    const p = this.policy();
    if (p === 'exception' || (p === 'range' && (write || addr > this.extent[table]))) { throw at(new ModbusError(2, `${table} ${addr} is not mapped`), addr); }
  }

  _val(id: string): unknown { return this.sim.get(id)?.value; }
  _elem(e: Entry): unknown { const v = this._val(e.id); return e.idx >= 0 && Array.isArray(v) ? v[e.idx] : v; }
  /* a copy of an array tag's value, to change one element of */
  _arr(id: string): unknown[] { return [...(this._val(id) as unknown[])]; }

  readBits(table: Table, start: number, qty: number): boolean[] {
    const out = new Array<boolean>(qty);
    for (let i = 0; i < qty; i++) {
      const e = this.map[table].get(start + i);
      if (!e) { this._unmapped(table, start + i, false); out[i] = false; continue; }
      out[i] = !!this._elem(e);
    }
    return out;
  }

  readWords(table: Table, start: number, qty: number): number[] {
    const out = new Array<number>(qty);
    const cache = new Map<string, number[]>();
    for (let i = 0; i < qty; i++) {
      const e = this.map[table].get(start + i);
      if (!e) { this._unmapped(table, start + i, false); out[i] = 0; continue; }
      const key = e.id + '#' + e.idx;
      let words = cache.get(key);
      if (!words) { words = encode(e.type, this._elem(e), { lowFirst: this.lowFirst(e), length: e.length, scale: e.scale }); cache.set(key, words); }
      out[i] = words[e.k] as number;
    }
    return out;
  }

  /* The whole request is checked (02 / 03) before anything is written: a refused request changes nothing. */
  writeBits(start: number, values: readonly boolean[]): void {
    const pending = new Map<string, unknown>();
    values.forEach((b, i) => {
      const e = this.map.coil.get(start + i);
      if (!e) { this._unmapped('coil', start + i, true); return; }
      if (!this.sim.tag(e.id)?.writable) { throw at(new ModbusError(2, `coil ${start + i} (${e.id}) is read-only`), start + i); }
      if (e.idx < 0) { pending.set(e.id, b); return; }
      const arr = (pending.get(e.id) as unknown[] | undefined) || this._arr(e.id);
      arr[e.idx] = b;
      pending.set(e.id, arr);
    });
    for (const [id, v] of pending) { this.sim.write(id, v, 'client'); }
  }

  writeWords(start: number, values: readonly number[]): void {
    const groups = new Map<string, { e: Entry; set: Array<[number, number]>; first: number }>();
    values.forEach((w, i) => {
      const e = this.map.holding.get(start + i);
      if (!e) { this._unmapped('holding', start + i, true); return; }
      const key = e.id + '#' + e.idx;
      let g = groups.get(key);
      if (!g) { g = { e, set: [], first: start + i }; groups.set(key, g); }
      g.set.push([e.k, w]);
    });
    const pending = new Map<string, unknown>();
    for (const { e, set, first } of groups.values()) {
      const tag = this.sim.tag(e.id);
      if (!tag?.writable) { throw at(new ModbusError(2, `holding register (${e.id}) is read-only`), first); }
      /* settings.partialWrite 'exception': a write must cover every register of a multi-register value */
      if (this.settings().partialWrite === 'exception' && set.length < e.w) { throw at(new ModbusError(2, `${e.id} spans ${e.w} registers; a write must cover all of them`), first); }
      const lf = this.lowFirst(e);
      const cur = encode(e.type, this._elem(e), { lowFirst: lf, length: e.length, scale: e.scale });
      for (const [k, w] of set) { cur[k] = w; }
      let v: number | string | boolean = decode(e.type, cur, { lowFirst: lf, scale: e.scale });
      if (tag.dataType === 'bool') { v = v !== 0; }
      else if (typeof v === 'number') {
        if (!Number.isFinite(v)) { throw at(new ModbusError(3, `${e.id}: not a finite number`), first); }
        const r = tag.range || {};
        if ((r.min !== undefined && v < +r.min) || (r.max !== undefined && v > +r.max)) { throw at(new ModbusError(3, `${e.id}: ${v} outside ${r.min}..${r.max}`), first); }
      }
      if (e.idx < 0) { pending.set(e.id, v); }
      else { const arr = (pending.get(e.id) as unknown[] | undefined) || this._arr(e.id); arr[e.idx] = v; pending.set(e.id, arr); }
    }
    for (const [id, v] of pending) { this.sim.write(id, v, 'client'); }
  }
}
