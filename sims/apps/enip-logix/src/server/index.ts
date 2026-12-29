/*
 * EtherNet/IP encapsulation (TCP + UDP 44818), sessions, the Connection Manager (Forward Open,
 * Large Forward Open, Forward Close, Unconnected Send) and backplane routing, over the CIP
 * Message Router in cip.ts. Behavior summary: ../../PROTOCOL.md §2-§3.
 *
 * Core integration (the template's seven duties):
 *   power off   → TCP and UDP closed;   power on → listening again
 *   comm loss / flap down → every socket dropped; refuse → new connections closed at once
 *   latency     → every encapsulation reply delayed;  protocolError → Message Router requests
 *                 answer settings.protocolErrorStatus (default 0x02 resource unavailable)
 *   not running → PROGRAM mode (or faulted, per settings) in the Identity status word;
 *                 values freeze in the core, reads and writes keep working
 *   clients     → one per TCP connection (session handle, CIP connections and sizes)
 *   log         → decoded CIP requests and replies
 *
 * The encapsulation and CIP framing are plain TypeScript; the environment defaults below go through
 * decodeEnv (../schemas.ts) like main.ts's.
 */
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import dgram from 'node:dgram';
import os from 'node:os';
import crypto from 'node:crypto';
import { keepAlive, requestQueue } from '@fuuz-sims/sdk';
import type { ClientHandle, DeviceEvent, Simulator } from '@fuuz-sims/sdk';
import { Controller } from '../controller.ts';
import { decodeEnv } from '../schemas.ts';
import { handleMR, parseRequest, parsePath, reply, pathText, serviceName, identityBody, cipOf, S } from './cip.ts';
import type { CipRequest, MrContext, PortSeg, Segment } from './cip.ts';

const CMD = { NOP: 0x00, LIST_SERVICES: 0x04, LIST_IDENTITY: 0x63, LIST_INTERFACES: 0x64, REGISTER: 0x65, UNREGISTER: 0x66, SEND_RR: 0x6F, SEND_UNIT: 0x70 } as const;
const UNCONNECTED_CAP = 504;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const hex = (n: number): string => '0x' + (n >>> 0).toString(16).padStart(4, '0');

function encap(cmd: number, session: number, status: number, context: Buffer, body: Buffer = Buffer.alloc(0)): Buffer {
  const h = Buffer.alloc(24);
  h.writeUInt16LE(cmd, 0); h.writeUInt16LE(body.length, 2); h.writeUInt32LE(session >>> 0, 4); h.writeUInt32LE(status >>> 0, 8);
  context.copy(h, 12, 0, 8);
  return Buffer.concat([h, body]);
}

interface CpfItem { type: number; data: Buffer }

function cpf(items: readonly CpfItem[]): Buffer {
  const parts: Buffer[] = [Buffer.alloc(8)];
  parts[0]!.writeUInt16LE(items.length, 6);           /* interface handle 0, timeout 0, item count */
  for (const it of items) { const h = Buffer.alloc(4); h.writeUInt16LE(it.type, 0); h.writeUInt16LE(it.data.length, 2); parts.push(h, it.data); }
  return Buffer.concat(parts);
}

function parseCpf(body: Buffer): CpfItem[] | null {
  if (body.length < 8) { return null; }
  const n = body.readUInt16LE(6);
  const items: CpfItem[] = [];
  let o = 8;
  for (let k = 0; k < n; k++) {
    if (o + 4 > body.length) { return null; }
    const type = body.readUInt16LE(o), len = body.readUInt16LE(o + 2);
    items.push({ type, data: body.subarray(o + 4, o + 4 + len) });
    o += 4 + len;
  }
  return items;
}

function firstIPv4(): string {
  for (const list of Object.values(os.networkInterfaces())) { for (const i of list || []) { if (i.family === 'IPv4' && !i.internal) { return i.address; } } }
  return '127.0.0.1';
}

/* one TCP connection */
interface Session { client: ClientHandle; session: number; conns: Set<number>; buf: Buffer }
/* one CIP connection (Forward Open) */
export interface Connection {
  otId: number; toId: number; serial: number; vendor: number; orig: number; size: number; large: boolean; st: Session;
  timeoutMs: number; last: number; lastSeq: number; lastReply: Buffer | null;
}
interface RouteError { ext: number; slot?: number | string | undefined; empty?: true }

export interface ServerOptions {
  /* default PROTOCOL_PORT or 44818 */
  port?: number | undefined;
  /* default '0.0.0.0' (every address) */
  host?: string | undefined;
  /* a second TCP port, on every address, for a gateway on another computer (which cannot reach host 198.18.0.x) */
  networkPort?: number | undefined;
  udp?: boolean | undefined;
  /* the port ListIdentity reports: default LISTIDENTITY_PORT or 44818 */
  advertisePort?: number | undefined;
  /* the IP ListIdentity reports: default ADVERTISE_IP */
  advertiseIp?: string | undefined;
}
export interface LogixServer { ctl: Controller; readonly port: number; connections(): Connection[]; close(): Promise<void> }

/* process.env's defaults, decoded only when an option is left out */
const envDefaults = () => decodeEnv(process.env);

export async function startServer(sim: Simulator, { port = envDefaults().protocolPort, host = '0.0.0.0', networkPort, udp = true, advertisePort = envDefaults().listIdentityPort, advertiseIp = envDefaults().advertiseIp }: ServerOptions = {}): Promise<LogixServer> {
  const ctl = new Controller(sim);
  const tcp: net.Server[] = [];                          /* its open listeners: port, and networkPort */
  let udpSock: dgram.Socket | null = null;
  const socks = new Map<net.Socket, Session>();          /* socket -> { client, session, conns:Set } */
  const conns = new Map<number, Connection>();           /* O→T connection id -> connection */

  const settings = () => ctl.settings();
  const log = (dir: string, client: string | null | undefined, summary: string, detail?: string): void => { if (sim.log.on) { sim.log.add({ dir, client, summary, detail }); } };

  /* ── ListIdentity / ListServices bodies ── */
  const advertisedIp = (localAddr: string | null | undefined): string => {
    const ip = settings().advertiseIp || advertiseIp || (localAddr && !/^(::|0\.0\.0\.0)$/.test(localAddr) ? localAddr.replace(/^::ffff:/, '') : firstIPv4());
    return /^\d+\.\d+\.\d+\.\d+$/.test(String(ip)) ? String(ip) : firstIPv4();
  };
  const listIdentity = (localAddr: string | null | undefined): Buffer => {
    const id = identityBody(ctl.identity());
    const item = Buffer.alloc(2 + 16 + id.length + 1);
    item.writeUInt16LE(1, 0);
    item.writeInt16BE(2, 2); item.writeUInt16BE(advertisePort, 4);
    advertisedIp(localAddr).split('.').forEach((x, k) => { item[6 + k] = +x; });
    id.copy(item, 18);
    item[item.length - 1] = 3;      /* state: operational */
    const b = Buffer.alloc(6);
    b.writeUInt16LE(1, 0); b.writeUInt16LE(0x0C, 2); b.writeUInt16LE(item.length, 4);
    return Buffer.concat([b, item]);
  };
  const listServices = (): Buffer => {
    const b = Buffer.alloc(2 + 4 + 20);
    b.writeUInt16LE(1, 0); b.writeUInt16LE(0x0100, 2); b.writeUInt16LE(20, 4);
    b.writeUInt16LE(1, 6); b.writeUInt16LE(0x0120, 8); b.write('Communications', 10, 'latin1');
    return b;
  };

  /* ── routing: a port-1 (backplane) hop to the controller's slot ── */
  const routeCheck = (portSegs: readonly PortSeg[]): RouteError | null => {
    if (!portSegs.length) { return null; }
    if (portSegs.length > 1) { return { ext: 0x0311 }; }
    const p = portSegs[0]!;
    if (p.extended || p.port !== 1) { return { ext: 0x0311 }; }
    const slot = ctl.effectiveSlot();
    if (p.link === slot) { return null; }
    if ((p.link as number) >= Number(settings().chassisSize)) { return { ext: 0x0312, slot: p.link } ; }
    return { ext: 0x0204, slot: p.link, empty: true };
  };
  const timeoutMs = (tick: number, ticks: number): number => (1 << (tick & 0x0F)) * ticks;

  /* ── Message Router requests (with protocol-error injection and logging) ── */
  const mr = (buf: Buffer, ctx: MrContext): Buffer => {
    const l = sim.link();
    if (l.error) {
      ctx.client?.error('injected protocol error');
      return reply(buf[0] || 0, Number(settings().protocolErrorStatus));
    }
    const r = handleMR(ctl, buf, ctx);
    if (sim.log.on) {
      let what = '';
      try { const q = parseRequest(buf); what = `${serviceName(q.service)} ${pathText(q.segs)}`; } catch { what = 'bad request'; }
      const st = r[2]!;
      log(st && st !== S.PARTIAL ? 'error' : 'out', ctx.client?.id, `${what} → ${st ? 'status ' + hex(st) + (r[3] ? '/' + hex(r.readUInt16LE(4)) : '') : 'ok'} (${r.length} B)`);
    }
    return r;
  };

  /* ── Connection Manager ── */
  const fwdTrailer = (serial: number, vendor: number, orig: number, remaining = 0): Buffer => { const b = Buffer.alloc(10); b.writeUInt16LE(serial, 0); b.writeUInt16LE(vendor, 2); b.writeUInt32LE(orig >>> 0, 4); b[8] = remaining; return b; };

  async function forwardOpen(st: Session, service: number, data: Buffer): Promise<Buffer> {
    const large = service === 0x5B;
    if (large && !settings().largeForwardOpen) { return reply(service, S.NOT_SUPPORTED); }
    if (data.length < (large ? 40 : 36)) { return reply(service, S.NOT_ENOUGH); }
    const tick = data[0]!, ticks = data[1]!;
    const toId = data.readUInt32LE(6), serial = data.readUInt16LE(10), vendor = data.readUInt16LE(12), orig = data.readUInt32LE(14), mult = data[18]!;
    const otRpi = data.readUInt32LE(22);
    const otParams = large ? data.readUInt32LE(26) : data.readUInt16LE(26);
    const toRpi = data.readUInt32LE(large ? 30 : 28);
    const words = data[large ? 39 : 35]!;
    const pathBuf = data.subarray(large ? 40 : 36, (large ? 40 : 36) + words * 2);
    const size = large ? otParams & 0xFFFF : otParams & 0x1FF;
    const fail = (ext: number, extra: readonly number[] = []): Buffer => reply(service, S.CONN_FAILURE, [ext, ...extra], fwdTrailer(serial, vendor, orig, words));
    let segs: Segment[];
    try { segs = parsePath(pathBuf); } catch { return fail(0x0315); }
    const ports = segs.filter((s): s is PortSeg => s.t === 'port');
    const rest = segs.filter(s => s.t !== 'port');
    const [r0, r1] = rest;
    if (rest.length && !(r0?.t === 'class' && r0.v === 0x02 && r1?.t === 'inst' && r1.v === 1)) { return fail(0x0315); }
    const rc = routeCheck(ports);
    if (rc) {
      if (rc.empty) { await sleep(Math.min(timeoutMs(tick, ticks), Number(settings().emptySlotDelayMs))); }
      log('error', st.client.id, `Forward Open to slot ${rc.slot ?? '?'} → 0x01/${hex(rc.ext)}`);
      return fail(rc.ext);
    }
    const max = large ? Math.min(0xFFFF, Number(settings().maxConnectionSize)) : 511;
    if (size > max || size < 16) { return fail(0x0109, [max]); }
    for (const c of conns.values()) { if (c.serial === serial && c.vendor === vendor && c.orig === orig) { return fail(0x0100); } }
    if (conns.size >= ctl.effectiveMaxConnections()) {
      log('error', st.client.id, `Forward Open refused: ${conns.size} connections open (limit ${ctl.effectiveMaxConnections()})`);
      return fail(Number(settings().connLimitCode));
    }
    let otId: number;
    do { otId = crypto.randomBytes(4).readUInt32LE(0) || 1; } while (conns.has(otId));
    const c: Connection = { otId, toId, serial, vendor, orig, size, large, st, timeoutMs: Math.max(1000, (otRpi / 1000) * (4 << Math.min(mult, 7))), last: Date.now(), lastSeq: -1, lastReply: null };
    conns.set(otId, c);
    st.conns.add(otId);
    updateClient(st);
    log('info', st.client.id, `${large ? 'Large ' : ''}Forward Open ok: size ${size}, O→T ${hex(otId)}, T→O ${hex(toId)}, timeout ${Math.round(c.timeoutMs / 1000)} s`);
    const b = Buffer.alloc(26);
    b.writeUInt32LE(otId, 0); b.writeUInt32LE(toId, 4); b.writeUInt16LE(serial, 8); b.writeUInt16LE(vendor, 10); b.writeUInt32LE(orig, 12);
    b.writeUInt32LE(otRpi, 16); b.writeUInt32LE(toRpi, 20);
    return reply(service, 0, [], b);
  }

  function forwardClose(st: Session, data: Buffer): Buffer {
    if (data.length < 10) { return reply(0x4E, S.NOT_ENOUGH); }
    const serial = data.readUInt16LE(2), vendor = data.readUInt16LE(4), orig = data.readUInt32LE(6);
    for (const c of conns.values()) {
      if (c.serial === serial && c.vendor === vendor && c.orig === orig) {
        conns.delete(c.otId); c.st.conns.delete(c.otId); updateClient(c.st);
        log('info', st.client.id, `Forward Close ${hex(c.otId)}`);
        return reply(0x4E, 0, [], fwdTrailer(serial, vendor, orig));
      }
    }
    return reply(0x4E, S.CONN_FAILURE, [0x0107], fwdTrailer(serial, vendor, orig));
  }

  async function unconnectedSend(st: Session, data: Buffer): Promise<Buffer> {
    if (data.length < 4) { return reply(0x52, S.NOT_ENOUGH); }
    const tick = data[0]!, ticks = data[1]!, len = data.readUInt16LE(2);
    const embedded = data.subarray(4, 4 + len);
    const o = 4 + len + (len & 1);
    const words = data[o] ?? 0;
    let route: Segment[];
    try { route = parsePath(data.subarray(o + 2, o + 2 + words * 2)); } catch { return reply(0x52, S.CONN_FAILURE, [0x0315], Buffer.from([words, 0])); }
    if (route.some(s => s.t !== 'port')) { return reply(0x52, S.CONN_FAILURE, [0x0315], Buffer.from([words, 0])); }
    const rc = routeCheck(route as PortSeg[]);
    if (rc) {
      if (rc.empty) { await sleep(Math.min(timeoutMs(tick, ticks), Number(settings().emptySlotDelayMs))); }
      log('error', st.client.id, `Unconnected Send to slot ${rc.slot ?? '?'} → 0x01/${hex(rc.ext)}`);
      return reply(0x52, S.CONN_FAILURE, [rc.ext], Buffer.from([words, 0]));
    }
    return unconnected(st, embedded, true);
  }

  /* an unconnected request: the Connection Manager, or the Message Router directly (bare) */
  async function unconnected(st: Session, buf: Buffer, wrapped = false): Promise<Buffer> {
    let q: CipRequest;
    try { q = parseRequest(buf); } catch (e) { return reply(buf[0] || 0, cipOf(e).cip || S.PATH_SYNTAX); }
    const [s0, s1] = q.segs;
    if (s0?.t === 'class' && s0.v === 0x06 && s1?.t === 'inst' && s1.v === 1) {
      switch (q.service) {
        case 0x52: return wrapped ? reply(0x52, S.NOT_SUPPORTED) : unconnectedSend(st, q.data);
        case 0x54: case 0x5B: return forwardOpen(st, q.service, q.data);
        case 0x4E: return forwardClose(st, q.data);
        default: return reply(q.service, S.NOT_SUPPORTED);
      }
    }
    return mr(buf, { cap: UNCONNECTED_CAP, client: st.client });
  }

  /* ── encapsulation ── */
  async function frame(sock: net.Socket, st: Session, f: Buffer): Promise<void> {
    const cmd = f.readUInt16LE(0), session = f.readUInt32LE(4), ctx = f.subarray(12, 20);
    const body = f.subarray(24);
    const l = sim.link();
    if (!l.up) { sock.destroy(); return; }
    if (l.latencyMs) { await sleep(l.latencyMs); if (sock.destroyed || !sim.link().up) { return; } }
    st.client.request();
    const send = (buf: Buffer): void => { if (!sock.destroyed) { sock.write(buf); } };
    switch (cmd) {
      case CMD.NOP: return;
      case CMD.LIST_IDENTITY: log('in', st.client.id, 'ListIdentity'); return send(encap(cmd, 0, 0, ctx, listIdentity(sock.localAddress)));
      case CMD.LIST_SERVICES: return send(encap(cmd, 0, 0, ctx, listServices()));
      case CMD.LIST_INTERFACES: return send(encap(cmd, 0, 0, ctx, Buffer.from([0, 0])));
      case CMD.REGISTER: {
        if (body.length < 4 || body.readUInt16LE(0) !== 1) { return send(encap(cmd, 0, 0x69, ctx, body.subarray(0, 4))); }
        if (!st.session) { st.session = crypto.randomBytes(4).readUInt32LE(0) || 1; }
        updateClient(st);
        log('in', st.client.id, `RegisterSession → ${hex(st.session)}`);
        return send(encap(cmd, st.session, 0, ctx, body.subarray(0, 4)));
      }
      case CMD.UNREGISTER: log('in', st.client.id, 'UnRegisterSession'); sock.end(); return;
      case CMD.SEND_RR: {
        if (!st.session || session !== st.session) { return send(encap(cmd, session, 0x64, ctx)); }
        const items = parseCpf(body);
        const data = items?.find(i => i.type === 0xB2);
        if (!data) { return send(encap(cmd, session, 0x03, ctx)); }
        if (sim.log.on) { try { const q = parseRequest(data.data); log('in', st.client.id, `UCMM ${serviceName(q.service)} ${pathText(q.segs)}`); } catch { /* logged on reply */ } }
        const r = await unconnected(st, data.data);
        if (sock.destroyed) { return; }
        return send(encap(cmd, session, 0, ctx, cpf([{ type: 0x0000, data: Buffer.alloc(0) }, { type: 0x00B2, data: r }])));
      }
      case CMD.SEND_UNIT: {
        if (!st.session || session !== st.session) { return send(encap(cmd, session, 0x64, ctx)); }
        const items = parseCpf(body);
        const addr = items?.find(i => i.type === 0xA1), data = items?.find(i => i.type === 0xB1);
        if (!addr || !data || addr.data.length < 4 || data.data.length < 2) { return send(encap(cmd, session, 0x03, ctx)); }
        const c = conns.get(addr.data.readUInt32LE(0));
        if (!c || c.st !== st) { log('error', st.client.id, 'SendUnitData on an unknown connection'); return send(encap(cmd, session, 0x64, ctx)); }
        c.last = Date.now();
        const seq = data.data.readUInt16LE(0);
        let r: Buffer;
        if (seq === c.lastSeq && c.lastReply) { r = c.lastReply; }        /* a retry: resend, do not re-execute */
        else {
          const req = data.data.subarray(2);
          if (sim.log.on) { try { const q = parseRequest(req); log('in', st.client.id, `#${seq} ${serviceName(q.service)} ${pathText(q.segs)}`); } catch { /* */ } }
          r = mr(req, { cap: c.size, client: st.client });
          c.lastSeq = seq; c.lastReply = r;
        }
        const a = Buffer.alloc(4); a.writeUInt32LE(c.toId);
        const s = Buffer.alloc(2); s.writeUInt16LE(seq);
        return send(encap(cmd, session, 0, ctx, cpf([{ type: 0x00A1, data: a }, { type: 0x00B1, data: Buffer.concat([s, r]) }])));
      }
      default:
        return send(encap(cmd, session, 0x01, ctx));
    }
  }

  function updateClient(st: Session): void {
    const list = [...st.conns].map(id => conns.get(id)).filter((c): c is Connection => !!c).map(c => `${hex(c.otId)}:${c.size}${c.large ? 'L' : ''}`);
    st.client.update({ info: { session: st.session ? hex(st.session) : '—', connections: list.join(' ') || '—' } });
  }

  function onConnection(sock: net.Socket): void {
    const l = sim.link();
    if (!l.accept || socks.size >= Number(settings().maxSessions)) { sock.destroy(); return; }
    sock.setNoDelay(true);
    keepAlive(sock);
    const client = sim.clients.add({ protocol: 'EtherNet/IP', remote: `${(sock.remoteAddress || '').replace(/^::ffff:/, '')}:${sock.remotePort}`, kick: () => sock.destroy() });
    const st: Session = { client, session: 0, conns: new Set(), buf: Buffer.alloc(0) };
    socks.set(sock, st);
    const push = requestQueue(sock, e => log('error', client.id, 'internal error: ' + e.message));
    sock.on('data', (d: Buffer) => {
      st.buf = st.buf.length ? Buffer.concat([st.buf, d]) : d;
      while (st.buf.length >= 24) {
        const len = st.buf.readUInt16LE(2);
        if (st.buf.length < 24 + len) { break; }
        const f = Buffer.from(st.buf.subarray(0, 24 + len));
        st.buf = st.buf.subarray(24 + len);
        push(() => frame(sock, st, f));
      }
    });
    const done = (): void => {
      if (!socks.has(sock)) { return; }
      socks.delete(sock);
      for (const id of st.conns) { conns.delete(id); }
      st.client.close();
    };
    sock.on('close', done);
    sock.on('error', done);
  }

  /* ── UDP: ListIdentity / ListServices broadcasts ── */
  function onUdp(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    if (msg.length < 24) { return; }
    const l = sim.link();
    if (!l.powered || !l.up) { return; }
    const cmd = msg.readUInt16LE(0), ctx = msg.subarray(12, 20);
    let out: Buffer | null = null;
    if (cmd === CMD.LIST_IDENTITY) { out = encap(cmd, 0, 0, ctx, listIdentity(null)); }
    else if (cmd === CMD.LIST_SERVICES) { out = encap(cmd, 0, 0, ctx, listServices()); }
    if (!out) { return; }
    const packet = out;
    const send = (): void => { udpSock?.send(packet, rinfo.port, rinfo.address); };
    if (l.latencyMs) { setTimeout(send, l.latencyMs); } else { send(); }
    log('in', null, `UDP ListIdentity from ${rinfo.address}:${rinfo.port}`);
  }

  /* ── listeners, power and link ── */
  const listenOn = (p: number, h: string): Promise<number> => new Promise((res, rej) => {
    const srv = net.createServer(onConnection);
    srv.once('error', rej);
    srv.listen(p, h, () => { tcp.push(srv); res((srv.address() as AddressInfo).port); });
  });
  /* both ports or neither, so a failed start leaves nothing open */
  const listenTcp = async (): Promise<void> => {
    port = await listenOn(port, host);
    if (networkPort) { try { await listenOn(networkPort, '0.0.0.0'); } catch (e) { await close(); throw e; } }
  };
  /* The error when the port is taken. Never with reuseAddr: Windows then gives a port that another program holds, and
     that program gets the messages. */
  const bindUdp = (): Promise<Error | null> => new Promise(res => {
    const u = dgram.createSocket('udp4');
    udpSock = u;
    u.on('message', onUdp);
    u.once('error', e => { try { u.close(); } catch { /* */ } udpSock = null; res(e); });
    u.bind(port, host, () => { try { u.setBroadcast(true); } catch { /* */ } res(null); });
  });
  /* port 0 is any port that is free for both TCP and UDP */
  const listen = async (): Promise<void> => {
    const any = port === 0;
    for (let tries = 1; ; tries++) {
      await listenTcp();
      const e = udp ? await bindUdp() : null;
      if (!e) { return; }
      if (!any || tries === 20) { log('error', null, `UDP ${port} unavailable, so nothing finds this controller by ListIdentity: ${e.message}`); return; }
      await close();
      port = 0;
    }
  };
  const close = async (): Promise<void> => {
    for (const s of socks.keys()) { s.destroy(); }
    conns.clear();
    if (udpSock) { try { udpSock.close(); } catch { /* */ } udpSock = null; }
    await Promise.all(tcp.splice(0).map(t => new Promise(res => t.close(res))));
  };

  const applyLink = async (): Promise<void> => {
    const l = sim.link();
    if (!l.powered) { if (tcp.length) { await close(); log('info', null, 'power off: EtherNet/IP port closed'); } return; }
    if (!tcp.length) { await listen(); log('info', null, `power on: listening on ${port}`); }
    if (!l.up) { for (const s of socks.keys()) { s.destroy(); } }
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
  const onDevice = (e: DeviceEvent): void => { if (e.changed.includes('name') || e.changed.includes('*')) { log('info', null, 'controller name is now ' + ctl.controllerName()); } };
  sim.on('device', onDevice);

  /* connection inactivity: RPI × multiplier [PROTOCOL.md §3] */
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const c of conns.values()) {
      if (now - c.last > c.timeoutMs) { conns.delete(c.otId); c.st.conns.delete(c.otId); updateClient(c.st); log('info', c.st.client.id, `connection ${hex(c.otId)} timed out`); }
    }
  }, 1000);
  sweep.unref?.();

  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] EtherNet/IP (CIP, Logix tag services) on tcp/udp ${host === '0.0.0.0' ? '*' : host}:${port}${networkPort ? ` and tcp *:${networkPort}` : ''}, controller slot ${ctl.effectiveSlot()}`);

  return {
    ctl,
    get port() { return port; },
    connections: () => [...conns.values()],
    close: async () => { clearInterval(sweep); sim.off('link', onLink); sim.off('device', onDevice); ctl.detach(); clearTimeout(retry); await linkWork; clearTimeout(retry); await close(); }
  };
}
