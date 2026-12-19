/*
 * PlantOpcua lifecycle: a second start() is the same start; a busy port fails with a message naming the port and how
 * to free it; stop() is idempotent (concurrent and repeated calls) and the port is free again afterwards; the session
 * cap comes from serverCapabilities.maxSessions (not the deprecated maxAllowedSessionNumber).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlantOpcua, OPCUA_LIMITS } from '../src/opcua.mjs';

const PORT = 24920;
const quiet = () => {};

test('double start, busy port, idempotent stop, restart on the same port', async () => {
  const a = new PlantOpcua({ port: PORT, altHosts: ['localhost'], log: quiet });
  const p1 = a.start(), p2 = a.start();
  assert.equal(p1, p2, 'a second start() while starting returns the same promise');
  await p1;
  assert.equal(await a.start(), undefined, 'start() after start is a no-op');
  assert.equal(a.server.engine.serverCapabilities.maxSessions, OPCUA_LIMITS.maxSessions, 'session cap from serverCapabilities');
  assert.equal(a.status().listening, true);
  assert.equal(a.status().sessions, 0);

  const b = new PlantOpcua({ port: PORT, altHosts: ['localhost'], log: quiet });
  await assert.rejects(b.start(), e => e.code === 'EADDRINUSE' && /port 24920 is already in use/.test(e.message) && /OPCUA_PORT/.test(e.message));
  assert.equal(b.server, null);
  await b.stop();   /* stop of a server that never started: no-op */

  const s1 = a.stop(), s2 = a.stop();
  assert.equal(s1, s2, 'concurrent stop() calls share one shutdown');
  await s1;
  await a.stop();   /* again: no-op */
  assert.equal(a.status().listening, false);

  const c = new PlantOpcua({ port: PORT, altHosts: ['localhost'], log: quiet });
  await c.start();
  assert.ok(c.endpointUrl.includes(':' + PORT), 'the port is free again after stop()');
  await c.stop();
});

test('stop() that outlasts its timeout force-closes the client sockets and still finishes', async () => {
  const opcua = await import('node-opcua');
  const lines = [];
  const a = new PlantOpcua({ port: PORT + 1, altHosts: ['localhost'], log: l => lines.push(l), stopTimeoutMs: 50 });
  await a.start();
  const client = opcua.OPCUAClient.create({ securityMode: opcua.MessageSecurityMode.None, securityPolicy: opcua.SecurityPolicy.None, endpointMustExist: false, connectionStrategy: { maxRetry: 0 } });
  await client.connect('opc.tcp://localhost:' + (PORT + 1) + '/UA/PlantSim');
  const session = await client.createSession();
  assert.equal(a.status().sessions, 1);
  const t0 = Date.now();
  await a.stop();
  assert.ok(Date.now() - t0 < 5000, 'bounded');
  assert.ok(lines.some(l => /closing client sockets/.test(l)), 'took the force-close path');
  assert.equal(a.server, null);
  try { await session.close(); } catch { /* the server is gone */ }
  try { await client.disconnect(); } catch { /* ignore */ }
});
