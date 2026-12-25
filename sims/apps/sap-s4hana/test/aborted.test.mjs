/* node src/server.ts on its own: a client that gives up in the middle of a request body must not end the process. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

test('an aborted request leaves the server running', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.ts', import.meta.url))], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  const gone = new Promise(r => child.once('exit', r));
  try {
    const health = () => fetch(`http://127.0.0.1:${port}/health`).then(r => r.status, () => 0);
    for (let i = 0; i < 150 && child.exitCode === null && await health() !== 200; i++) { await new Promise(r => setTimeout(r, 100)); }
    await new Promise(r => { const s = net.connect(port, '127.0.0.1', () => { s.write('POST /sap/opu/odata/sap/x HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc'); setTimeout(() => { s.destroy(); r(); }, 200); }); });
    await new Promise(r => setTimeout(r, 500));
    assert.equal(child.exitCode, null, err);
    assert.equal(await health(), 200);
  } finally { child.kill(); await gone; }
});
