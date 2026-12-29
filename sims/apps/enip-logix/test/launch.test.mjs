/* src/launch.ts: both controllers in one process, each with its own env overrides, ports, state file and validators. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { instanceEnvs, launch } from '../src/launch.ts';
import { validators } from '../src/main.ts';
import net from 'node:net';
import { RawClient } from './lib.mjs';

test('INSTANCES splits the environment per controller (the env in install/sim.json)', () => {
  const sim = JSON.parse(fs.readFileSync(new URL('../install/sim.json', import.meta.url), 'utf8'));
  const list = instanceEnvs({ ...sim.env, STATE_FILE: path.join('d', 'config.json'), UI_PORT: String(sim.ui) });
  assert.deepEqual(list.map(x => x.id), ['l83e', 'l330er']);
  const [a, b] = list.map(x => x.env);
  assert.equal(a.UI_PORT, '7031'); assert.equal(b.UI_PORT, '7032');
  assert.equal(a.PRESET, 'ab-1756-l83e'); assert.equal(b.PRESET, 'ab-5069-l330er');
  /* each controller on its own fixed host IP, both on 44818 (the Fuuz ethernetIpPlc driver takes an ip, no port) */
  assert.equal(a.PROTOCOL_PORT, undefined); assert.equal(b.PROTOCOL_PORT, undefined);
  assert.equal(a.BIND_HOST, '198.18.0.31'); assert.equal(b.BIND_HOST, '198.18.0.32');
  assert.equal(a.NETWORK_PORT, '44831'); assert.equal(b.NETWORK_PORT, '44832');
  assert.equal(a.ADVERTISE_IP, '198.18.0.31'); assert.equal(b.ADVERTISE_IP, '198.18.0.32');
  assert.equal(a.ADVERTISE_HOST, '198.18.0.31'); assert.equal(b.ADVERTISE_HOST, '198.18.0.32');
  assert.deepEqual(sim.ports, [7031, 7032, 44818, 44831, 44832]);
  assert.equal(a.STATE_FILE, path.join('d', 'l83e', 'config.json'));
  assert.equal(b.STATE_FILE, path.join('d', 'l330er', 'config.json'));
  assert.throws(() => instanceEnvs({ INSTANCES: 'a,b', UI_PORT: '1' }), /B_UI_PORT/);
  assert.equal(instanceEnvs({ PRESET: 'x' })[0].env.PRESET, 'x');
});

test('validators(): each controller checks new tags against its own tag database', () => {
  const one = validators(), two = validators();
  const cfg = { tags: [{ id: 't1', name: 'A', dataType: 'int32', address: { tagPath: 'A', type: 'DINT' } }], settings: {} };
  assert.deepEqual(one.validateSettings({}, cfg), []);
  /* a member of an undeclared structure fails against one's tag database; two has seen no config, so only syntax counts */
  const clash = { id: 't2', name: 'B', dataType: 'float', address: { tagPath: 'Undeclared.Member' } };
  assert.ok(one.validateAddress(clash).length > 0);
  assert.deepEqual(two.validateAddress(clash), []);
});

test('launch starts both controllers with their own UI, EtherNet/IP port, endpoint and config', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enip-launch-'));
  const started = await launch({
    INSTANCES: 'l83e,l330er', STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PROTOCOL_PORT: '0',
    L83E_PRESET: 'ab-1756-l83e', L330ER_PRESET: 'ab-5069-l330er', L330ER_UI_PORT: '0', L330ER_ADVERTISE_PORT: '44819'
  }, { handleSignals: false, protocolHost: '127.0.0.1', udp: false });
  try {
    assert.equal(started.length, 2);
    const [a, b] = started;
    assert.notEqual(a.port, b.port);
    assert.notEqual(a.server.port, b.server.port);
    assert.equal(a.sim.cfg.device.name, 'PKG_LINE_1');
    assert.equal(b.sim.cfg.device.name, 'PKG_LINE_2');
    for (const p of started) { assert.equal((await fetch(`http://127.0.0.1:${p.port}/api/health`)).status, 200); }
    const meta = await fetch(`http://127.0.0.1:${b.port}/api/meta`).then(x => x.json());
    assert.equal(meta.endpoints[0].url, 'localhost:44819');
    for (const p of started) {
      const c = await new RawClient(p.server.port).connect();
      try { await c.register(); assert.notEqual(c.session, 0); } finally { c.close(); }
    }
    assert.ok(fs.existsSync(path.join(tmp, 'l83e', 'config.json')));
    assert.ok(fs.existsSync(path.join(tmp, 'l330er', 'config.json')));
  } finally {
    for (const p of started) { await p.close(); }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* a free TCP port on 127.0.0.1 */
const freePort = () => new Promise((res, rej) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }).on('error', rej); });
/* 127.0.0.2 is a local address on Windows and Linux; macOS has only 127.0.0.1 unless lo0 gets an alias */
const has127002 = () => new Promise(res => { const s = net.createServer().once('error', () => res(false)).listen(0, '127.0.0.2', () => s.close(() => res(true))); });

test('BIND_HOST: both controllers on the same port, each on its own address; ListIdentity reports that address', async t => {
  if (!(await has127002())) { t.skip('127.0.0.2 is not a local address here'); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enip-bind-'));
  const port = await freePort();
  const started = await launch({
    INSTANCES: 'l83e,l330er', STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PROTOCOL_PORT: String(port),
    L83E_PRESET: 'ab-1756-l83e', L83E_BIND_HOST: '127.0.0.1', L83E_ADVERTISE_IP: '127.0.0.1', L83E_ADVERTISE_HOST: '127.0.0.1',
    L330ER_PRESET: 'ab-5069-l330er', L330ER_UI_PORT: '0', L330ER_BIND_HOST: '127.0.0.2', L330ER_ADVERTISE_IP: '127.0.0.2', L330ER_ADVERTISE_HOST: '127.0.0.2'
  }, { handleSignals: false, udp: false });
  try {
    const [a, b] = started;
    assert.equal(a.server.port, port); assert.equal(b.server.port, port);
    for (const [p, ip, code] of [[a, '127.0.0.1', 166], [b, '127.0.0.2', 218]]) {
      const meta = await fetch(`http://127.0.0.1:${p.port}/api/meta`).then(x => x.json());
      assert.equal(meta.endpoints[0].url, `${ip}:${port}`);
      const c = await new RawClient(port, ip).connect();
      try {
        const f = await c.send(0x63, Buffer.alloc(0), Buffer.from('_bind___'));
        assert.equal([...f.subarray(36, 40)].join('.'), ip);       /* sockaddr sin_addr */
        assert.equal(f.subarray(48).readUInt16LE(4), code);        /* the controller on that address: L83E 166, L330ER 218 */
      } finally { c.close(); }
    }
  } finally {
    for (const p of started) { await p.close(); }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('NETWORK_PORT: the controller also answers there, goes off with the power, and a taken port stops the start', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enip-network-'));
  const networkPort = await freePort();
  const env = { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PROTOCOL_PORT: '0', BIND_HOST: '127.0.0.1', NETWORK_PORT: String(networkPort) };
  const opts = { handleSignals: false, udp: false };
  const answers = async port => { const c = await new RawClient(port).connect(); try { await c.register(); return c.session !== 0; } finally { c.close(); } };
  const until = async (port, up) => { for (let i = 0; i < 50; i++) { if (await answers(port).catch(() => false) === up) { return; } await new Promise(r => setTimeout(r, 50)); } assert.fail(`${port} is not ${up ? 'up' : 'down'}`); };
  const [ctx] = await launch(env, opts);
  try {
    const own = ctx.server.port;
    for (const p of [own, networkPort]) { assert.ok(await answers(p)); }
    await assert.rejects(launch({ ...env, STATE_FILE: path.join(tmp, 'b', 'config.json') }, opts), /EADDRINUSE/);
    const off = ctx.sim.injectFault({ target: 'device', type: 'powerOff' });
    for (const p of [own, networkPort]) { await until(p, false); }
    ctx.sim.clearFault(off.id);
    for (const p of [own, networkPort]) { await until(p, true); }
  } finally { await ctx.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('BIND_HOST that is not an address of this computer: a clear error', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enip-noaddr-'));
  try {
    await assert.rejects(launch({ STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PROTOCOL_PORT: '0', BIND_HOST: '192.0.2.1' },
      { handleSignals: false, udp: false }), /192\.0\.2\.1 is not an address of this computer/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
