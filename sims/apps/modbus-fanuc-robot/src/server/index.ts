/*
 * Modbus TCP server with the R-30iB HMI-device behavior (PROTOCOL.md §1, §2, §8).
 *
 * Written here rather than on modbus-serial's ServerTCP so every request passes through the
 * simulator: unit-id policy, the $NUM_MODBUS connection limit (close the oldest), per-request
 * latency and injected errors, PRIO-490 on every exception, decoded logging. modbus-serial is
 * used as the independent CLIENT in the tests.
 *
 *   FC 01/02 read coils / discrete inputs   (qty 1..2000)
 *   FC 03/04 read holding / input registers (qty 1..125)
 *   FC 05/06 write single coil / register
 *   FC 15/16 write multiple coils / registers (qty 1..1968 / 1..123)
 *   anything else → exception 01 (FANUC lists only these eight; no FC 23, 43, 08)
 * Exceptions: 01 illegal function, 02 illegal address (beyond 65535, or unmapped when
 * settings.unmapped = 'exception', a write to part of a 32-bit value when settings.partialWrite = 'exception'),
 * 03 bad quantity / malformed PDU / a float that is not finite, 04 injected device failure.
 * Multi-register writes are all or none (map.ts); rejected writes are logged rate-limited (rejects.ts).
 * The FC 05 coil value and the FC 15 / 16 quantity and byte count are decoded by schemas.ts.
 */
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { keepAlive, requestQueue } from '@fuuz-sims/sdk';
import type { AlarmChange, ClientHandle, Sim, StructureEvent, Tag, ValueChange } from '@fuuz-sims/sdk';
import { AddressSpace, ModbusError } from '../map.ts';
import { LIMITS } from '../fanuc.ts';
import type { RobotModel } from '../robot.ts';
import { decodeCoilValue, decodeEnv, decodeWriteMultiple } from '../schemas.ts';
import { RejectLog } from './rejects.ts';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const FC_NAMES: Readonly<Record<number, string>> = { 1: 'Read Coils', 2: 'Read Discrete Inputs', 3: 'Read Holding Registers', 4: 'Read Input Registers', 5: 'Write Single Coil', 6: 'Write Single Register', 15: 'Write Multiple Coils', 16: 'Write Multiple Registers' };
/* a reply PDU; why = the reason of an exception reply, for the log */
type Reply = Buffer & { why?: string };

export interface RobotServer {
  readonly port: number;
  rejects: RejectLog;
  close(): Promise<void>;
}

export async function startServer(sim: Sim, { port = decodeEnv(process.env).protocolPort, host = '0.0.0.0' }: { port?: number | undefined; host?: string | undefined } = {}): Promise<RobotServer> {
  /* the engine's device model is the robot (main's modelFactory) */
  const robot = () => sim.model as RobotModel;
  let space = new AddressSpace(sim, robot());
  let server: net.Server | null = null;
  const conns = new Map<net.Socket, ClientHandle>();          /* socket -> client handle, insertion order = age */
  let lastPrio = 0;
  const rejects = new RejectLog(sim);

  /* keep the address space and the robot in step with the config */
  const rebuild = () => { space = new AddressSpace(sim, robot()); };
  /*
   * Core workaround: an array tag's per-element manual/constant generators each hold the WHOLE
   * literal array (and updateTag re-seeds every element with element 0), so the next engine update
   * would collapse the array. Writing the array once re-seeds every element generator correctly.
   * initial = true: write the preset's literal value; false: re-write the current value.
   */
  const primeArray = (t: Tag, initial: boolean) => {
    const v = t.generator?.value;
    const type = t.generator?.type;
    if (!t.arrayLength || (type !== 'manual' && type !== 'constant')) { return; }
    const want = initial && Array.isArray(v) ? Array.from({ length: t.arrayLength }, (_, i) => v[i] ?? v[v.length - 1]) : sim.get(t.id)?.value;
    try { sim.write(t.id, want, 'model'); } catch { /* ignore */ }
  };
  const primeArrays = () => { for (const t of sim.tags()) { primeArray(t, true); } if (robot()) { robot().ready = true; } };
  const onStructure = (e: StructureEvent) => {
    if (e.op === 'reload') { primeArrays(); }
    else if (e.op === 'add' && e.tag) { primeArray(e.tag, true); }
    else if (e.op === 'update' && e.tag) { primeArray(e.tag, false); }
    rebuild();
  };
  const onSettings = () => { rebuild(); enforceLimit(); robot().processInputs?.(); };
  const UOP_SOURCES = new Set(['F', 'DO', 'UI_IMSTP', 'UI_HOLD', 'UI_SFSPD', 'UI_CSTOPI', 'UI_RESET', 'UI_START', 'UI_HOME', 'UI_ENBL', 'UI_PNS', 'UI_PNSTROBE', 'UI_PROD_START']);
  const onValues = (batch: ValueChange[]) => { if (batch.some(v => v.source && v.source !== 'model' && UOP_SOURCES.has(v.id)) && sim.isRunning()) { robot().processInputs?.(); } };
  const onAlarm = (e: AlarmChange) => robot().onAlarm?.(e);
  sim.on('structure', onStructure);
  sim.on('settings', onSettings);
  sim.on('values', onValues);
  sim.on('alarm', onAlarm);
  primeArrays();

  const settings = () => robot().settings();

  const prio490 = () => {
    /* FANUC posts PRIO-490 "Modbus TCP Server Error" (WARN) when it answers with an exception; at most once a second here */
    const now = Date.now();
    if (now - lastPrio < 1000) { return; }
    lastPrio = now;
    try { sim.raiseAlarm('PRIO_490'); sim.clearAlarm('PRIO_490'); } catch { /* not in the catalog */ }
  };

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
    const fc = pdu[0] ?? 0;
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
          const bits = space.readBits(fc === 1 ? 'coil' : 'discreteInput', start, qty);
          const out = Buffer.alloc(2 + Math.ceil(qty / 8));
          out[0] = fc; out[1] = Math.ceil(qty / 8);
          bits.forEach((b, i) => { if (b) { out[2 + (i >> 3)] = (out[2 + (i >> 3)] ?? 0) | (1 << (i & 7)); } });
          return out;
        }
        case 3: case 4: {
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3);
          if (qty < 1 || qty > LIMITS.readWords) { return exc(fc, 3, 'quantity ' + qty); }
          if (start + qty > 65536) { return exc(fc, 2, 'beyond 65535'); }
          const words = space.readWords(fc === 3 ? 'holdingRegister' : 'inputRegister', start, qty);
          const out = Buffer.alloc(2 + qty * 2);
          out[0] = fc; out[1] = qty * 2;
          words.forEach((w, i) => out.writeUInt16BE(w & 0xFFFF, 2 + i * 2));
          return out;
        }
        case 5: {
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          const a = pdu.readUInt16BE(1), v = pdu.readUInt16BE(3);
          const on = decodeCoilValue(v);
          if (!on.ok) { return exc(fc, 3, on.error); }
          space.writeBits(a, [on.value]);
          return pdu.subarray(0, 5);
        }
        case 6: {
          if (pdu.length !== 5) { return exc(fc, 3, 'bad length'); }
          space.writeWords(pdu.readUInt16BE(1), [pdu.readUInt16BE(3)]);
          return pdu.subarray(0, 5);
        }
        case 15: {
          if (pdu.length < 6) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), req = decodeWriteMultiple(15, { qty: pdu.readUInt16BE(3), byteCount: pdu[5] ?? 0, pduLength: pdu.length });
          if (!req.ok) { return exc(fc, 3, req.error); }
          const qty = req.value;
          if (start + qty > 65536) { return exc(fc, 2, 'beyond 65535'); }
          const vals = Array.from({ length: qty }, (_, i) => !!((pdu[6 + (i >> 3)] ?? 0) & (1 << (i & 7))));
          space.writeBits(start, vals);
          return pdu.subarray(0, 5);
        }
        case 16: {
          if (pdu.length < 6) { return exc(fc, 3, 'bad length'); }
          const start = pdu.readUInt16BE(1), req = decodeWriteMultiple(16, { qty: pdu.readUInt16BE(3), byteCount: pdu[5] ?? 0, pduLength: pdu.length });
          if (!req.ok) { return exc(fc, 3, req.error); }
          const qty = req.value;
          if (start + qty > 65536) { return exc(fc, 2, 'beyond 65535'); }
          space.writeWords(start, Array.from({ length: qty }, (_, i) => pdu.readUInt16BE(6 + i * 2)));
          return pdu.subarray(0, 5);
        }
        default: return exc(fc, 1, 'function not supported by the R-30iB HMI device');
      }
    } catch (e) {
      if (e instanceof ModbusError) {
        if ([5, 6, 15, 16].includes(fc)) { rejects.record(`FC${fc} ${fc === 5 || fc === 15 ? 'coil' : 'holding register'} ${e.address ?? pdu.readUInt16BE(1)} exception ${String(e.code).padStart(2, '0')}`, e.message); }
        return exc(fc, e.code, e.message);
      }
      const message = (e as Error).message;
      sim.log.add({ dir: 'error', client: client.id, summary: 'internal error: ' + message });
      return exc(fc, 4, message);
    }

    function exc(f: number, code: number, why: string): Reply {
      client.error(`exception ${String(code).padStart(2, '0')} on FC${f}: ${why}`);
      prio490();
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
        const unit = buf[6] ?? 0;
        const pdu = Buffer.from(buf.subarray(7, 6 + len));
        buf = buf.subarray(6 + len);
        push(async () => {
          client.request();
          client.update({ info: { unit } });
          const summary = describe(pdu[0] ?? 0, pdu);
          if (sim.log.on) { sim.log.add({ dir: 'in', client: client.id, summary: `unit ${unit} tid ${tid} ${summary}` }); }
          const out = await handle(client, unit, pdu);
          if (!out || sock.destroyed) { return; }
          const head = Buffer.alloc(7);
          head.writeUInt16BE(tid, 0); head.writeUInt16BE(0, 2); head.writeUInt16BE(out.length + 1, 4); head[6] = unit;
          sock.write(Buffer.concat([head, out]));
          if (sim.log.on) {
            const isExc = (out[0] ?? 0) & 0x80;
            sim.log.add({ dir: isExc ? 'error' : 'out', client: client.id, summary: isExc ? `exception ${String(out[1]).padStart(2, '0')} (${out.why || ''}) for ${summary}` : `OK ${summary}`, detail: out.length <= 64 ? out.toString('hex') : out.subarray(0, 64).toString('hex') + '…' });
          }
        });
      }
    });
    const done = () => { if (conns.delete(sock)) { client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  }

  /* $NUM_MODBUS: when full, the OLDEST connection is closed (R-30iA behavior) */
  function enforceLimit(incoming = 0): void {
    const max = Math.max(1, +settings().numModbus || 2);
    while (conns.size + incoming > max && conns.size) {
      const first = conns.entries().next();
      if (first.done) { break; }
      const [oldest, c] = first.value;
      sim.log.add({ dir: 'info', client: c.id, summary: `connection limit ${max} ($NUM_MODBUS): closing the oldest connection` });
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
      sim.off('link', onLink); sim.off('structure', onStructure); sim.off('settings', onSettings); sim.off('values', onValues); sim.off('alarm', onAlarm);
      clearTimeout(retry); await linkWork; clearTimeout(retry); await close();
    }
  };
}
