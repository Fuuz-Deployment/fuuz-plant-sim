/*
 * The MTConnect side of the simulator: one HTTP front on the agent port, one agent back end.
 *
 *   back end 'node'      our Node agent (Haas-style presets, and the fallback when cppagent is absent)
 *   back end 'cppagent'  mtconnect/agent 2.8 as a child process, fed by our SHDR adapter; the front proxies to it
 *
 * The front applies the core's device faults the way a client would meet them:
 *   powerOff       the agent port is closed (and cppagent is stopped; power on = new instanceId)
 *   refuse         new HTTP connections are reset
 *   commLoss/flap  the ADAPTER link drops: the agent keeps answering, every item goes UNAVAILABLE
 *   latency        each reply is delayed
 *   protocolError  a sampled share of requests get HTTP 500 with an MTConnectError INTERNAL_ERROR
 *   notRunning     E-stop TRIGGERED, execution STOPPED (machine.ts)
 * and registers each TCP connection as a client (requests, open streams) and logs every request.
 */
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import os from 'node:os';
import type { ClientHandle, Settings, SettingsEvent, Simulator } from '@fuuz-sims/sdk';
import { Feed } from '../mtc/feed.ts';
import { NodeAgent } from '../mtc/node-agent.ts';
import type { AgentHooks } from '../mtc/node-agent.ts';
import { ShdrAdapter } from '../mtc/shdr.ts';
import { CppAgent, cppagentAvailable } from '../mtc/cppagent.ts';
import { errorDoc } from '../mtc/xml.ts';
import { Machine } from '../machine.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export interface ServerOptions {
  /* agent HTTP port; default settings.port */
  port?: number | undefined;
  host?: string | undefined;
  /* 'auto' | 'node' | 'cppagent' (auto: settings.agentBackend) */
  backend?: string | undefined;
  /* for cppagent files */
  dataDir?: string | undefined;
  shdrPort?: number | undefined;
  cppagentPort?: number | undefined;
  bin?: string | undefined;
}

export interface CncServer {
  readonly port: number;
  backend: string;
  feed: Feed;
  machine: Machine;
  node: NodeAgent | null;
  cpp: CppAgent | null;
  shdr: ShdrAdapter | null;
  whenSettled(): Promise<void>;
  close(): Promise<void>;
}

export async function startServer(sim: Simulator, opts: ServerOptions = {}): Promise<CncServer> {
  const settings = (): Settings => sim.cfg.settings || {};
  const log = (dir: string, summary: string) => sim.log.add({ dir, summary });
  const feed = new Feed(sim);
  const machine = new Machine(sim, feed);
  const host = opts.host || '0.0.0.0';
  const envPort = opts.port;
  let port = envPort ?? Number(settings()['port'] || 5000);

  /* ── back end ── */
  const wanted = opts.backend && opts.backend !== 'auto' ? opts.backend : String(settings()['agentBackend'] || 'node');
  let backend = 'node';
  let node: NodeAgent | null = null, cpp: CppAgent | null = null, shdr: ShdrAdapter | null = null;
  let throttle = 0;
  const cppLog = (dir: string, msg: string) => {
    /* the agent retries the adapter every second while the link is down: one line per 30 s is enough */
    if (/Connector::/.test(msg)) { if (Date.now() - throttle < 30000) { return; } throttle = Date.now(); msg += ' (agent ↔ adapter link; repeats suppressed for 30 s)'; }
    if (/Session::fail|Could not find data item: .*_update_rate/.test(msg)) { return; }
    log(dir, msg);
  };
  if (wanted === 'cppagent' && cppagentAvailable(opts.bin)) {
    backend = 'cppagent';
    shdr = new ShdrAdapter(feed, {
      port: opts.shdrPort ?? 7878, heartbeatMs: 10000, log: (d, m) => log(d, m),
      header: () => { const i = sim.cfg.device.identity || {}; return [`adapterVersion: 2.0`, `shdrVersion: 2`, `manufacturer: ${String(i['manufacturer'] || '')}`, `serialNumber: ${String(i['serialNumber'] || '')}`].filter(l => !/: $/.test(l)); }
    });
    await shdr.start();
    const agent = new CppAgent({ dir: opts.dataDir || path.join(os.tmpdir(), 'mtconnect-cnc-agent'), port: opts.cppagentPort ?? 5099, shdrPort: shdr.port, settings, feed, log: cppLog, bin: opts.bin });
    cpp = agent;
    feed.on('model', () => { if (sim.link().powered) { agent.restart().then(() => log('info', 'cppagent restarted with the new device model (new instanceId)')).catch((e: Error) => log('error', 'cppagent restart failed: ' + e.message)); } });
  } else {
    if (wanted === 'cppagent') { log('info', 'cppagent is not installed here (MTCAGENT_BIN); serving this preset with the built-in Node agent instead'); }
    node = new NodeAgent(feed, { settings, log });
  }

  /* ── HTTP front ── */
  const conns = new Map<Socket, ClientHandle>();     /* socket -> client handle */
  const errDoc = (code: string, msg: string) => errorDoc({ creationTime: new Date().toISOString(), sender: settings()['sender'] || os.hostname(), instanceId: node?.instanceId ?? 0, version: settings()['headerVersion'] || `${String(settings()['schemaVersion'] || '2.0')}.0.0`, bufferSize: settings()['bufferSize'] || 131072 }, String(settings()['schemaVersion'] || '2.0'), code, msg);

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const client = conns.get(req.socket);
    client?.request();
    const t0 = Date.now();
    if (sim.log.on) { sim.log.add({ dir: 'in', client: client?.id, summary: `${req.method} ${req.url}` }); }
    res.on('finish', () => { if (sim.log.on) { sim.log.add({ dir: res.statusCode >= 400 ? 'error' : 'out', client: client?.id, summary: `${res.statusCode} ${req.url} (${Date.now() - t0} ms)` }); } });
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().powered || req.socket.destroyed) { req.socket.destroy(); return; }
    if (l.error) {
      client?.error('injected protocol error');
      res.writeHead(500, { 'Content-Type': 'text/xml' });
      res.end(errDoc('INTERNAL_ERROR', 'Internal agent error'));
      return;
    }
    const hooks: Required<AgentHooks> = {
      stream: info => {
        client?.update({ info: { streaming: `${info.kind} every ${info.interval} ms` } });
        return () => client?.update({ info: { streaming: null } });
      }
    };
    if (cpp) {
      const url = String(req.url);
      if (/[?&]interval=/.test(url)) { hooks.stream({ kind: url.includes('current') ? 'current' : 'sample', interval: (url.match(/interval=(\d+)/) || [])[1] }); res.on('close', () => client?.update({ info: { streaming: null } })); }
      cpp.forward(req, res, e => {
        if (!res.headersSent) { res.writeHead(503, { 'Content-Type': 'text/xml' }); res.end(errDoc('INTERNAL_ERROR', 'Agent not available: ' + e.message)); } else { res.destroy(); }
      });
      return;
    }
    node!.handle(req, res, hooks);
  };

  let server: http.Server | null = null;
  const listen = () => new Promise<void>((res, rej) => {
    const srv = http.createServer(handler);
    server = srv;
    srv.keepAliveTimeout = 5000;
    srv.on('connection', (sock: Socket) => {
      const l = sim.link();
      if (!l.powered || sim.faults.device('refuse')) { sock.destroy(); return; }
      const c = sim.clients.add({ protocol: 'MTConnect HTTP', remote: `${sock.remoteAddress}:${sock.remotePort}`, kick: () => sock.destroy() });
      conns.set(sock, c);
      sock.on('close', () => { conns.delete(sock); c.close(); });
    });
    srv.once('error', e => { server = null; rej(e); });
    srv.listen(port, host, () => { port = (srv.address() as AddressInfo).port; res(); });
  });
  const unlisten = () => new Promise<void>(res => {
    if (!server) { return res(); }
    const s = server; server = null;
    for (const sock of conns.keys()) { sock.destroy(); }
    s.close(() => res());
    s.closeAllConnections?.();
  });

  /* power: port closed while off; the agent restarts on power on (new instanceId) */
  let powering: Promise<void> = Promise.resolve();
  let started = sim.link().powered;
  /* a port taken while the power was off is tried again until it is free */
  let retry: NodeJS.Timeout | undefined;
  const tryAgain = (e: unknown) => {
    log('error', `cannot listen on ${port}: ${(e as Error).message}; trying again`);
    clearTimeout(retry);
    retry = setTimeout(onPower, 2000);
  };
  const onPower = () => {
    clearTimeout(retry);
    powering = powering.then(async () => {
      if (!sim.link().powered) {
        if (cpp && started) { await cpp.stop(); }
        started = false;
        if (server) { await unlisten(); log('info', 'power off: agent port closed'); }
        return;
      }
      if (!started) { if (cpp) { await cpp.start(); } else { node!.reset('power on'); } started = true; }
      if (!server) { await listen(); log('info', `power on: agent listening on ${port}`); }
    }).catch(tryAgain);
  };
  sim.on('link', onPower);

  /* a settings change of the port (when no PROTOCOL_PORT override) moves the listener */
  const onSettings = (e: SettingsEvent) => {
    const np = Number(e.settings['port'] || 5000);
    if (envPort === undefined && np !== port) {
      powering = powering.then(async () => {
        if (!server) { port = np; return; }   /* used at power on, or by the next try */
        const old = port;
        await unlisten();
        port = np;
        try { await listen(); log('info', 'agent port moved to ' + port); } catch (e) {
          log('error', `cannot listen on port ${np} (${(e as Error).message}); staying on ${old}`);
          port = old;
          await listen();
        }
      }).catch(tryAgain);
    }
  };
  sim.on('settings', onSettings);

  if (sim.link().powered) {
    if (cpp) { await cpp.start(); }
    await listen();
  }
  log('info', `MTConnect agent (${backend}) on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  console.log(`[${sim.app.id}] MTConnect agent (${backend}${wanted !== backend ? `, wanted ${wanted}` : ''}) on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);

  return {
    get port() { return port; },
    backend, feed, machine, node, cpp, shdr,
    whenSettled: () => powering,
    close: async () => {
      sim.off('link', onPower); sim.off('settings', onSettings);
      clearTimeout(retry); await powering; clearTimeout(retry);
      await unlisten();
      machine.close();
      node?.close();
      if (cpp) { await cpp.stop(); }
      if (shdr) { await shdr.close(); }
      feed.close();
    }
  };
}
