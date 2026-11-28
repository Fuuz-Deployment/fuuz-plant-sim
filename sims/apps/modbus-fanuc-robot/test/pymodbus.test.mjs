/* Second independent client: pymodbus 3.x, if Python and pymodbus are installed (skipped otherwise). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startApp } from './lib.mjs';

const run = promisify(execFile);

const PY = ['python3', 'python'].find(p => spawnSync(p, ['-c', 'import pymodbus'], { encoding: 'utf8' }).status === 0);

const SCRIPT = `
import sys, json, struct
from pymodbus.client import ModbusTcpClient
c = ModbusTcpClient('127.0.0.1', port=int(sys.argv[1])); c.connect()
def kw():
    import inspect
    p = inspect.signature(c.read_coils).parameters
    return 'device_id' if 'device_id' in p else 'slave'
k = kw()
uo = c.read_discrete_inputs(21000, count=10, **{k: 1}).bits[:10]
r = c.read_holding_registers(120, count=2, **{k: 1}).registers
f = struct.unpack('<f', struct.pack('<HH', r[0], r[1]))[0]
e = c.read_holding_registers(0, count=126, **{k: 1})
print(json.dumps({'uo': [bool(b) for b in uo], 'r11': f, 'exc': getattr(e, 'exception_code', None)}))
c.close()
`;

test('pymodbus reads UO bits, a low-word-first float and gets exception 03', { skip: PY ? false : 'python with pymodbus not installed' }, async () => {
  const app = await startApp({ autoRun: false });
  try {
    /* async: the server runs in this process, a sync spawn would block it */
    const { stdout } = await run(PY, ['-c', SCRIPT, String(app.server.port)], { timeout: 20000 });
    const out = JSON.parse(stdout.trim().split('\n').pop());
    assert.equal(out.uo[0], true, 'CMDENBL');
    assert.equal(out.r11, 2.5, 'R[11] float32, low word first');
    assert.equal(out.exc, 3);
  } finally { await app.stop(); }
});
