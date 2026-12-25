/* The EtherNet/IP listener's sockets: a client that vanished frees its session, one that floods is not read ahead of its answers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepAliveMs, bytesTaken } from '../../../core/test/sockets.mjs';
import { start } from './lib.mjs';

test('accepted sockets have keep-alive; a flood of requests is not read ahead of the answers', async () => {
  const app = await start();
  try {
    assert.equal(await keepAliveMs(app.port), 30000);
    app.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 500, jitterMs: 0 } });
    const listServices = Buffer.alloc(24);
    listServices.writeUInt16LE(0x0004, 0);
    const n = await bytesTaken(app.port, listServices);
    assert.ok(n < 1e6, `${n} of 4000000 bytes read`);
  } finally { await app.stop(); }
});
