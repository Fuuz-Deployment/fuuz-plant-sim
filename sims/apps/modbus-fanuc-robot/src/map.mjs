/*
 * map.mjs — the robot's Modbus address space.
 *
 * Two kinds of mapping, as on a real R-30iB with the HMI device (SNPX) and MODBUS TCP:
 *  1. FANUC's FIXED tables (discrete inputs DI/RI/UI/UO/SI/SO, coils DO/RO/F, input registers
 *     GI/GO/AI/AO). Tags carry the wire address: { table, address, format? } (arrays fill
 *     consecutive addresses). Tags may also sit directly on holding registers.
 *  2. HOLDING REGISTERS through $SNPX_ASG (settings.snpxAsg: [{ address (doc, 1-based), size,
 *     varName, multiply }]). The variables are tags whose address is { table: 'variable', varName }:
 *       'R'                      R[] numeric registers (array tag, R[1] = element 0)
 *       'POS[0].X' … '.J6', '.UF', '.UT'   current position fields
 *       'PR[n]'                  position register n: float32[12] = X Y Z W P R J1..J6
 *       'PRG[1].name|line|status|parent'   program status
 *       any other name           a scalar system variable (e.g. '$MCR.$GENOVERRIDE')
 *     ALM[n] / ALM[E n] records come from the robot model's alarm lists.
 *
 * Precedence for a holding register: a tag mapped directly on it, then $SNPX_ASG, then 0.
 * Unmapped addresses read 0 (FANUC: HR 16385+ "always 0") unless settings.unmapped = 'exception'
 * (then 02 Illegal Data Address).
 */
import { encode, decode, formatWords, PRG_STATUS } from './fanuc.mjs';

export class ModbusError extends Error { constructor(code, msg) { super(msg || 'exception ' + code); this.code = code; } }
/* the register a rejection is about, for the rejected-write log */
const at = (err, address) => Object.assign(err, { address });

const POS_FIELDS = ['X', 'Y', 'Z', 'W', 'P', 'R'];
const JOINTS = ['J1', 'J2', 'J3', 'J4', 'J5', 'J6'];

export function parseVarName(v) {
  let m;
  const s = String(v || '').trim().toUpperCase();
  if ((m = /^R\[(\d+)\]@1\.1$/.exec(s))) { return { kind: 'R16', start: +m[1] }; }
  if ((m = /^R\[(\d+)\]$/.exec(s))) { return { kind: 'R32', start: +m[1] }; }
  if (s === 'POS[0]') { return { kind: 'POS' }; }
  if ((m = /^PR\[(\d+)\]$/.exec(s))) { return { kind: 'PR', start: +m[1] }; }
  if ((m = /^PRG\[(\d+)\]$/.exec(s))) { return { kind: 'PRG', task: +m[1] }; }
  if ((m = /^ALM\[([A-Z]?)(\d+)\]$/.exec(s))) { return { kind: 'ALM', list: m[1], start: +m[2] }; }
  return { kind: 'VAR', name: String(v).trim() };
}

export class AddressSpace {
  constructor(sim, robot) { this.sim = sim; this.robot = robot; this.rebuild(); }

  get settings() { return this.robot.settings(); }

  rebuild() {
    const bits = { coil: new Map(), discreteInput: new Map() };
    const words = { inputRegister: new Map(), holdingRegister: new Map() };
    const vars = new Map();
    for (const t of this.sim.tags()) {
      const a = t.address || {};
      if (a.table === 'variable') { if (a.varName) { vars.set(String(a.varName).toUpperCase(), t.id); } continue; }
      const n = t.arrayLength || 1;
      const base = +a.address;
      if (!Number.isInteger(base)) { continue; }
      if (bits[a.table]) { for (let i = 0; i < n; i++) { bits[a.table].set(base + i, { id: t.id, idx: t.arrayLength ? i : -1 }); } }
      else if (words[a.table]) {
        const fmt = a.format || (t.dataType === 'string' ? 'string' : t.dataType === 'float32' || t.dataType === 'float64' ? 'float32' : 'int16');
        const w = formatWords(fmt, a.words);
        for (let i = 0; i < n; i++) { for (let k = 0; k < w; k++) { words[a.table].set(base + i * w + k, { id: t.id, idx: t.arrayLength ? i : -1, fmt, w, k, scale: +a.scale || 1, words: w }); } }
      }
    }
    this.bits = bits; this.words = words; this.vars = vars;
    /* $SNPX_ASG entries, wire start = doc address - 1 */
    this.asg = (this.settings.snpxAsg || []).map(e => ({ ...e, from: +e.address - 1, to: +e.address - 2 + +e.size, v: parseVarName(e.varName), mult: e.multiply === undefined ? 1 : +e.multiply }))
      .filter(e => e.from >= 0 && e.size > 0);
  }

  lowFirst() { return this.settings.wordOrder !== 'highFirst'; }
  strict() { return this.settings.unmapped === 'exception'; }

  _val(id) { return this.sim.get(id)?.value; }
  _elem(id, idx) { const v = this._val(id); return idx >= 0 && Array.isArray(v) ? v[idx] : v; }
  _var(name) { const id = this.vars.get(String(name).toUpperCase()); return id ? this._val(id) : undefined; }

  /* ── bits ── */
  readBits(table, start, qty) {
    const map = this.bits[table];
    const out = new Array(qty);
    for (let i = 0; i < qty; i++) {
      const e = map.get(start + i);
      if (!e) { if (this.strict()) { throw new ModbusError(2, `${table} ${start + i} is not mapped`); } out[i] = false; continue; }
      out[i] = !!this._elem(e.id, e.idx);
    }
    return out;
  }

  writeBits(start, values) {
    const map = this.bits.coil;
    const pending = new Map();   /* id -> new value */
    values.forEach((b, i) => {
      const e = map.get(start + i);
      if (!e) { if (this.strict()) { throw new ModbusError(2, `coil ${start + i} is not mapped`); } return; }
      const tag = this.sim.tag(e.id);
      if (!tag?.writable) { return; }                 /* accepted but no effect (FANUC SNPX behavior for owned I/O) */
      if (e.idx < 0) { pending.set(e.id, b); return; }
      const arr = pending.get(e.id) || [...this._val(e.id)];
      arr[e.idx] = b;
      pending.set(e.id, arr);
    });
    this._apply(pending);
    return pending.size;
  }

  /* write every value of a checked request; if one still fails, put back the ones already written (all or none) */
  _apply(pending) {
    const done = [];
    try {
      for (const [id, v] of pending) { const prev = this._val(id); this.sim.write(id, v, 'client'); done.push([id, prev]); }
    } catch (err) {
      for (const [id, prev] of done.reverse()) { try { this.sim.write(id, prev, 'model'); } catch { /* best effort */ } }
      throw new ModbusError(err.status === 403 || err.status === 404 ? 2 : 3, err.message);
    }
  }

  partialStrict() { return this.settings.partialWrite === 'exception'; }

  /* ── words ── */
  readWords(table, start, qty) {
    const out = new Array(qty);
    const cache = new Map();
    for (let i = 0; i < qty; i++) {
      const addr = start + i;
      const e = this.words[table].get(addr);
      if (e) { out[i] = this._tagWords(e, cache)[e.k]; continue; }
      if (table === 'holdingRegister') {
        const a = this.asg.find(x => addr >= x.from && addr <= x.to);
        if (a) { if (!cache.has(a)) { cache.set(a, this.encodeAsg(a)); } out[i] = cache.get(a)[addr - a.from] ?? 0; continue; }
      }
      if (this.strict()) { throw new ModbusError(2, `${table} ${addr} is not mapped`); }
      out[i] = 0;
    }
    return out;
  }

  _tagWords(e, cache) {
    const key = e.id + '#' + e.idx;
    if (!cache.has(key)) { cache.set(key, encode(e.fmt, this._elem(e.id, e.idx), { lowFirst: this.lowFirst(), words: e.words, scale: e.scale })); }
    return cache.get(key);
  }

  /*
   * Writes are all or none: group the words by target (tag element or ASG entry), overlay them on the current
   * words, decode and check every value (a float must be finite: 03; with settings.partialWrite 'exception' a
   * write covering only part of a multi-word value: 02), and only then write. Read-only targets stay ignored.
   */
  writeWords(start, values) {
    const groups = new Map();
    values.forEach((w, i) => {
      const addr = start + i;
      const e = this.words.holdingRegister.get(addr);
      if (e) { const key = 't:' + e.id + '#' + e.idx; if (!groups.has(key)) { groups.set(key, { e, set: [], first: addr }); } groups.get(key).set.push([e.k, w]); return; }
      const a = this.asg.find(x => addr >= x.from && addr <= x.to);
      if (a) { const key = 'a:' + a.from; if (!groups.has(key)) { groups.set(key, { a, set: [], first: addr }); } groups.get(key).set.push([addr - a.from, w]); return; }
      if (this.strict()) { throw at(new ModbusError(2, `holding register ${addr} is not mapped`), addr); }
    });
    const pending = new Map();
    for (const g of groups.values()) {
      if (g.e) {
        const tag = this.sim.tag(g.e.id);
        if (!tag?.writable) { continue; }
        if (this.partialStrict() && g.set.length < g.e.w) { throw at(new ModbusError(2, `${g.e.id} spans ${g.e.w} registers; a write must cover all of them`), g.first); }
        const cur = encode(g.e.fmt, this._elem(g.e.id, g.e.idx), { lowFirst: this.lowFirst(), words: g.e.words, scale: g.e.scale });
        for (const [k, w] of g.set) { cur[k] = w; }
        const v = decode(g.e.fmt, cur, { lowFirst: this.lowFirst(), scale: g.e.scale });
        if (typeof v === 'number' && !Number.isFinite(v) && tag.dataType !== 'bool') { throw at(new ModbusError(3, `${g.e.id}: not a finite number`), g.first); }
        if (g.e.idx < 0) { pending.set(g.e.id, v); }
        else { const arr = pending.get(g.e.id) || [...this._val(g.e.id)]; arr[g.e.idx] = v; pending.set(g.e.id, arr); }
      } else {
        this.writeAsg(g.a, g.set, pending, g.first);
      }
    }
    this._apply(pending);
  }

  /* ── $SNPX_ASG variables ── */
  encodeAsg(a) {
    const lf = this.lowFirst();
    const out = new Array(+a.size).fill(0);
    const put = (off, ws) => { for (let i = 0; i < ws.length && off + i < out.length; i++) { out[off + i] = ws[i] & 0xFFFF; } };
    const v = a.v;
    const scale = a.mult === 0 ? 1 : a.mult;
    switch (v.kind) {
      case 'R16': { const r = this._var('R') || []; for (let i = 0; i < out.length; i++) { put(i, encode('int16', r[v.start - 1 + i] ?? 0, { scale })); } break; }
      case 'R32': {
        const r = this._var('R') || [];
        for (let i = 0; i * 2 < out.length; i++) { const x = r[v.start - 1 + i] ?? 0; put(i * 2, a.mult === 0 ? encode('float32', x, { lowFirst: lf }) : encode('int32', x, { lowFirst: lf, scale })); }
        break;
      }
      case 'POS': for (let rec = 0; rec * 50 < out.length; rec++) { put(rec * 50, this.positionRecord(rec === 0 ? this.currentPosition() : null)); } break;
      case 'PR': for (let rec = 0; rec * 50 < out.length; rec++) { put(rec * 50, this.positionRecord(this.prArray(v.start + rec))); } break;
      case 'PRG': put(0, this.programRecord()); break;
      case 'ALM': {
        const list = v.list === '' ? this.robot.activeAlarms() : this.robot.alarmHistory();
        for (let rec = 0; rec * 100 < out.length; rec++) { const occ = list[v.start - 1 + rec]; if (occ) { put(rec * 100, this.alarmRecord(occ)); } }
        break;
      }
      case 'VAR': {
        const id = this.vars.get(v.name.toUpperCase());
        if (!id) { break; }
        const tag = this.sim.tag(id); const val = this._val(id);
        if (tag.dataType === 'string') { put(0, encode('string', val, { words: out.length })); }
        else if (a.mult === 0) { put(0, encode('float32', val, { lowFirst: lf })); }
        else if (out.length === 1) { put(0, encode('int16', val, { scale })); }
        else { put(0, encode('int32', val, { lowFirst: lf, scale })); }
        break;
      }
    }
    return out;
  }

  /* writes to $SNPX_ASG areas: R[] and PR[] and scalar variables; POS[0], PRG[], ALM[] are read-only and ignored.
     New values go into `pending` (id -> value), written by writeWords once the whole request has been checked. */
  writeAsg(a, set, pendingArrays, first = a.from) {
    const lf = this.lowFirst();
    const v = a.v;
    const scale = a.mult === 0 ? 1 : a.mult;
    const cur = this.encodeAsg(a);
    for (const [k, w] of set) { cur[k] = w & 0xFFFF; }
    const touched = new Set(set.map(([k]) => k));
    const arrOf = name => { const id = this.vars.get(name); if (!id || !this.sim.tag(id)?.writable) { return null; } if (!pendingArrays.has(id)) { pendingArrays.set(id, [...this._val(id)]); } return pendingArrays.get(id); };
    /* a two-word value (offsets o, o + 1) touched in one word only: refused with partialWrite 'exception' */
    const pair = o => { if (this.partialStrict() && touched.has(o) !== touched.has(o + 1)) { throw at(new ModbusError(2, `${a.varName}: a write must cover both words of a 32-bit value`), first); } };
    const finite = (x, what) => { if (!Number.isFinite(x)) { throw at(new ModbusError(3, `${what}: not a finite number`), first); } return x; };
    switch (v.kind) {
      case 'R16': { const r = arrOf('R'); if (!r) { return; } for (const k of touched) { const i = v.start - 1 + k; if (i < r.length) { r[i] = decode('int16', [cur[k]], { scale }); } } return; }
      case 'R32': {
        const r = arrOf('R'); if (!r) { return; }
        for (const reg of new Set([...touched].map(k => k >> 1))) {
          const i = v.start - 1 + reg; if (i >= r.length) { continue; }
          pair(reg * 2);
          const words = [cur[reg * 2], cur[reg * 2 + 1]];
          r[i] = finite(a.mult === 0 ? decode('float32', words, { lowFirst: lf }) : decode('int32', words, { lowFirst: lf, scale }), `R[${i + 1}]`);
        }
        return;
      }
      case 'PR': {
        for (let rec = 0; rec * 50 < cur.length; rec++) {
          const pr = arrOf(`PR[${v.start + rec}]`); if (!pr) { continue; }
          for (let f = 0; f < 6; f++) { const o = rec * 50 + f * 2; if (touched.has(o) || touched.has(o + 1)) { pair(o); pr[f] = finite(decode('float32', [cur[o], cur[o + 1]], { lowFirst: lf }), `PR[${v.start + rec}]`); } }
          for (let j = 0; j < 6; j++) { const o = rec * 50 + 26 + j * 2; if (touched.has(o) || touched.has(o + 1)) { pair(o); pr[6 + j] = finite(decode('float32', [cur[o], cur[o + 1]], { lowFirst: lf }), `PR[${v.start + rec}]`); } }
        }
        return;
      }
      case 'VAR': {
        const id = this.vars.get(v.name.toUpperCase());
        const tag = id && this.sim.tag(id);
        if (!tag?.writable) { return; }
        let val;
        if (tag.dataType === 'string') {
          if (this.partialStrict() && touched.size < cur.length) { throw at(new ModbusError(2, `${a.varName}: a write must cover all ${cur.length} words of the string`), first); }
          val = decode('string', cur);
        } else if (a.mult === 0) { pair(0); val = finite(decode('float32', cur.slice(0, 2), { lowFirst: lf }), a.varName); }
        else if (cur.length === 1) { val = decode('int16', cur, { scale }); }
        else { pair(0); val = decode('int32', cur.slice(0, 2), { lowFirst: lf, scale }); }
        pendingArrays.set(id, val);
        return;
      }
      default: return;   /* POS / PRG / ALM: read-only */
    }
  }

  currentPosition() {
    const g = f => this._var('POS[0].' + f);
    return [...POS_FIELDS.map(g), ...JOINTS.map(g)].map(x => x ?? 0).concat([this._var('POS[0].UF') ?? -1, this._var('POS[0].UT') ?? -1]);
  }

  prArray(n) { const v = this._var(`PR[${n}]`); return Array.isArray(v) ? [...v, 0, 0] : null; }

  /* FANUC 50-word position record (PROTOCOL.md §5); p = [X Y Z W P R J1..J6, UF?, UT?] or null (reads 0) */
  positionRecord(p) {
    const lf = this.lowFirst();
    const w = new Array(50).fill(0);
    if (!p) { return w; }
    const put = (o, ws) => ws.forEach((x, i) => { w[o + i] = x; });
    for (let i = 0; i < 6; i++) { put(i * 2, encode('float32', p[i], { lowFirst: lf })); }
    /* E1..E3 (words 13-18) stay 0; configuration N U T, 0, 0, 0 */
    w[18] = 0; w[19] = 0; w[20] = 1; w[21] = 1; w[22] = 0; w[23] = 0; w[24] = 0; w[25] = 1;   /* FLIP LEFT UP FRONT TURN4-6 VALIDC */
    for (let j = 0; j < 6; j++) { put(26 + j * 2, encode('float32', p[6 + j], { lowFirst: lf })); }
    w[44] = 1;                                                                                    /* VALIDJ */
    w[45] = encode('int16', p[12] ?? -1)[0]; w[46] = encode('int16', p[13] ?? -1)[0];               /* UF, UT */
    return w;
  }

  /* PRG[1]: name (8 words), line, status, parent name (8 words) */
  programRecord() {
    const w = new Array(18).fill(0);
    const put = (o, ws) => ws.forEach((x, i) => { w[o + i] = x; });
    put(0, encode('string', this._var('PRG[1].NAME') || '', { words: 8 }));
    w[8] = encode('int16', this._var('PRG[1].LINE') || 0)[0];
    w[9] = encode('int16', this._var('PRG[1].STATUS') ?? PRG_STATUS.ABORTED)[0];
    put(10, encode('string', this._var('PRG[1].PARENT') || '', { words: 8 }));
    return w;
  }

  /* 100-word ALM[] record (PROTOCOL.md §5) */
  alarmRecord(o) {
    const w = new Array(100).fill(0);
    const put = (off, ws) => ws.forEach((x, i) => { w[off + i] = x; });
    w[0] = o.facilityId & 0xFFFF; w[1] = o.number & 0xFFFF; w[2] = (o.causeFacility || 0) & 0xFFFF; w[3] = (o.causeNumber || 0) & 0xFFFF;
    w[4] = o.severityCode & 0xFFFF;
    const d = new Date(o.at);
    put(5, [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()]);
    put(11, encode('string', o.message, { words: 40 }));
    put(51, encode('string', o.cause || '', { words: 40 }));
    put(91, encode('string', o.severity, { words: 9 }));
    return w;
  }
}
