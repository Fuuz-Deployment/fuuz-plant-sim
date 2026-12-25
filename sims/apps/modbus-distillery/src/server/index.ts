/*
 * Modbus TCP server of a PLC (PROTOCOL.md §3): an AutomationDirect Productivity2000-style
 * controller whose tag database is mapped to the four Modbus tables.
 *
 * Written on node:net rather than modbus-serial's ServerTCP so every request passes through the
 * simulator: unit-id policy, connection limit, per-request latency and injected errors, exception
 * codes, decoded logging. modbus-serial (and pymodbus) are the independent CLIENTS in the tests.
 *
 *   FC 01/02 read coils / discrete inputs     (qty 1..2000)
 *   FC 03/04 read holding / input registers   (qty 1..125)
 *   FC 05/06 write single coil / register
 *   FC 15/16 write multiple coils / registers (qty 1..1968 / 1..123)
 *   anything else → exception 01 Illegal Function
 * Exceptions: 01 illegal function; 02 illegal data address (beyond 65535, unmapped per
 * settings.unmapped, or a write to a read-only tag); 03 illegal data value (bad quantity / byte
 * count, coil value not FF00/0000, malformed PDU, a setpoint outside its range); 04 server device
 * failure (an injected protocol-error fault). With settings.partialWrite 'exception' a write covering only part
 * of a multi-register value gets 02 ('merge', the default, combines it with the current words).
 * Writes are all or none (map.ts); rejected writes are logged rate-limited (rejects.ts).
 */
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { keepAlive, requestQueue } from '@fuuz-sims/sdk';
import type { ClientHandle, Sim } from '@fuuz-sims/sdk';
import { AddressSpace, ModbusError } from '../map.ts';
import type { Table } from '../map.ts';
import { LIMITS } from '../encoding.ts';
import { decodeCoilValue, decodeEnv, settingsOf } from '../schemas.ts';
import { RejectLog } from './rejects.ts';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const FC_NAMES: Record<number, string> = { 1: 'Read Coils', 2: 'Read Discrete Inputs', 3: 'Read Holding Registers', 4: 'Read Input Registers', 5: 'Write Single Coil', 6: 'Write Single Register', 15: 'Write Multiple Coils', 16: 'Write Multiple Registers' };
const TABLE: Record<number, Table> = { 1: 'coil', 2: 'discrete', 3: 'holding', 4: 'input' };

/* a reply PDU; an exception reply carries why for the log */
type Reply = Buffer & { why?: string };

export interface ModbusServer {
  readonly port: number;
  rejects: RejectLog;
  close(): Promise<void>;
}

export async function startServer(sim: Sim, { port = decodeEnv(process.env).protocolPort, host = '0.0.0.0' }: { port?: number | undefined; host?: string | undefined } = {}): Promise<ModbusServer> {
  const settings = () => settingsOf(sim.cfg.settings);
  let space = new AddressSpace(sim, settings);
  let server: net.Server | null = null;
  const conns = new Map<net.Socket, ClientHandle>();          /* socket -> client handle, insertion order = age */
  const rejects = new RejectLog(sim);

  const rebuild = () => { space = new AddressSpace(sim, settings); };
  const onStructure = () => rebuild();
  const onSettings = () => { rebuild(); enforceLimit(); };
  sim.on('structure', onStructure);
  sim.on('settings', onSettings);

  const describe = (fc: number, pdu: Buffer): string => {
    if (pdu.length < 5) { return `FC${fc}`; }
    const a = pdu.readUInt16BE(1), q = pdu.readUInt16BE(3);
    if (fc <= 4 || fc === 15 || fc === 16) { return `FC${fc} ${FC_NAMES[fc]} @${a} x${q}`; }
    if (fc === 5) { return `FC5 Write Single Coil @${a} = ${q === 0xFF00 ? 'ON' : q === 0 ? 'OFF' : '0x' + q.toString(16)}`; }
    if (fc === 6) { return `FC6 Write Single Register @${a} = ${q}`; }
    return `FC${fc}`;
  };

  /* PDU in → PDU out (Buffer), or null for no reply */
  async function handle(client: ClientHandle, unit: number, pdu: Buffer): Promise<Reply | null> {
    const s = settings();
    const fc = pdu[0] as number;
    if (s.unitIdPolicy === 'strict' && unit !== +s.unitId) {
      if (sim.log.on) { sim.log.add({ dir: 'error', client: client.id, summary: `unit ${unit} ignored (strict, expecting ${s.unitId})` }); }
      return null;
    }
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().up) { return null; }
    if (l.error) { return exc(fc, 4, 'injected device failure'); }
    try {
      switch (fc) {
        case 1: case 2: {
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3);
          if (qty < 1 || qty > LIMITS.readBits) { return exc(fc, 3, 'quantity ' + qty); }
          if (start + qty > 65536) { return exc(fc, 2, 'beyond 65535'); }
          const bits = space.readBits(TABLE[fc] as Table, start, qty);
          const out = Buffer.alloc(2 + Math.ceil(qty / 8));
          out[0] = fc; out[1] = Math.ceil(qty / 8);
          bits.forEach((b, i) => { if (b) { out[2 + (i >> 3)]! |= 1 << (i & 7); } });
          return out;
        }
        case 3: case 4: {
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3);
          if (qty < 1 || qty > LIMITS.readWords) { return exc(fc, 3, 'quantity ' + qty); }
          if (start + qty > 65536) { return exc(fc, 2, 'beyond 65535'); }
          const words = space.readWords(TABLE[fc] as Table, start, qty);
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
          space.writeBits(a, [v.value]);
          return pdu.subarray(0, 5);
        }
        case 6: {
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          space.writeWords(pdu.readUInt16BE(1), [pdu.readUInt16BE(3)]);
          return pdu.subarray(0, 5);
        }
        case 15: {
          if (pdu.length < 6) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3), n = pdu[5] as number;
          if (qty < 1 || qty > LIMITS.writeBits || n !== Math.ceil(qty / 8) || pdu.length !== 6 + n) { return exc(fc, 3, 'bad quantity / byte count'); }
          if (start + qty > 65536) { return exc(fc, 2, 'beyond 65535'); }
          space.writeBits(start, Array.from({ length: qty }, (_, i) => !!((pdu[6 + (i >> 3)] as number) & (1 << (i & 7)))));
          return pdu.subarray(0, 5);
        }
        case 16: {
          if (pdu.length < 6) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3), n = pdu[5] as number;
          if (qty < 1 || qty > LIMITS.writeWords || n !== qty * 2 || pdu.length !== 6 + n) { return exc(fc, 3, 'bad quantity / byte count'); }
          if (start + qty > 65536) { return exc(fc, 2, 'beyond 65535'); }
          space.writeWords(start, Array.from({ length: qty }, (_, i) => pdu.readUInt16BE(6 + i * 2)));
          return pdu.subarray(0, 5);
        }
        default: return exc(fc, 1, 'function code not supported');
      }
    } catch (e) {
      if (e instanceof ModbusError) {
        if ([5, 6, 15, 16].includes(fc)) { rejects.record(`FC${fc} ${fc === 5 || fc === 15 ? 'coil' : 'holding register'} ${e.address ?? pdu.readUInt16BE(1)} exception ${String(e.code).padStart(2, '0')}`, e.message); }
        return exc(fc, e.code, e.message);
      }
      const message = e instanceof Error ? e.message : String(e);
      sim.log.add({ dir: 'error', client: client.id, summary: 'internal error: ' + message });
      return exc(fc, 4, message);
    }

    function exc(f: number, code: number, why: string): Reply {
      client.error(`exception ${String(code).padStart(2, '0')} on FC${f}: ${why}`);
      const b: Reply = Buffer.from([(f | 0x80) & 0xFF, code]);
      b.why = why;
      return b;
    }
  }

  function onConnection(sock: net.Socket): void {
    const l = sim.link();
    if (!l.accept) { sock.destroy(); return; }
    enforceLimit(1);
    const client = sim.clients.add({ protocol: 'Modbus TCP', remote: `${sock.remoteAddress}:${sock.remotePort}`, info: {}, kick: () => sock.destroy() });
    conns.set(sock, client);
    keepAlive(sock);
    const idle = +settings().idleTimeoutS || 0;
    if (idle > 0) { sock.setTimeout(idle * 1000, () => { sim.log.add({ dir: 'info', client: client.id, summary: 'idle timeout' }); sock.destroy(); }); }
    let buf = Buffer.alloc(0);
    const push = requestQueue(sock, e => sim.log.add({ dir: 'error', client: client.id, summary: e.message }));
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 7) {
        const tid = buf.readUInt16BE(0), pid = buf.readUInt16BE(2), len = buf.readUInt16BE(4);
        if (pid !== 0 || len < 2 || len > 254) { sim.log.add({ dir: 'error', client: client.id, summary: `bad MBAP (protocol ${pid}, length ${len}): closing` }); sock.destroy(); return; }
        if (buf.length < 6 + len) { break; }
        const unit = buf[6] as number;
        const pdu = Buffer.from(buf.subarray(7, 6 + len));
        buf = buf.subarray(6 + len);
        push(async () => {
          client.request();
          client.update({ info: { unit } });
          const summary = describe(pdu[0] as number, pdu);
          if (sim.log.on) { sim.log.add({ dir: 'in', client: client.id, summary: `unit ${unit} tid ${tid} ${summary}` }); }
          const out = await handle(client, unit, pdu);
          if (!out || sock.destroyed) { return; }
          const head = Buffer.alloc(7);
          head.writeUInt16BE(tid, 0); head.writeUInt16BE(0, 2); head.writeUInt16BE(out.length + 1, 4); head[6] = unit;
          sock.write(Buffer.concat([head, out]));
          if (sim.log.on) {
            const isExc = (out[0] as number) & 0x80;
            sim.log.add({ dir: isExc ? 'error' : 'out', client: client.id, summary: isExc ? `exception ${String(out[1]).padStart(2, '0')} (${out.why || ''}) for ${summary}` : `OK ${summary}`, detail: out.length <= 64 ? out.toString('hex') : out.subarray(0, 64).toString('hex') + '…' });
          }
        });
      }
    });
    const done = () => { if (conns.delete(sock)) { client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  }

  /* connection limit: when full, the OLDEST connection is closed */
  function enforceLimit(incoming = 0): void {
    const max = Math.max(1, +settings().maxConnections || 8);
    while (conns.size + incoming > max && conns.size) {
      const first = conns.entries().next();
      if (first.done) { break; }
      const [oldest, c] = first.value;
      sim.log.add({ dir: 'info', client: c.id, summary: `connection limit ${max}: closing the oldest connection` });
      conns.delete(oldest); c.close(); oldest.destroy();
    }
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
    if (!server) { await listen(); sim.log.add({ dir: 'info', summary: 'power on: listening on ' + port }); }
    if (!l.up) { for (const s of conns.keys()) { s.destroy(); } }
  };
  /* link changes one at a time; a port taken while the power was off is tried again until it is free */
  let linkWork = Promise.resolve();
  let retry: NodeJS.Timeout | undefined;
  const onLink = () => {
    clearTimeout(retry);
    linkWork = linkWork.then(applyLink).catch((e: unknown) => {
      sim.log.add({ dir: 'error', summary: `cannot listen on ${port}: ${(e as Error).message}; trying again` });
      clearTimeout(retry);
      retry = setTimeout(onLink, 2000);
    });
  };
  sim.on('link', onLink);

  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] Modbus TCP on ${host}:${port}`);
  return {
    get port() { return port; },
    rejects,
    close: async () => {
      rejects.stop();
      sim.off('link', onLink); sim.off('structure', onStructure); sim.off('settings', onSettings);
      clearTimeout(retry); await linkWork; clearTimeout(retry); await close();
    }
  };
}
