/*
 * Modbus TCP server: the pod's EPMS / BMS integration gateway (PROTOCOL.md §3).
 *
 *   unit 0, 1, 255   consolidated map: every asset block at its base address (what the Fuuz driver reads:
 *                    it always sends unit id 1)
 *   unit 11, 12 …    one asset each (points.ts BLOCKS[].unit), its block rebased to address 0
 *   other units      no reply (a gateway with nothing behind that unit id; clients time out)
 *
 *   FC 03 holding registers: setpoints / commands at 1000+ (every unit)    FC 06 / 16 write them
 *   FC 04 input registers: telemetry                                       anything else: exception 01
 * Exceptions: 02 address not mapped (settings.unmapped = 'exception', else unmapped words read 0),
 * 03 bad quantity or a written value outside the setpoint's range, 04 injected device failure.
 * Values: int16 / uint16 × scale, uint32 high word first; bad quality reads 0x8000 (int16) / 0xFFFF.
 * The FC 3/4 quantity and the FC 16 quantity / byte count are checked by schemas.ts.
 */
import net from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { followLink, keepAlive, requestQueue } from '@fuuz-sims/sdk';
import type { ClientHandle, Simulator, Tag } from '@fuuz-sims/sdk';
import { BLOCKS, CONSOLIDATED_UNITS, HOLDING_BASE } from '../points.ts';
import type { Block } from '../points.ts';
import { readQuantityError, writeMultipleError } from '../schemas.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const FC_NAMES: Readonly<Record<number, string>> = { 3: 'Read Holding Registers', 4: 'Read Input Registers', 6: 'Write Single Register', 16: 'Write Multiple Registers' };

export class ModbusError extends Error {
  code: number;
  constructor(code: number, msg: string) { super(msg); this.code = code; }
}

/* an exception PDU carries why it was sent (for the protocol log) */
type Pdu = Buffer & { why?: string };
export interface WordRef { tag: Tag; word: number }
export interface UnitMaps { ir: Map<number, WordRef>; hr: Map<number, WordRef> }

/* word maps per unit: Map(address -> { tag, word }) for input and holding registers */
export function buildMaps(sim: Simulator): Map<number, UnitMaps> {
  const tags = sim.tags().filter(t => t.address && (t.address['table'] === 'inputRegister' || t.address['table'] === 'holdingRegister'));
  const blockOfUnit = new Map<number, Block>(BLOCKS.map(b => [b.unit, b]));
  const wordsOf = (t: Tag) => (t.address['format'] === 'uint32' ? 2 : 1);
  const maps = new Map<number, UnitMaps>();
  const mk = (unit: number): UnitMaps => {
    const ir = new Map<number, WordRef>(), hr = new Map<number, WordRef>();
    const b = blockOfUnit.get(unit);
    for (const t of tags) {
      const a = Number(t.address['address']);
      const target = t.address['table'] === 'holdingRegister' ? hr : ir;
      let at: number;
      if (t.address['table'] === 'holdingRegister') { at = a; }
      else if (CONSOLIDATED_UNITS.includes(unit)) { at = a; }
      else if (b && a >= b.base && a < b.base + 100 && t.id.startsWith(b.prefix)) { at = a - b.base; }
      else { continue; }
      for (let w = 0; w < wordsOf(t); w++) { target.set(at + w, { tag: t, word: w }); }
    }
    return { ir, hr };
  };
  for (const u of [...CONSOLIDATED_UNITS, ...BLOCKS.map(b => b.unit)]) { maps.set(u, mk(u)); }
  return maps;
}

export function encode(t: Tag, value: unknown, quality: unknown): number[] {
  const f = t.address['format'] || 'int16', sc = Number(t.address['scale']) || 1;
  if (quality === 'bad' || !Number.isFinite(Number(value))) { return f === 'uint32' ? [0xFFFF, 0xFFFF] : f === 'int16' ? [0x8000] : [0xFFFF]; }
  const x = Math.round(Number(value) * sc);
  if (f === 'uint32') { const u = Math.min(0xFFFFFFFF, Math.max(0, x)) >>> 0; return [u >>> 16, u & 0xFFFF]; }
  if (f === 'uint16') { return [Math.min(0xFFFF, Math.max(0, x))]; }
  return [Math.min(32767, Math.max(-32767, x)) & 0xFFFF];
}
export function decode(t: Tag, words: readonly number[]): number {
  const f = t.address['format'] || 'int16', sc = Number(t.address['scale']) || 1;
  if (f === 'uint32') { return (words[0]! * 65536 + words[1]!) / sc; }   /* NaN when one word is missing */
  const w = words[0]!;
  return (f === 'int16' && w > 32767 ? w - 65536 : w) / sc;
}

export interface ModbusServer { readonly port: number; close(): Promise<void> }

export async function startServer(sim: Simulator, { port = +(process.env['PROTOCOL_PORT'] || 502), host = '0.0.0.0' }: { port?: number; host?: string } = {}): Promise<ModbusServer> {
  let maps = buildMaps(sim);
  let server: Server | null = null;
  const conns = new Map<Socket, ClientHandle>();
  const settings = (): Record<string, unknown> => ({ unmapped: 'zero', maxConnections: 16, ...(sim.cfg.settings || {}) });
  const onStructure = () => { maps = buildMaps(sim); };
  sim.on('structure', onStructure);

  function readWords(map: Map<number, WordRef>, start: number, qty: number): number[] {
    const out: number[] = [];
    const strict = settings()['unmapped'] === 'exception';
    let last: Tag | null = null, enc: number[] = [];
    for (let a = start; a < start + qty; a++) {
      const m = map.get(a);
      if (!m) { if (strict) { throw new ModbusError(2, 'address ' + a + ' not mapped'); } out.push(0); continue; }
      if (m.tag !== last) { const v = sim.get(m.tag.id); enc = encode(m.tag, v?.value, v?.quality); last = m.tag; }
      out.push(enc[m.word] ?? 0);
    }
    return out;
  }
  function writeWords(map: Map<number, WordRef>, start: number, words: readonly number[]): void {
    /* group the words per tag; a uint32 needs both words in one request */
    const touched = new Map<Tag, number[]>();
    words.forEach((w, i) => {
      const m = map.get(start + i);
      if (!m) { throw new ModbusError(2, 'address ' + (start + i) + ' not a setpoint'); }
      const e = touched.get(m.tag) || [];
      e[m.word] = w; touched.set(m.tag, e);
    });
    /* every value is checked before the first is written: a refused request changes nothing */
    const writes = [...touched].map(([t, ws]): [Tag, number] => {
      const v = decode(t, ws);
      if (!Number.isFinite(v)) { throw new ModbusError(3, `${t.id} needs both of its registers`); }
      if (!t.writable) { throw new ModbusError(2, `${t.id} is read-only`); }
      const r = t.range || {};
      if ((r.min != null && v < (r.min as number)) || (r.max != null && v > (r.max as number))) { throw new ModbusError(3, `${t.id} = ${v} outside ${r.min}..${r.max}`); }
      return [t, v];
    });
    for (const [t, v] of writes) { sim.write(t.id, v, 'client'); }
  }

  async function handle(client: ClientHandle, unit: number, pdu: Buffer): Promise<Pdu | null> {
    const map = maps.get(unit);
    if (!map) { if (sim.log.on) { sim.log.add({ dir: 'error', client: client.id, summary: `unit ${unit}: nothing behind this unit id, no reply` }); } return null; }
    const fc = pdu.readUInt8(0);
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().up) { return null; }
    if (l.error) { return exc(fc, 4, 'injected device failure'); }
    try {
      switch (fc) {
        case 3: case 4: {
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3);
          const bad = readQuantityError(qty);
          if (bad) { return exc(fc, 3, bad); }
          if (start + qty > 65536) { return exc(fc, 2, 'beyond 65535'); }
          const words = readWords(fc === 3 ? map.hr : map.ir, start, qty);
          const out = Buffer.alloc(2 + qty * 2);
          out[0] = fc; out[1] = qty * 2;
          words.forEach((w, i) => out.writeUInt16BE(w & 0xFFFF, 2 + i * 2));
          return out;
        }
        case 6: {
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          writeWords(map.hr, pdu.readUInt16BE(1), [pdu.readUInt16BE(3)]);
          return pdu.subarray(0, 5);
        }
        case 16: {
          if (pdu.length < 6) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3), n = pdu.readUInt8(5);
          const bad = writeMultipleError({ qty, byteCount: n, pduLength: pdu.length });
          if (bad) { return exc(fc, 3, bad); }
          writeWords(map.hr, start, Array.from({ length: qty }, (_, i) => pdu.readUInt16BE(6 + i * 2)));
          return pdu.subarray(0, 5);
        }
        default: return exc(fc, 1, 'function not supported');
      }
    } catch (e) {
      if (e instanceof ModbusError) { return exc(fc, e.code, e.message); }
      const err = e as Error & { status?: number };
      if (err.status === 403) { return exc(fc, 2, err.message); }
      if (err.status === 400) { return exc(fc, 3, err.message); }
      sim.log.add({ dir: 'error', client: client.id, summary: 'internal error: ' + err.message });
      return exc(fc, 4, err.message);
    }
    function exc(f: number, code: number, why: string): Pdu {
      client.error(`exception ${String(code).padStart(2, '0')} on FC${f}: ${why}`);
      const b: Pdu = Buffer.from([(f | 0x80) & 0xFF, code]); b.why = why; return b;
    }
  }

  function onConnection(sock: Socket): void {
    if (!sim.link().accept) { sock.destroy(); return; }
    const max = Math.max(1, Number(settings()['maxConnections']) || 16);
    if (conns.size >= max) { sim.log.add({ dir: 'info', summary: `connection limit ${max}: refused ${sock.remoteAddress}` }); sock.destroy(); return; }
    const client = sim.clients.add({ protocol: 'Modbus TCP', remote: `${sock.remoteAddress}:${sock.remotePort}`, info: {}, kick: () => sock.destroy() });
    conns.set(sock, client);
    keepAlive(sock);
    let buf = Buffer.alloc(0);
    const push = requestQueue(sock, e => sim.log.add({ dir: 'error', client: client.id, summary: e.message }));
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 7) {
        const tid = buf.readUInt16BE(0), pid = buf.readUInt16BE(2), len = buf.readUInt16BE(4);
        if (pid !== 0 || len < 2 || len > 254) { sim.log.add({ dir: 'error', client: client.id, summary: `bad MBAP (protocol ${pid}, length ${len}): closing` }); sock.destroy(); return; }
        if (buf.length < 6 + len) { break; }
        const unit = buf.readUInt8(6);
        const pdu = Buffer.from(buf.subarray(7, 6 + len));
        buf = buf.subarray(6 + len);
        push(async () => {
          client.request();
          client.update({ info: { unit } });
          const a = pdu.length >= 5 ? pdu.readUInt16BE(1) : 0, q = pdu.length >= 5 ? pdu.readUInt16BE(3) : 0;
          const summary = `unit ${unit} FC${pdu[0]} ${FC_NAMES[pdu[0] as number] || ''} @${a} ${pdu[0] === 6 ? '= ' + q : 'x' + q}`;
          if (sim.log.on) { sim.log.add({ dir: 'in', client: client.id, summary: `tid ${tid} ${summary}` }); }
          const out = await handle(client, unit, pdu);
          if (!out || sock.destroyed) { return; }
          const head = Buffer.alloc(7);
          head.writeUInt16BE(tid, 0); head.writeUInt16BE(0, 2); head.writeUInt16BE(out.length + 1, 4); head[6] = unit;
          sock.write(Buffer.concat([head, out]));
          if (sim.log.on) { const isExc = out.readUInt8(0) & 0x80; sim.log.add({ dir: isExc ? 'error' : 'out', client: client.id, summary: isExc ? `exception ${String(out[1]).padStart(2, '0')} (${out.why || ''}) for ${summary}` : `OK ${summary}` }); }
        });
      }
    });
    const done = () => { if (conns.delete(sock)) { client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  }

  const listen = () => new Promise<void>((res, rej) => {
    const srv = net.createServer(onConnection);
    server = srv;
    srv.once('error', e => { server = null; rej(e); });
    srv.listen(port, host, () => { port = (srv.address() as AddressInfo).port; res(); });
  });
  const close = () => new Promise<void>(res => {
    for (const s of conns.keys()) { s.destroy(); }
    if (!server) { return res(); }
    const s = server; server = null;
    s.close(() => res());
  });
  const applyLink = async () => {
    const l = sim.link();
    if (!l.powered) { if (server) { await close(); sim.log.add({ dir: 'info', summary: 'power off: Modbus port closed' }); } return; }
    if (!server) { await listen(); sim.log.add({ dir: 'info', summary: 'power on: Modbus listening on ' + port }); }
    if (!l.up) { for (const s of conns.keys()) { s.destroy(); } }
  };
  const link = followLink(sim, 'Modbus', applyLink);
  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] Modbus TCP on ${host}:${port} (units ${CONSOLIDATED_UNITS.join('/')} consolidated, ${BLOCKS.map(b => b.unit).join(', ')} per asset; setpoints at ${HOLDING_BASE}+)`);
  return { get port() { return port; }, close: async () => { sim.off('structure', onStructure); await link.stop(); await close(); } };
}
