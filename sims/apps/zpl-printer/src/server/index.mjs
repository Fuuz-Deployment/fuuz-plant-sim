/*
 * The printer's raw TCP port (9100): what a ZPL printer's network card does with a socket.
 *
 *   ^XA … ^XZ      a label format: queued, printed (^PQ copies), stored with its SVG rendering (printer.mjs).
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
import { StringDecoder } from 'node:string_decoder';
import { ZplStream, hostStatus, hostIdent, hostErrors } from './zpl.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const ipOf = a => String(a || '').replace(/^::ffff:/, '');

export async function startServer(sim, printer, { port = +(process.env.PROTOCOL_PORT || 9100), host = '0.0.0.0' } = {}) {
  let server = null;
  const sessions = new Map();   /* socket -> { client, stream } */
  const identity = () => sim.cfg.device.identity || {};

  const send = (sock, s, text, summary) => {
    if (sock.destroyed) { return; }
    sock.write(text, 'latin1');
    if (sim.log.on) { sim.log.add({ dir: 'out', client: s.client.id, summary, detail: text.replace(/\u0002/g, '<STX>').replace(/\u0003/g, '<ETX>').replace(/\r/g, '<CR>').replace(/\n/g, '<LF>') }); }
  };

  const tilde = (sock, s, t) => {
    const st = printer.status();
    if (sim.log.on) { sim.log.add({ dir: 'in', client: s.client.id, summary: t.raw.trim() }); }
    switch (t.cmd) {
      case 'HS': send(sock, s, hostStatus(st), `host status: ${st.status.toLowerCase()}, ${st.formatsQueued} in buffer`); return;
      case 'HI': send(sock, s, hostIdent({ model: identity().model || 'ZPL-SIM-203', firmware: identity().firmware || 'SIM1.0', dpmm: st.dpmm }), 'host identification'); return;
      case 'HQ':
        if (t.arg === 'ES') { send(sock, s, hostErrors(st), `error status: ${[st.paperOut && 'paper out', st.ribbonOut && 'ribbon out', st.headOpen && 'head open'].filter(Boolean).join(', ') || 'no errors'}`); return; }
        if (t.arg === 'SN') { send(sock, s, '\u0002' + (identity().serial || '') + '\u0003\r\n', 'serial number'); return; }
        if (sim.log.on) { sim.log.add({ dir: 'info', client: s.client.id, summary: `~HQ${t.arg} not simulated: no answer` }); }
        return;
      case 'JA': { const n = printer.cancelAll(); if (sim.log.on) { sim.log.add({ dir: 'info', client: s.client.id, summary: `cancel all: ${n} format${n === 1 ? '' : 's'} dropped` }); } return; }
      case 'PS': writeTag('Paused', false); return;
      case 'PP': writeTag('Paused', true); return;
      case 'JR': printer.cancelAll(); writeTag('Paused', false); return;
      default: if (sim.log.on) { sim.log.add({ dir: 'info', client: s.client.id, summary: `~${t.cmd} ignored by the simulator` }); }
    }
  };
  const writeTag = (id, v) => { try { sim.write(id, v, 'device'); } catch { /* removed */ } };

  const handle = async (sock, s, text) => {
    const items = s.stream.push(text);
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

  const onConnection = sock => {
    const l = sim.link();
    const st = printer.status();
    if (!l.accept || st.offline || sessions.size >= Math.max(1, +printer.settings().maxClients || 8)) {
      if (sim.log.on) { sim.log.add({ dir: 'error', summary: `connection from ${ipOf(sock.remoteAddress)} refused (${st.offline ? 'offline' : 'too many clients'})` }); }
      sock.destroy();
      return;
    }
    const remote = `${ipOf(sock.remoteAddress)}:${sock.remotePort}`;
    const client = sim.clients.add({ protocol: 'ZPL raw TCP', remote, info: { formats: 0 }, kick: () => sock.destroy() });
    const s = { client, stream: new ZplStream(), ip: ipOf(sock.remoteAddress), remote, formats: 0 };
    sessions.set(sock, s);
    const dec = new StringDecoder('utf8');
    let chain = Promise.resolve();
    sock.on('data', d => { const text = dec.write(d); chain = chain.then(() => handle(sock, s, text)).catch(e => client.error(e.message)); });
    sock.on('end', () => {
      chain = chain.then(() => handle(sock, s, dec.end())).catch(() => {}).then(() => {
        if (s.stream.pending && sim.log.on) { sim.log.add({ dir: 'error', client: client.id, summary: 'connection closed inside a format (no ^XZ): discarded', detail: s.stream.buf.slice(0, 4000) }); }
        sock.end();
      });
    });
    const done = () => { if (sessions.delete(sock)) { client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  };

  const listen = () => new Promise((res, rej) => {
    server = net.createServer({ allowHalfOpen: true }, onConnection);
    server.once('error', rej);
    server.listen(port, host, () => { port = server.address().port; res(); });
  });
  const dropAll = () => { for (const s of sessions.keys()) { s.destroy(); } };
  const close = () => new Promise(res => {
    dropAll();
    if (!server) { return res(); }
    const s = server; server = null;
    s.close(() => res());
  });
  const onLink = async l => {
    if (!l.powered) { await close(); sim.log.add({ dir: 'info', summary: 'power off: port closed' }); return; }
    if (!server) { await listen(); sim.log.add({ dir: 'info', summary: 'power on: listening on ' + port }); }
    if (!l.up) { dropAll(); }
  };
  sim.on('link', onLink);
  /* the Offline condition drops open connections */
  const onValues = batch => { if (sessions.size && batch.some(v => v.id === 'Offline' && v.value === true)) { dropAll(); } };
  sim.on('values', onValues);

  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] ZPL raw TCP on tcp://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  return {
    get port() { return port; },
    close: async () => { sim.off('link', onLink); sim.off('values', onValues); await close(); }
  };
}
