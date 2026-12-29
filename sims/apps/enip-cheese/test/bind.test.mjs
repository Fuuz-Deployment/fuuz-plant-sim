/* install/sim.json and BIND_HOST: the fuuz-sim app runs the controller on its own fixed host IP, port 44818, because
   the Fuuz ethernetIpPlc driver takes an ip and a slot and always dials <ip>:44818. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/main.ts';

const sim = JSON.parse(fs.readFileSync(new URL('../install/sim.json', import.meta.url), 'utf8'));

test('install/sim.json: the controller on 198.18.0.92:44818, its package is here', () => {
  assert.deepEqual(sim.ports, [7092, 44818, 44892]);
  assert.equal(sim.env.BIND_HOST, '198.18.0.92');
  assert.equal(sim.env.ADVERTISE_IP, '198.18.0.92');
  assert.equal(sim.env.ADVERTISE_HOST, '198.18.0.92');
  assert.equal(sim.env.PROTOCOL_PORT, undefined);
  assert.equal(sim.env.NETWORK_PORT, '44892');
  assert.ok(fs.existsSync(new URL(`../${sim.fuuz.package}@${sim.fuuz.packageVersion}.fuuz`, import.meta.url)));
});

const freePort = () => new Promise((res, rej) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }).on('error', rej); });
const tmpEnv = extra => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enip-cheese-bind-'));
  return { tmp, env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: 'ab-1756-l85e-cheese', ...extra } };
};

test('BIND_HOST and NETWORK_PORT: EtherNet/IP listens on that address and on the network port', async () => {
  const port = await freePort(), networkPort = await freePort();
  const { tmp, env } = tmpEnv({ BIND_HOST: '127.0.0.1', NETWORK_PORT: String(networkPort) });
  const ctx = await main({ env, handleSignals: false, protocolPort: port, udp: false });
  try {
    assert.equal(ctx.server.port, port);
    for (const p of [port, networkPort]) { await new Promise((res, rej) => { const s = net.connect(p, '127.0.0.1', () => { s.end(); res(); }).on('error', rej); }); }
  } finally { await ctx.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('BIND_HOST that is not an address of this computer: a clear error', async () => {
  const { tmp, env } = tmpEnv({ BIND_HOST: '192.0.2.1' });
  try {
    await assert.rejects(main({ env, handleSignals: false, protocolPort: 0, udp: false }), /192\.0\.2\.1 is not an address of this computer/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
