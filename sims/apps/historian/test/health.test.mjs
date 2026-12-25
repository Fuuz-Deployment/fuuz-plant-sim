/* The historian's health: what its feeders report, and a start that fails ends the process (the app then shows it as failed). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { healthOf } from '../src/main.ts';
import { freePort } from './lib.mjs';

test('health: ok only while both feeders write', () => {
  const running = { state: 'running', ok: true, error: null };
  assert.deepEqual(healthOf(running, { error: null }, { error: null }), { ok: true, state: 'running' });
  assert.deepEqual(healthOf(running, { error: 'HTTP 500: disk full' }, { error: null }), { ok: false, state: 'running', error: '1-minute history: HTTP 500: disk full' });
  assert.deepEqual(healthOf(running, { error: null }, { error: 'timeout' }), { ok: false, state: 'running', error: '10 Hz edge data: timeout' });
  assert.deepEqual(healthOf({ state: 'filling history', ok: false, error: null }, null, null), { ok: false, state: 'filling history' });
});

test('a start that fails ends the process with code 1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'historian-health-'));
  /* answers the ping, refuses everything else */
  const influx = http.createServer((req, res) => { res.writeHead(/^\/(ping|health)/.test(req.url) ? 200 : 500, { 'content-type': 'application/json' }); res.end('{}'); });
  await new Promise(r => influx.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url))], {
    env: { ...process.env, UI_PORT: String(await freePort()), UI_HOST: '127.0.0.1', HF_STATUS_PORT: '', HISTORIAN_URL: `http://127.0.0.1:${influx.address().port}`, STATE_FILE: path.join(dir, 'config.json') }, stdio: 'ignore', windowsHide: true
  });
  const timer = setTimeout(() => child.kill(), 15000);
  try { assert.equal(await new Promise(r => child.once('exit', r)), 1); } finally { clearTimeout(timer); influx.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});
