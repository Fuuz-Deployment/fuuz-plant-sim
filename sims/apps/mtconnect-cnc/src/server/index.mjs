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
 *   notRunning     E-stop TRIGGERED, execution STOPPED (machine.mjs)
 * and registers each TCP connection as a client (requests, open streams) and logs every request.
 */
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { Feed } from '../mtc/feed.mjs';
import { NodeAgent } from '../mtc/node-agent.mjs';
import { ShdrAdapter } from '../mtc/shdr.mjs';
import { CppAgent, cppagentAvailable } from '../mtc/cppagent.mjs';
import { errorDoc } from '../mtc/xml.mjs';
import { Machine } from '../machine.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/*
 * opts: { port (agent HTTP port; default settings.port), host, backend ('auto'|'node'|'cppagent'),
 *         dataDir (for cppagent files), shdrPort, cppagentPort, bin }
 */
export async function startServer(sim, opts = {}) {
  const settings = () => sim.cfg.settings || {};
  const log = (dir, summary) => sim.log.add({ dir, summary });
  const feed = new Feed(sim);
  const machine = new Machine(sim, feed);
  const host = opts.host || '0.0.0.0';
  const envPort = opts.port;
  let port = envPort ?? +(settings().port || 5000);

  /* ── back end ── */
  const wanted = opts.backend && opts.backend !== 'auto' ? opts.backend : (settings().agentBackend || 'node');
  let backend = 'node';
  let node = null, cpp = null, shdr = null;
  let throttle = 0;
  const cppLog = (dir, msg) => {
    /* the agent retries the adapter every second while the link is down: one line per 30 s is enough */
    if (/Connector::/.test(msg)) { if (Date.now() - throttle < 30000) { return; } throttle = Date.now(); msg += ' (agent ↔ adapter link; repeats suppressed for 30 s)'; }
    if (/Session::fail|Could not find data item: .*_update_rate/.test(msg)) { return; }
    log(dir, msg);
  };
  if (wanted === 'cppagent' && cppagentAvailable(opts.bin)) {
    backend = 'cppagent';
    shdr = new ShdrAdapter(feed, {
      port: opts.shdrPort ?? 7878, heartbeatMs: 10000, log: (d, m) => log(d, m),
      header: () => { const i = sim.cfg.device.identity || {}; return [`adapterVersion: 2.0`, `shdrVersion: 2`, `manufacturer: ${i.manufacturer || ''}`, `serialNumber: ${i.serialNumber || ''}`].filter(l => !/: $/.test(l)); }
    });
    await shdr.start();
    cpp = new CppAgent({ dir: opts.dataDir || path.join(os.tmpdir(), 'mtconnect-cnc-agent'), port: opts.cppagentPort ?? 5099, shdrPort: shdr.port, settings, feed, log: cppLog, bin: opts.bin });
    feed.on('model', () => { if (sim.link().powered) { cpp.restart().then(() => log('info', 'cppagent restarted with the new device model (new instanceId)')).catch(e => log('error', 'cppagent restart failed: ' + e.message)); } });
  } else {
    if (wanted === 'cppagent') { log('info', 'cppagent is not installed here (MTCAGENT_BIN); serving this preset with the built-in Node agent instead'); }
    node = new NodeAgent(feed, { settings, log });
  }

  /* ── HTTP front ── */
  const conns = new Map();     /* socket -> client handle */
  const errDoc = (code, msg) => errorDoc({ creationTime: new Date().toISOString(), sender: settings().sender || os.hostname(), instanceId: node?.instanceId ?? 0, version: settings().headerVersion || `${settings().schemaVersion || '2.0'}.0.0`, bufferSize: settings().bufferSize || 131072 }, String(settings().schemaVersion || '2.0'), code, msg);

  const handler = async (req, res) => {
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
    const hooks = {
      stream: info => {
        client?.update({ info: { streaming: `${info.kind} every ${info.interval} ms` } });
        return () => client?.update({ info: { streaming: null } });
      }
    };
    if (backend === 'cppagent') {
      if (/[?&]interval=/.test(req.url)) { hooks.stream({ kind: req.url.includes('current') ? 'current' : 'sample', interval: (req.url.match(/interval=(\d+)/) || [])[1] }); res.on('close', () => client?.update({ info: { streaming: null } })); }
      cpp.forward(req, res, e => {
        if (!res.headersSent) { res.writeHead(503, { 'Content-Type': 'text/xml' }); res.end(errDoc('INTERNAL_ERROR', 'Agent not available: ' + e.message)); } else { res.destroy(); }
      });
      return;
    }
    node.handle(req, res, hooks);
  };

  let server = null;
  const listen = () => new Promise((res, rej) => {
    server = http.createServer(handler);
    server.keepAliveTimeout = 5000;
    server.on('connection', sock => {
      const l = sim.link();
      if (!l.powered || sim.faults.device('refuse')) { sock.destroy(); return; }
      const c = sim.clients.add({ protocol: 'MTConnect HTTP', remote: `${sock.remoteAddress}:${sock.remotePort}`, kick: () => sock.destroy() });
      conns.set(sock, c);
      sock.on('close', () => { conns.delete(sock); c.close(); });
    });
    server.once('error', rej);
    server.listen(port, host, () => { port = server.address().port; res(); });
  });
  const unlisten = () => new Promise(res => {
    if (!server) { return res(); }
    const s = server; server = null;
    for (const sock of conns.keys()) { sock.destroy(); }
    s.close(() => res());
    s.closeAllConnections?.();
  });

  /* power: port closed while off; the agent restarts on power on (new instanceId) */
  let powering = Promise.resolve();
  const onLink = l => {
    powering = powering.then(async () => {
      if (!l.powered && server) {
        await unlisten();
        if (cpp) { await cpp.stop(); }
        log('info', 'power off: agent port closed');
      } else if (l.powered && !server) {
        if (cpp) { await cpp.start(); } else { node.reset('power on'); }
        await listen();
        log('info', `power on: agent listening on ${port}`);
      }
    }).catch(e => log('error', 'power change failed: ' + e.message));
  };
  sim.on('link', onLink);

  /* a settings change of the port (when no PROTOCOL_PORT override) moves the listener */
  const onSettings = e => {
    const np = +(e.settings.port || 5000);
    if (envPort === undefined && np !== port && server) { powering = powering.then(async () => { await unlisten(); port = np; await listen(); log('info', 'agent port moved to ' + port); }); }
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
      sim.off('link', onLink); sim.off('settings', onSettings);
      await unlisten();
      machine.close();
      node?.close();
      if (cpp) { await cpp.stop(); }
      if (shdr) { await shdr.close(); }
      feed.close();
    }
  };
}

