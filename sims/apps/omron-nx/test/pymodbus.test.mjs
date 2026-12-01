/* Independent client: pymodbus 3.x (sims/.venv-test) reads the blocks the Fuuz subscriptions use and writes a setpoint (skipped without it). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start, sleep, python, runPy } from './lib.mjs';

const PY = python('pymodbus');

const SCRIPT = `
import sys, json, struct, inspect
from pymodbus.client import ModbusTcpClient
c = ModbusTcpClient('127.0.0.1', port=int(sys.argv[1])); c.connect()
k = 'device_id' if 'device_id' in inspect.signature(c.read_coils).parameters else 'slave'
u = {k: 1}
def f32(r, i): return struct.unpack('<f', struct.pack('<HH', r[i], r[i + 1]))[0]   # Omron: lower word first
def u32(r, i): return r[i] | (r[i + 1] << 16)
def f64(r, i): return struct.unpack('<d', struct.pack('<HHHH', *r[i:i + 4]))[0]
st = c.read_holding_registers(0, count=56, **u).registers
sp = c.read_holding_registers(100, count=18, **u).registers
bits = c.read_coils(0, count=48, **u).bits[:48]
w = c.write_registers(102, list(struct.unpack('<HH', struct.pack('<f', 171.5))), **u)
after = c.read_holding_registers(102, count=2, **u).registers
fc4 = c.read_input_registers(0, count=1, **u)
beyond = c.read_holding_registers(32767, count=2, **u)
other_unit = c.read_holding_registers(0, count=1, **{k: 42})
print(json.dumps({
  'FW_State': st[0], 'FW_AlarmCode': st[1], 'FW_PackRate': f32(st, 4), 'FW_JawTempTop': f32(st, 8), 'CW_LastWeight': f32(st, 18),
  'FW_TotalCount': u32(st, 24), 'FW_GoodCount': u32(st, 26), 'FW_OEE': f32(st, 34), 'FW_AlarmWords': st[46:50], 'FW_EnergyTotal': f64(st, 52),
  'SP_PackRate': f32(sp, 0), 'CW_TargetWeight': f32(sp, 8), 'FW_RecipeNo': sp[14], 'FW_BatchNo': u32(sp, 16),
  'Sts_Running': bits[16], 'Sts_EStopOK': bits[21], 'Cfg_RejectEnable': bits[32], 'Cmd_Start': bits[0],
  'wrote': not w.isError(), 'SP_JawTemp': f32(after, 0),
  'fc4': getattr(fc4, 'exception_code', None), 'beyond': getattr(beyond, 'exception_code', None), 'unit42': not other_unit.isError()}))
c.close()
`;

test('pymodbus: status block, setpoints and coils decode as the README map says; FC16 write; exceptions 01 / 02', { skip: PY ? false : 'python with pymodbus not installed (sims/.venv-test)' }, async () => {
  const p = await start('omron-nx102-9000');
  try {
    p.sim.setDevice({ run: 'stop' }); p.sim.setSettings({ whenStopped: 'serve' });   /* frozen values for an exact compare */
    await sleep(100);
    const out = await runPy(PY, SCRIPT, [p.modbus.port]);
    const g = id => p.sim.get(id).value;
    for (const id of ['FW_State', 'FW_AlarmCode', 'FW_TotalCount', 'FW_GoodCount', 'FW_RecipeNo', 'FW_BatchNo', 'Sts_Running', 'Sts_EStopOK', 'Cfg_RejectEnable', 'Cmd_Start']) { assert.deepEqual(out[id], g(id), id); }
    assert.deepEqual(out.FW_AlarmWords, g('FW_AlarmWords'));
    for (const id of ['FW_PackRate', 'FW_JawTempTop', 'CW_LastWeight', 'FW_OEE', 'SP_PackRate', 'CW_TargetWeight', 'FW_EnergyTotal']) { assert.ok(Math.abs(out[id] - g(id)) < 1e-4, `${id} ${out[id]} vs ${g(id)}`); }
    assert.equal(out.wrote, true);
    assert.equal(out.SP_JawTemp, 171.5);
    assert.equal(g('SP_JawTemp'), 171.5);
    assert.equal(out.fc4, 1);
    assert.equal(out.beyond, 2);
    assert.equal(out.unit42, true, 'any unit id');
  } finally { await p.stop(); }
});
