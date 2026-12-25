/*
 * Modbus TCP server for energy equipment: one or many units (slave ids) behind one IP.
 *
 *   settings.mode 'gateway'   an Ethernet-to-serial gateway (Schneider Link150 / EGX150 style): each unit is a
 *                             serial device on RS-485; requests to the bus are serialized and take serial time
 *                             (settings.serialBaud); a unit that is not there or not answering (units[].present
 *                             false) gets exception 0x0B after settings.serialTimeoutMs; a unit id not configured
 *                             gets settings.missingUnit (0x0B after the timeout, 0x0A at once, or no reply)
 *   settings.mode 'device'    one device with its own Ethernet port (ABB FENA-21 style): settings.unitIdPolicy
 *                             'any' answers every unit id as units[0], 'strict' ignores other ids
 *
 *   FC 01 02 03 04 05 06 15 16 23 (units[].functions narrows the list per device), and 43/14 Read Device Identification (units[].identity) when settings.fc43 is on.
 *   Exceptions: 01 illegal function, 02 illegal address (unmapped with units[].unmapped 'exception', read-only
 *   writes, a partial write of a multi-register value with units[].partialWrite 'exception'), 03 bad quantity /
 *   malformed / a value that is not a finite number, 04 injected device failure, 0A / 0B gateway path / target.
 *   Connections: settings.maxConnections; settings.connectionLimit 'refuse' (new ones reset) or 'closeOldest'.
 *   Multi-register writes are all or none (map.ts); rejected writes are logged rate-limited (rejects.ts).
 * Core device faults: powerOff closes the port; commLoss / flap drop connections; latency, protocolError (04).
 */
import net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { keepAlive, requestQueue } from '@fuuz-sims/sdk';
import type { ClientHandle, Simulator } from '@fuuz-sims/sdk';
import { AddressSpace, ModbusError, settingsOf } from '../map.ts';
import type { Table, Unit } from '../map.ts';
import { decodeCoil, decodeEnv } from '../schemas.ts';
import { RejectLog } from './rejects.ts';

/* a reply PDU; an exception reply carries why it was refused, for the protocol log */
type Pdu = Buffer & { why?: string };

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const FC_NAMES: Readonly<Record<number, string>> = { 1: 'Read Coils', 2: 'Read Discrete Inputs', 3: 'Read Holding Registers', 4: 'Read Input Registers', 5: 'Write Single Coil', 6: 'Write Single Register', 15: 'Write Multiple Coils', 16: 'Write Multiple Registers', 23: 'Read/Write Multiple Registers', 43: 'Read Device Identification' };
const TABLE: Readonly<Record<1 | 2 | 3 | 4, Table>> = { 1: 'coil', 2: 'discreteInput', 3: 'holdingRegister', 4: 'inputRegister' };
const LIMITS = { readBits: 2000, readWords: 125, writeBits: 1968, writeWords: 123 };
const WRITE_FCS = new Set([5, 6, 15, 16, 23]);
const DEVICE_ID_OBJECTS = ['vendorName', 'productCode', 'revision', 'vendorUrl', 'productName', 'modelName', 'userApplicationName'];

export interface ServerOptions { port?: number | undefined; host?: string | undefined }
export interface EnergyServer { readonly port: number; readonly space: AddressSpace; rejects: RejectLog; close(): Promise<void> }

export async function startServer(sim: Simulator, { port = decodeEnv(process.env).protocolPort, host = '0.0.0.0' }: ServerOptions = {}): Promise<EnergyServer> {
  let space = new AddressSpace(sim);
  let server: net.Server | null = null;
  const conns = new Map<Socket, ClientHandle>();
  let bus = Promise.resolve();    /* the RS-485 bus behind a gateway: one request at a time */
  const rejects = new RejectLog(sim);
  const settings = () => settingsOf(sim.cfg.settings);
  const rebuild = () => { space = new AddressSpace(sim); };
  sim.on('structure', rebuild);
  sim.on('settings', rebuild);

  const describe = (fc: number | undefined, pdu: Buffer): string => {
    if (fc === 43) { return `FC43/${pdu[1]} Read Device Identification code ${pdu[2]} object ${pdu[3]}`; }
    if (pdu.length < 5) { return `FC${fc}`; }
    const a = pdu.readUInt16BE(1), q = pdu.readUInt16BE(3);
    if (fc === undefined) { return 'FCundefined'; }
    if (fc <= 4 || fc === 15 || fc === 16) { return `FC${fc} ${FC_NAMES[fc]} @${a} x${q}`; }
    if (fc === 5) { return `FC5 Write Single Coil @${a} = ${q === 0xFF00 ? 'ON' : q === 0 ? 'OFF' : '0x' + q.toString(16)}`; }
    if (fc === 6) { return `FC6 Write Single Register @${a} = ${q}`; }
    return `FC${fc}`;
  };

  /* serial time for a request + reply of these sizes at the configured baud (11 bits a byte, 3.5 char gap, turnaround) */
  const serialMs = (reqBytes: number, respBytes: number): number => {
    const baud = Number(settings().serialBaud) || 19200;
    return ((reqBytes + respBytes + 4 + 7) * 11 / baud) * 1000 + (Number(settings().turnaroundMs) || 5);
  };

  /* alive: is the client still there? */
  async function handle(client: ClientHandle, unitId: number, pdu: Buffer, alive: () => boolean): Promise<Pdu | null> {
    const s = settings();
    const fc = pdu.readUInt8(0);
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().up) { return null; }

    /* which unit answers */
    let unit = space.unit(unitId);
    if (s.mode === 'device') {
      if (!unit) {
        if (s.unitIdPolicy === 'strict') { log(client, 'error', `unit ${unitId} ignored (strict)`); return null; }
        unit = space.units.values().next().value;
        unitId = unit ? Number(unit.cfg.unit) : unitId;
      }
    } else if (unitId === 0) {
      log(client, 'info', 'broadcast (unit 0): no reply'); return null;
    } else if (!unit) {
      const policy = s.missingUnit || 'exception0B';
      if (policy === 'silent') { return null; }
      if (policy === 'exception0A') { return exc(client, fc, 0x0A, `no serial device configured at unit ${unitId}`); }
      await onBus(Number(s.serialTimeoutMs) || 1000, alive);
      return exc(client, fc, 0x0B, `unit ${unitId} did not respond (${Number(s.serialTimeoutMs) || 1000} ms)`);
    }
    if (!unit) { return exc(client, fc, 0x0B, 'no unit configured'); }
    if (unit.cfg.present === false) {
      if (s.mode === 'device') { return null; }
      await onBus(Number(s.serialTimeoutMs) || 1000, alive);
      return exc(client, fc, 0x0B, `unit ${unitId} (${unit.cfg.name || ''}) did not respond: offline`);
    }
    if (l.error) { return exc(client, fc, 4, 'injected device failure'); }

    let out: Pdu;
    try {
      if (Array.isArray(unit.cfg.functions) && !unit.cfg.functions.includes(fc)) { throw new ModbusError(1, `function ${fc} not supported by ${unit.cfg.model || 'this device'}`); }
      out = reply(unitId, unit, fc, pdu);
    } catch (e) {
      if (e instanceof ModbusError) {
        if (WRITE_FCS.has(fc)) { rejects.record(`unit ${unitId} FC${fc} ${fc === 5 || fc === 15 ? 'coil' : 'holding register'} ${e.address ?? (pdu.length >= 3 ? pdu.readUInt16BE(fc === 23 ? 5 : 1) : '?')} exception ${e.code.toString(16).padStart(2, '0').toUpperCase()}`, e.message); }
        out = excPdu(client, fc, e.code, e.message);
      }
      else { const m = (e as Error).message; sim.log.add({ dir: 'error', client: client.id, summary: 'internal error: ' + m }); out = excPdu(client, fc, 4, m); }
    }
    if (s.mode !== 'device') { await onBus(serialMs(pdu.length + 1, out.length + 1), alive); }
    return out;
  }

  /* hold the bus for ms; requests from every connection queue behind each other. A request whose client left while it waited takes no bus time */
  function onBus(ms: number, alive: () => boolean): Promise<void> {
    bus = bus.then(() => (alive() ? sleep(ms) : undefined));
    return bus;
  }

  function reply(unitId: number, unit: Unit, fc: number, pdu: Buffer): Pdu {
    switch (fc) {
      case 1: case 2: {
        if (pdu.length !== 5) { throw new ModbusError(3, 'bad length'); }
        const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3);
        if (qty < 1 || qty > LIMITS.readBits) { throw new ModbusError(3, 'quantity ' + qty); }
        if (start + qty > 65536) { throw new ModbusError(2, 'beyond 65535'); }
        const bits = space.readBits(unitId, TABLE[fc as 1 | 2], start, qty);
        const out = Buffer.alloc(2 + Math.ceil(qty / 8));
        out[0] = fc; out[1] = Math.ceil(qty / 8);
        bits.forEach((b, i) => { if (b) { const j = 2 + (i >> 3); out[j] = (out[j] ?? 0) | 1 << (i & 7); } });
        return out;
      }
      case 3: case 4: {
        if (pdu.length !== 5) { throw new ModbusError(3, 'bad length'); }
        const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3);
        const max = Math.min(LIMITS.readWords, Number(unit.cfg.maxReadWords) || LIMITS.readWords);
        if (qty < 1 || qty > max) { throw new ModbusError(3, `quantity ${qty} (max ${max})`); }
        if (start + qty > 65536) { throw new ModbusError(2, 'beyond 65535'); }
        /* units[].inputRegisters: 'map' (own input-register map), 'zero' (FC4 answers zeros, as a PM5560 is reported to), 'mirror' (the holding registers) */
        const ir = fc === 4 ? unit.cfg.inputRegisters || 'map' : 'map';
        const words = ir === 'zero' ? new Array<number>(qty).fill(0) : space.readWords(unitId, ir === 'mirror' ? 'holdingRegister' : TABLE[fc as 3 | 4], start, qty);
        const out = Buffer.alloc(2 + qty * 2);
        out[0] = fc; out[1] = qty * 2;
        words.forEach((w, i) => out.writeUInt16BE(w & 0xFFFF, 2 + i * 2));
        return out;
      }
      case 5: {
        if (pdu.length !== 5) { throw new ModbusError(3, 'bad length'); }
        const v = decodeCoil(pdu.readUInt16BE(3));
        if (!v.ok) { throw new ModbusError(3, v.error); }
        space.writeBits(unitId, pdu.readUInt16BE(1), [v.value]);
        return pdu.subarray(0, 5);
      }
      case 6: {
        if (pdu.length !== 5) { throw new ModbusError(3, 'bad length'); }
        space.writeWords(unitId, pdu.readUInt16BE(1), [pdu.readUInt16BE(3)]);
        return pdu.subarray(0, 5);
      }
      case 15: {
        if (pdu.length < 6) { throw new ModbusError(3, 'bad length'); }
        const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3), n = pdu.readUInt8(5);
        if (qty < 1 || qty > LIMITS.writeBits || n !== Math.ceil(qty / 8) || pdu.length !== 6 + n) { throw new ModbusError(3, 'bad quantity / byte count'); }
        space.writeBits(unitId, start, Array.from({ length: qty }, (_, i) => !!((pdu[6 + (i >> 3)] ?? 0) & (1 << (i & 7)))));
        return pdu.subarray(0, 5);
      }
      case 16: {
        if (pdu.length < 6) { throw new ModbusError(3, 'bad length'); }
        const start = pdu.readUInt16BE(1), qty = pdu.readUInt16BE(3), n = pdu.readUInt8(5);
        if (qty < 1 || qty > LIMITS.writeWords || n !== qty * 2 || pdu.length !== 6 + n) { throw new ModbusError(3, 'bad quantity / byte count'); }
        if (start + qty > 65536) { throw new ModbusError(2, 'beyond 65535'); }
        space.writeWords(unitId, start, Array.from({ length: qty }, (_, i) => pdu.readUInt16BE(6 + i * 2)));
        return pdu.subarray(0, 5);
      }
      case 23: {
        /* Read/Write Multiple Registers: the write happens first, but only once both ranges are known to be good */
        if (pdu.length < 10) { throw new ModbusError(3, 'bad length'); }
        const rs = pdu.readUInt16BE(1), rq = pdu.readUInt16BE(3), ws = pdu.readUInt16BE(5), wq = pdu.readUInt16BE(7), n = pdu.readUInt8(9);
        if (rq < 1 || rq > 125 || wq < 1 || wq > 121 || n !== wq * 2 || pdu.length !== 10 + n) { throw new ModbusError(3, 'bad quantity / byte count'); }
        if (rs + rq > 65536 || ws + wq > 65536) { throw new ModbusError(2, 'beyond 65535'); }
        space.readWords(unitId, 'holdingRegister', rs, rq);
        space.writeWords(unitId, ws, Array.from({ length: wq }, (_, i) => pdu.readUInt16BE(10 + i * 2)));
        const words = space.readWords(unitId, 'holdingRegister', rs, rq);
        const out = Buffer.alloc(2 + rq * 2);
        out[0] = 23; out[1] = rq * 2;
        words.forEach((w, i) => out.writeUInt16BE(w & 0xFFFF, 2 + i * 2));
        return out;
      }
      case 43: {
        if (!settings().fc43 || pdu[1] !== 14) { throw new ModbusError(1, 'FC43 not supported'); }
        return deviceId(unit, pdu);
      }
      default: throw new ModbusError(1, `function ${fc} not supported`);
    }
  }

  /* FC43 / MEI 14: basic (1: objects 0-2), regular (2: 0-6), extended (3: no private objects here, so answered at
     the regular level, as Application Protocol V1.1b3 §6.21 requires for a level above the device's conformity),
     specific (4: one object) */
  function deviceId(unit: Unit, pdu: Buffer): Pdu {
    const code = pdu[2], first = pdu[3];
    const id = unit.cfg.identity || {};
    const objs = DEVICE_ID_OBJECTS.map((k, i): [number, string] => [i, String(id[k] ?? '')]).filter(([, v]) => v !== '');
    let pick: Array<[number, string]>;
    if (code === 1) { pick = objs.filter(([i]) => i <= 2); }
    else if (code === 2 || code === 3) { pick = objs.filter(([i]) => i <= 6); }
    else if (code === 4) { pick = objs.filter(([i]) => i === first); if (!pick.length) { throw new ModbusError(2, 'object ' + first + ' not available'); } }
    else { throw new ModbusError(3, 'read device id code ' + code); }
    if (code !== 4) { pick = pick.filter(([i]) => first !== undefined && i >= first); if (!pick.length) { pick = objs.filter(([i]) => i <= (code === 1 ? 2 : 6)); } }
    const body = pick.map(([i, v]) => { const b = Buffer.from(v, 'latin1'); return Buffer.concat([Buffer.from([i, b.length]), b]); });
    const conformity = objs.some(([i]) => i > 2) ? 0x82 : 0x81;
    return Buffer.concat([Buffer.from([43, 14, code, conformity, 0, 0, pick.length]), ...body]);
  }

  function log(client: ClientHandle, dir: string, summary: string): void { if (sim.log.on) { sim.log.add({ dir, client: client.id, summary }); } }
  function excPdu(client: ClientHandle, fc: number, code: number, why: string): Pdu {
    client.error(`exception ${code.toString(16).padStart(2, '0').toUpperCase()} on FC${fc}: ${why}`);
    const b: Pdu = Buffer.from([(fc | 0x80) & 0xFF, code]);
    b.why = why;
    return b;
  }
  function exc(client: ClientHandle, fc: number, code: number, why: string): Pdu { return excPdu(client, fc, code, why); }

  function onConnection(sock: Socket): void {
    const l = sim.link();
    if (!l.accept) { sock.destroy(); return; }
    const max = Math.max(1, Number(settings().maxConnections) || 8);
    if (conns.size >= max) {
      if (settings().connectionLimit === 'closeOldest') {
        const next = conns.entries().next();
        if (!next.done) {
          const [oldest, c] = next.value;
          sim.log.add({ dir: 'info', client: c.id, summary: `connection limit ${max}: closing the oldest connection` });
          conns.delete(oldest); c.close(); oldest.destroy();
        }
      } else { sim.log.add({ dir: 'info', summary: `connection limit ${max}: refused ${sock.remoteAddress}` }); sock.destroy(); return; }
    }
    const client = sim.clients.add({ protocol: 'Modbus TCP', remote: `${sock.remoteAddress}:${sock.remotePort}`, info: {}, kick: () => sock.destroy() });
    conns.set(sock, client);
    keepAlive(sock);
    const idle = Number(settings().idleTimeoutS) || 0;
    if (idle > 0) { sock.setTimeout(idle * 1000, () => { log(client, 'info', 'idle timeout'); sock.destroy(); }); }
    let buf = Buffer.alloc(0);
    const push = requestQueue(sock, e => sim.log.add({ dir: 'error', client: client.id, summary: e.message }), { max: 16 });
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
          const summary = describe(pdu[0], pdu);
          log(client, 'in', `unit ${unit} tid ${tid} ${summary}`);
          const out = await handle(client, unit, pdu, () => !sock.destroyed);
          if (!out || sock.destroyed) { return; }
          const head = Buffer.alloc(7);
          head.writeUInt16BE(tid, 0); head.writeUInt16BE(0, 2); head.writeUInt16BE(out.length + 1, 4); head[6] = unit;
          sock.write(Buffer.concat([head, out]));
          if (sim.log.on) {
            const isExc = (out[0] ?? 0) & 0x80;
            sim.log.add({ dir: isExc ? 'error' : 'out', client: client.id, summary: isExc ? `exception ${(out[1] ?? 0).toString(16).padStart(2, '0').toUpperCase()} (${out.why || ''}) for unit ${unit} ${summary}` : `OK unit ${unit} ${summary}`, detail: out.length <= 64 ? out.toString('hex') : out.subarray(0, 64).toString('hex') + '…' });
          }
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
  console.log(`[${sim.app.id}] Modbus TCP on ${host}:${port} (${settings().mode || 'gateway'}, units ${[...space.units.keys()].join(', ')})`);
  return {
    get port() { return port; },
    get space() { return space; },
    rejects,
    close: async () => { sim.off('link', onLink); sim.off('structure', rebuild); sim.off('settings', rebuild); rejects.stop(); clearTimeout(retry); await linkWork; clearTimeout(retry); await close(); }
  };
}
