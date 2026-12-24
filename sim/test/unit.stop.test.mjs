/* stop() with a console still on GET /stream (an answer that never ends) finishes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startServer } from '../src/main.mjs';
import { FIXTURES, HERE } from './lib/mini.mjs';

test('stop() ends an open /stream instead of waiting for it', { timeout: 60000 }, async () => {
  const stateFile = path.join(HERE, '..', '.tmp', 'stop-test-state.json');
  fs.rmSync(stateFile, { force: true });
  const srv = await startServer({ plantRoot: FIXTURES, stateFile, opcuaPort: 24940, controlPort: 24941, qdbHttp: null, defaults: { type: 'example', size: 'M', seed: 5, timeFactor: 1 }, logger: () => {} });
  const ended = new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 24941, path: '/stream', headers: { host: 'localhost' } }, r => { r.on('error', () => {}); r.on('close', resolve); r.once('data', () => srv.stop().catch(reject)); r.resume(); }).on('error', reject);
  });
  await ended;
  await srv.stop();
  assert.equal(srv.opcua.status().listening, false);
});
