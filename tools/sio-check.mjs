#!/usr/bin/env node
/*
 * sio-check.mjs: does Fuuz's Socket.IO bus (path /subscription) work from here, through a given host?
 *
 *   node tools/sio-check.mjs <base> [seconds]
 *     FUUZ_TOKEN=<user/gateway token>     optional; without it the server should still answer the
 *                                         handshake and then refuse auth, which proves the transport
 *     NODE_EXTRA_CA_CERTS=<ca.pem>        trust fuuz-proxy's local CA (Node reads it at start)
 *
 * Tries websocket-only, polling-only and polling→websocket upgrade. For each it reports connect,
 * the transport in use, upgrades, server events, disconnects and errors. The client options are the
 * ones the isa95 screens use (physicalTwinDesigner live.ts).
 * Needs socket.io-client (`npm i socket.io-client@4` beside it). Never prints the token.
 *
 * On the PC, from docker/ (runs on the compose network, so the proxy aliases resolve):
 *   docker run --rm --network plant-sim_default \
 *     -v "$PWD/fuuz-proxy/certs/ca.pem:/ca.pem:ro" -v "$PWD/../tools/sio-check.mjs:/w/sio-check.mjs:ro" \
 *     -e NODE_EXTRA_CA_CERTS=/ca.pem -e FUUZ_TOKEN node:22-alpine sh -c \
 *     'cd /w && npm i -s socket.io-client@4 >/dev/null 2>&1 && \
 *      node sio-check.mjs https://api.react-in-fuuz.mfgx.localhost 20; \
 *      node sio-check.mjs https://api.react-in-fuuz.tail6b370b.ts.net 20; \
 *      node sio-check.mjs https://react-in-fuuz.mfgx.localhost 8; \
 *      node sio-check.mjs https://api-react-in-fuuz.tail6b370b.ts.net 20'
 */
import { io } from 'socket.io-client';

const base = process.argv[2];
const secs = Number(process.argv[3] || 20);
if (!base) { console.log('usage: sio-check.mjs <base> [seconds]'); process.exit(2); }
const token = process.env.FUUZ_TOKEN ? process.env.FUUZ_TOKEN.replace(/^Bearer\s+/i, '') : null;

const run = (label, transports) => new Promise(resolve => {
  const t0 = Date.now(); const ev = [];
  const log = m => ev.push(((Date.now() - t0) / 1000).toFixed(1) + 's ' + m);
  const query = { sessionId: 'plant-sim-sio-' + Date.now() };
  if (token) { query.authenticationToken = token; }
  const s = io(base, { path: '/subscription', transports, reconnection: false, timeout: 10000, query, auth: token ? { token } : undefined });
  s.on('connect', () => log('connect via ' + s.io.engine.transport.name));
  s.io.on('error', e => log('manager error ' + (e.message || e)));
  s.on('connect_error', e => log('connect_error ' + e.message + (e.description ? ' ' + String(e.description.message || e.description).slice(0, 160) : '')));
  s.on('disconnect', r => log('disconnect ' + r));
  s.onAny(name => log('event ' + name));
  s.io.engine?.on?.('upgrade', t => log('upgraded to ' + t.name));
  setTimeout(() => {
    log('end: connected=' + s.connected + (s.connected ? ' transport=' + s.io.engine.transport.name : ''));
    s.close();
    console.log('\n## ' + label + '\n  ' + ev.join('\n  '));
    resolve();
  }, secs * 1000);
});

console.log('base ' + base + (token ? ' (with token)' : ' (no token)'));
await run('websocket only', ['websocket']);
await run('polling only', ['polling']);
await run('polling then upgrade', ['polling', 'websocket']);
process.exit(0);
