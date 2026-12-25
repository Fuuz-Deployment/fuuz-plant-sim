/*
 * S7comm server (ISO-on-TCP, port 102) for a CPU 1516 / 1215C / 315 persona. PROTOCOL.md §1-§7.
 *
 *   TCP → TPKT (RFC 1006) → COTP class 0 (CR / CC / DT / DR) → S7comm (protocol id 0x32)
 *
 * Jobs: Setup Communication (0xF0), Read Var (0x04), Write Var (0x05); on the S7-300 persona also
 * PI start (0x28) and stop (0x29). Userdata: Read SZL (group 4 / sub 1) with fragmentation; on the
 * S7-300 persona the clock read (group 7 / sub 1). Everything else answers header error 0x8104
 * ("service not implemented on the module"), which is what a 1200 / 1500 returns for services it
 * does not offer over S7comm.
 *
 * Robustness (PROTOCOL.md §7): a job whose header lengths do not match the frame, or whose
 * parameter / data sections are too short for the items it declares, answers header error 0x84/0x04
 * and changes nothing; a job larger than the negotiated PDU answers 0x85/0x00. Each connection
 * queues at most QUEUE_MAX jobs: past that the socket stops reading (TCP back-pressure), and if the
 * queue stays full for ADMIT_MS the connection is closed. Refused writes are counted per address
 * and logged rate-limited (../s7/rejects.ts, GET /api/s7/status).
 *
 * Per-preset behavior comes from sim.cfg.settings (see ../main.ts SETTINGS_DEFAULTS): accepted
 * slots and what a wrong slot gets, PDU cap and AmQ, PUT/GET, connection limit, refused SZLs, the
 * error code for optimized DBs. Device faults come from sim.link().
 *
 * The framing stays plain TypeScript (no Schema): every field is read from the buffer at its offset,
 * exactly as before, and a short buffer still throws the RangeError that answers "malformed request".
 */
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { keepAlive } from '@fuuz-sims/sdk';
import type { ClientHandle, RunEvent, Simulator, ValueChange } from '@fuuz-sims/sdk';
import { Memory } from '../s7/memory.ts';
import type { Resolved, S7Settings } from '../s7/memory.ts';
import { build as buildSzl, dtBytes } from '../s7/szl.ts';
import type { SzlContext } from '../s7/szl.ts';
import { RejectLog } from '../s7/rejects.ts';
import type { RejectStatus } from '../s7/rejects.ts';

/* per-connection job queue: most jobs waiting, and how long a full queue may stay full */
export const QUEUE_MAX = 64;
export const ADMIT_MS = 500;

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex').replace(/(..)/g, '$1 ').trim();

const AREA_CODE: Record<number, string> = { 0x84: 'DB', 0x83: 'M', 0x81: 'I', 0x82: 'Q', 0x80: 'P', 0x1C: 'C', 0x1D: 'T' };
/* request transport size → element bytes */
const ELEM: Record<number, number> = { 0x01: 1, 0x02: 1, 0x03: 1, 0x04: 2, 0x05: 2, 0x06: 4, 0x07: 4, 0x08: 4, 0x09: 2, 0x0A: 4, 0x0B: 4, 0x0C: 2, 0x0F: 8, 0x1C: 2, 0x1D: 2 };
const TS_NAME: Record<number, string> = { 0x01: 'BIT', 0x02: 'BYTE', 0x03: 'CHAR', 0x04: 'WORD', 0x05: 'INT', 0x06: 'DWORD', 0x07: 'DINT', 0x08: 'REAL', 0x09: 'DATE', 0x0A: 'TOD', 0x0B: 'TIME', 0x0C: 'S5TIME', 0x0F: 'DT', 0x1C: 'COUNTER', 0x1D: 'TIMER' };
/* request transport size → response transport size (0x03 BIT, 0x04 BYTE/WORD/DWORD, 0x05 INT, 0x07 REAL, 0x09 OCTET) */
const RESP_TS: Record<number, number> = { 0x01: 0x03, 0x02: 0x04, 0x03: 0x04, 0x04: 0x04, 0x05: 0x05, 0x06: 0x04, 0x07: 0x05, 0x08: 0x07, 0x09: 0x04, 0x0A: 0x04, 0x0B: 0x05, 0x0C: 0x04, 0x0F: 0x04, 0x1C: 0x09, 0x1D: 0x09 };
/* response / write-data transport sizes whose length is in bytes, not bits */
const LEN_IN_BYTES = new Set([0x03, 0x07, 0x09]);
const CONN_TYPE: Record<number, string> = { 1: 'PG', 2: 'OP', 3: 'S7 Basic' };

/* ── framing ────────────────────────────────────────────────────────────────────────────── */

const tpkt = (payload: Buffer): Buffer => { const b = Buffer.alloc(4); b[0] = 3; b.writeUInt16BE(payload.length + 4, 2); return Buffer.concat([b, payload]); };
const dt = (s7: Buffer): Buffer => tpkt(Buffer.concat([Buffer.from([0x02, 0xF0, 0x80]), s7]));

function ackData(ref: number, params: Buffer, data: Buffer, errClass = 0, errCode = 0): Buffer {
  const h = Buffer.alloc(12);
  h[0] = 0x32; h[1] = 0x03; h.writeUInt16BE(ref, 4); h.writeUInt16BE(params.length, 6); h.writeUInt16BE(data.length, 8); h[10] = errClass; h[11] = errCode;
  return Buffer.concat([h, params, data]);
}

interface UdHeader { seq?: number; dur?: number; last?: number; err?: number }
function userdataReply(ref: number, group: number, sub: number, { seq = 0, dur = 0, last = 0, err = 0 }: UdHeader, data: Buffer): Buffer {
  const h = Buffer.alloc(10);
  h[0] = 0x32; h[1] = 0x07; h.writeUInt16BE(ref, 4);
  const p = Buffer.from([0x00, 0x01, 0x12, 0x08, 0x12, 0x80 | group, sub, seq & 0xFF, dur & 0xFF, last, (err >> 8) & 0xFF, err & 0xFF]);
  h.writeUInt16BE(p.length, 6); h.writeUInt16BE(data.length, 8);
  return Buffer.concat([h, p, data]);
}
const udData = (payload: Buffer): Buffer => { const b = Buffer.alloc(4); b[0] = 0xFF; b[1] = 0x09; b.writeUInt16BE(payload.length, 2); return Buffer.concat([b, payload]); };
const UD_NODATA = Buffer.from([0x0A, 0x00, 0x00, 0x00]);

/* ── server ─────────────────────────────────────────────────────────────────────────────── */

/* a request whose sections do not hold what it declares */
class Malformed extends Error {}

/* the smallest PDU a client may negotiate: any less and an SZL data unit (26 bytes of headers) carries next to nothing */
const MIN_PDU = 64;

/* one TCP connection's state */
interface Conn {
  n: number;
  buf: Buffer;
  seg: Buffer[];
  segBytes?: number;
  frags: Map<number, Buffer>;
  pdu: number;
  amq: [number, number];
  cotp: boolean;
  queue: Buffer[];
  busy: boolean;
  held: boolean;
  admit: NodeJS.Timeout | null;
  client: ClientHandle;
  tsap?: string | null;
  rack?: number;
  slot?: number;
  connType?: string;
  srcRef?: number;
  depth: () => number;
}

/* one parsed item spec: where it reads / writes, or the item return code it gets */
interface ItemOk { code?: undefined; area: string; db: number; start: number; bit?: number; len: number; ts: number; count: number; desc: string }
type Item = ItemOk | { code: number; desc: string };
const itemOk = (it: Item): it is ItemOk => !it.code;
const resolvedOk = (r: Resolved): r is Extract<Resolved, { buf: Buffer }> => !r.code;

export interface ServerOptions { port?: number; host?: string | undefined; rejects?: RejectLog; queueMax?: number; admitMs?: number }
export interface S7Status {
  rejectedWrites: RejectStatus;
  requests: { malformed: number; oversize: number; queueFullCloses: number; queueMax: number; admitMs: number };
  connections: Array<{ client: string | null; tsap: string | null | undefined; rack: number | undefined; slot: number | undefined; pdu: number; queued: number; held: boolean }>;
}
export interface S7Server { readonly port: number; memory: Memory; rejects: RejectLog; status(): S7Status; close(): Promise<void> }

export async function startServer(sim: Simulator, { port = Number(process.env['PROTOCOL_PORT'] || 102), host = '0.0.0.0', rejects = new RejectLog(), queueMax = QUEUE_MAX, admitMs = ADMIT_MS }: ServerOptions = {}): Promise<S7Server> {
  const mem = new Memory(sim);
  const stats = { malformed: 0, oversize: 0, queueFullCloses: 0 };
  let server: net.Server | null = null;
  const conns = new Map<net.Socket, Conn>();   /* socket -> state */
  let udSeq = 0;
  let stateSince = Date.now();

  const S = (): S7Settings => (sim.cfg.settings || {}) as S7Settings;
  const family = (): string | number => S().family || '1500';
  const ctl = (id: string): boolean => !!sim.get(id)?.value;                     /* scenario control tags */
  const putGetOn = (): boolean => S().putGet !== false && !ctl('Sim_PutGetBlocked');
  const log = (dir: string, c: Conn | null, summary: string, detail?: string): void => { if (sim.log.on) { sim.log.add({ dir, client: c?.client?.id || null, summary, detail }); } };

  /* keep the memory image in step with the core */
  const onValues = (batch: ValueChange[]): void => { for (const v of batch) { mem.encode(v.id); } };
  const onStructure = (): void => mem.rebuild();
  const onSettings = (): void => mem.rebuild();
  const onRun = (e: RunEvent): void => { stateSince = Date.now(); log('info', null, e.running ? 'CPU mode: RUN' : 'CPU mode: STOP'); };
  sim.on('values', onValues); sim.on('structure', onStructure); sim.on('settings', onSettings); sim.on('run', onRun);
  /* the "wrong slot" scenario control: drop everyone, refuse new connections */
  const onCtl = (batch: ValueChange[]): void => { if (batch.some(v => v.id === 'Sim_WrongSlot' && v.value)) { for (const s of conns.keys()) { s.destroy(); } } };
  sim.on('values', onCtl);

  const szlCtx = (): SzlContext => ({
    family: family(), identity: sim.cfg.device.identity || {}, deviceName: sim.cfg.device.name,
    running: sim.isRunning(), stateSince, maxPdu: Number(S().maxPdu || 480), maxConnections: Number(S().maxConnections || 32),
    refuse: new Set((S().szlRefuse || []).map(x => (typeof x === 'string' ? parseInt(x, 16) : Number(x))))
  });

  /* ── COTP ── */
  function onCR(sock: net.Socket, c: Conn, frame: Buffer): void {
    /* frame: LI, E0, dst-ref (2), src-ref (2), class, params (TLV) */
    const li = frame[0]!;
    const srcRef = frame.readUInt16BE(4);
    const params = frame.subarray(7, 1 + li);
    let calling: Buffer | null = null, called: Buffer | null = null, tpdu: Buffer | null = null;
    for (let i = 0; i + 1 < params.length;) {
      const code = params[i]!, len = params[i + 1]!, val = params.subarray(i + 2, i + 2 + len);
      if (code === 0xC1) { calling = val; } else if (code === 0xC2) { called = val; } else if (code === 0xC0) { tpdu = val; }
      i += 2 + len;
    }
    if (called && !called.length) { called = null; }   /* an empty called-TSAP parameter is no TSAP */
    const hi = called ? called[0]! : 0, lo = called ? called[called.length - 1]! : 0;
    const rack = lo >> 5, slot = lo & 0x1F;
    c.tsap = called ? '0x' + called.toString('hex').toUpperCase() : null;
    c.rack = rack; c.slot = slot; c.connType = CONN_TYPE[hi] || ('0x' + hi.toString(16));
    const allowed = (S().allowedSlots || [0, 1]).map(Number);
    const mode = S().wrongSlot || 'dr';
    const okType = [1, 2, 3].includes(hi);
    const okSlot = !ctl('Sim_WrongSlot') && rack === 0 && (allowed.includes(slot) || mode === 'accept');
    const full = [...conns.values()].filter(x => x.cotp).length >= Number(S().maxConnections || 32);
    if (!okType || !okSlot || full) {
      const why = !okType ? `connection type ${c.connType}` : full ? 'connection limit reached' : `rack ${rack} slot ${slot} (CPU accepts slot ${allowed.join('/')})`;
      log('error', c, `COTP CR refused: ${why}, called TSAP ${String(c.tsap)}`);
      c.client?.error('refused: ' + why);
      if (mode === 'close' && !full) { sock.destroy(); return; }
      /* COTP DR: LI 6, 0x80, dst-ref, src-ref, reason (0x00 not specified) */
      const dr = Buffer.from([0x06, 0x80, 0, 0, 0x00, 0x01, 0x00]); dr.writeUInt16BE(srcRef, 2);
      sock.end(tpkt(dr));
      return;
    }
    c.cotp = true;
    c.srcRef = srcRef;
    /* CC: echo TSAPs and the TPDU size exactly as sent */
    const echo: Buffer[] = [];
    if (tpdu) { echo.push(Buffer.from([0xC0, tpdu.length]), tpdu); }
    if (calling) { echo.push(Buffer.from([0xC1, calling.length]), calling); }
    if (called) { echo.push(Buffer.from([0xC2, called.length]), called); }
    const p = Buffer.concat(echo);
    const cc = Buffer.alloc(7); cc[0] = 6 + p.length; cc[1] = 0xD0; cc.writeUInt16BE(srcRef, 2); cc.writeUInt16BE(0x0001 + (c.n & 0x7FFF), 4); cc[6] = 0x00;
    sock.write(tpkt(Buffer.concat([cc, p])));
    c.client?.update({ info: { tsap: c.tsap, type: c.connType, rack, slot } });
    log('in', c, `COTP CR ${c.connType} rack ${rack} slot ${slot} (TSAP ${String(c.tsap)}) → CC`);
  }

  /* ── S7 dispatch ── */
  async function onS7(sock: net.Socket, c: Conn, pdu: Buffer): Promise<void> {
    if (pdu.length < 10 || pdu[0] !== 0x32) { log('error', c, 'not an S7 PDU, closing', hex(pdu.subarray(0, 32))); sock.destroy(); return; }
    const rosctr = pdu[1]!;
    const ref = pdu.readUInt16BE(4);
    /* ack-data headers (ROSCTR 2 / 3) are 12 bytes; requests are 10 */
    const hl = rosctr === 0x02 || rosctr === 0x03 ? 12 : 10;
    const plen = pdu.length >= hl ? pdu.readUInt16BE(6) : 0, dlen = pdu.length >= hl ? pdu.readUInt16BE(8) : 0;
    const params = pdu.subarray(hl, hl + plen);
    const data = pdu.subarray(hl + plen, hl + plen + dlen);
    c.client?.request();
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().up || sock.destroyed) { return; }
    let reply: Buffer | undefined;
    try {
      if (hl + plen + dlen > pdu.length || (rosctr === 0x01 && plen < 1)) {
        throw new Malformed(`header says ${plen} parameter + ${dlen} data bytes, frame has ${pdu.length - hl}`);
      }
      const func = params[0]!;
      if (rosctr === 0x01 && func !== 0xF0 && pdu.length > c.pdu) {
        stats.oversize++;
        reply = headerError(c, ref, func, 0x85, 0x00, `job of ${pdu.length} bytes exceeds the negotiated PDU ${c.pdu}`);
      } else if (rosctr === 0x01) { reply = job(c, ref, params, data, l.error); } else if (rosctr === 0x07) { reply = userdata(c, ref, params, data, l.error); } else {
        log('error', c, `unsupported ROSCTR 0x${rosctr.toString(16)}`); reply = ackData(ref, Buffer.alloc(0), Buffer.alloc(0), 0x81, 0x04);
      }
    } catch (err) {
      /* a short or inconsistent request: answered, never left to time out (RangeError from a short buffer too) */
      const e = err as Error;
      stats.malformed++;
      const why = 'malformed request: ' + (e instanceof Malformed || e instanceof RangeError ? e.message : 'handler failed: ' + e.message);
      if (!(e instanceof Malformed || e instanceof RangeError)) { console.error(`[${sim.app.id}] S7 handler: ${e.stack || e.message}`); }
      log('error', c, why, hex(pdu.subarray(0, 48)));
      c.client?.error(why);
      reply = rosctr === 0x07 && params.length >= 8
        ? userdataReply(ref, params[5]! & 0x0F, params[6]!, { seq: params[7]!, err: 0x8404 }, UD_NODATA)
        : ackData(ref, Buffer.alloc(0), Buffer.alloc(0), 0x84, 0x04);
    }
    if (reply && !sock.destroyed) { sock.write(dt(reply)); }
  }

  /* the 12-byte item specs a Read / Write Var declares: count byte, then count x 12 bytes */
  function specs(p: Buffer): number {
    const n = p[1]!;
    if (p.length < 2) { throw new Malformed('no item count'); }
    if (n === 0) { throw new Malformed('zero items'); }
    if (p.length < 2 + n * 12) { throw new Malformed(`${n} items declared, parameter section holds ${Math.floor((p.length - 2) / 12)}`); }
    return n;
  }

  function headerError(c: Conn, ref: number, func: number, cls: number, code: number, why: string): Buffer {
    log('error', c, `${why} → header error 0x${cls.toString(16)}${code.toString(16).padStart(2, '0')}`);
    c.client?.error(why);
    return ackData(ref, Buffer.alloc(0), Buffer.alloc(0), cls, code);
  }

  function job(c: Conn, ref: number, p: Buffer, data: Buffer, injectError: boolean): Buffer {
    const func = p[0]!;
    if (func === 0xF0) { return setup(c, ref, p); }
    if (injectError) { return headerError(c, ref, func, 0x85, 0x00, 'injected protocol error'); }
    if (func === 0x04) { return read(c, ref, p); }
    if (func === 0x05) { return write(c, ref, p, data); }
    if ((func === 0x28 || func === 0x29) && family() === '300') {
      const pi = p.toString('latin1');
      if (func === 0x29) { sim.setDevice({ run: 'stop' }); log('in', c, 'PLC STOP (PI 0x29) → CPU STOP'); }
      else if (pi.includes('P_PROGRAM')) { sim.setDevice({ run: 'run' }); log('in', c, 'PLC start (PI 0x28 P_PROGRAM) → CPU RUN'); }
      return ackData(ref, Buffer.from([func]), Buffer.alloc(0));
    }
    return headerError(c, ref, func, 0x81, 0x04, `function 0x${func.toString(16)} not available on this CPU`);
  }

  function setup(c: Conn, ref: number, p: Buffer): Buffer {
    if (p.length < 8) { throw new Malformed(`Setup Communication parameters ${p.length} bytes, need 8`); }
    const amqCaller = p.readUInt16BE(2), amqCallee = p.readUInt16BE(4), pduReq = p.readUInt16BE(6);
    if (pduReq < MIN_PDU) { return headerError(c, ref, 0xF0, 0x85, 0x00, `PDU ${pduReq} requested, at least ${MIN_PDU} needed`); }
    const cap = Number(S().maxPdu || 480), amq = Number(S().amq || 3);
    c.pdu = Math.min(pduReq, cap);
    c.amq = [Math.min(amqCaller, amq), Math.min(amqCallee, amq)];
    const out = Buffer.alloc(8); out[0] = 0xF0; out.writeUInt16BE(c.amq[0], 2); out.writeUInt16BE(c.amq[1], 4); out.writeUInt16BE(c.pdu, 6);
    log('in', c, `Setup Communication: PDU ${pduReq} → ${c.pdu}, AmQ ${amqCaller}/${amqCallee} → ${c.amq.join('/')}`);
    c.client?.update({ info: { pdu: c.pdu, amq: c.amq.join('/') } });
    return ackData(ref, out, Buffer.alloc(0));
  }

  /* Parse one 12-byte item spec. Returns { area, db, start, bit?, len, ts, count, desc } or { code, desc }. */
  function item(spec: Buffer, forWrite: boolean): Item {
    if (spec[0] !== 0x12 || spec[1] !== 0x0A || spec[2] !== 0x10) { return { code: 0x05, desc: 'unsupported item syntax ' + hex(spec.subarray(0, 3)) }; }
    const ts = spec[3]!, count = spec.readUInt16BE(4), db = spec.readUInt16BE(6), code = spec[8]!;
    const addr = (spec[9]! << 16) | (spec[10]! << 8) | spec[11]!;
    let area = AREA_CODE[code];
    const tsn = TS_NAME[ts] || ('ts 0x' + ts.toString(16));
    if (!area) { return { code: 0x0A, desc: `area 0x${code.toString(16)}` }; }
    if (area === 'P') { area = forWrite ? 'Q' : 'I'; }
    const desc = (area === 'DB' ? `DB${db}.` : area) + (ts === 0x01 ? `${addr >> 3}.${addr & 7}` : String(area === 'T' || area === 'C' ? addr : addr >> 3)) + ` ${tsn} x${count}`;
    const elem = ELEM[ts];
    if (!elem) { return { code: 0x06, desc }; }
    if ((area === 'T' || area === 'C') && family() !== '300') { return { code: 0x0A, desc: desc + ' (no T/C on this CPU)' }; }
    if (ts === 0x01) {
      if (count !== 1) { return { code: 0x05, desc }; }
      return { area, db, start: addr >> 3, bit: addr & 7, len: 1, ts, count, desc };
    }
    if (area === 'T' || area === 'C') { return { area, db, start: addr * 2, len: count * 2, ts, count, desc }; }
    if (addr & 7) { return { code: 0x05, desc: desc + ' (bit offset on a byte access)' }; }
    return { area, db, start: addr >> 3, len: count * elem, ts, count, desc };
  }

  const codeText = (x: number): string => (x === 0xFF ? 'OK' : '0x' + x.toString(16).padStart(2, '0'));

  function read(c: Conn, ref: number, p: Buffer): Buffer {
    if (!putGetOn()) { return headerError(c, ref, 0x04, 0x81, 0x04, 'Read Var refused: PUT/GET access not permitted'); }
    const n = specs(p);
    const parts: Buffer[] = [];
    const descs: string[] = [];
    let size = 14;
    for (let i = 0; i < n; i++) {
      const it = item(p.subarray(2 + i * 12, 14 + i * 12), false);
      descs.push(it.desc);
      let body: Buffer;
      if (!itemOk(it)) { body = Buffer.from([it.code, 0x00, 0x00, 0x00]); } else {
        const r = mem.resolve(it.area, it.db, it.start, it.len);
        if (!resolvedOk(r)) { body = Buffer.from([r.code, 0x00, 0x00, 0x00]); } else {
          let bytes = Buffer.from(r.buf.subarray(r.off, r.off + it.len));
          if (it.bit !== undefined) { bytes = Buffer.from([(bytes[0]! >> it.bit) & 1]); }
          const rts = RESP_TS[it.ts]!;
          const h = Buffer.alloc(4); h[0] = 0xFF; h[1] = rts; h.writeUInt16BE(LEN_IN_BYTES.has(rts) ? bytes.length : bytes.length * 8, 2);
          body = Buffer.concat([h, bytes]);
        }
      }
      if (i < n - 1 && body.length % 2) { body = Buffer.concat([body, Buffer.alloc(1)]); }
      parts.push(body); size += body.length;
    }
    const pdu = c.pdu || 240;
    if (size > pdu) { return headerError(c, ref, 0x04, 0x85, 0x00, `Read Var reply ${size} bytes exceeds PDU ${pdu}`); }
    const codes = parts.map(b => b[0]!);
    log('in', c, `Read Var ${n} item${n > 1 ? 's' : ''}: ${descs.join(', ')}`);
    log(codes.every(x => x === 0xFF) ? 'out' : 'error', c, 'Read Var reply: ' + codes.map(codeText).join(' '));
    return ackData(ref, Buffer.from([0x04, n]), Buffer.concat(parts));
  }

  function write(c: Conn, ref: number, p: Buffer, data: Buffer): Buffer {
    if (!putGetOn()) {
      const code = String(S().putGetWriteError || '8104') === '8304' ? [0x83, 0x04] as const : [0x81, 0x04] as const;
      return headerError(c, ref, 0x05, code[0], code[1], 'Write Var refused: PUT/GET access not permitted');
    }
    const n = specs(p);
    /* parse and bounds-check the whole request before touching memory: a malformed one changes nothing */
    const items: Array<{ it: Item; payload: Buffer }> = [];
    let off = 0;
    for (let i = 0; i < n; i++) {
      const it = item(p.subarray(2 + i * 12, 14 + i * 12), true);
      /* data item: reserved (1) | transport size (1) | length (2) | data | pad */
      if (off + 4 > data.length) { throw new Malformed(`data section ends before item ${i + 1} of ${n} (${data.length} bytes)`); }
      const dts = data[off + 1]!, dl = data.readUInt16BE(off + 2);
      const bytes = LEN_IN_BYTES.has(dts) ? dl : Math.ceil(dl / 8);
      if (off + 4 + bytes > data.length) { throw new Malformed(`item ${i + 1} of ${n} declares ${bytes} data bytes, ${data.length - off - 4} present`); }
      items.push({ it, payload: data.subarray(off + 4, off + 4 + bytes) });
      off += 4 + bytes; if (i < n - 1 && bytes % 2) { off++; }
    }
    const codes: number[] = [];
    for (const { it, payload } of items) {
      if (!itemOk(it)) { codes.push(it.code); rejected(c, it.desc, it.code, 'item not accepted'); continue; }
      const expect = it.bit !== undefined ? 1 : it.len;
      if (payload.length !== expect) { codes.push(0x07); rejected(c, it.desc, 0x07, `${payload.length} data bytes for a ${expect}-byte item`); continue; }
      const r = mem.write(it.area, it.db, it.start, Buffer.from(payload), it.bit);
      codes.push(r.code);
      if (r.code !== 0xFF) { rejected(c, it.desc, r.code, r.why); }
    }
    log('in', c, `Write Var ${n} item${n > 1 ? 's' : ''}: ${items.map(x => x.it.desc).join(', ')}`);
    log(codes.every(x => x === 0xFF) ? 'out' : 'error', c, 'Write Var reply: ' + codes.map(codeText).join(' '));
    return ackData(ref, Buffer.from([0x05, n]), Buffer.from(codes));
  }

  /* a refused write item: counted per address, console warning rate-limited */
  function rejected(_c: Conn, desc: string, code: number, why: string | undefined): void {
    rejects.add('S7comm', desc, `0x${code.toString(16).padStart(2, '0')} ${why || ''}`.trim());
  }

  /* ── userdata ── */
  function userdata(c: Conn, ref: number, p: Buffer, data: Buffer, injectError: boolean): Buffer {
    /* params: 00 01 12 len method type|group sub seq [dur last err(2)] */
    if (p.length < 8) { throw new Malformed(`userdata parameters ${p.length} bytes, need 8`); }
    const method = p[4]!, tg = p[5]!, group = tg & 0x0F, sub = p[6]!, seq = p[7]!;
    if (injectError) { return userdataReply(ref, group, sub, { seq, err: 0x8500 }, UD_NODATA); }
    if (group === 4 && sub === 0x01) {
      /* follow-up for a fragmented list: method 0x12, the data-unit reference we handed out */
      if (method === 0x12 && p.length >= 12) { return szlNext(c, ref, seq); }
      if (data.length < 8) { throw new Malformed(`Read SZL data ${data.length} bytes, need 8`); }
      const id = data.readUInt16BE(4), index = data.readUInt16BE(6);
      const r = buildSzl(id, index, szlCtx());
      const tag = `Read SZL 0x${id.toString(16).padStart(4, '0')} index 0x${index.toString(16).padStart(4, '0')}`;
      if (!Buffer.isBuffer(r)) { log('error', c, `${tag} → error 0x${r.error.toString(16)}`); return userdataReply(ref, 4, 1, { seq, err: r.error }, UD_NODATA); }
      log('in', c, `${tag} (${r.length} bytes)`);
      return szlSend(c, ref, r);
    }
    if (group === 7 && sub === 0x01 && family() === '300') {
      const d = Buffer.concat([Buffer.from([0x00, new Date().getUTCFullYear() >= 2000 ? 0x20 : 0x19]), dtBytes(Date.now())]);
      log('in', c, 'Read clock');
      return userdataReply(ref, 7, 1, { seq }, udData(d));
    }
    log('error', c, `userdata group ${group} sub ${sub} not available on this CPU`);
    return userdataReply(ref, group, sub, { seq, err: 0x8104 }, UD_NODATA);
  }

  /* Send an SZL, split into PDU-sized data units. Non-final units: dur ≠ 0, last = 1 (Snap7 loops on dur, python-snap7 on last). */
  function szlSend(c: Conn, ref: number, payload: Buffer): Buffer {
    const max = (c.pdu || 240) - 26;   /* userdata header 10 + params 12 + data header 4 */
    if (payload.length <= max) { return userdataReply(ref, 4, 1, { seq: 0 }, udData(payload)); }
    const id = ((++udSeq) % 250) + 1;
    c.frags.set(id, payload.subarray(max));
    log('out', c, `SZL reply fragmented: ${payload.length} bytes in units of ${max}`);
    return userdataReply(ref, 4, 1, { seq: id, dur: id, last: 1 }, udData(payload.subarray(0, max)));
  }
  function szlNext(c: Conn, ref: number, id: number): Buffer {
    const rest = c.frags.get(id);
    if (!rest) { return userdataReply(ref, 4, 1, { seq: id, err: 0xD406 }, UD_NODATA); }
    const max = (c.pdu || 240) - 26;
    if (rest.length <= max) { c.frags.delete(id); return userdataReply(ref, 4, 1, { seq: id }, udData(rest)); }
    c.frags.set(id, rest.subarray(max));
    return userdataReply(ref, 4, 1, { seq: id, dur: id, last: 1 }, udData(rest.subarray(0, max)));
  }

  /* ── sockets ── */
  let nconn = 0;
  const onConnection = (sock: net.Socket): void => {
    const l = sim.link();
    if (!l.accept) { sock.destroy(); return; }
    sock.setNoDelay(true);
    keepAlive(sock);
    const c: Conn = {
      n: ++nconn, buf: Buffer.alloc(0), seg: [], frags: new Map(), pdu: 240, amq: [1, 1], cotp: false, queue: [], busy: false, held: false, admit: null,
      client: sim.clients.add({ protocol: 'S7comm', remote: `${sock.remoteAddress}:${sock.remotePort}`, kick: () => sock.destroy() }),
      depth: () => c.queue.length + (c.busy ? 1 : 0)
    };
    conns.set(sock, c);
    /* jobs run one at a time, in order; at most queueMax wait. A full queue stops reading the socket */
    const pump = (): void => {
      if (c.busy || !c.queue.length || sock.destroyed) { return; }
      c.busy = true;
      const pdu = c.queue.shift()!;
      onS7(sock, c, pdu).catch((e: unknown) => { log('error', c, 'handler failed: ' + (e as Error).message); }).finally(() => {
        c.busy = false;
        if (c.held && c.queue.length < queueMax) {
          c.held = false; clearTimeout(c.admit ?? undefined); c.admit = null;
          sock.resume(); parse();
        }
        pump();
      });
    };
    const enqueue = (pdu: Buffer): void => {
      c.queue.push(pdu);
      if (c.queue.length >= queueMax && !c.held) {
        c.held = true; sock.pause();
        c.admit = setTimeout(() => {
          if (!c.held || sock.destroyed) { return; }
          stats.queueFullCloses++;
          const why = `request queue full (${queueMax} jobs) for ${admitMs} ms, closing`;
          log('error', c, why); c.client?.error(why);
          console.warn(`[${sim.app.id}] S7comm ${sock.remoteAddress}:${sock.remotePort}: ${why}`);
          sock.destroy();
        }, admitMs);
      }
      pump();
    };
    const parse = (): void => {
      while (c.buf.length >= 4 && !c.held) {
        if (c.buf[0] !== 0x03) { log('error', c, 'bad TPKT version, closing'); sock.destroy(); return; }
        const len = c.buf.readUInt16BE(2);
        if (len < 7) { sock.destroy(); return; }
        if (c.buf.length < len) { break; }
        const frame = c.buf.subarray(4, len);
        c.buf = c.buf.subarray(len);
        const type = frame[1]! & 0xF0;
        if (type === 0xE0) {
          /* a connect request shorter than its fixed part, or one that fails to parse, closes that socket only */
          if (frame.length < 7) { sock.destroy(); return; }
          try { onCR(sock, c, frame); } catch (e) { log('error', c, 'bad connect request, closing: ' + (e as Error).message); sock.destroy(); return; }
          continue;
        }
        if (type === 0x80) { sock.end(); return; }                     /* DR from the client */
        if (type === 0xF0) {
          if (!c.cotp) { sock.destroy(); return; }
          c.seg.push(frame.subarray(1 + frame[0]!));
          c.segBytes = (c.segBytes || 0) + frame.length;
          if (c.segBytes > 65536) { log('error', c, 'S7 PDU larger than 64 KB, closing'); sock.destroy(); return; }   /* segments without an end */
          if (frame[2]! & 0x80) {                                         /* EOT: the S7 PDU is complete */
            const pdu = Buffer.concat(c.seg); c.seg = []; c.segBytes = 0;
            enqueue(pdu);
          }
        }
      }
    };
    sock.on('data', (d: Buffer) => {
      c.buf = c.buf.length ? Buffer.concat([c.buf, d]) : d;
      parse();
    });
    const done = (): void => { clearTimeout(c.admit ?? undefined); c.queue.length = 0; if (conns.delete(sock)) { c.client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  };

  const listen = (): Promise<void> => new Promise((res, rej) => {
    const srv = net.createServer(onConnection);
    server = srv;
    srv.once('error', e => { server = null; rej(e); });
    srv.listen(port, host, () => { port = (srv.address() as AddressInfo).port; res(); });
  });
  const closeAll = (): Promise<void> => new Promise(res => {
    for (const s of conns.keys()) { s.destroy(); }
    if (!server) { res(); return; }
    const s = server; server = null; s.close(() => res());
  });

  const applyLink = async (): Promise<void> => {
    const l = sim.link();
    if (!l.powered) { if (server) { await closeAll(); log('info', null, 'power off: port closed'); } return; }
    if (!server) { await listen(); log('info', null, 'power on: listening on ' + port); }
    if (!l.up) { for (const s of conns.keys()) { s.destroy(); } }
  };
  /* link changes one at a time; a port taken while the power was off is tried again until it is free */
  let linkWork = Promise.resolve();
  let retry: NodeJS.Timeout | undefined;
  const onLink = (): void => {
    clearTimeout(retry);
    linkWork = linkWork.then(applyLink).catch((e: unknown) => {
      log('error', null, `cannot listen on ${port}: ${(e as Error).message}; trying again`);
      clearTimeout(retry);
      retry = setTimeout(onLink, 2000);
    });
  };
  sim.on('link', onLink);

  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] S7comm (${family()}) on tcp://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  return {
    get port() { return port; },
    memory: mem,
    rejects,
    /* GET /api/s7/status */
    status: () => ({
      rejectedWrites: rejects.status(),
      requests: { ...stats, queueMax, admitMs },
      connections: [...conns.values()].filter(c => c.cotp).map(c => ({ client: c.client?.id || null, tsap: c.tsap, rack: c.rack, slot: c.slot, pdu: c.pdu, queued: c.depth(), held: c.held }))
    }),
    close: async () => {
      rejects.close();
      sim.off('link', onLink); sim.off('values', onValues); sim.off('values', onCtl); sim.off('structure', onStructure); sim.off('settings', onSettings); sim.off('run', onRun);
      clearTimeout(retry); await linkWork; clearTimeout(retry);
      await closeAll();
    }
  };
}
