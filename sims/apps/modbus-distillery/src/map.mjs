/*
 * map.mjs — the PLC's Modbus address space, built from the tags.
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
import { encode, decode, wordsOf, REGISTER_TYPES } from './encoding.mjs';

export class ModbusError extends Error { constructor(code, msg) { super(msg || 'exception ' + code); this.code = code; } }
/* the register a rejection is about, for the rejected-write log */
const at = (err, address) => Object.assign(err, { address });

export const TABLES = ['coil', 'discrete', 'input', 'holding'];
const BIT_TABLES = new Set(['coil', 'discrete']);

/* default register type for a tag's dataType */
export function defaultType(dataType) {
  return { bool: 'bool', float32: 'float32', float64: 'float32', int8: 'int16', int16: 'int16', uint8: 'uint16', uint16: 'uint16', int32: 'int32', uint32: 'uint32', string: 'string', int64: 'int32', uint64: 'uint32' }[dataType] || 'uint16';
}

/* the wire span of a tag: { table, from, to, type, w } or null */
export function spanOf(tag) {
  const a = tag.address || {};
  if (!TABLES.includes(a.table) || a.address === '' || a.address === null || !Number.isInteger(+a.address)) { return null; }
  const n = tag.arrayLength || 1;
  const type = BIT_TABLES.has(a.table) ? 'bool' : (a.type || defaultType(tag.dataType));
  const w = BIT_TABLES.has(a.table) ? 1 : wordsOf(type, a.length);
  return { table: a.table, from: +a.address, to: +a.address + n * w - 1, type, w };
}

const NUMERIC = new Set(['int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64', 'float32', 'float64']);

export function validateAddress(tag, ctx = {}) {
  const a = tag.address || {};
  const e = [];
  if (!TABLES.includes(a.table)) { return ['table must be one of ' + TABLES.join(', ')]; }
  if (a.address === '' || a.address === null || !Number.isInteger(+a.address) || +a.address < 0 || +a.address > 65535) { return ['address must be an integer 0..65535 (0-based wire address)']; }
  const type = a.type || defaultType(tag.dataType);
  if (BIT_TABLES.has(a.table)) {
    if (type !== 'bool' || tag.dataType !== 'bool') { e.push(`${a.table} tags must be dataType bool (type bool)`); }
  } else {
    if (!REGISTER_TYPES.includes(type)) { e.push('type must be one of ' + REGISTER_TYPES.join(', ') + ' in register tables'); }
    if (type === 'string') {
      if (tag.dataType !== 'string') { e.push('type string needs dataType string'); }
      if (!(Number.isInteger(+a.length) && +a.length >= 1 && +a.length <= 240)) { e.push('type string needs length 1..240 (characters)'); }
    } else if (!NUMERIC.has(tag.dataType) && tag.dataType !== 'bool') { e.push(`type ${type} needs a numeric (or bool) dataType, not ${tag.dataType}`); }
    const hasScale = a.scale !== undefined && a.scale !== '' && a.scale !== null;
    if (hasScale && !(+a.scale > 0)) { e.push('scale must be > 0'); }
    if (hasScale && (type === 'float32' || type === 'string') && +a.scale !== 1) { e.push('scale applies to integer types only'); }
  }
  if (a.wordOrder !== undefined && !['', 'lowFirst', 'highFirst'].includes(a.wordOrder)) { e.push('wordOrder must be empty (use the setting), lowFirst or highFirst'); }
  if (e.length) { return e; }
  const s = spanOf(tag);
  if (s.to > 65535) { e.push(`address range ${s.from}-${s.to} ends beyond 65535`); }
  for (const o of ctx.tags || []) {
    const os = spanOf(o);
    if (os && os.table === s.table && os.from <= s.to && s.from <= os.to) { e.push(`${s.table} ${s.from}-${s.to} overlaps tag ${o.id} (${os.from}-${os.to})`); }
  }
  return e;
}

export class AddressSpace {
  constructor(sim, settings) { this.sim = sim; this.settings = settings; this.rebuild(); }

  rebuild() {
    this.map = Object.fromEntries(TABLES.map(t => [t, new Map()]));
    this.extent = Object.fromEntries(TABLES.map(t => [t, -1]));
    for (const t of this.sim.tags()) {
      const s = spanOf(t);
      if (!s) { continue; }
      const a = t.address;
      const n = t.arrayLength || 1;
      for (let i = 0; i < n; i++) {
        for (let k = 0; k < s.w; k++) {
          this.map[s.table].set(s.from + i * s.w + k, { id: t.id, idx: t.arrayLength ? i : -1, type: s.type, w: s.w, k, length: +a.length || 2, scale: +a.scale || 1, wordOrder: a.wordOrder || '' });
        }
      }
      this.extent[s.table] = Math.max(this.extent[s.table], s.to);
    }
  }

  policy() { return this.settings().unmapped || 'range'; }
  lowFirst(e) { return (e.wordOrder || this.settings().wordOrder || 'lowFirst') !== 'highFirst'; }

  _unmapped(table, addr, write) {
    const p = this.policy();
    if (p === 'exception' || (p === 'range' && (write || addr > this.extent[table]))) { throw at(new ModbusError(2, `${table} ${addr} is not mapped`), addr); }
  }

  _val(id) { return this.sim.get(id)?.value; }
  _elem(e) { const v = this._val(e.id); return e.idx >= 0 && Array.isArray(v) ? v[e.idx] : v; }

  readBits(table, start, qty) {
    const out = new Array(qty);
    for (let i = 0; i < qty; i++) {
      const e = this.map[table].get(start + i);
      if (!e) { this._unmapped(table, start + i, false); out[i] = false; continue; }
      out[i] = !!this._elem(e);
    }
    return out;
  }

  readWords(table, start, qty) {
    const out = new Array(qty);
    const cache = new Map();
    for (let i = 0; i < qty; i++) {
      const e = this.map[table].get(start + i);
      if (!e) { this._unmapped(table, start + i, false); out[i] = 0; continue; }
      const key = e.id + '#' + e.idx;
      if (!cache.has(key)) { cache.set(key, encode(e.type, this._elem(e), { lowFirst: this.lowFirst(e), length: e.length, scale: e.scale })); }
      out[i] = cache.get(key)[e.k];
    }
    return out;
  }

  /* The whole request is checked (02 / 03) before anything is written: a refused request changes nothing. */
  writeBits(start, values) {
    const pending = new Map();
    values.forEach((b, i) => {
      const e = this.map.coil.get(start + i);
      if (!e) { this._unmapped('coil', start + i, true); return; }
      if (!this.sim.tag(e.id)?.writable) { throw at(new ModbusError(2, `coil ${start + i} (${e.id}) is read-only`), start + i); }
      if (e.idx < 0) { pending.set(e.id, b); return; }
      const arr = pending.get(e.id) || [...this._val(e.id)];
      arr[e.idx] = b;
      pending.set(e.id, arr);
    });
    for (const [id, v] of pending) { this.sim.write(id, v, 'client'); }
  }

  writeWords(start, values) {
    const groups = new Map();
    values.forEach((w, i) => {
      const e = this.map.holding.get(start + i);
      if (!e) { this._unmapped('holding', start + i, true); return; }
      const key = e.id + '#' + e.idx;
      if (!groups.has(key)) { groups.set(key, { e, set: [], first: start + i }); }
      groups.get(key).set.push([e.k, w]);
    });
    const pending = new Map();
    for (const { e, set, first } of groups.values()) {
      const tag = this.sim.tag(e.id);
      if (!tag?.writable) { throw at(new ModbusError(2, `holding register (${e.id}) is read-only`), first); }
      /* settings.partialWrite 'exception': a write must cover every register of a multi-register value */
      if (this.settings().partialWrite === 'exception' && set.length < e.w) { throw at(new ModbusError(2, `${e.id} spans ${e.w} registers; a write must cover all of them`), first); }
      const lf = this.lowFirst(e);
      const cur = encode(e.type, this._elem(e), { lowFirst: lf, length: e.length, scale: e.scale });
      for (const [k, w] of set) { cur[k] = w; }
      let v = decode(e.type, cur, { lowFirst: lf, scale: e.scale });
      if (tag.dataType === 'bool') { v = v !== 0; }
      else if (typeof v === 'number') {
        if (!Number.isFinite(v)) { throw at(new ModbusError(3, `${e.id}: not a finite number`), first); }
        const r = tag.range || {};
        if ((r.min !== undefined && v < +r.min) || (r.max !== undefined && v > +r.max)) { throw at(new ModbusError(3, `${e.id}: ${v} outside ${r.min}..${r.max}`), first); }
      }
      if (e.idx < 0) { pending.set(e.id, v); }
      else { const arr = pending.get(e.id) || [...this._val(e.id)]; arr[e.idx] = v; pending.set(e.id, arr); }
    }
    for (const [id, v] of pending) { this.sim.write(id, v, 'client'); }
  }
}
