/*
 * map.ts — the register maps, one per Modbus unit (slave) id.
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
import type { Settings, Simulator, Tag } from '@fuuz-sims/sdk';
import { encode, decode, wordsOf, NA, TABLES } from './codec.ts';
import type { Table } from './codec.ts';
import { checkAddress, isWritableValue } from './schemas.ts';

export { NA, TABLES };
export type { Table };

export class ModbusError extends Error {
  code: number;
  /* the register a rejection is about, for the rejected-write log */
  address?: number;
  constructor(code: number, msg?: string) { super(msg || 'exception ' + code); this.code = code; }
}
const at = (err: ModbusError, address: number): ModbusError => Object.assign(err, { address });

/* one entry of settings.units (validated by schemas.ts settingsErrors; the rest is read as the preset wrote it) */
export interface UnitCfg {
  unit: number | string;
  name?: string;
  model?: string;
  wordOrder?: 'highFirst' | 'lowFirst';
  unmapped?: 'zero' | 'ffff' | 'exception';
  partialWrite?: 'merge' | 'exception';
  readOnlyWrite?: string;
  present?: boolean;
  blocks?: Array<[number, number, number?]>;
  inputRegisters?: 'map' | 'zero' | 'mirror';
  maxReadWords?: number | string;
  functions?: number[];
  identity?: Record<string, unknown>;
}
/* the protocol settings as the server reads them (numbers may be numeric strings: read with Number()) */
export interface EnergySettings {
  mode?: 'gateway' | 'device';
  serialBaud?: unknown;
  serialTimeoutMs?: unknown;
  turnaroundMs?: unknown;
  missingUnit?: 'exception0B' | 'exception0A' | 'silent';
  unitIdPolicy?: 'any' | 'strict';
  maxConnections?: unknown;
  connectionLimit?: 'refuse' | 'closeOldest';
  idleTimeoutS?: unknown;
  fc43?: boolean;
  units?: UnitCfg[];
}
export const settingsOf = (s: Settings | undefined): EnergySettings => (s || {}) as EnergySettings;

/* a tag's address fields as the map reads them */
interface Addr { unit?: unknown; table?: unknown; address?: unknown; format?: unknown; words?: unknown; scale?: unknown }
const addrOf = (t: Tag): Addr => t.address || {};
const isTable = (x: unknown): x is Table => (TABLES as readonly unknown[]).includes(x);

export const fmtOf = (t: Tag): string => (addrOf(t).format as string | undefined) || (t.dataType === 'bool' ? 'uint16' : t.dataType === 'string' ? 'string' : /float/.test(t.dataType) ? 'float32' : /int64/.test(t.dataType) ? 'int64' : 'uint16');

export function validateAddress(tag: Tag, { tags = [], settings = {} }: { tags?: Tag[]; settings?: Settings } = {}): string[] {
  const a = addrOf(tag);
  const { errors: errs, wire } = checkAddress(a as Record<string, unknown>, () => fmtOf(tag));
  if (!wire) { return errs; }
  const { unit, table, address: addr, bit } = wire;
  const n = (bit ? 1 : wordsOf(fmtOf(tag), a.words)) * (tag.arrayLength || 1);
  if (addr + n > 65536) { errs.push('value runs past address 65535'); }
  if (bit && tag.dataType !== 'bool') { errs.push('coils and discrete inputs need a bool tag'); }
  const units = settingsOf(settings).units || [];
  if (units.length && !units.some(u => Number(u.unit) === unit)) { errs.push(`unit ${unit} is not in settings.units`); }
  /* overlap with another tag on the same unit and table */
  for (const o of tags) {
    const b = addrOf(o);
    if (Number(b.unit) !== unit || b.table !== table) { continue; }
    const ob = bit ? 1 : wordsOf(fmtOf(o), b.words);
    const on = ob * (o.arrayLength || 1);
    if (addr < Number(b.address) + on && Number(b.address) < addr + n) { errs.push(`overlaps ${o.id} at ${String(b.address)}`); }
  }
  return errs;
}

/* one register (or bit) of a tag: which tag, which array element, its format and where it sits in the value */
export interface Entry { id: string; idx: number; fmt: string; w: number; k: number; base: number; scale: number; words: unknown }
export interface Unit { cfg: UnitCfg; maps: Record<Table, Map<number, Entry>> }

export class AddressSpace {
  sim: Simulator;
  units!: Map<number, Unit>;

  constructor(sim: Simulator) { this.sim = sim; this.rebuild(); }

  rebuild(): void {
    this.units = new Map();
    for (const u of settingsOf(this.sim.cfg.settings).units || []) {
      this.units.set(Number(u.unit), { cfg: u, maps: Object.fromEntries(TABLES.map(t => [t, new Map<number, Entry>()])) as Record<Table, Map<number, Entry>> });
    }
    for (const t of this.sim.tags()) {
      const a = addrOf(t);
      const u = this.units.get(Number(a.unit));
      if (!u || !isTable(a.table)) { continue; }
      const map = u.maps[a.table];
      const bit = a.table === 'coil' || a.table === 'discreteInput';
      const fmt = bit ? 'bit' : fmtOf(t);
      const w = bit ? 1 : wordsOf(fmt, a.words);
      for (let i = 0; i < (t.arrayLength || 1); i++) {
        for (let k = 0; k < w; k++) { map.set(Number(a.address) + i * w + k, { id: t.id, idx: t.arrayLength ? i : -1, fmt, w, k, base: Number(a.address) + i * w, scale: Number(a.scale) || 1, words: a.words }); }
      }
    }
  }

  unit(id: number): Unit | undefined { return this.units.get(id); }

  /* the unit a request names; the server only asks for units it found */
  _unit(id: number): Unit {
    const u = this.units.get(id);
    if (!u) { throw new Error(`unit ${id} is not configured`); }
    return u;
  }

  _cur(e: Entry): { value: unknown; bad: boolean } {
    const v = this.sim.get(e.id);
    if (!v) { return { value: undefined, bad: true }; }
    const value = e.idx >= 0 && Array.isArray(v.value) ? (v.value as unknown[])[e.idx] : v.value;
    return { value, bad: v.quality === 'bad' };
  }

  _words(u: Unit, e: Entry): number[] {
    const { value, bad } = this._cur(e);
    if (bad && e.fmt !== 'string') {
      const na = (NA as Readonly<Record<string, readonly number[] | undefined>>)[e.fmt];
      if (!na) { throw new Error('unknown format ' + e.fmt); }
      return u.cfg.wordOrder === 'lowFirst' ? [...na].reverse() : na.slice();
    }
    return encode(e.fmt, value, { lowFirst: u.cfg.wordOrder === 'lowFirst', words: e.words, scale: e.scale });
  }

  readWords(unitId: number, table: Table, start: number, qty: number): number[] {
    const u = this._unit(unitId);
    const map = u.maps[table];
    const out = new Array<number>(qty);
    const cache = new Map<string, number[]>();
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
      let words = cache.get(key);
      if (!words) { words = this._words(u, e); cache.set(key, words); }
      out[i] = words[e.k] ?? 0;
    }
    return out;
  }

  readBits(unitId: number, table: Table, start: number, qty: number): boolean[] {
    const u = this._unit(unitId);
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
  writeWords(unitId: number, start: number, values: readonly number[]): void {
    const u = this._unit(unitId);
    const map = u.maps.holdingRegister;
    const groups = new Map<string, { e: Entry; words: number[]; set: Set<number>; first: number }>();
    values.forEach((w, i) => {
      const e = map.get(start + i);
      if (!e) { throw at(new ModbusError(2, `unit ${unitId}: holding register ${start + i} is not mapped`), start + i); }
      const t = this.sim.tag(e.id);
      if (!t?.writable) { throw at(new ModbusError(u.cfg.readOnlyWrite === 'exception04' ? 4 : 2, `unit ${unitId}: ${e.id} is read-only`), start + i); }
      const key = e.id + ':' + e.idx;
      let g = groups.get(key);
      if (!g) { g = { e, words: this._words(u, e), set: new Set(), first: start + i }; groups.set(key, g); }
      g.words[e.k] = w & 0xFFFF;
      g.set.add(e.k);
    });
    const plan: Array<[Entry, unknown]> = [];
    for (const { e, words, set, first } of groups.values()) {
      if (u.cfg.partialWrite === 'exception' && set.size < e.w) { throw at(new ModbusError(2, `unit ${unitId}: ${e.id} spans registers ${e.base}..${e.base + e.w - 1}; a write must cover all of them`), first); }
      const v = decode(e.fmt, words, { lowFirst: u.cfg.wordOrder === 'lowFirst', scale: e.scale });
      if (!isWritableValue(v) && this.sim.tag(e.id)?.dataType !== 'bool') { throw at(new ModbusError(3, `unit ${unitId}: ${e.id}: not a finite number`), first); }
      plan.push([e, v]);
    }
    this._apply(plan);
  }

  writeBits(unitId: number, start: number, values: readonly boolean[]): void {
    const u = this._unit(unitId);
    const plan = values.map((b, i): [Entry, unknown] => {
      const e = u.maps.coil.get(start + i);
      if (!e) { throw at(new ModbusError(2, `unit ${unitId}: coil ${start + i} is not mapped`), start + i); }
      if (!this.sim.tag(e.id)?.writable) { throw at(new ModbusError(2, `unit ${unitId}: ${e.id} is read-only`), start + i); }
      return [e, !!b];
    });
    this._apply(plan);
  }

  /* every value of a checked request: array elements merged per tag, then written; if a write still fails,
     the ones already written are put back, so the request stays all or none */
  _apply(plan: ReadonlyArray<[Entry, unknown]>): void {
    const pending = new Map<string, unknown>();
    for (const [e, v] of plan) {
      const t = this.sim.tag(e.id);
      let value = v;
      if (t?.dataType === 'bool' && e.fmt !== 'bit') { value = !!value; }
      if (e.idx >= 0) {
        const cur = (pending.get(e.id) as unknown[] | undefined) || [...((this.sim.get(e.id)?.value as unknown[] | null | undefined) || [])];
        cur[e.idx] = value;
        value = cur;
      }
      pending.set(e.id, value);
    }
    const done: Array<[string, unknown]> = [];
    try {
      for (const [id, value] of pending) { const prev = this.sim.get(id)?.value; this.sim.write(id, value, 'client'); done.push([id, prev]); }
    } catch (err) {
      for (const [id, prev] of done.reverse()) { try { this.sim.write(id, prev, 'model'); } catch { /* best effort */ } }
      const x = err as { status?: number; message?: string };
      throw new ModbusError(x.status === 403 || x.status === 404 ? 2 : 3, x.message);
    }
  }
}
