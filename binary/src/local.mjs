/*
 * local.mjs: the dashboard and the control API are for this computer only. They listen on 127.0.0.1 and ::1, and every
 * request must name this computer in its Host header (so a site whose name is pointed at 127.0.0.1 gets nothing). A
 * request a web page sends must come from a page on this computer (Origin), or it may not change anything. A request a
 * proxy passed on (X-Forwarded-*, Forwarded, Tailscale-*) is never this computer's own, whatever its Host says: the Host is
 * the caller's to choose, and `tailscale serve` passes it on unchanged.
 *
 * Settings > Tailscale name adds one more name: `tailscale serve` on this computer passes requests for it to 127.0.0.1, so
 * whoever Tailscale lets reach this computer can open the dashboard. Such a page can look, start and stop (hub.mjs
 * REMOTE_POST); everything else still needs this computer's own page.
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';

/* In the Kōjō container (sims/kojo/Dockerfile) 127.0.0.1 is the container's own: listen on its address too. The compose file
   publishes the port on this computer's 127.0.0.1, the Host and Origin checks below stay as they are, and the containers
   next to it are refused (fromNeighbour). */
export const IN_DOCKER = process.env.FUUZ_SIM_DOCKER === '1';

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const proxied = req => Object.keys(req.headers).some(h => /^(forwarded$|x-forwarded-|tailscale-)/.test(h));
export const localHost = req => LOCAL.test(req.headers.host || '') && !proxied(req);
export function localOrigin(req) {
  const o = req.headers.origin;
  if (!o) { return true; }
  try { return LOCAL.test(new URL(o).host); } catch { return false; }
}

/* 'https://my-mac.tail1234.ts.net/' -> 'my-mac.tail1234.ts.net'; '' for nothing, null when it is not a Tailscale name */
export function tailscaleName(text) {
  const name = String(text || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:.]*$/, '');
  return !name || /^([a-z0-9-]+\.){2,}ts\.net$/.test(name) ? name : null;
}
/* Did this request come through `tailscale serve` for `name`? Not one from the internet (Tailscale Funnel), and one that a
   web page sends to change something must come from the dashboard under that same name. */
export function fromTailscale(req, name) {
  if (!name || (req.headers.host || '').toLowerCase() !== name || req.headers['tailscale-funnel-request']) { return false; }
  return ['GET', 'HEAD'].includes(req.method) || !req.headers.origin || req.headers.origin.toLowerCase() === 'https://' + name;
}

/* the default gateway in /proc/net/route (hex, last byte first), or null */
export function defaultGateway(routes = (() => { try { return fs.readFileSync('/proc/net/route', 'utf8'); } catch { return ''; } })()) {
  const hex = routes.split('\n').map(l => l.trim().split(/\s+/)).find(f => f[1] === '00000000' && f[7] === '00000000')?.[2];
  return hex ? hex.match(/../g).reverse().map(x => parseInt(x, 16)).join('.') : null;
}
/* In the container: is this address another container on one of its networks? Requests to the published port come from the
   network's gateway, the health check and `docker exec` from the container itself. */
export function fromNeighbour(address, { ifaces = os.networkInterfaces(), gateway = defaultGateway() } = {}) {
  const own = Object.values(ifaces).flat().filter(a => a.family === 'IPv4' && !a.internal);
  if (address === gateway || own.some(a => a.address === address)) { return false; }
  const nets = new net.BlockList();
  for (const a of own) { nets.addSubnet(a.address, Number(a.cidr.split('/')[1])); }
  return nets.check(address);
}

/* server's requests, taken on this computer's loopback addresses only; server itself never listens. remote(): the
   Tailscale name that is let in as well. -> { close } */
export async function listenLocal(server, port, { inDocker = IN_DOCKER, remote = () => null, neighbour = fromNeighbour } = {}) {
  const refuse = (res, status, error) => { if (!res.headersSent) { res.writeHead(status, { 'content-type': 'application/json' }); } res.end(JSON.stringify({ error })); };
  const front = () => http.createServer((req, res) => {
    /* no page may show these in a frame, where its visitor would click on them unknowingly */
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "frame-ancestors 'none'");
    if (inDocker && neighbour(req.socket.remoteAddress)) { return refuse(res, 403, 'other containers may not use this address'); }
    const remoteOk = fromTailscale(req, remote());
    if (!remoteOk && !localHost(req)) { return refuse(res, 403, 'only this computer may use this address (http://localhost)'); }
    if (!remoteOk && !['GET', 'HEAD'].includes(req.method) && !localOrigin(req)) { return refuse(res, 403, 'changes are only accepted from a page on this computer (http://localhost)'); }
    try { server.emit('request', req, res); } catch (e) { refuse(res, e instanceof URIError || e.code === 'ERR_INVALID_URL' ? 400 : 500, e.message); }
  });
  const open = [];
  const listen = host => new Promise((resolve, reject) => { const s = front(); s.once('error', reject); s.listen(port, host, () => { open.push(s); resolve(); }); });
  const close = () => { for (const s of open) { s.close(); s.closeAllConnections(); } };
  try {
    if (inDocker) { await listen('0.0.0.0'); return { close, addresses: open.map(s => s.address()) }; }
    await listen('127.0.0.1');
    /* a computer without IPv6 has no ::1 */
    await listen('::1').catch(e => { if (e.code === 'EADDRINUSE') { throw e; } });
  } catch (e) { close(); throw e; }
  return { close, addresses: open.map(s => s.address()) };
}
