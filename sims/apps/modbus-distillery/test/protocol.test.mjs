/* Modbus TCP end to end with modbus-serial's client (and raw PDUs): blocks, encodings, writes, exceptions, unit ids, faults. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startApp, sleep, until, f32, f32hi, u32, toF32, str, raw, BLOCKS, readBlock, fuuzPoints } from './lib.mjs';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

test('the eight Fuuz blocks read in one request each and decode to the live tag values', async () => {
  const app = await startApp();
  const c = await app.client();
  try {
    await sleep(400);
    app.sim.setDevice({ run: 'stop' });                     /* freeze the plant so wire and store agree */
    await sleep(150);
    for (const [k, b] of Object.entries(BLOCKS)) {
      const d = await readBlock(c, b);
      assert.equal(d.length, b.length, k + ' length');
      assert.ok(b.length <= 60, k + ' at most 60 words');
    }
    const p = await fuuzPoints(c);
    const g = id => app.sim.get(id).value;
    for (const id of ['COOK_State', 'COOK_Batch', 'FV_Lead', 'FV_LeadState', 'DBL_Cut', 'WH_BarrelsFilledToday', 'WH_BarrelsInBond', 'BT_State', 'PL_AlarmCode', 'PL_Running', 'DBL_OnHearts']) { assert.equal(p[id], g(id), id); }
    for (const id of ['COOK_MashTemp', 'FV_LeadTemp', 'FV_LeadABV', 'BS_LowWinesProof', 'DBL_SafeABV', 'SR_PGToday', 'WH_RickhouseTemp', 'BT_BPM', 'BT_OEE']) { near(p[id], g(id), 1e-3, id); }
    /* the preset starts mid-week: every area is busy */
    assert.equal(p.COOK_Batch, 26047);
    assert.ok(p.FV_LeadABV > 0 && p.FV_LeadTemp > 20, 'a fermenter is working');
    assert.ok(p.BS_LowWinesProof > 115 && p.BS_LowWinesProof < 135, 'low wines ~125 proof');
    assert.equal(p.DBL_Cut, 4); assert.equal(p.DBL_OnHearts, true);
    assert.ok(p.DBL_SafeABV < 80 && p.DBL_SafeABV > 60, 'hearts under 160 proof');
    assert.ok(p.WH_BarrelsInBond > 37000);
    assert.equal(p.BT_State, 1); assert.ok(p.BT_OEE > 50 && p.BT_OEE < 100);
    assert.equal(p.PL_Running, true);
    /* strings: high byte first */
    assert.equal(str((await c.readInputRegisters(240, 6)).data), 'HEARTS');
    assert.equal(str((await c.readHoldingRegisters(34, 8)).data), 'ACME-KSB-BIB');
  } finally { await app.stop(); }
});

test('32-bit word order: low word first by default, high first by setting, per-tag override', async () => {
  const app = await startApp();
  const c = await app.client();
  try {
    let w = (await c.readHoldingRegisters(24, 2)).data;      /* SP_EntryProof 120.0 */
    assert.equal(f32(w, 0), 120);
    assert.deepEqual(w, toF32(120));
    assert.equal(u32((await c.readInputRegisters(4, 2)).data, 0), app.sim.get('COOK_Batch').value);
    app.sim.setSettings({ wordOrder: 'highFirst' });
    w = (await c.readHoldingRegisters(24, 2)).data;
    assert.equal(f32hi(w, 0), 120);
    app.sim.setSettings({ wordOrder: 'lowFirst' });
    const t = app.sim.tag('SP_EntryProof');
    app.sim.updateTag('SP_EntryProof', { address: { ...t.address, wordOrder: 'highFirst' } });
    assert.equal(f32hi((await c.readHoldingRegisters(24, 2)).data, 0), 120, 'per-tag override');
    assert.equal(f32((await c.readHoldingRegisters(26, 2)).data, 0), 90, 'neighbour unaffected');
  } finally { await app.stop(); }
});

test('writes: FC16 float setpoint, FC6 uint16, FC5 / FC15 coils, FC16 string; the plant reads them', async () => {
  const app = await startApp();
  const c = await app.client();
  try {
    await c.writeRegisters(28, toF32(150));                   /* SP_BottlingBPM */
    assert.equal(app.sim.get('SP_BottlingBPM').value, 150);
    await until(() => app.sim.get('BT_BPM').value > 140, 3000);
    await c.writeRegister(30, 70);                            /* SP_CornPct */
    assert.equal(app.sim.get('SP_CornPct').value, 70);
    await c.writeCoil(4, false);                              /* CMD_BottlingRun off */
    await until(() => app.sim.get('BT_State').value === 0, 3000);
    assert.equal((await c.readInputRegisters(500, 1)).data[0], 0, 'line stopped');
    await c.writeCoils(3, [true, true]);
    assert.equal(app.sim.get('CMD_BottlingRun').value, true);
    const words = Array.from({ length: 8 }, (_, i) => (('ACME RYE 750ML'.charCodeAt(2 * i) || 0) << 8) | ('ACME RYE 750ML'.charCodeAt(2 * i + 1) || 0));
    await c.writeRegisters(42, words);
    assert.equal(app.sim.get('BT_SKU').value, 'ACME RYE 750ML');
    /* the acknowledge coil is a pulse the PLC resets */
    app.sim.raiseAlarm('MILL_CHOKE'); app.sim.clearAlarm('MILL_CHOKE');
    assert.equal(app.sim.alarms.list().length, 1, 'cleared but unacked');
    await c.writeCoil(5, true);
    await until(() => app.sim.get('CMD_AlarmAck').value === false, 3000);
    assert.equal(app.sim.alarms.list().length, 0, 'acknowledged');
  } finally { await app.stop(); }
});

test('exceptions: 01 illegal function, 02 illegal address, 03 illegal value', async () => {
  const app = await startApp();
  const c = await app.client();
  const port = app.server.port;
  const code = async p => { try { await p; return 0; } catch (e) { return e.modbusCode; } };
  try {
    for (const fc of [7, 8, 17, 22, 23, 43]) {
      const r = await raw(port, [fc, 0, 0, 0, 1]);
      assert.equal(r.fc, fc | 0x80, 'FC ' + fc); assert.equal(r.data[0], 1, 'FC ' + fc + ' → 01');
    }
    assert.equal(await code(c.readInputRegisters(1270, 10)), 2, 'a read running past the end of the input register map');
    assert.equal(await code(c.readHoldingRegisters(67, 1)), 2, 'beyond the holding map');
    assert.equal(await code(c.readDiscreteInputs(17, 1)), 2, 'beyond the discrete map');
    assert.equal(await code(c.readInputRegisters(1290, 1)), 2, 'beyond FV6');
    assert.deepEqual((await c.readInputRegisters(112, 4)).data, [0, 0, 0, 0], 'a gap inside the map reads 0');
    assert.equal(await code(c.writeRegister(33, 1)), 2, 'write to an unmapped holding register');
    assert.equal(await code(c.writeRegisters(24, toF32(200))), 3, 'setpoint outside its range');
    assert.equal(app.sim.get('SP_EntryProof').value, 120, 'refused write changed nothing');
    assert.equal(await code(c.writeRegisters(0, toF32(12000).concat(toF32(500)))), 3, 'second value out of range refuses the whole request');
    assert.equal(app.sim.get('SP_CookGrainKg').value, 12000);
    assert.equal(await code(c.readHoldingRegisters(0, 126)), 3, 'quantity 126');
    let r = await raw(port, [3, 0, 0, 0, 0]); assert.equal(r.data[0], 3, 'quantity 0');
    r = await raw(port, [5, 0, 4, 0x12, 0x34]); assert.equal(r.fc, 0x85); assert.equal(r.data[0], 3, 'coil value not FF00/0000');
    r = await raw(port, [16, 0, 24, 0, 2, 3, 0, 0, 0]); assert.equal(r.data[0], 3, 'byte count mismatch');
    r = await raw(port, [4, 0xFF, 0xFF, 0, 2]); assert.equal(r.data[0], 2, 'beyond 65535');
    /* policies */
    app.sim.setSettings({ unmapped: 'exception' });
    assert.equal(await code(c.readInputRegisters(112, 4)), 2, 'gap → 02 under "exception"');
    app.sim.setSettings({ unmapped: 'zero' });
    assert.deepEqual((await c.readInputRegisters(2000, 2)).data, [0, 0], '"zero" reads anything');
    await c.writeRegister(33, 1);
  } finally { await app.stop(); }
});

test('unit ids: any by default, strict ignores the others; tid and unit echoed', async () => {
  const app = await startApp();
  try {
    let r = await raw(app.server.port, [4, 0, 0, 0, 1], 7);
    assert.equal(r.unit, 7); assert.equal(r.tid, 0x1234); assert.equal(r.fc, 4);
    app.sim.setSettings({ unitIdPolicy: 'strict', unitId: 1 });
    assert.equal(await raw(app.server.port, [4, 0, 0, 0, 1], 7, 400), null, 'no reply for unit 7');
    r = await raw(app.server.port, [4, 0, 0, 0, 1], 1);
    assert.equal(r.fc, 4);
  } finally { await app.stop(); }
});

test('address validation: overlaps, bad types and string lengths are refused', async () => {
  const app = await startApp();
  try {
    let r = await app.api('POST', '/api/tags', { id: 'X1', dataType: 'float32', generator: { type: 'constant', value: 1 }, address: { table: 'input', address: 3 } });
    assert.equal(r.status, 400); assert.match(JSON.stringify(r.body), /overlaps tag COOK_MashTemp/);
    r = await app.api('POST', '/api/tags', { id: 'X2', dataType: 'float32', generator: { type: 'constant', value: 1 }, address: { table: 'coil', address: 40 } });
    assert.equal(r.status, 400);
    r = await app.api('POST', '/api/tags', { id: 'X3', dataType: 'string', generator: { type: 'constant', value: 'a' }, address: { table: 'holding', address: 60, type: 'string' } });
    assert.equal(r.status, 400); assert.match(JSON.stringify(r.body), /length/);
    r = await app.api('POST', '/api/tags', { id: 'X4', dataType: 'int32', generator: { type: 'constant', value: -70000 }, address: { table: 'input', address: 650, type: 'int32' } });
    assert.equal(r.status, 201);
    const c = await app.client();
    const w = (await c.readInputRegisters(650, 2)).data;
    assert.equal(u32(w, 0) | 0, -70000, 'int32 low word first');
  } finally { await app.stop(); }
});

test('device faults: protocol error → 04, power off closes the port, connection limit closes the oldest', async () => {
  const app = await startApp({ maxConnections: 2 });
  try {
    let f = (await app.api('POST', '/api/faults', { target: 'device', type: 'protocolError', params: { rate: 1 } })).body;
    let r = await raw(app.server.port, [4, 0, 0, 0, 1]);
    assert.equal(r.fc, 0x84); assert.equal(r.data[0], 4);
    await app.api('DELETE', '/api/faults/' + f.id);
    const a = await app.client(), b = await app.client();
    await a.readInputRegisters(0, 1);
    const cc = await app.client();
    await sleep(100);
    assert.equal(a.isOpen, false, 'oldest closed');
    assert.ok((await cc.readInputRegisters(0, 1)).data.length === 1 && (await b.readInputRegisters(0, 1)).data.length === 1);
    f = (await app.api('POST', '/api/faults', { target: 'device', type: 'powerOff' })).body;
    await sleep(150);
    assert.equal(await raw(app.server.port, [4, 0, 0, 0, 1], 1, 400), null, 'port closed');
    await app.api('DELETE', '/api/faults/' + f.id);
    await sleep(150);
    r = await raw(app.server.port, [4, 0, 0, 0, 1]);
    assert.equal(r.fc, 4, 'back after power on');
    const log = (await app.api('GET', '/api/log')).body;
    assert.ok(log.some(e => e.summary.includes('power off')));
  } finally { await app.stop(); }
});

test('power on while another program holds the port: logged and tried again, then it listens', async () => {
  const app = await startApp();
  const { port } = app.server;
  const squatter = net.createServer();
  try {
    const f = app.sim.injectFault({ target: 'device', type: 'powerOff' });
    await until(() => new Promise(r => { squatter.once('error', () => r(false)); squatter.listen(port, '127.0.0.1', () => r(true)); }));
    app.sim.clearFault(f.id);
    await until(() => app.sim.log.entries.some(e => /cannot listen on .*EADDRINUSE/.test(e.summary)));
    await new Promise(r => squatter.close(r));
    await until(() => new Promise(r => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.once('error', () => r(false)); }));
  } finally { squatter.close(); await app.stop(); }
});
