/*
 * python-snap7 3.x (pure-Python S7 client, independent of our code) via sims/.venv-test or SIMS_PYTHON.
 * Skipped with a message when that Python / snap7 is not installed.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, python, hasSnap7, runPy, wait } from './lib.mjs';

const PY = python();
const OK = hasSnap7(PY);
const skip = OK ? false : 'python-snap7 not installed (create sims/.venv-test with python-snap7, or set SIMS_PYTHON)';
let p1500, p1200, p300;

before(async () => { if (!OK) { return; } p1500 = await start('siemens-1516-3pn'); p1200 = await start('siemens-1215c'); p300 = await start('siemens-315-2dp'); });
after(async () => { if (!OK) { return; } await p1500.stop(); await p1200.stop(); await p300.stop(); });

const CONNECT = `c = snap7.client.Client(); c.connect('127.0.0.1', 0, A.get('slot', 1), A['port'])\n`;

test('1516 identity: order code, firmware from record 0x0007, 5 records, CPU info, state, PDU', { skip }, async () => {
  const r = await runPy(PY, CONNECT + `
o = c.get_order_code()
R['order'] = bytes(o.OrderCode).decode(); R['ver'] = [o.V1, o.V2, o.V3]
i = c.get_cpu_info()
R['as'] = bytes(i.ASName).decode(); R['module'] = bytes(i.ModuleName).decode(); R['type'] = bytes(i.ModuleTypeName).decode(); R['serial'] = bytes(i.SerialNumber).decode(); R['copy'] = bytes(i.Copyright).decode()
s = c.read_szl(0x0011, 0); d = bytes(b & 0xFF for b in s.Data[:s.Header.LengthDR])
R['ndr'] = int.from_bytes(d[2:4], 'big'); R['ids'] = [int.from_bytes(d[4 + k * 28:6 + k * 28], 'big') for k in range(R['ndr'])]
R['raw_mlfb'] = d[6:26].decode('latin1')
R['state'] = c.get_cpu_state(); R['pdu'] = c.get_pdu_length()
lst = c.read_szl_list(); R['list'] = [int.from_bytes(lst[4 + 2 * k:6 + 2 * k], 'big') for k in range(int.from_bytes(lst[2:4], 'big'))]
`, { port: p1500.port });
  assert.equal(r.order, '6ES7 516-3AN02-0AB0');
  assert.equal(r.raw_mlfb, '6ES7 516-3AN02-0AB0 ', 'real MLFB format: space after 6ES7, one trailing space');
  assert.deepEqual(r.ver, [2, 9, 2]);
  assert.equal(r.ndr, 5);
  assert.deepEqual(r.ids, [0x0001, 0x0006, 0x0007, 0x0080, 0x0081]);
  assert.equal(r.as, 'S71500/ET200MP station_1');
  assert.equal(r.module, 'LINE1_PLC');
  assert.equal(r.type, 'CPU 1516-3 PN/DP');
  assert.match(r.serial, /^S V-/);
  assert.equal(r.copy, 'Original Siemens Equipment');
  assert.equal(r.state, 'S7CpuStatusRun');
  assert.equal(r.pdu, 480, 'python-snap7 asks 480; min(480, 960)');
  assert.ok(r.list.includes(0x0011) && r.list.includes(0x0424));
});

test('1215C identity: 3 records with the MLFB repeated in 0x0007, V4.6.0; 0x0232 refused; SZL fragmented at PDU 240', { skip }, async () => {
  const r = await runPy(PY, CONNECT + `
s = c.read_szl(0x0011, 0); d = bytes(b & 0xFF for b in s.Data[:s.Header.LengthDR])
R['ndr'] = int.from_bytes(d[2:4], 'big'); R['rec7'] = d[4 + 2 * 28 + 2:4 + 2 * 28 + 22].decode('latin1')
o = c.get_order_code(); R['ver'] = [o.V1, o.V2, o.V3]
i = c.get_cpu_info(); R['type'] = bytes(i.ModuleTypeName).decode(); R['module'] = bytes(i.ModuleName).decode()
R['prot'] = err(lambda: c.get_protection())
R['pdu'] = c.get_pdu_length()
`, { port: p1200.port });
  assert.equal(r.ndr, 3);
  assert.equal(r.rec7, '6ES7 215-1AG40-0XB0 ');
  assert.deepEqual(r.ver, [4, 6, 0]);
  assert.equal(r.type, 'CPU 1215C DC/DC/DC', '0x001C (272 bytes) arrives in two data units at PDU 240');
  assert.equal(r.module, 'CELL2_PLC');
  assert.match(r.prot, /d401|0xd401|not available|SZL/i);
  assert.equal(r.pdu, 240);
});

test('device rename shows up as the module name (SZL 0x001C index 2)', { skip }, async () => {
  p1500.sim.setDevice({ name: 'FILLER_PLC' });
  const r = await runPy(PY, CONNECT + `i = c.get_cpu_info(); R['module'] = bytes(i.ModuleName).decode()\n`, { port: p1500.port });
  assert.equal(r.module, 'FILLER_PLC');
  p1500.sim.setDevice({ name: 'LINE1_PLC' });
});

test('reads and writes: db_read / db_write / read_area / multi vars; error codes 0x0A, 0x05, 0x03, optimized', { skip }, async () => {
  const fill = p1500.sim.tag('FillTarget').address.offset;
  const r = await runPy(PY, CONNECT + `
import struct
R['sp'] = struct.unpack('>f', c.db_read(1, 4, 4))[0]
c.db_write(30, A['fill'], bytearray(struct.pack('>f', 499.25)))
R['m'] = c.read_area(Area.MK, 0, 10, 2).hex()
R['q'] = c.read_area(Area.PA, 0, 0, 1).hex()
R['missing'] = err(lambda: c.db_read(99, 0, 2))
R['range'] = err(lambda: c.db_read(1, 4000, 4))
R['protected'] = err(lambda: c.db_write(60, 0, bytearray(b'\\x01\\x02')))
R['optimized'] = err(lambda: c.db_read(50, 0, 4))
R['tc'] = err(lambda: c.read_area(Area.TM, 0, 1, 2))
from snap7.type import WordLen
items = [{'area': Area.DB, 'db_number': 1, 'start': 4, 'size': 4}, {'area': Area.MK, 'db_number': 0, 'start': 10, 'size': 2}, {'area': Area.DB, 'db_number': 99, 'start': 0, 'size': 2}]
try:
    res, data = c.read_multi_vars(items); R['multi'] = [str(x) for x in data] if not isinstance(data, list) else ['ok' if isinstance(x, (bytes, bytearray)) else str(x) for x in data]
except Exception as e:
    R['multi'] = str(e)
`, { port: p1500.port, fill });
  assert.equal(r.sp, 120);
  await wait(50);
  assert.equal(p1500.sim.get('FillTarget').value, 499.25);
  assert.equal(r.m.length, 4);
  assert.match(r.missing, /not available|0x0?a|does not exist/i);
  assert.match(r.range, /out of range|0x0?5/i);
  assert.match(r.protected, /not allowed|0x0?3|access/i);
  assert.match(r.optimized, /out of range|0x0?5/i);
  assert.match(r.tc, /not available|0x0?a/i, 'no timers on a 1500');
  assert.ok(r.multi, 'multi read answered');
});

test('PUT/GET off: every read and write refused with header error 0x81/0x04; SZL still answered', { skip }, async () => {
  p1200.sim.setSettings({ putGet: false });
  const r = await runPy(PY, CONNECT + `
R['read'] = err(lambda: c.db_read(1, 4, 4))
R['write'] = err(lambda: c.db_write(30, 2, bytearray(b'\\x00\\x01')))
R['state'] = c.get_cpu_state()
`, { port: p1200.port });
  p1200.sim.setSettings({ putGet: true });
  assert.match(r.read, /class=0x81, code=0x04|0x8104/i);
  assert.match(r.write, /class=0x81, code=0x04|0x8104/i);
  assert.equal(r.state, 'S7CpuStatusRun');
});

test('wrong slot is refused; the scenario control refuses every slot', { skip }, async () => {
  const r = await runPy(PY, `R['slot3'] = err(lambda: snap7.client.Client().connect('127.0.0.1', 0, 3, A['port']))\n`, { port: p1200.port });
  assert.ok(r.slot3, 'slot 3 refused');
  p1200.sim.write('Sim_WrongSlot', true, 'ui');
  const r2 = await runPy(PY, `R['slot1'] = err(lambda: snap7.client.Client().connect('127.0.0.1', 0, 1, A['port']))\n`, { port: p1200.port });
  p1200.sim.write('Sim_WrongSlot', false, 'ui');
  assert.ok(r2.slot1, 'slot 1 refused while the scenario control is on');
});

test('CPU STOP: 0x0424 reports STOP, values freeze, reads still answered', { skip }, async () => {
  p1500.sim.setDevice({ run: 'stop' });
  await wait(1200);
  const r = await runPy(PY, CONNECT + `
import struct
R['state'] = c.get_cpu_state()
a = struct.unpack('>f', c.db_read(20, 8, 4))[0]; time.sleep(2.2); b = struct.unpack('>f', c.db_read(20, 8, 4))[0]
R['frozen'] = a == b
`, { port: p1500.port });
  p1500.sim.setDevice({ run: 'run' });
  assert.equal(r.state, 'S7CpuStatusStop');
  assert.equal(r.frozen, true);
});

test('S7-300: slot 2, timers and counters, clock, PLC stop / start', { skip }, async () => {
  const r = await runPy(PY, CONNECT + `
R['t'] = c.read_area(Area.TM, 0, 1, 2).hex()
R['clock'] = c.get_plc_datetime().year
c.plc_stop(); R['stopped'] = c.get_cpu_state(); c.plc_hot_start(); R['started'] = c.get_cpu_state()
R['slot1'] = err(lambda: snap7.client.Client().connect('127.0.0.1', 0, 1, A['port']))
`, { port: p300.port, slot: 2 });
  assert.equal(r.t, '05001120', 'T1 5 s (10 ms base, BCD 500), T2 12 s (100 ms base, BCD 120)');
  assert.ok(r.clock >= 2026);
  assert.equal(r.stopped, 'S7CpuStatusStop');
  assert.equal(r.started, 'S7CpuStatusRun');
  assert.ok(r.slot1, 'slot 1 refused on the 300');
});

test('faults: latency delays replies; power off closes the port; power on restores it', { skip }, async () => {
  const lat = p1500.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 400 } });
  const r = await runPy(PY, CONNECT + `t = time.time(); c.db_read(1, 4, 4); R['ms'] = (time.time() - t) * 1000\n`, { port: p1500.port });
  p1500.sim.clearFault(lat.id);
  assert.ok(r.ms >= 380, 'read took ' + r.ms);
  const off = p1500.sim.injectFault({ target: 'device', type: 'powerOff' });
  await wait(100);
  const r2 = await runPy(PY, `R['e'] = err(lambda: snap7.client.Client().connect('127.0.0.1', 0, 1, A['port']))\n`, { port: p1500.port });
  assert.ok(r2.e, 'connect fails while powered off');
  p1500.sim.clearFault(off.id);
  await wait(150);
  const r3 = await runPy(PY, CONNECT + `R['state'] = c.get_cpu_state()\n`, { port: p1500.port });
  assert.equal(r3.state, 'S7CpuStatusRun');
});

test('clients appear in the core with their TSAP, rack, slot and PDU', { skip }, async () => {
  const seen = [];
  const h = e => { if (e.op === 'updated') { seen.push(e.client.info); } };
  p1500.sim.on('client', h);
  await runPy(PY, CONNECT + `c.db_read(1, 4, 4)\n`, { port: p1500.port });
  p1500.sim.off('client', h);
  assert.ok(seen.some(i => i.slot === 1 && i.type === 'PG' && i.tsap === '0x0101' && i.pdu === 480));
});
