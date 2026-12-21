/*
 * Modbus TCP server of the controller (PROTOCOL.md §3). It behaves like a server written in the PLC
 * program, not a protocol stack:
 *
 *   FC 03 / 06 / 16   holding register n   = D n (DM Area word)
 *   FC 01 / 05 / 15   coil n               = W (n div 16) bit (n mod 16) (Work Area bit)
 *   FC 02 / 04        exception 01, unless settings.inputTables = 'mirror' (then discrete = W bits,
 *                     input registers = D words, read-only)
 *   other FCs         exception 01 Illegal Function
 *   beyond the area   exception 02 Illegal Data Address (D / W area size from the persona)
 *   bad quantity      exception 03 Illegal Data Value (Modbus protocol limits)
 *   32-bit values     lower word at the lower register
 *   unit id           any unit id is answered and echoed ('any'), or only settings.unitId
 *   connections       settings.maxConnections server instances; further connections are refused
 *   PROGRAM mode / major fault: the user program does not run, so requests get NO reply
 *                     (settings.whenStopped = 'silent'; 'serve' answers anyway)
 *   settings.modbus = false: no listener
 *
 * settings.serverFb = 'CP2E003' (the CP2E preset): a fixed server function block.
 *   Only FC 01 / 03 / 06 / 0F / 10 (FC 05 gets exception 01), coils 0-2047 = W0.00-W127.15,
 *   holding registers 0-14999 = D0-D14999, exception 02 for a bad start address and 03 when
 *   start + quantity runs past the end.
 *
 * Faults like every app: power off closes the port, comm loss / flap drop connections, refuse,
 * latency per request, protocol error → exception 04.
 *
 * The FC 05 coil value and the FC 15 / 16 quantity and byte count are decoded by src/schemas.ts;
 * the framing and the per-register work stay plain TypeScript.
 */
import net from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import type { ClientHandle, Simulator } from '@fuuz-sims/sdk';
import { CjMemory, ModbusError } from '../omron/memory.ts';
import type { MemorySettings, WriteResult } from '../omron/memory.ts';
import { decodeCoilValue, writeMultipleOk } from '../schemas.ts';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const FC_NAMES: Readonly<Record<number, string>> = { 1: 'Read Coils', 2: 'Read Discrete Inputs', 3: 'Read Holding Registers', 4: 'Read Input Registers', 5: 'Write Single Coil', 6: 'Write Single Register', 15: 'Write Multiple Coils', 16: 'Write Multiple Registers' };
export const LIMITS = { readBits: 2000, readWords: 125, writeBits: 1968, writeWords: 123 };

/* serverFb CP2E003: served function codes and address ranges */
export const CP2E003 = { fcs: [1, 3, 6, 15, 16], coils: 2048, registers: 15000 };
const FB_LIMITS: Readonly<Record<number, number>> = { 1: LIMITS.readBits, 3: LIMITS.readWords, 6: 1, 15: LIMITS.writeBits, 16: LIMITS.writeWords };

export const modbusEnabled = (s: { modbus?: unknown } | null | undefined): boolean => s?.modbus !== false && s?.modbus !== 'false';

/* the settings the server reads (the live ones over the defaults; numbers may be numeric strings) */
export interface ModbusSettings extends MemorySettings {
  modbus?: unknown; unitIdPolicy?: unknown; unitId?: unknown; whenStopped?: unknown; inputTables?: unknown; serverFb?: unknown; maxConnections?: unknown;
}
export interface ModbusOptions { port?: number | undefined; host?: string | undefined }
export interface ModbusServer { readonly port: number; readonly running: boolean; readonly memory: CjMemory; close(): Promise<void> }

/* an exception PDU carries the reason for the log */
type Pdu = Buffer & { why?: string };

export async function startModbus(sim: Simulator, settings: () => ModbusSettings, { port = 502, host = '0.0.0.0' }: ModbusOptions = {}): Promise<ModbusServer> {
  const mem = new CjMemory(sim, settings);
  let server: Server | null = null;
  const conns = new Map<Socket, ClientHandle>();

  const onStructure = () => mem.rebuild();
  const onSettings = () => { mem.rebuild(); reconcile(); };
  sim.on('structure', onStructure);
  sim.on('settings', onSettings);

  const describe = (fc: number | undefined, pdu: Buffer): string => {
    if (pdu.length < 5) { return `FC${fc}`; }
    const a = pdu.readUInt16BE(1), q = pdu.readUInt16BE(3);
    if (fc === undefined) { return `FC${fc}`; }
    if (fc <= 4) { return `FC${fc} ${FC_NAMES[fc]} ${fc === 1 || fc === 2 ? 'W' + (a >> 4) + '.' + String(a & 15).padStart(2, '0') : 'D' + a} x${q}`; }
    if (fc === 15 || fc === 16) { return `FC${fc} ${FC_NAMES[fc]} ${fc === 15 ? 'W' + (a >> 4) + '.' + String(a & 15).padStart(2, '0') : 'D' + a} x${q}`; }
    if (fc === 5) { return `FC5 Write Single Coil W${a >> 4}.${String(a & 15).padStart(2, '0')} = ${q === 0xFF00 ? 'ON' : q === 0 ? 'OFF' : '0x' + q.toString(16)}`; }
    if (fc === 6) { return `FC6 Write Single Register D${a} = ${q}`; }
    return `FC${fc}`;
  };

  async function handle(client: ClientHandle, unit: number, pdu: Buffer): Promise<Pdu | null> {
    const s = settings();
    const fc = pdu.readUInt8(0);
    if (s.unitIdPolicy === 'strict' && unit !== Number(s.unitId)) { return null; }
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().up) { return null; }
    if (!sim.link().running && s.whenStopped !== 'serve') {
      if (sim.log.on) { sim.log.add({ dir: 'info', client: client.id, summary: `no reply: user program not executing (${describe(fc, pdu)})` }); }
      return null;
    }
    if (l.error) { return exc(fc, 4, 'injected device failure'); }
    const mirror = s.inputTables === 'mirror';
    const fb = s.serverFb === 'CP2E003' ? CP2E003 : null;
    if (fb) {
      if (!fb.fcs.includes(fc)) { return exc(fc, 1, 'function code not served by the CP2E003 server FB'); }
      if (pdu.length >= 5) {
        const bits = fc === 1 || fc === 15, end = bits ? fb.coils : fb.registers;
        const start = pdu.readUInt16BE(1), qty = fc === 6 ? 1 : pdu.readUInt16BE(3);
        const lim = FB_LIMITS[fc] as number;
        if (start >= end) { return exc(fc, 2, `start ${start} beyond ${bits ? 'W127.15' : 'D14999'}`); }
        if (qty >= 1 && qty <= lim && start + qty > end) { return exc(fc, 3, `start + quantity past ${bits ? 'W127.15' : 'D14999'}`); }
      }
    }
    try {
      switch (fc) {
        case 1: case 2: {
          if (fc === 2 && !mirror) { return exc(fc, 1, 'discrete inputs not served'); }
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3);
          if (qty < 1 || qty > LIMITS.readBits) { return exc(fc, 3, 'quantity ' + qty); }
          const bits = mem.readBits('W', start, qty);
          const out = Buffer.alloc(2 + Math.ceil(qty / 8));
          out[0] = fc; out[1] = Math.ceil(qty / 8);
          bits.forEach((b, i) => { if (b) { out[2 + (i >> 3)]! |= 1 << (i & 7); } });
          return out;
        }
        case 3: case 4: {
          if (fc === 4 && !mirror) { return exc(fc, 1, 'input registers not served'); }
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3);
          if (qty < 1 || qty > LIMITS.readWords) { return exc(fc, 3, 'quantity ' + qty); }
          const words = mem.readWords('D', start, qty);
          const out = Buffer.alloc(2 + qty * 2);
          out[0] = fc; out[1] = qty * 2;
          words.forEach((w, i) => out.writeUInt16BE(w & 0xFFFF, 2 + i * 2));
          return out;
        }
        case 5: {
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          const a = pdu.readUInt16BE(1);
          const v = decodeCoilValue(pdu.readUInt16BE(3));
          if (!v.ok) { return exc(fc, 3, v.error); }
          note(client, mem.writeBits('W', a, [v.value]));
          return pdu.subarray(0, 5);
        }
        case 6: {
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          note(client, mem.writeWords('D', pdu.readUInt16BE(1), [pdu.readUInt16BE(3)]));
          return pdu.subarray(0, 5);
        }
        case 15: {
          if (pdu.length < 6) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3), n = pdu.readUInt8(5);
          if (!writeMultipleOk({ qty, byteCount: n, pduLength: pdu.length, limit: LIMITS.writeBits, bits: true })) { return exc(fc, 3, 'bad quantity / byte count'); }
          note(client, mem.writeBits('W', start, Array.from({ length: qty }, (_, i) => !!((pdu[6 + (i >> 3)] ?? 0) & (1 << (i & 7))))));
          return pdu.subarray(0, 5);
        }
        case 16: {
          if (pdu.length < 6) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3), n = pdu.readUInt8(5);
          if (!writeMultipleOk({ qty, byteCount: n, pduLength: pdu.length, limit: LIMITS.writeWords, bits: false })) { return exc(fc, 3, 'bad quantity / byte count'); }
          note(client, mem.writeWords('D', start, Array.from({ length: qty }, (_, i) => pdu.readUInt16BE(6 + i * 2))));
          return pdu.subarray(0, 5);
        }
        default: return exc(fc, 1, 'function code not supported');
      }
    } catch (e) {
      if (e instanceof ModbusError) { return exc(fc, e.code, e.message); }
      const m = (e as Error).message;
      sim.log.add({ dir: 'error', client: client.id, summary: 'internal error: ' + m });
      return exc(fc, 4, m);
    }

    function exc(f: number, code: number, why: string): Pdu {
      client.error(`exception ${String(code).padStart(2, '0')} on FC${f}: ${why}`);
      const b: Pdu = Buffer.from([(f | 0x80) & 0xFF, code]);
      b.why = why;
      return b;
    }
  }

  function note(client: ClientHandle, r: WriteResult): void {
    if (r.ignored.length && sim.log.on) { sim.log.add({ dir: 'info', client: client.id, summary: `write to program output(s) ${r.ignored.join(', ')}: overwritten by the next scan` }); }
  }

  function onConnection(sock: Socket): void {
    const l = sim.link();
    const max = Math.max(1, Number(settings().maxConnections) || 4);
    if (!l.accept || conns.size >= max) {
      if (l.accept) { sim.log.add({ dir: 'info', summary: `connection from ${sock.remoteAddress} refused: all ${max} server instances busy` }); }
      sock.destroy(); return;
    }
    const client = sim.clients.add({ protocol: 'Modbus TCP', remote: `${sock.remoteAddress}:${sock.remotePort}`, info: {}, kick: () => sock.destroy() });
    conns.set(sock, client);
    sock.setNoDelay(true);
    let buf = Buffer.alloc(0);
    let chain: Promise<void> = Promise.resolve();
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 7) {
        const tid = buf.readUInt16BE(0), pid = buf.readUInt16BE(2), len = buf.readUInt16BE(4);
        if (pid !== 0 || len < 2 || len > 254) { sim.log.add({ dir: 'error', client: client.id, summary: `bad MBAP (protocol ${pid}, length ${len}): closing` }); sock.destroy(); return; }
        if (buf.length < 6 + len) { break; }
        const unit = buf.readUInt8(6);
        const pdu = Buffer.from(buf.subarray(7, 6 + len));
        buf = buf.subarray(6 + len);
        chain = chain.then(async () => {
          client.request();
          client.update({ info: { unit } });
          const summary = describe(pdu[0], pdu);
          if (sim.log.on) { sim.log.add({ dir: 'in', client: client.id, summary: `unit ${unit} tid ${tid} ${summary}` }); }
          const out = await handle(client, unit, pdu);
          if (!out || sock.destroyed) { return; }
          const head = Buffer.alloc(7);
          head.writeUInt16BE(tid, 0); head.writeUInt16BE(0, 2); head.writeUInt16BE(out.length + 1, 4); head[6] = unit;
          sock.write(Buffer.concat([head, out]));
          if (sim.log.on) {
            const isExc = (out[0] ?? 0) & 0x80;
            sim.log.add({ dir: isExc ? 'error' : 'out', client: client.id, summary: isExc ? `exception ${String(out[1]).padStart(2, '0')} (${out.why || ''}) for ${summary}` : `OK ${summary}`, detail: out.subarray(0, 64).toString('hex') });
          }
        }).catch((e: Error) => sim.log.add({ dir: 'error', client: client.id, summary: e.message }));
      }
    });
    const done = () => { if (conns.delete(sock)) { client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  }

  const listen = () => new Promise<void>((res, rej) => {
    const srv = net.createServer(onConnection);
    srv.once('error', rej);
    srv.listen(port, host, () => { port = (srv.address() as AddressInfo).port; server = srv; res(); });
  });
  const close = () => new Promise<void>(res => {
    for (const s of conns.keys()) { s.destroy(); }
    if (!server) { return res(); }
    const s = server; server = null;
    s.close(() => res());
  });

  let queue: Promise<unknown> = Promise.resolve();
  const serial = (fn: () => unknown): Promise<unknown> => { queue = queue.then(fn).catch((e: Error) => sim.log.add({ dir: 'error', summary: 'Modbus server: ' + e.message })); return queue; };
  const wanted = () => sim.link().powered && modbusEnabled(settings());
  const reconcile = () => serial(async () => {
    if (!wanted()) { if (server) { await close(); sim.log.add({ dir: 'info', summary: 'Modbus TCP port closed' }); } return; }
    if (!server) { await listen(); sim.log.add({ dir: 'info', summary: 'Modbus TCP listening on ' + port }); }
    if (!sim.link().up) { for (const s of conns.keys()) { s.destroy(); } }
  });
  const onLink = () => reconcile();
  sim.on('link', onLink);

  if (wanted()) { await listen(); console.log(`[${sim.app.id}] Modbus TCP on ${host}:${port}`); }
  return {
    get port() { return port; },
    get running() { return !!server; },
    get memory() { return mem; },
    close: async () => {
      sim.off('link', onLink); sim.off('structure', onStructure); sim.off('settings', onSettings);
      await serial(close);
    }
  };
}
