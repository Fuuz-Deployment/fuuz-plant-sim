/* the page listens on UI_HOST only (the fuuz-sim app sets 127.0.0.1), and a stale pid file harms no other program */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopLeftover } from '../src/influxdb-server.ts';

const connects = (port, host) => new Promise(r => { const s = net.connect({ port, host }); const end = v => { s.destroy(); r(v); }; s.once('connect', () => end(true)); s.once('error', () => end(false)); s.setTimeout(2000, () => end(false)); });

test('a pid file whose number now belongs to another program: that program is left alone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'historian-pid-')), file = path.join(dir, 'influxdb3.pid');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  try {
    await new Promise(r => child.once('spawn', r));
    fs.writeFileSync(file, String(child.pid));
    const said = [];
    stopLeftover(file, path.join(dir, 'influxdb3'), m => said.push(m));
    await new Promise(r => setTimeout(r, 200));
    assert.deepEqual([said, child.exitCode, child.signalCode], [[], null, null]);
  } finally { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the page answers on UI_HOST and on no other address', async t => {
  const lan = Object.values(os.networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal)?.address;
  if (!lan) { return t.skip('this computer has no network address'); }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'historian-bind-'));
  const start = async host => {
    const port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    /* no InfluxDB there: the page is up while it waits for one */
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url))], { env: { ...process.env, UI_PORT: String(port), UI_HOST: host, HF_STATUS_PORT: '', HISTORIAN_URL: 'http://127.0.0.1:1', STATE_FILE: path.join(dir, 'config.json') }, stdio: 'ignore', windowsHide: true });
    const gone = new Promise(r => child.once('exit', r));
    for (let i = 0; i < 100 && !(await connects(port, '127.0.0.1')); i++) { await new Promise(r => setTimeout(r, 100)); }
    const seen = [await connects(port, '127.0.0.1'), await connects(port, lan)];
    child.kill();
    await gone;
    return seen;
  };
  try {
    assert.deepEqual(await start('127.0.0.1'), [true, false]);
    assert.deepEqual(await start('0.0.0.0'), [true, true], 'the check sees an open page');
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});
