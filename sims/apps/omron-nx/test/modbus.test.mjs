/* The Modbus TCP server program, driven by modbus-serial (the library family the Fuuz modbusTCP driver uses) and raw frames. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { start, sleep, until, portOpen, f32, f64, u32, toF32, raw } from './lib.mjs';

let nx, cp;
before(async () => { [nx, cp] = await Promise.all([start('omron-nx102-9000', { settings: { maxConnections: 16 } }), start('omron-cp2e-n30dt')]); });   /* the limit itself is tested on the CP2E */
after(async () => { await Promise.all([nx, cp].map(p => p?.stop())); });

const g = (p, id) => p.sim.get(id).value;

test('holding registers are the DM Area: status block D0.., REAL / UDINT / LREAL lower word first', async () => {
  const c = await nx.mb();
  nx.sim.setDevice({ run: 'stop' }); nx.sim.setSettings({ whenStopped: 'serve' });   /* freeze values for an exact compare */
  try {
    await sleep(100);
    const r = (await c.readHoldingRegisters(0, 68)).data;
    assert.equal(r[0], g(nx, 'FW_State'));
    assert.equal(r[1], g(nx, 'FW_AlarmCode'));
    assert.equal(f32(r, 4), g(nx, 'FW_PackRate'));
    assert.equal(f32(r, 8), g(nx, 'FW_JawTempTop'));
    assert.equal(u32(r, 24), g(nx, 'FW_TotalCount'));
    assert.equal(u32(r, 26), g(nx, 'FW_GoodCount'));
    assert.deepEqual(r.slice(46, 50), g(nx, 'FW_AlarmWords'));
    assert.ok(Math.abs(f64(r, 52) - g(nx, 'FW_EnergyTotal')) < 1e-6, 'LREAL in four words');
    assert.deepEqual([0, 1, 2, 3].map(i => f32(r, 60 + i * 2)), g(nx, 'FW_HeaterOutput'));
    const sp = (await c.readHoldingRegisters(100, 18)).data;
    assert.equal(f32(sp, 0), 110);
    assert.equal(f32(sp, 8), 45);
    assert.equal(sp[14], 3);
    assert.equal(u32(sp, 16), 260451);
  } finally { nx.sim.setSettings({ whenStopped: 'silent' }); nx.sim.setDevice({ run: 'run' }); }
});

test('setpoints written with FC16 / FC6 land in the program; writes to program outputs are overwritten', async () => {
  const c = await nx.mb();
  await c.writeRegisters(100, toF32(96.5));
  assert.equal(g(nx, 'SP_PackRate'), 96.5);
  await c.writeRegister(114, 7);
  assert.equal(g(nx, 'FW_RecipeNo'), 7);
  const before = g(nx, 'FW_TotalCount');
  await c.writeRegisters(24, [0, 0]);                       /* a client cannot reset the program's counter */
  assert.ok(g(nx, 'FW_TotalCount') >= before);
  await c.writeRegisters(900, [1234, 5678]);                /* plain DM words keep what is written */
  assert.deepEqual((await c.readHoldingRegisters(900, 2)).data, [1234, 5678]);
  await c.writeRegisters(100, toF32(110));
});

test('coils are Work Area bits: W1 status bits, W0 command bits taken and reset by the program', async () => {
  const c = await nx.mb();
  const st = (await c.readCoils(16, 16)).data;
  assert.equal(st[0], g(nx, 'Sts_Running'));
  assert.equal(st[5], true, 'W1.05 E-stop OK');
  nx.sim.releaseState();
  await c.writeCoil(1, true);                                /* W0.01 Cmd_Stop */
  assert.equal(await until(() => nx.sim.model.state === 'Stopped', 3000), true);
  assert.equal(await until(async () => (await c.readCoils(1, 1)).data[0] === false, 3000), true, 'command bit reset');
  assert.equal((await c.readHoldingRegisters(0, 1)).data[0], 0, 'FW_State 0 Stopped');
  await c.writeCoils(0, [true]);                             /* FC15, W0.00 Cmd_Start */
  assert.equal(await until(() => nx.sim.model.state === 'Running', 3000), true);
  await c.writeCoil(32, false);                              /* W2.00 Cfg_RejectEnable */
  assert.equal(g(nx, 'Cfg_RejectEnable'), false);
  await c.writeCoil(32, true);
  nx.sim.setState('Running', true);
});

test('exceptions: FC04 / FC02 01, beyond the DM / W area 02, bad quantity 03; any unit id answered and echoed', async () => {
  let r = await raw(nx.modbus.port, [0x04, 0, 0, 0, 2]);
  assert.deepEqual([r.fc, r.data[0]], [0x84, 1]);
  r = await raw(nx.modbus.port, [0x02, 0, 0, 0, 8]);
  assert.deepEqual([r.fc, r.data[0]], [0x82, 1]);
  r = await raw(nx.modbus.port, [0x03, 0x7F, 0xFF, 0, 2]);  /* D32767 + 1 */
  assert.deepEqual([r.fc, r.data[0]], [0x83, 2]);
  r = await raw(nx.modbus.port, [0x03, 0, 0, 0, 126]);
  assert.deepEqual([r.fc, r.data[0]], [0x83, 3]);
  r = await raw(nx.modbus.port, [0x01, 0x20, 0x00, 0, 1]);  /* coil 8192 = W512.00 */
  assert.deepEqual([r.fc, r.data[0]], [0x81, 2]);
  r = await raw(nx.modbus.port, [0x08, 0, 0, 0x12, 0x34]);
  assert.deepEqual([r.fc, r.data[0]], [0x88, 1]);
  r = await raw(nx.modbus.port, [0x03, 0, 0, 0, 1], 17);
  assert.equal(r.unit, 17);
  assert.equal(r.fc, 3);
  nx.sim.setSettings({ inputTables: 'mirror' });
  r = await raw(nx.modbus.port, [0x04, 0, 0, 0, 1]);
  assert.equal(r.fc, 4, 'mirror: FC04 reads D words');
  nx.sim.setSettings({ inputTables: 'none' });
});

test('CP2E server FB (serverFb CP2E003): D0-D14999, W0.00-W127.15, FC 01/03/06/0F/10, 02 vs 03, three connections', async () => {
  const c = await cp.mb();
  assert.equal((await c.readHoldingRegisters(14999, 1)).data.length, 1, 'D14999 is the last holding register');
  let r = await raw(cp.modbus.port, [0x03, 0x3A, 0x98, 0, 1]);   /* D15000: outside the served range */
  assert.deepEqual([r.fc, r.data[0]], [0x83, 2], 'bad start address: 02');
  r = await raw(cp.modbus.port, [0x03, 0x3A, 0x97, 0, 2]);       /* D14999 x2: runs past the end */
  assert.deepEqual([r.fc, r.data[0]], [0x83, 3], 'start + quantity past D14999: 03');
  r = await raw(cp.modbus.port, [0x06, 0x3A, 0x98, 0, 1]);
  assert.deepEqual([r.fc, r.data[0]], [0x86, 2]);
  r = await raw(cp.modbus.port, [0x01, 0x08, 0x00, 0, 1]);       /* coil 2048 = W128.00 */
  assert.deepEqual([r.fc, r.data[0]], [0x81, 2]);
  r = await raw(cp.modbus.port, [0x01, 0x07, 0xFF, 0, 2]);       /* W127.15 x2 */
  assert.deepEqual([r.fc, r.data[0]], [0x81, 3]);
  r = await raw(cp.modbus.port, [0x05, 0, 0x10, 0xFF, 0]);       /* Write Single Coil is not served */
  assert.deepEqual([r.fc, r.data[0]], [0x85, 1], 'FC05: 01');
  for (const fc of [0x02, 0x04]) { r = await raw(cp.modbus.port, [fc, 0, 0, 0, 1]); assert.deepEqual([r.fc, r.data[0]], [fc | 0x80, 1]); }
  /* writes: FC06 to D2000, FC10 to D1000-D1001, FC0F from W1.04 */
  r = await raw(cp.modbus.port, [0x06, 0x07, 0xD0, 0x3A, 0xC5]);
  assert.deepEqual([r.fc, ...r.data], [0x06, 0x07, 0xD0, 0x3A, 0xC5], 'FC06 echo');
  r = await raw(cp.modbus.port, [0x10, 0x03, 0xE8, 0, 2, 4, 0x3A, 0xC5, 0x97, 0x13]);
  assert.deepEqual([r.fc, ...r.data], [0x10, 0x03, 0xE8, 0, 2]);
  assert.deepEqual((await c.readHoldingRegisters(1000, 2)).data, [0x3AC5, 0x9713]);
  r = await raw(cp.modbus.port, [0x0F, 0, 0x14, 0, 20, 3, 0x00, 0x00, 0x00]);
  assert.equal(r.fc, 0x0F, 'FC0F W1.04 x20');
  assert.equal(cp.opcua.running, false, 'a CP2E has no OPC UA server');
  const c2 = await cp.mb(), c3 = await cp.mb();
  await c2.readHoldingRegisters(0, 1); await c3.readHoldingRegisters(0, 1);
  assert.equal(await raw(cp.modbus.port, [0x03, 0, 0, 0, 1]), null, 'a 4th connection is refused');
});

test('PROGRAM mode and a major fault: no Modbus replies; RUN again: replies', async () => {
  const c = await nx.mb(1, 800);
  nx.sim.setDevice({ run: 'stop' });
  await assert.rejects(c.readHoldingRegisters(0, 2), e => /Timed out/i.test(e.message), 'PROGRAM mode: the server program does not run');
  nx.sim.setDevice({ run: 'run' });
  assert.equal((await c.readHoldingRegisters(0, 2)).data.length, 2);
  nx.sim.raiseAlarm('CTRL_MAJOR');
  await sleep(50);
  assert.equal(nx.sim.link().running, false);
  await assert.rejects(c.readHoldingRegisters(0, 2), e => /Timed out/i.test(e.message), 'major fault');
  nx.sim.clearAlarm('CTRL_MAJOR');
  await sleep(50);
  assert.equal((await c.readHoldingRegisters(0, 2)).data.length, 2);
});

test('faults: latency, protocol error (exception 04), comm loss, power off; settings modbus:false closes the port', async () => {
  const port = nx.modbus.port;
  let f = nx.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 300 } });
  const c = await nx.mb();
  const t0 = Date.now();
  await c.readHoldingRegisters(0, 1);
  assert.ok(Date.now() - t0 >= 280);
  nx.sim.clearFault(f.id);
  f = nx.sim.injectFault({ target: 'device', type: 'protocolError', params: { rate: 1 } });
  const r = await raw(port, [0x03, 0, 0, 0, 1]);
  assert.deepEqual([r.fc, r.data[0]], [0x83, 4]);
  nx.sim.clearFault(f.id);
  f = nx.sim.injectFault({ target: 'device', type: 'commLoss' });
  assert.equal(await raw(port, [0x03, 0, 0, 0, 1], 1, 500), null);
  nx.sim.clearFault(f.id);
  f = nx.sim.injectFault({ target: 'device', type: 'powerOff' });
  assert.equal(await until(async () => !(await portOpen(port))), true, 'closed while powered off');
  nx.sim.clearFault(f.id);
  assert.equal(await until(() => portOpen(port)), true, 'open again');
  nx.sim.setSettings({ modbus: false });
  assert.equal(await until(async () => !(await portOpen(port))), true, 'no server program, no port');
  nx.sim.setSettings({ modbus: true });
  assert.equal(await until(() => portOpen(nx.modbus.port)), true);
});

test('a value the core refuses (NaN in a REAL) → exception 03, nothing of the request is stored', async () => {
  const c = await nx.mb();
  const pack = g(nx, 'SP_PackRate'), jaw = g(nx, 'SP_JawTemp');
  const before = (await c.readHoldingRegisters(100, 4)).data;
  await assert.rejects(c.writeRegisters(100, [...toF32(77), 0x0000, 0x7FC0]), e => e.modbusCode === 3);
  assert.deepEqual([g(nx, 'SP_PackRate'), g(nx, 'SP_JawTemp')], [pack, jaw]);
  assert.deepEqual((await c.readHoldingRegisters(100, 4)).data, before);
  assert.ok(nx.sim.log.since(0).some(e => /finite|number/i.test(e.summary + JSON.stringify(e.detail ?? ''))), 'the reason is in the log');
});

test('a setpoint outside its range acts as the nearest limit', () => {
  const old = g(nx, 'SP_CutLength');
  nx.sim.write('SP_CutLength', -1e9, 'client');
  assert.equal(nx.program.sp('SP_CutLength', 160), 80);
  nx.sim.write('SP_CutLength', 1e9, 'client');
  assert.equal(nx.program.sp('SP_CutLength', 160), 300);
  nx.sim.write('SP_CutLength', old, 'client');
});

test('a major fault stops the program again after a config was loaded during an earlier one', async () => {
  const x = await start();
  try {
    x.sim.raiseAlarm('CTRL_MAJOR'); await sleep(50);
    assert.equal(x.sim.link().running, false);
    x.sim.load(structuredClone(x.sim.cfg));
    assert.equal(x.sim.link().running, true);
    x.sim.raiseAlarm('CTRL_MAJOR'); await sleep(50);
    assert.equal(x.sim.link().running, false);
  } finally { await x.stop(); }
});

test('a write over a program output is logged only when it would change it', async () => {
  const c = await nx.mb();
  const notes = () => nx.sim.log.since(0).filter(e => /write to program output.*FW_State/.test(e.summary)).length;
  const n = notes(), [state] = (await c.readHoldingRegisters(0, 1)).data;
  await c.writeRegister(0, state);
  assert.equal(notes(), n);
  await c.writeRegister(0, state + 1);
  assert.equal(notes(), n + 1);
});

test('a Modbus port taken while the power is off is tried again until it is free', async () => {
  const x = await start();
  try {
    const port = x.modbus.port, taken = net.createServer();
    const f = x.sim.injectFault({ target: 'device', type: 'powerOff' });
    await sleep(500);
    await new Promise((r, j) => taken.once('error', j).listen(port, '127.0.0.1', r));
    x.sim.clearFault(f.id);
    await sleep(500);
    await new Promise(r => taken.close(r));
    await sleep(2500);
    assert.equal(x.modbus.running, true);
    assert.equal(await portOpen(port), true);
  } finally { await x.stop(); }
});
