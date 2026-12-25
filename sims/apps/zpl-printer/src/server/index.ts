/*
 * The printer's raw TCP port (9100): what a ZPL printer's network card does with a socket.
 *
 *   ^XA … ^XZ      a label format: queued, printed (^PQ copies), stored with its SVG rendering (printer.ts).
 *                  Any number per connection and per TCP chunk; a format may span chunks. Nothing is sent back.
 *   ~HS            host status: three <STX>…<ETX><CR><LF> lines (paper out, pause, formats in buffer, head up, ribbon out …)
 *   ~HI            host identification (model, firmware, dots per mm, memory)
 *   ~HQES          host query, error status (paper out, ribbon out, head open bits)
 *   ~HQSN          serial number
 *   ~JA            cancel all formats not yet printed
 *   ~PS / ~PP      resume / pause (the Paused condition)
 *   ~JR            reset: cancel all, resume
 *   other ~xx      ignored (logged)
 *
 * The connection stays open until the client closes it (the Fuuz tcpPrinter driver writes the job and closes).
 * A format still open (no ^XZ) when the client closes is discarded and logged.
 * Every core rule from the template holds: power off closes the port, link down drops sockets, refuse / Offline
 * refuse new connections, injected latency delays processing, an injected protocol error corrupts (discards) the
 * format, each client is registered and logged.
 */
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { keepAlive, requestQueue } from '@fuuz-sims/sdk';
import type { ClientHandle, Sim, ValueChange } from '@fuuz-sims/sdk';
import { ZplStream, hostStatus, hostIdent, hostErrors } from './zpl.ts';
import type { ZplItem } from './zpl.ts';
import type { Printer } from './printer.ts';
import { decodeEnv } from './schemas.ts';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const ipOf = (a: unknown) => String(a || '').replace(/^::ffff:/, '');

interface Session { client: ClientHandle; stream: ZplStream; ip: string; remote: string; formats: number }
type Tilde = Extract<ZplItem, { kind: 'tilde' }>;

export interface PrinterServer {
  readonly port: number;
  close(): Promise<void>;
}

export async function startServer(sim: Sim, printer: Printer, { port = decodeEnv(process.env).protocolPort, host = '0.0.0.0' }: { port?: number; host?: string } = {}): Promise<PrinterServer> {
  let server: net.Server | null = null;
  const sessions = new Map<net.Socket, Session>();   /* socket -> { client, stream } */
  const identity = (): Record<string, unknown> => sim.cfg.device.identity || {};

  const send = (sock: net.Socket, s: Session, text: string, summary: string) => {
    if (sock.destroyed) { return; }
    sock.write(text, 'latin1');
    if (sim.log.on) { sim.log.add({ dir: 'out', client: s.client.id, summary, detail: text.replace(/\u0002/g, '<STX>').replace(/\u0003/g, '<ETX>').replace(/\r/g, '<CR>').replace(/\n/g, '<LF>') }); }
  };

  const tilde = (sock: net.Socket, s: Session, t: Tilde) => {
    const st = printer.status();
    if (sim.log.on) { sim.log.add({ dir: 'in', client: s.client.id, summary: t.raw.slice(0, 200).trim() }); }
    switch (t.cmd) {
      case 'HS': send(sock, s, hostStatus(st), `host status: ${st.status.toLowerCase()}, ${st.formatsQueued} in buffer`); return;
      case 'HI': send(sock, s, hostIdent({ model: String(identity()['model'] || 'ZPL-SIM-203'), firmware: String(identity()['firmware'] || 'SIM1.0'), dpmm: st.dpmm }), 'host identification'); return;
      case 'HQ':
        if (t.arg === 'ES') { send(sock, s, hostErrors(st), `error status: ${[st.paperOut && 'paper out', st.ribbonOut && 'ribbon out', st.headOpen && 'head open'].filter(Boolean).join(', ') || 'no errors'}`); return; }
        if (t.arg === 'SN') { send(sock, s, '\u0002' + String(identity()['serial'] || '') + '\u0003\r\n', 'serial number'); return; }
        if (sim.log.on) { sim.log.add({ dir: 'info', client: s.client.id, summary: `~HQ${t.arg} not simulated: no answer` }); }
        return;
      case 'JA': { const n = printer.cancelAll(); if (sim.log.on) { sim.log.add({ dir: 'info', client: s.client.id, summary: `cancel all: ${n} format${n === 1 ? '' : 's'} dropped` }); } return; }
      case 'PS': writeTag('Paused', false); return;
      case 'PP': writeTag('Paused', true); return;
      case 'JR': printer.cancelAll(); writeTag('Paused', false); return;
      default: if (sim.log.on) { sim.log.add({ dir: 'info', client: s.client.id, summary: `~${t.cmd} ignored by the simulator` }); }
    }
  };
  const writeTag = (id: string, v: unknown) => { try { sim.write(id, v, 'device'); } catch { /* removed */ } };

  const handle = async (sock: net.Socket, s: Session, text: string) => {
    const dropped = s.stream.dropped, items = s.stream.push(text);
    if (s.stream.dropped > dropped) { s.client.error('more than 8 MB without an end: discarded'); }
    if (!items.length) { return; }
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().up) { return; }
    for (const it of items) {
      s.client.request();
      if (it.kind === 'tilde') { tilde(sock, s, it); continue; }
      if (sim.link().error) {
        s.client.error('injected data error');
        if (sim.log.on) { sim.log.add({ dir: 'error', client: s.client.id, summary: 'data error (injected): format discarded', detail: it.zpl }); }
        continue;
      }
      const r = printer.receive(it.zpl, { client: s.ip, remote: s.remote, clientId: s.client.id, source: 'tcp' });
      if (!r.accepted) { s.client.error(r.reason); }
      if (r.printed) { s.formats++; s.client.update({ info: { formats: s.formats } }); }
    }
  };

  const onConnection = (sock: net.Socket) => {
    const l = sim.link();
    const st = printer.status();
    if (!l.accept || st.offline || sessions.size >= Math.max(1, Number(printer.settings().maxClients) || 8)) {
      if (sim.log.on) { sim.log.add({ dir: 'error', summary: `connection from ${ipOf(sock.remoteAddress)} refused (${st.offline ? 'offline' : 'too many clients'})` }); }
      sock.destroy();
      return;
    }
    const remote = `${ipOf(sock.remoteAddress)}:${sock.remotePort}`;
    const client = sim.clients.add({ protocol: 'ZPL raw TCP', remote, info: { formats: 0 }, kick: () => sock.destroy() });
    const s: Session = { client, stream: new ZplStream(), ip: ipOf(sock.remoteAddress), remote, formats: 0 };
    sessions.set(sock, s);
    keepAlive(sock);
    const dec = new StringDecoder('utf8');
    /* a job is printed to its end, also when its sender is gone */
    const push = requestQueue(sock, e => client.error(e.message), { max: 8, afterClose: true });
    sock.on('data', (d: Buffer) => { const text = dec.write(d); push(() => handle(sock, s, text)); });
    sock.on('end', () => {
      push(() => handle(sock, s, dec.end()));
      push(() => {
        if (s.stream.pending && sim.log.on) { sim.log.add({ dir: 'error', client: client.id, summary: 'connection closed inside a format (no ^XZ): discarded', detail: s.stream.buf.slice(0, 4000) }); }
        sock.end();
      });
    });
    const done = () => { if (sessions.delete(sock)) { client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  };

  const listen = () => new Promise<void>((res, rej) => {
    const srv = net.createServer({ allowHalfOpen: true }, onConnection);
    server = srv;
    srv.once('error', e => { server = null; rej(e); });
    srv.listen(port, host, () => { port = (srv.address() as AddressInfo).port; res(); });
  });
  const dropAll = () => { for (const s of sessions.keys()) { s.destroy(); } };
  const close = () => new Promise<void>(res => {
    dropAll();
    if (!server) { return res(); }
    const s = server; server = null;
    s.close(() => res());
  });
  const applyLink = async () => {
    const l = sim.link();
    if (!l.powered) { await close(); sim.log.add({ dir: 'info', summary: 'power off: port closed' }); return; }
    if (!server) { await listen(); sim.log.add({ dir: 'info', summary: 'power on: listening on ' + port }); }
    if (!l.up) { dropAll(); }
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
  /* the Offline condition drops open connections */
  const onValues = (batch: ValueChange[]) => { if (sessions.size && batch.some(v => v.id === 'Offline' && v.value === true)) { dropAll(); } };
  sim.on('values', onValues);

  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] ZPL raw TCP on tcp://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  return {
    get port() { return port; },
    close: async () => { sim.off('link', onLink); sim.off('values', onValues); clearTimeout(retry); await linkWork; clearTimeout(retry); await close(); }
  };
}
