/*
 * map.mjs — the register maps, one per Modbus unit (slave) id.
 *
 * A tag's address: { unit, table, address, format, words?, scale? }
 *   unit      1..247, the serial slave address behind the gateway (or the device's own unit id)
 *   table     holdingRegister (FC3/6/16) | inputRegister (FC4) | coil (FC1/5/15) | discreteInput (FC2) |
 *             internal (a model value with no Modbus address)
 *   address   0-based wire address, as the client sends it (devices usually number registers from 1: "register" = address + 1)
 *   format    int16 uint16 int32 uint32 int64 uint64 float32 float64 string   (registers only)
 *   words     string length in words;  scale   raw = value × scale (integers)
 * The unit's settings (settings.units[]) give its word order and what unmapped registers return:
 *   unmapped 'zero' | 'ffff' | 'exception' (02), except inside `blocks` ([[from, to, fill?]], 0-based) where gaps
 *   read `fill` (default 0x8000, the N/A filler), so a block read across a documented gap still works.
 *
 * Bad quality (a tag fault) reads as the formats' "not available" values the meters use: floats NaN (0xFFC00000),
 * int16 0x8000, uint16 0xFFFF, int32 0x80000000, uint32 0xFFFFFFFF, int64 0x8000000000000000.
 */
import { encode, decode, wordsOf } from './codec.mjs';

export class ModbusError extends Error { constructor(code, msg) { super(msg || 'exception ' + code); this.code = code; } }
/* the register a rejection is about, for the rejected-write log */
const at = (err, address) => Object.assign(err, { address });

export const TABLES = ['holdingRegister', 'inputRegister', 'coil', 'discreteInput'];
export const NA = { int16: [0x8000], uint16: [0xFFFF], int32: [0x8000, 0x0000], uint32: [0xFFFF, 0xFFFF], int64: [0x8000, 0, 0, 0], uint64: [0xFFFF, 0xFFFF, 0xFFFF, 0xFFFF], float32: [0xFFC0, 0x0000], float64: [0xFFF8, 0, 0, 0] };

export const fmtOf = t => t.address?.format || (t.dataType === 'bool' ? 'uint16' : t.dataType === 'string' ? 'string' : /float/.test(t.dataType) ? 'float32' : /int64/.test(t.dataType) ? 'int64' : 'uint16');

export function validateAddress(tag, { tags = [], settings = {} } = {}) {
  const a = tag.address || {};
  const errs = [];
  const unit = +a.unit;
  if (!(Number.isInteger(unit) && unit >= 1 && unit <= 247)) { errs.push('unit must be 1..247'); }
  if (a.table === 'internal') { return errs; }   /* a model value with no Modbus address */
  if (!TABLES.includes(a.table)) { errs.push('table must be one of ' + TABLES.join(', ') + ', internal'); return errs; }
  const addr = +a.address;
  if (!(Number.isInteger(addr) && addr >= 0 && addr <= 65535)) { errs.push('address must be 0..65535 (0-based wire address)'); return errs; }
  const bit = a.table === 'coil' || a.table === 'discreteInput';
  const fmt = bit ? null : fmtOf(tag);
  if (!bit && !(fmt in NA) && fmt !== 'string') { errs.push('format must be one of ' + Object.keys(NA).join(', ') + ', string'); return errs; }
  const n = (bit ? 1 : wordsOf(fmt, a.words)) * (tag.arrayLength || 1);
  if (addr + n > 65536) { errs.push('value runs past address 65535'); }
  if (bit && tag.dataType !== 'bool') { errs.push('coils and discrete inputs need a bool tag'); }
  const units = settings.units || [];
  if (units.length && !units.some(u => +u.unit === unit)) { errs.push(`unit ${unit} is not in settings.units`); }
  /* overlap with another tag on the same unit and table */
  for (const o of tags) {
    const b = o.address || {};
    if (+b.unit !== unit || b.table !== a.table) { continue; }
    const ob = bit ? 1 : wordsOf(fmtOf(o), b.words);
    const on = ob * (o.arrayLength || 1);
    if (addr < +b.address + on && +b.address < addr + n) { errs.push(`overlaps ${o.id} at ${b.address}`); }
  }
  return errs;
}

export class AddressSpace {
  constructor(sim) { this.sim = sim; this.rebuild(); }

  rebuild() {
    this.units = new Map();
    for (const u of this.sim.cfg.settings?.units || []) { this.units.set(+u.unit, { cfg: u, maps: Object.fromEntries(TABLES.map(t => [t, new Map()])) }); }
    for (const t of this.sim.tags()) {
      const a = t.address || {};
      const u = this.units.get(+a.unit);
      if (!u || !u.maps[a.table]) { continue; }
      const bit = a.table === 'coil' || a.table === 'discreteInput';
      const fmt = bit ? 'bit' : fmtOf(t);
      const w = bit ? 1 : wordsOf(fmt, a.words);
      for (let i = 0; i < (t.arrayLength || 1); i++) {
        for (let k = 0; k < w; k++) { u.maps[a.table].set(+a.address + i * w + k, { id: t.id, idx: t.arrayLength ? i : -1, fmt, w, k, base: +a.address + i * w, scale: +a.scale || 1, words: a.words }); }
      }
    }
  }

  unit(id) { return this.units.get(id); }

  _cur(e) {
    const v = this.sim.get(e.id);
    if (!v) { return { value: undefined, bad: true }; }
    const value = e.idx >= 0 && Array.isArray(v.value) ? v.value[e.idx] : v.value;
    return { value, bad: v.quality === 'bad' };
  }

  _words(u, e) {
    const { value, bad } = this._cur(e);
    if (bad && e.fmt !== 'string') { return NA[e.fmt].slice(); }
    return encode(e.fmt, value, { lowFirst: u.cfg.wordOrder === 'lowFirst', words: e.words, scale: e.scale });
  }

  readWords(unitId, table, start, qty) {
    const u = this.unit(unitId);
    const map = u.maps[table];
    const out = new Array(qty);
    const cache = new Map();
    for (let i = 0; i < qty; i++) {
      const e = map.get(start + i);
      if (!e) {
        /* a gap inside one of the unit's documented register blocks reads the N/A filler (PM5560 workbook) */
        const blk = (u.cfg.blocks || []).find(b => start + i >= b[0] && start + i <= b[1]);
        if (blk) { out[i] = blk[2] ?? 0x8000; continue; }
        if (u.cfg.unmapped === 'exception') { throw new ModbusError(2, `unit ${unitId}: ${table} ${start + i} is not mapped`); }
        out[i] = u.cfg.unmapped === 'ffff' ? 0xFFFF : 0;
        continue;
      }
      const key = e.id + ':' + e.idx;
      if (!cache.has(key)) { cache.set(key, this._words(u, e)); }
      out[i] = cache.get(key)[e.k];
    }
    return out;
  }

  readBits(unitId, table, start, qty) {
    const u = this.unit(unitId);
    const map = u.maps[table];
    return Array.from({ length: qty }, (_, i) => {
      const e = map.get(start + i);
      if (!e) { if (u.cfg.unmapped === 'exception') { throw new ModbusError(2, `unit ${unitId}: ${table} ${start + i} is not mapped`); } return false; }
      return !!this._cur(e).value;
    });
  }

  /*
   * Writes are all or none: every register of the request is checked (mapped, writable tag), every touched value
   * is decoded and checked (a number must be finite), and only then is anything written; a refused request
   * changes nothing. A write that covers only part of a multi-register value merges with the current words
   * (units[].partialWrite 'merge', the default) or is refused with 02 ('exception').
   */
  writeWords(unitId, start, values) {
    const u = this.unit(unitId);
    const map = u.maps.holdingRegister;
    const groups = new Map();
    values.forEach((w, i) => {
      const e = map.get(start + i);
      if (!e) { throw at(new ModbusError(2, `unit ${unitId}: holding register ${start + i} is not mapped`), start + i); }
      const t = this.sim.tag(e.id);
      if (!t?.writable) { throw at(new ModbusError(u.cfg.readOnlyWrite === 'exception04' ? 4 : 2, `unit ${unitId}: ${e.id} is read-only`), start + i); }
      const key = e.id + ':' + e.idx;
      if (!groups.has(key)) { groups.set(key, { e, words: this._words(u, e), set: new Set(), first: start + i }); }
      const g = groups.get(key);
      g.words[e.k] = w & 0xFFFF;
      g.set.add(e.k);
    });
    const plan = [];
    for (const { e, words, set, first } of groups.values()) {
      if (u.cfg.partialWrite === 'exception' && set.size < e.w) { throw at(new ModbusError(2, `unit ${unitId}: ${e.id} spans registers ${e.base}..${e.base + e.w - 1}; a write must cover all of them`), first); }
      const v = decode(e.fmt, words, { lowFirst: u.cfg.wordOrder === 'lowFirst', scale: e.scale });
      if (typeof v === 'number' && !Number.isFinite(v) && this.sim.tag(e.id).dataType !== 'bool') { throw at(new ModbusError(3, `unit ${unitId}: ${e.id}: not a finite number`), first); }
      plan.push([e, v]);
    }
    this._apply(plan);
  }

  writeBits(unitId, start, values) {
    const u = this.unit(unitId);
    const plan = values.map((b, i) => {
      const e = u.maps.coil.get(start + i);
      if (!e) { throw at(new ModbusError(2, `unit ${unitId}: coil ${start + i} is not mapped`), start + i); }
      if (!this.sim.tag(e.id)?.writable) { throw at(new ModbusError(2, `unit ${unitId}: ${e.id} is read-only`), start + i); }
      return [e, !!b];
    });
    this._apply(plan);
  }

  /* every value of a checked request: array elements merged per tag, then written; if a write still fails,
     the ones already written are put back, so the request stays all or none */
  _apply(plan) {
    const pending = new Map();
    for (const [e, v] of plan) {
      const t = this.sim.tag(e.id);
      let value = v;
      if (t.dataType === 'bool' && e.fmt !== 'bit') { value = !!value; }
      if (e.idx >= 0) {
        const cur = pending.get(e.id) || [...(this.sim.get(e.id).value || [])];
        cur[e.idx] = value;
        value = cur;
      }
      pending.set(e.id, value);
    }
    const done = [];
    try {
      for (const [id, value] of pending) { const prev = this.sim.get(id).value; this.sim.write(id, value, 'client'); done.push([id, prev]); }
    } catch (err) {
      for (const [id, prev] of done.reverse()) { try { this.sim.write(id, prev, 'model'); } catch { /* best effort */ } }
      throw new ModbusError(err.status === 403 || err.status === 404 ? 2 : 3, err.message);
    }
  }
}
