/* ACS880 + FENA-21 over Modbus TCP: ABB Drives Enhanced profile, parameters, fault and reset, adapter limits. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, raw, sleep } from './lib.mjs';

/* the FENA-21 takes two connections: one shared client here, the second is the unit-7 test */
let app, shared;
before(async () => { app = await startApp('abb-acs880-fena21'); shared = await app.client(); await sleep(4500); });
after(async () => { await app.stop(); });

const H = reg => reg - 400001;
const SW = { RDY_ON: 1, RDY_RUN: 2, RDY_REF: 4, TRIPPED: 8, AT_SETPOINT: 256, REMOTE: 512 };
const read = async (c, reg, n = 1) => (await c.readHoldingRegisters(H(reg), n)).data;
const s16 = w => (w > 0x7FFF ? w - 0x10000 : w);
const until = async (fn, ms = 6000) => { const t0 = Date.now(); for (;;) { if (await fn()) { return; } if (Date.now() - t0 > ms) { throw new Error('timed out'); } await sleep(100); } };

test('running at start: status word has RDY_ON, RDY_RUN, RDY_REF, REMOTE; ACT1 follows REF1 (20000 = 1800 rpm)', async () => {
  const c = shared;
  const [sw, act1] = await read(c, 400051, 2);
  for (const b of ['RDY_ON', 'RDY_RUN', 'RDY_REF', 'REMOTE']) { assert.ok(sw & SW[b], b); }
  assert.equal(sw & SW.TRIPPED, 0);
  const [ref1] = await read(c, 400002);
  assert.ok(Math.abs(s16(act1) - ref1) < 300, `ACT1 ${act1} ≈ REF1 ${ref1}`);
  const [speed] = await read(c, 400101);
  assert.ok(Math.abs(s16(speed) / 20000 * 1800 - 1650) < 30, '01.01 ≈ 1650 rpm');
  const [current] = await read(c, 400107);
  const [torque] = await read(c, 400110);
  const [dcv] = await read(c, 400111);
  assert.ok(current > 0 && torque > 0, '01.07 and 01.10 non-zero while running');
  assert.ok(dcv / 10 > 600 && dcv / 10 < 700, '01.11 DC voltage, 10 = 1 V');
});

test('stop with 0x047E ramps to zero and clears RDY_REF; 0x047F restarts', async () => {
  const c = shared;
  await c.writeRegister(H(400001), 0x047E);
  await until(async () => Math.abs(s16((await read(c, 400052))[0])) < 50);
  assert.equal((await read(c, 400051))[0] & SW.RDY_REF, 0);
  await c.writeRegister(H(400001), 0x047F);
  await until(async () => (await read(c, 400051))[0] & SW.AT_SETPOINT);
});

test('a speed reference write moves the drive (FC16 to REF1)', async () => {
  const c = shared;
  await c.writeRegisters(H(400002), [Math.round(20000 * 900 / 1800)]);
  await until(async () => Math.abs(s16((await read(c, 400101))[0]) / 20000 * 1800 - 900) < 20);
  await c.writeRegisters(H(400002), [Math.round(20000 * 1650 / 1800)]);
});

test('fault 2310 trips the drive (TRIPPED, 04.01); a rising edge on control-word bit 7 resets it', async () => {
  const c = shared;
  await app.api('POST', '/api/scenarios/overcurrent-trip/run');
  await until(async () => (await read(c, 400051))[0] & SW.TRIPPED);
  assert.equal((await read(c, 400401))[0], 0x2310);
  await until(async () => Math.abs(s16((await read(c, 400101))[0])) < 50, 8000);
  await c.writeRegister(H(400001), 0x04FE);
  await sleep(700);
  await c.writeRegister(H(400001), 0x047E);
  await sleep(700);
  assert.equal((await read(c, 400401))[0], 0, 'fault cleared');
  await c.writeRegister(H(400001), 0x047F);
  await until(async () => (await read(c, 400051))[0] & SW.RDY_REF);
});

test('adapter behavior: FC4 → 01, unmapped → 02, any unit id, FC23, FC43 ABB / FENA-21', async () => {
  const c = shared;
  await assert.rejects(c.readInputRegisters(0, 1), e => e.modbusCode === 1);
  await assert.rejects(c.readHoldingRegisters(H(400200), 1), e => e.modbusCode === 2);
  await assert.rejects(c.readHoldingRegisters(H(400106), 6), e => e.modbusCode === 2, 'a block across unmapped parameters is refused');
  const rw = await raw(app.server.port, 1, Buffer.from([23, 0, 50, 0, 1, 0, 2, 0, 1, 2, 0x06, 0x72]));
  assert.equal(rw[0], 23, 'FC23 read/write multiple');
  assert.equal((await read(c, 400003))[0], 0x0672, 'REF2 written by FC23');
  await sleep(100);
  const id = await raw(app.server.port, 1, Buffer.from([43, 14, 2, 0]));
  assert.match(id.toString('latin1'), /ABB.*FENA-21/s);
  await sleep(100);
  const other = await app.client(7);
  assert.ok((await read(other, 400051))[0] & SW.RDY_ON, 'unit 7 answers too (unit id ignored)');
  await new Promise(r => other.close(r));
  await assert.rejects(c.writeRegister(H(400101), 1), e => e.modbusCode === 4, 'actual values are read-only: 04');
});

test('two connections at most: a third is refused', async () => {
  const fresh = await startApp('abb-acs880-fena21');
  try {
    await fresh.client(); await fresh.client();
    await assert.rejects(async () => { const c = await fresh.client(); await c.readHoldingRegisters(H(400051), 1); });
  } finally { await fresh.stop(); }
});

test('the fault alarm follows 04.01: raised by the trip, gone after the reset; a control word that keeps bit 7 on does not reset the next one', async () => {
  const active = () => app.sim.alarms.list().some(a => a.active && a.code === '2310');
  const c = shared;
  await c.writeRegister(H(400001), 0x04FF);
  await sleep(1200);
  await app.api('POST', '/api/scenarios/overcurrent-trip/run');
  await until(active);
  await sleep(1200);
  assert.equal((await read(c, 400401))[0], 0x2310, 'no rising edge, no reset');
  await c.writeRegister(H(400001), 0x047F);
  await sleep(700);
  await c.writeRegister(H(400001), 0x04FF);
  await until(() => !active());
  assert.equal((await read(c, 400401))[0], 0);
  await c.writeRegister(H(400001), 0x047F);
});

test('reverse: output voltage and current stay positive and ABOVE_LIMIT is set', async () => {
  const c = shared;
  await c.writeRegister(H(400002), 0x10000 - 20000);
  await until(async () => s16((await read(c, 400101))[0]) < -19500, 15000);
  assert.ok(s16((await read(c, 400113))[0]) > 400, '01.13');
  assert.ok(s16((await read(c, 400114))[0]) > 0, '01.14 motoring');
  assert.ok((await read(c, 400051))[0] & 1024, 'ABOVE_LIMIT');
  await c.writeRegister(H(400002), Math.round(20000 * 1650 / 1800));
});

test('control bit 10 = 0: the drive keeps the last word and reference, but still takes OFF1', async () => {
  const c = shared;
  await until(async () => s16((await read(c, 400101))[0]) > 18000, 15000);
  await c.writeRegisters(H(400001), [0x0077, 5000]);
  await sleep(1200);
  let [sw, act] = await read(c, 400051, 2);
  assert.ok(sw & SW.RDY_REF && !(sw & SW.REMOTE), 'running, not remote');
  assert.ok(s16(act) > 18000, 'reference kept');
  await c.writeRegister(H(400001), 0x0076);
  await until(async () => !((await read(c, 400051))[0] & SW.RDY_REF));
  await c.writeRegisters(H(400001), [0x047F, Math.round(20000 * 1650 / 1800)]);
});
