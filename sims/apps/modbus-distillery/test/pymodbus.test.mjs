/* Second independent client: pymodbus 3.x reads the Fuuz blocks exactly as the gateway subscribes to them (skipped without Python + pymodbus). */
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startApp, sleep } from './lib.mjs';

const run = promisify(execFile);
const PY = [process.env.SIMS_PYTHON, ...['Scripts/python.exe', 'bin/python'].map(p => new URL('../../../.venv-test/' + p, import.meta.url)).filter(u => fs.existsSync(u)).map(u => fileURLToPath(u)), 'python3', 'python', 'py']
  .filter(Boolean).find(p => spawnSync(p, ['-c', 'import pymodbus'], { encoding: 'utf8' }).status === 0);

const SCRIPT = `
import sys, json, struct, inspect
from pymodbus.client import ModbusTcpClient
c = ModbusTcpClient('127.0.0.1', port=int(sys.argv[1])); c.connect()
k = 'device_id' if 'device_id' in inspect.signature(c.read_coils).parameters else 'slave'
def f32(r, i): return struct.unpack('<f', struct.pack('<HH', r[i], r[i + 1]))[0]   # low word first
def u32(r, i): return r[i] | (r[i + 1] << 16)
cook = c.read_input_registers(0, count=20, **{k: 1}).registers
ferm = c.read_input_registers(100, count=12, **{k: 1}).registers
still = c.read_input_registers(200, count=16, **{k: 1}).registers
spirit = c.read_input_registers(300, count=14, **{k: 1}).registers
whse = c.read_input_registers(400, count=16, **{k: 1}).registers
bottle = c.read_input_registers(500, count=18, **{k: 1}).registers
plant = c.read_input_registers(600, count=10, **{k: 1}).registers
status = c.read_discrete_inputs(0, count=16, **{k: 1}).bits[:16]
bad = c.read_input_registers(1270, count=10, **{k: 1})
fc7 = c.read_holding_registers(50, count=1, **{k: 1})
print(json.dumps({
  'COOK_State': cook[0], 'COOK_MashTemp': f32(cook, 2), 'COOK_Batch': u32(cook, 4),
  'FV_Lead': ferm[0], 'FV_LeadState': ferm[1], 'FV_LeadTemp': f32(ferm, 2), 'FV_LeadABV': f32(ferm, 4),
  'DBL_Cut': still[1], 'BS_LowWinesProof': f32(still, 2), 'DBL_SafeABV': f32(still, 4),
  'SR_PGToday': f32(spirit, 0), 'WH_BarrelsFilledToday': whse[0], 'WH_BarrelsInBond': u32(whse, 2), 'WH_RickhouseTemp': f32(whse, 4),
  'BT_State': bottle[0], 'BT_BPM': f32(bottle, 2), 'BT_OEE': f32(bottle, 4), 'PL_AlarmCode': plant[0],
  'PL_Running': bool(status[0]), 'DBL_OnHearts': bool(status[4]),
  'exc': getattr(bad, 'exception_code', None), 'exc2': getattr(fc7, 'exception_code', None)}))
c.close()
`;

test('pymodbus reads the eight Fuuz blocks and decodes low-word-first floats; exception 02 past the map', { skip: PY ? false : 'python with pymodbus not installed' }, async () => {
  const app = await startApp();
  try {
    await sleep(400);
    app.sim.setDevice({ run: 'stop' });
    await sleep(100);
    const { stdout } = await run(PY, ['-c', SCRIPT, String(app.server.port)], { timeout: 30000 });
    const out = JSON.parse(stdout.trim().split('\n').pop());
    const g = id => app.sim.get(id).value;
    for (const id of ['COOK_State', 'COOK_Batch', 'FV_Lead', 'FV_LeadState', 'DBL_Cut', 'WH_BarrelsFilledToday', 'WH_BarrelsInBond', 'BT_State', 'PL_AlarmCode', 'PL_Running', 'DBL_OnHearts']) { assert.equal(out[id], g(id), id); }
    for (const id of ['COOK_MashTemp', 'FV_LeadTemp', 'FV_LeadABV', 'BS_LowWinesProof', 'DBL_SafeABV', 'SR_PGToday', 'WH_RickhouseTemp', 'BT_BPM', 'BT_OEE']) { assert.ok(Math.abs(out[id] - g(id)) < 1e-3, id); }
    assert.equal(out.exc, 2);
    assert.equal(out.exc2, 2);
  } finally { await app.stop(); }
});
