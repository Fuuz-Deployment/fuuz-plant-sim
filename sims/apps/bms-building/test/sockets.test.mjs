/* The Modbus TCP listener's sockets: a client that vanished frees its connection, one that floods is not read ahead of its answers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepAliveMs, bytesTaken } from '../../../core/test/sockets.mjs';
import { startApp } from './lib.mjs';

test('accepted sockets have keep-alive; a flood of requests is not read ahead of the answers', async () => {
  const app = await startApp({ opcua: false });
  try {
    assert.equal(await keepAliveMs(app.modbus.port), 30000);
    app.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 500, jitterMs: 0 } });
    const n = await bytesTaken(app.modbus.port, Buffer.from([0, 1, 0, 0, 0, 6, 1, 3, 0, 0, 0, 1]));
    assert.ok(n < 1e6, `${n} of 4000000 bytes read`);
  } finally { await app.stop(); }
});
