/* The RFC listeners: vanished clients, a port taken while the power is off, and writes from a page on another site. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { keepAliveMs } from '../../../core/test/sockets.mjs';
import { CONN, start } from './lib.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const answers = port => new Promise(r => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });

test('classic RFC: accepted sockets have keep-alive', async () => {
  const t = await start();
  try { assert.equal(await keepAliveMs(t.rfc.port), 30000); } finally { await t.stop(); }
});

test('both ports: taken while the power is off, tried again until they are free', async () => {
  const t = await start();
  try {
    const ports = [t.server.port, t.rfc.port], taken = ports.map(() => net.createServer());
    const f = t.sim.injectFault({ target: 'device', type: 'powerOff' });
    await sleep(500);
    for (const [i, s] of taken.entries()) { await new Promise((r, j) => s.once('error', j).listen(ports[i], '127.0.0.1', r)); }
    t.sim.clearFault(f.id);
    await sleep(500);
    for (const s of taken) { await new Promise(r => s.close(r)); }
    await sleep(2500);
    assert.deepEqual([await answers(ports[0]), await answers(ports[1])], [true, true]);
  } finally { await t.stop(); }
});

test('HTTP: a page on another site may not call; a client without an Origin and this machine\'s pages may', async () => {
  const t = await start();
  try {
    const call = headers => t.post('/rfc/v1/call', { connection: CONN, functionName: 'RFC_PING', parameters: {} }, headers);
    assert.equal((await call({})).status, 200);
    assert.equal((await call({ origin: 'http://127.0.0.1:8099' })).status, 200);
    assert.equal((await call({ origin: 'https://example.com', 'content-type': 'text/plain' })).status, 403);
    assert.equal((await fetch(t.base + '/sap/bc/soap/rfc', { method: 'POST', headers: { origin: 'https://example.com' }, body: '<x/>' })).status, 403);
    assert.equal((await fetch(t.base + '/rfc/v1/call', { method: 'OPTIONS', headers: { origin: 'https://example.com' } })).headers.get('access-control-allow-origin'), null);
    assert.equal((await fetch(t.base + '/rfc/v1/functions', { headers: { origin: 'https://example.com' } })).status, 200, 'reads stay open');
  } finally { await t.stop(); }
});
