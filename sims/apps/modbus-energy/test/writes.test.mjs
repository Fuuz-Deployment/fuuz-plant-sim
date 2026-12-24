/* Writes are all or none; units[].partialWrite; rejected writes are logged rate-limited. modbus-serial is the client. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startApp, raw, toF32, f32, sleep } from './lib.mjs';

let app, c;
const HR = (id, extra = {}) => ({ id, name: id, unit: '', generator: { type: 'manual', value: 0 }, ...extra });
before(async () => {
  app = await startApp('abb-acs880-fena21');
  /* test tags on the drive's unit 1: Gain float32 @10-11, Limit int32 @12-13 (writable), Status3 @3 (read-only) */
  app.sim.addTag(HR('Gain', { dataType: 'float32', writable: true, generator: { type: 'manual', value: 1.5 }, address: { unit: 1, table: 'holdingRegister', address: 10, format: 'float32' } }));
  app.sim.addTag(HR('Limit', { dataType: 'int32', writable: true, generator: { type: 'manual', value: 70000 }, address: { unit: 1, table: 'holdingRegister', address: 12, format: 'int32' } }));
  app.sim.addTag(HR('Status3', { dataType: 'uint16', writable: false, generator: { type: 'manual', value: 9 }, address: { unit: 1, table: 'holdingRegister', address: 3, format: 'uint16' } }));
  c = await app.client();
  await sleep(200);
});
after(async () => { await app.stop(); });

const val = id => app.sim.get(id).value;
const setPartial = mode => app.sim.setSettings({ units: app.sim.cfg.settings.units.map(u => ({ ...u, partialWrite: mode })) });

test('a rejected FC16 leaves every register unchanged: read-only in the middle (04 on this unit)', async () => {
  await c.writeRegisters(2, [77]);
  const before = (await c.readHoldingRegisters(2, 1)).data;
  await assert.rejects(c.writeRegisters(2, [1234, 5]), e => e.modbusCode === 4);
  assert.deepEqual((await c.readHoldingRegisters(2, 1)).data, before, 'REF2 not written');
  assert.equal(val('DriveRef2'), 77);
});

test('a NaN float anywhere in the request → 03, nothing written', async () => {
  await assert.rejects(c.writeRegisters(10, [0x7FC0, 0x0000, 0, 5]), e => e.modbusCode === 3);
  assert.equal(val('Gain'), 1.5);
  assert.equal(val('Limit'), 70000, 'Limit (a valid value in the same request) not written');
  assert.deepEqual((await c.readHoldingRegisters(10, 4)).data, [...toF32(1.5), 1, 4464]);
  await c.writeRegisters(10, [...toF32(2.25), 0, 5]);
  assert.equal(f32((await c.readHoldingRegisters(10, 2)).data), 2.25);
  assert.equal(val('Limit'), 5);
});

test('partialWrite merge (default) combines words; exception refuses a partial write with 02', async t => {
  t.after(() => setPartial('merge'));
  await c.writeRegister(12, 1);                         /* high word of Limit */
  assert.equal(val('Limit'), 65536 + 5);
  setPartial('exception');
  await assert.rejects(c.writeRegister(13, 9), e => e.modbusCode === 2);
  await assert.rejects(c.writeRegisters(11, [0, 0]), e => e.modbusCode === 2, 'low word of Gain + high word of Limit');
  assert.equal(val('Limit'), 65536 + 5);
  assert.equal(val('Gain'), 2.25);
  await c.writeRegisters(12, [0, 42]);
  assert.equal(val('Limit'), 42);
  await c.writeRegister(2, 5);                          /* single-register values are never partial */
  assert.equal(val('DriveRef2'), 5);
});

test('partialWrite is validated', () => {
  assert.throws(() => setPartial('sometimes'), /partialWrite must be merge or exception/);
});

test('rejected writes: the first per register is logged, the rest are summarized', async () => {
  const rejects = app.server.rejects;
  rejects.flush(); rejects.flush();
  const before = app.sim.log.entries.length;
  for (let i = 0; i < 4; i++) { await assert.rejects(c.writeRegister(3, 1), e => e.modbusCode === 4); }
  const lines = app.sim.log.entries.slice(before).filter(e => /rejected/.test(e.summary)).map(e => e.summary);
  assert.equal(lines.length, 1, 'one line for four rejections');
  assert.match(lines[0], /write rejected: unit 1 FC6 holding register 3 exception 04/);
  assert.match(rejects.flush(), /3 more rejected writes in the last 10 s: unit 1 FC6 holding register 3 exception 04 ×3/);
  assert.equal(rejects.counts()['unit 1 FC6 holding register 3 exception 04'], 4);
});

test('FC23 with a read range that is not mapped → 02, and nothing is written', async () => {
  await c.writeRegister(2, 77);
  const pdu = Buffer.from([23, 0, 199, 0, 1, 0, 2, 0, 1, 2, 0x06, 0x72]);
  const r = await raw(app.server.port, 1, pdu);
  assert.deepEqual([...r], [0x97, 2]);
  assert.equal(val('DriveRef2'), 77);
});

const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (!await fn()) { if (Date.now() - t0 > ms) { throw new Error('timed out'); } await sleep(50); } };

test('power on while another program holds the port: logged and tried again, then it listens', async () => {
  const app = await startApp('abb-acs880-fena21');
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
