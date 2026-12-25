/*
 * The scale's three TCP ports, each the way a weigh terminal's Ethernet card offers it:
 *
 *   MT-SICS (default 4001)              request / response, ASCII lines, CR LF (src/sics.ts); SIR streams until the
 *                                       next command
 *   continuous output (default 4002)    no requests: a continuous output frame every 1 / continuousHz s (src/continuous.ts)
 *   shared data (default 1701)          read / write / callback of named fields (src/shared-data.ts)
 *
 * Every core rule from the template holds on all three: power off closes the ports (and powers the scale off: a
 * power cycle loses the zero until the power-up zero is captured again), link down drops the sockets, refuse
 * refuses new connections, injected latency delays the answers, an injected protocol error answers ET on MT-SICS,
 * 99R on shared data and sends a frame with a bad checksum on the continuous output. Each client is registered
 * (sim.clients) and logged (sim.log). Several clients at once on each port.
 */
import net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { keepAlive, requestQueue } from '@fuuz-sims/sdk';
import type { ClientHandle, Sim } from '@fuuz-sims/sdk';
import type { Scale, ScaleSettings } from '../scale.ts';
import { sicsCommand } from '../sics.ts';
import type { SicsIdent } from '../sics.ts';
import { encodeFrame } from '../continuous.ts';
import { createSession } from '../shared-data.ts';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
/* a client that does not read misses frames, it does not fill the memory */
const behind = (sock: Socket) => sock.writableLength > 65536;
const ipOf = (a: unknown) => String(a || '').replace(/^::ffff:/, '');

export interface Ports { sics: number; continuous: number; sharedData: number }
export interface ScaleServer { readonly ports: Ports; close(): Promise<void> }
export interface ServerOptions { ports: Ports; host?: string; ident(): SicsIdent; apply(patch: Partial<ScaleSettings>): void }

interface Listener { port: number; readonly open: boolean; listen(): Promise<void>; close(): Promise<void>; dropAll(): void }

/* one TCP listener that follows the core's power and link rules */
function listener(sim: Sim, name: string, port: number, host: string, onSocket: (sock: Socket, client: ClientHandle) => () => void): Listener {
  let server: net.Server | null = null;
  const socks = new Map<Socket, () => void>();
  const onConnection = (sock: Socket) => {
    if (!sim.link().accept) { sock.destroy(); return; }
    const client = sim.clients.add({ protocol: name, remote: `${ipOf(sock.remoteAddress)}:${sock.remotePort}`, kick: () => sock.destroy() });
    sock.setNoDelay(true);
    keepAlive(sock);
    const stop = onSocket(sock, client);
    socks.set(sock, stop);
    const done = () => { const s = socks.get(sock); if (s) { socks.delete(sock); s(); client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  };
  const self: Listener = {
    port,
    get open() { return server !== null; },
    listen: () => new Promise<void>((res, rej) => {
      const srv = net.createServer(onConnection);
      server = srv;
      srv.once('error', e => { server = null; rej(e); });
      srv.listen(self.port, host, () => { self.port = (srv.address() as AddressInfo).port; res(); });
    }),
    dropAll: () => { for (const s of socks.keys()) { s.destroy(); } },
    close: () => new Promise<void>(res => {
      self.dropAll();
      if (!server) { return res(); }
      const s = server; server = null;
      s.close(() => res());
    })
  };
  return self;
}

/* a line reader: calls fn with each line (CR LF or LF), in order, one at a time; lines still waiting when the client is gone are dropped */
function lines(sock: Socket, fn: (line: string) => Promise<void> | void, maxBuffer = 4096) {
  let buf = '';
  const push = requestQueue(sock, () => {});
  sock.setEncoding('latin1');
  sock.on('data', (d: string) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
      push(() => fn(line));
    }
    if (buf.length > maxBuffer) { const line = buf; buf = ''; push(() => fn(line)); }
  });
}

export async function startServer(sim: Sim, scale: Scale, o: ServerOptions): Promise<ScaleServer> {
  const host = o.host || '0.0.0.0';
  const logOn = () => sim.log.on;
  const waitStable = async (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { if (scale.stable) { return true; } await sleep(25); } return scale.stable; };

  /* MT-SICS */
  const sics = listener(sim, 'MT-SICS', o.ports.sics, host, (sock, client) => {
    let repeat: ReturnType<typeof setInterval> | null = null;
    const stopRepeat = () => { if (repeat) { clearInterval(repeat); repeat = null; } };
    const send = (l: string) => { if (!sock.destroyed) { sock.write(l + '\r\n', 'latin1'); } };
    lines(sock, async line => {
      if (!line.trim()) { return; }
      stopRepeat();
      client.request();
      if (logOn()) { sim.log.add({ dir: 'in', client: client.id, summary: line.trim().slice(0, 120) }); }
      const l = sim.link();
      if (l.latencyMs) { await sleep(l.latencyMs); }
      if (!sim.link().up) { return; }
      if (l.error) { client.error('injected protocol error'); send('ET'); if (logOn()) { sim.log.add({ dir: 'error', client: client.id, summary: 'ET (injected protocol error)' }); } return; }
      const r = await sicsCommand({ scale, ident: o.ident, waitStable, apply: o.apply }, line);
      for (const x of r.lines) { send(x); }
      if (logOn()) { sim.log.add({ dir: /^E[STL]$/.test(r.lines[0] || '') ? 'error' : 'out', client: client.id, summary: r.lines.length > 1 ? `${r.lines[0]} (+${r.lines.length - 1} lines)` : r.lines[0] || '' }); }
      if (r.repeat) {
        const hz = Math.max(0.2, Math.min(50, Number(scale.settings().sirHz) || 10));
        repeat = setInterval(async () => {
          if (sock.destroyed || !sim.link().up) { stopRepeat(); return; }
          if (behind(sock)) { return; }
          const rr = await sicsCommand({ scale, ident: o.ident, waitStable, apply: o.apply }, 'SI');
          send(rr.lines[0]!);
        }, 1000 / hz);
      }
    });
    return stopRepeat;
  });

  /* continuous output */
  const cont = listener(sim, 'Continuous output', o.ports.continuous, host, (sock, client) => {
    let timer: ReturnType<typeof setTimeout> | null = null, frames = 0;
    const frame = () => {
      const st = scale.status(), s = scale.settings();
      const buf = encodeFrame({
        weight: st.tareActive ? st.net : st.gross, tare: st.tare, step: st.increment, unit: st.unit, net: st.tareActive,
        motion: !st.stable, outOfRange: st.overload || st.underload, zeroNotCaptured: !st.zeroCaptured, printRequest: st.printRequest,
        expand: s.expandX10, checksum: s.continuousChecksum
      });
      if (sim.link().error && buf.length > 17) { buf[17] = (buf[17]! + 1) & 0x7f; }
      return buf;
    };
    const tickOnce = () => {
      timer = null;
      if (sock.destroyed) { return; }
      const l = sim.link();
      if (l.up && scale.powered && !behind(sock)) {
        sock.write(frame());
        frames++;
        if (frames % 50 === 1) { client.request(); client.update({ info: { frames } }); }
      }
      const hz = Math.max(0.2, Math.min(50, Number(scale.settings().continuousHz) || 10));
      timer = setTimeout(tickOnce, 1000 / hz + (l.latencyMs || 0));
    };
    if (logOn()) { sim.log.add({ dir: 'info', client: client.id, summary: `continuous output to ${ipOf(sock.remoteAddress)} at ${scale.settings().continuousHz} Hz` }); }
    sock.on('data', () => { /* the stream takes no requests */ });
    tickOnce();
    return () => { if (timer) { clearTimeout(timer); timer = null; } };
  });

  /* shared data */
  const sessions = new Map<ReturnType<typeof createSession>, Socket>();
  const shared = listener(sim, 'Shared data', o.ports.sharedData, host, (sock, client) => {
    const session = createSession({
      scale, apply: o.apply,
      send: l => { if (!sock.destroyed) { sock.write(l + '\r\n', 'latin1'); } },
      close: () => { sock.end(); },
      log: (dir, summary) => { if (logOn()) { sim.log.add({ dir, client: client.id, summary: summary.slice(0, 160) }); } }
    });
    sessions.set(session, sock);
    lines(sock, async line => {
      if (!line.trim()) { return; }
      client.request();
      const l = sim.link();
      if (l.latencyMs) { await sleep(l.latencyMs); }
      if (!sim.link().up) { return; }
      if (l.error) { client.error('injected protocol error'); sock.write('99R000~protocol error~\r\n'); return; }
      session.handle(line);
    });
    return () => { sessions.delete(session); };
  });
  const poll = setInterval(() => { if (sim.link().up) { for (const [s, sock] of sessions) { if (!behind(sock)) { s.poll(); } } } }, 100);

  const all = [sics, cont, shared];
  const listenAll = async () => { for (const x of all) { if (!x.open) { await x.listen(); } } };
  const closeAll = async () => { for (const x of all) { await x.close(); } };
  const applyLink = async () => {
    const l = sim.link();
    if (!l.powered) { if (all.some(x => x.open)) { await closeAll(); sim.log.add({ dir: 'info', summary: 'power off: ports closed' }); } return; }
    if (!all.every(x => x.open)) { await listenAll(); sim.log.add({ dir: 'info', summary: `power on: listening on ${sics.port}, ${cont.port}, ${shared.port}` }); }
    if (!l.up) { for (const x of all) { x.dropAll(); } }
  };
  /* link changes one at a time; a port taken while the power was off is tried again until it is free */
  let linkWork = Promise.resolve();
  let retry: NodeJS.Timeout | undefined;
  const onLink = () => {
    clearTimeout(retry);
    scale.power(sim.link().powered);
    linkWork = linkWork.then(applyLink).catch((e: unknown) => {
      sim.log.add({ dir: 'error', summary: `cannot listen: ${(e as Error).message}; trying again` });
      clearTimeout(retry);
      retry = setTimeout(onLink, 2000);
    });
  };
  sim.on('link', onLink);
  if (sim.link().powered) { await listenAll(); } else { scale.power(false); }
  const where = host === '0.0.0.0' ? 'localhost' : host;
  console.log(`[${sim.app.id}] MT-SICS tcp://${where}:${sics.port} · continuous output tcp://${where}:${cont.port} · shared data tcp://${where}:${shared.port}`);
  return {
    get ports() { return { sics: sics.port, continuous: cont.port, sharedData: shared.port }; },
    close: async () => { clearInterval(poll); sim.off('link', onLink); clearTimeout(retry); await linkWork; clearTimeout(retry); await closeAll(); }
  };
}
