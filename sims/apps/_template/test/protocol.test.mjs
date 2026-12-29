/* The template end to end: core + protocol server + faults, through a real TCP client. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { main } from '../src/main.ts';
import { keepAliveMs, bytesTaken } from '../../../core/test/sockets.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmpl-'));
let ctx, port, base;

/* one TCP client that sends a line and reads one reply line (null on close / timeout) */
function client() {
  const s = net.connect(port, '127.0.0.1');
  s.setEncoding('utf8');
  let buf = '';
  const waiters = [];
  s.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); waiters.shift()?.(l); } });
  s.on('close', () => { while (waiters.length) { waiters.shift()(null); } });
  s.on('error', () => {});
  const ready = new Promise(r => { s.once('connect', () => r(true)); s.once('close', () => r(false)); });
  return {
    ready,
    send: (line, ms = 2000) => new Promise(r => { const t = setTimeout(() => r('TIMEOUT'), ms); waiters.push(v => { clearTimeout(t); r(v); }); s.write(line + '\n'); }),
    close: () => s.destroy(),
    sock: s
  };
}
const api = (m, p, b) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0 });
  port = ctx.server.port;
  base = `http://127.0.0.1:${ctx.port}`;
});
after(async () => { await ctx.server.close(); await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('read, write, read-only refusal, list, ident; the client shows up', async () => {
  const c = client();
  assert.equal(await c.ready, true);
  assert.match(await c.send('READ Pressure'), /^OK [\d.]+ good$/);
  assert.equal(await c.send('WRITE SpeedSP 900'), 'OK');
  assert.equal(await c.send('READ SpeedSP'), 'OK 900 good');
  assert.equal(await c.send('WRITE Temperature 1'), 'ERR read-only');
  assert.match(await c.send('LIST'), /^OK State,Running,SpeedSP/);
  assert.equal(await c.send('IDENT'), 'OK EXAMPLE-01 Example Co EX-100 1.0.0');
  const clients = await api('GET', '/api/clients');
  assert.equal(clients.length, 1);
  assert.ok(clients[0].requests >= 6);
  c.close();
});

test('rename and live tag edits are visible to the client at once', async () => {
  await api('PUT', '/api/device', { name: 'MIXER-2' });
  await api('POST', '/api/tags', { id: 'Flow', dataType: 'float32', generator: { type: 'constant', value: 4.5 } });
  const c = client(); await c.ready;
  assert.match(await c.send('IDENT'), /^OK MIXER-2 /);
  assert.equal(await c.send('READ Flow'), 'OK 4.5 good');
  await api('DELETE', '/api/tags/Flow');
  assert.equal(await c.send('READ Flow'), 'ERR unknown tag');
  c.close();
});

test('tag faults reach the wire: quality and stuck', async () => {
  const f = await api('POST', '/api/faults', { target: 'Pressure', type: 'quality', params: { quality: 'bad' } });
  const c = client(); await c.ready;
  /* the next value comes up to half an interval late, or after a short gap */
  let reply; for (let i = 0; i < 60 && !/ bad$/.test(reply = await c.send('READ Pressure')); i++) { await new Promise(r => setTimeout(r, 100)); }
  assert.match(reply, / bad$/);
  await api('DELETE', '/api/faults/' + f.id);
  c.close();
});

test('device faults: latency, protocol errors, refuse, comm loss, power off', async () => {
  let f = await api('POST', '/api/faults', { target: 'device', type: 'latency', params: { ms: 300 } });
  let c = client(); await c.ready;
  const t0 = Date.now();
  await c.send('READ Pressure');
  assert.ok(Date.now() - t0 >= 280, 'reply delayed');
  await api('DELETE', '/api/faults/' + f.id);

  f = await api('POST', '/api/faults', { target: 'device', type: 'protocolError', params: { rate: 1 } });
  assert.equal(await c.send('READ Pressure'), 'ERR protocol');
  await api('DELETE', '/api/faults/' + f.id);

  f = await api('POST', '/api/faults', { target: 'device', type: 'commLoss' });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(c.sock.destroyed || (await c.send('READ Pressure', 500)) === null, true, 'existing connection dropped');
  const refused = client();
  assert.equal(await refused.send('READ Pressure', 500) === 'TIMEOUT' || refused.sock.destroyed, true, 'new connections get no answer');
  refused.close();
  await api('DELETE', '/api/faults/' + f.id);

  f = await api('POST', '/api/faults', { target: 'device', type: 'powerOff' });
  await new Promise(r => setTimeout(r, 100));
  const off = client();
  assert.equal(await off.ready, false, 'port closed while powered off');
  await api('DELETE', '/api/faults/' + f.id);
  await new Promise(r => setTimeout(r, 100));
  c = client();
  assert.equal(await c.ready, true, 'port back after power on');
  assert.match(await c.send('READ Pressure'), /^OK /);
  c.close();
});

test('the protocol log records requests and replies', async () => {
  const log = await api('GET', '/api/log');
  assert.ok(log.some(e => e.dir === 'in' && e.summary.startsWith('READ')));
  assert.ok(log.some(e => e.dir === 'out'));
  assert.ok(log.some(e => e.summary.includes('power off')));
});

test('a client that never ends its line is cut off', async () => {
  const c = client(); await c.ready;
  const closed = new Promise(r => c.sock.on('close', r));
  c.sock.write('x'.repeat(70000));
  await closed;
});

test('power on while another program holds the port: logged, and the next power on listens', async () => {
  const power = async on => { if (on) { await api('DELETE', '/api/faults'); } else { await api('POST', '/api/faults', { target: 'device', type: 'powerOff' }); } await new Promise(r => setTimeout(r, 100)); };
  await power(false);
  const other = net.createServer().listen(port, '0.0.0.0');
  await new Promise(r => other.once('listening', r));
  await power(true);
  assert.ok((await api('GET', '/api/log')).some(e => /cannot listen: .*EADDRINUSE/.test(e.summary)));
  await new Promise(r => other.close(r));
  await power(false); await power(true);
  const c = client();
  assert.equal(await c.ready, true);
  c.close();
});

test('accepted sockets have keep-alive; a flood of requests is not read ahead of the answers', async () => {
  assert.equal(await keepAliveMs(port), 30000);
  const f = ctx.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 500, jitterMs: 0 } });
  try { const n = await bytesTaken(port, Buffer.from('LIST\n')); assert.ok(n < 1e6, `${n} of 4000000 bytes read`); } finally { ctx.sim.clearFault(f.id); }
});

test('a port taken while the power is off is tried again until it is free', async () => {
  const f = ctx.sim.injectFault({ target: 'device', type: 'powerOff' });
  await new Promise(r => setTimeout(r, 300));
  const taken = net.createServer();
  await new Promise((r, j) => taken.once('error', j).listen(port, '0.0.0.0', r));
  ctx.sim.clearFault(f.id);
  await new Promise(r => setTimeout(r, 300));
  await new Promise(r => taken.close(r));
  await new Promise(r => setTimeout(r, 2500));
  const c = client();
  assert.equal(await c.ready, true);
  c.close();
});
