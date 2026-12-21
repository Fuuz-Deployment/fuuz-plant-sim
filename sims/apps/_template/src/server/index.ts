/*
 * The template's protocol: a line-based TCP protocol, just enough to show how a real protocol
 * server sits on the core. Replace this folder with the real protocol (OPC UA, S7comm, CIP …).
 *
 *   READ <tagId>            → OK <json value> <quality>        | ERR <reason>
 *   WRITE <tagId> <json>    → OK                                | ERR <reason>
 *   LIST                    → OK <tagId,tagId,…>
 *   IDENT                   → OK <device name> <vendor> <model> <firmware>
 *
 * What every protocol server must do with the core (the parts to copy):
 *   1. listen only while sim.link().powered; close the listener and every socket on power off
 *   2. refuse new connections while !link.accept; drop existing ones while !link.up ('link' event)
 *   3. register each client (sim.clients.add) and count requests; close on disconnect
 *   4. per request: delay by link.latencyMs, answer an error when link.error
 *   5. read values with sim.get(id), write with sim.write(id, v, 'client') (403 = read-only)
 *   6. react to 'structure' (tags added / removed) and 'device' (rename, identity) events
 *   7. log decoded requests and replies when sim.log.on
 */
import net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import type { ClientHandle, DeviceEvent, HttpError, Link, Sim, StructureEvent } from '@fuuz-sims/sdk';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export interface TemplateServer { readonly port: number; close(): Promise<void> }

export async function startServer(sim: Sim, { port = +(process.env['PROTOCOL_PORT'] || 7000), host = '0.0.0.0' }: { port?: number; host?: string } = {}): Promise<TemplateServer> {
  let server: net.Server | null = null;
  const sockets = new Map<Socket, ClientHandle>();   /* socket -> client handle */

  const handle = async (_sock: Socket, client: ClientHandle, line: string): Promise<string | null> => {
    const [verb, id, ...rest] = line.trim().split(/\s+/);
    if (!verb) { return null; }
    client.request();
    if (sim.log.on) { sim.log.add({ dir: 'in', client: client.id, summary: line.trim() }); }
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().up) { return null; }                 /* the link died while we waited */
    if (l.error) { client.error('injected protocol error'); return 'ERR protocol'; }
    switch ((verb || '').toUpperCase()) {
      case 'READ': {
        const v = sim.get(id as string);
        if (!v) { return 'ERR unknown tag'; }
        return `OK ${JSON.stringify(v.value)} ${v.quality}`;
      }
      case 'WRITE': {
        let value: unknown;
        try { value = JSON.parse(rest.join(' ')); } catch { value = rest.join(' '); }
        try { sim.write(id as string, value, 'client'); return 'OK'; } catch (e) { const err = e as HttpError; return 'ERR ' + (err.status === 403 ? 'read-only' : err.status === 404 ? 'unknown tag' : err.message); }
      }
      case 'LIST': return 'OK ' + sim.tags().map(t => t.id).join(',');
      case 'IDENT': { const d = sim.cfg.device; return `OK ${d.name} ${d.identity['vendor'] || '-'} ${d.identity['model'] || '-'} ${d.identity['firmware'] || '-'}`; }
      default: return 'ERR unknown command';
    }
  };

  const onConnection = (sock: Socket) => {
    const l = sim.link();
    if (!l.accept) { sock.destroy(); return; }          /* refuse: RST right after accept */
    const client = sim.clients.add({ protocol: 'template-tcp', remote: `${sock.remoteAddress}:${sock.remotePort}`, kick: () => sock.destroy() });
    sockets.set(sock, client);
    let buf = '';
    let chain = Promise.resolve();
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        chain = chain.then(async () => {
          const reply = await handle(sock, client, line);
          if (reply !== null && !sock.destroyed) {
            sock.write(reply + '\n');
            if (sim.log.on) { sim.log.add({ dir: reply.startsWith('ERR') ? 'error' : 'out', client: client.id, summary: reply }); }
          }
        });
      }
    });
    const done = () => { if (sockets.delete(sock)) { client.close(); } };
    sock.on('close', done);
    sock.on('error', done);
  };

  const listen = () => new Promise<void>((res, rej) => {
    server = net.createServer(onConnection);
    server.once('error', rej);
    server.listen(port, host, () => { port = (server!.address() as AddressInfo).port; res(); });
  });
  const close = () => new Promise<void>(res => {
    for (const s of sockets.keys()) { s.destroy(); }
    if (!server) { return res(); }
    const s = server; server = null;
    s.close(() => res());
  });

  /* power and link changes: close the port when powered off, drop sockets when the link is down */
  const onLink = async (l: Link) => {
    if (!l.powered) { await close(); sim.log.add({ dir: 'info', summary: 'power off: port closed' }); return; }
    if (!server) { await listen(); sim.log.add({ dir: 'info', summary: 'power on: listening on ' + port }); }
    if (!l.up) { for (const s of sockets.keys()) { s.destroy(); } }
  };
  sim.on('link', onLink);
  sim.on('structure', (e: StructureEvent) => { if (sim.log.on && e.op !== 'reload') { sim.log.add({ dir: 'info', summary: `tag ${e.op}: ${e.tag?.id}` }); } });
  sim.on('device', (e: DeviceEvent) => { if (e.changed.includes('name') && sim.log.on) { sim.log.add({ dir: 'info', summary: 'device renamed to ' + e.device.name }); } });

  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] template protocol on tcp://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  return { get port() { return port; }, close: async () => { sim.off('link', onLink); await close(); } };
}
