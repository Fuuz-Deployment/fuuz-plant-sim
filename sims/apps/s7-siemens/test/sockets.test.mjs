/* A client that vanished (no FIN) frees its S7 connection. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepAliveMs } from '../../../core/test/sockets.mjs';
import { start } from './lib.mjs';

test('accepted sockets have keep-alive', async () => {
  const app = await start('siemens-1215c');
  try { assert.equal(await keepAliveMs(app.port), 30000); } finally { await app.stop(); }
});
