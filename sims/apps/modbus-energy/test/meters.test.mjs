/* Link150 + 4 × PM5560 over Modbus TCP: the documented registers, the gateway's behavior, faults. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, raw, sleep, f32, i64, u32, str, toF32 } from './lib.mjs';

let app;
/* a short serial timeout keeps the 0B tests quick; everything else is the preset */
before(async () => { app = await startApp('schneider-link150-pm5560', { serialTimeoutMs: 300 }); await sleep(1500); });
after(async () => { await app.stop(); });

const R = reg => reg - 1;
const floats = async (c, reg, n) => { const r = await c.readHoldingRegisters(R(reg), n * 2); return Array.from({ length: n }, (_, i) => f32(r.data.slice(i * 2, i * 2 + 2))); };

test('identity registers: name, model, manufacturer, product id, serial', async () => {
  const c = await app.client(2);
  assert.equal(str((await c.readHoldingRegisters(R(30), 20)).data), 'MCC-3 LINE 3');
  assert.equal(str((await c.readHoldingRegisters(R(50), 20)).data), 'PM5560');
  assert.equal(str((await c.readHoldingRegisters(R(70), 20)).data), 'Schneider Electric');
  assert.equal((await c.readHoldingRegisters(R(90), 1)).data[0], 15235);
  assert.equal(u32((await c.readHoldingRegisters(R(130), 2)).data), 1922071518);
});

test('real-time values are float32 high word first and consistent with each other', async () => {
  const c = await app.client(2);
  const [ia, ib, ic, , , iavg] = await floats(c, 3000, 6);
  const [vll] = await floats(c, 3026, 1);
  const [kw] = await floats(c, 3060, 1);
  const [kva] = await floats(c, 3076, 1);
  const [pf] = await floats(c, 3084, 1);
  const [hz] = await floats(c, 3110, 1);
  assert.ok(vll > 460 && vll < 500, 'V L-L near 480: ' + vll);
  assert.ok(kw > 10 && kw < 400, 'line 3 load: ' + kw);
  assert.ok(pf > 0.8 && pf < 1, 'lagging PF in 0..1 (4Q FP PF, quadrant 1)');
  assert.ok(Math.abs(kva - kw / pf) / kva < 0.02, 'kVA = kW / PF');
  assert.ok(Math.abs(iavg - kva * 1000 / (Math.sqrt(3) * vll)) / iavg < 0.03, 'I = kVA / (√3 V)');
  assert.ok(Math.abs((ia + ib + ic) / 3 - iavg) / iavg < 0.01);
  assert.ok(hz > 59.9 && hz < 60.1);
});

test('the main incomer carries the sub-meters plus the rest of the plant', async () => {
  const kw = async u => (await floats(await app.client(u), 3060, 1))[0];
  const [main, l3, cmp, ch] = [await kw(1), await kw(2), await kw(3), await kw(4)];
  assert.ok(main > l3 + cmp + ch, `main ${main} > ${l3} + ${cmp} + ${ch}`);
});

test('energy: float32 kWh at 2700 and INT64 Wh at 3204 agree and increase', async () => {
  const c = await app.client(1);
  const kwh1 = (await floats(c, 2700, 1))[0];
  const wh1 = i64((await c.readHoldingRegisters(R(3204), 4)).data);
  assert.ok(kwh1 > 4812553, 'starts from the meter reading');
  assert.ok(Math.abs(wh1 / 1000 - kwh1) < 1, 'INT64 Wh = kWh × 1000');
  await sleep(2200);
  const wh2 = i64((await c.readHoldingRegisters(R(3204), 4)).data);
  assert.ok(wh2 > wh1, 'energy counts up');
});

test('block reads across documented gaps return the N/A filler; outside any block → exception 02', async () => {
  const c = await app.client(1);
  const r = await c.readHoldingRegisters(R(3000), 112);
  assert.equal(r.data.length, 112);
  assert.equal(r.data[R(3034) - R(3000)], 0x8000, 'register 3034 is a gap: N/A');
  await assert.rejects(c.readHoldingRegisters(4999, 2), e => e.modbusCode === 2);
  await assert.rejects(c.readHoldingRegisters(R(3100), 30), e => e.modbusCode === 2, 'runs past the end of the block');
});

test('FC4 answers zeros (all PM5000 data is on FC3); FC43 identifies the meter', async () => {
  const c = await app.client(1);
  assert.deepEqual((await c.readInputRegisters(R(3000), 4)).data, [0, 0, 0, 0]);
  const id = await raw(app.server.port, 1, Buffer.from([43, 14, 1, 0]));
  assert.equal(id[0], 43);
  const text = id.subarray(7).toString('latin1');
  assert.match(text, /Schneider Electric/);
  assert.match(text, /PM5560/);
});

test('gateway: unknown unit → 0B after the serial timeout, unit 0 → no reply, an unplugged meter → 0B', async () => {
  let t0 = Date.now();
  const r = await raw(app.server.port, 9, Buffer.from([3, 0x0B, 0xB7, 0, 2]));
  assert.deepEqual([...r], [0x83, 0x0B]);
  assert.ok(Date.now() - t0 >= 280, 'waited for the serial timeout');
  assert.equal(await raw(app.server.port, 0, Buffer.from([3, 0x0B, 0xB7, 0, 2]), 600), null);
  const units = app.sim.cfg.settings.units.map(u => ({ ...u, present: u.unit !== 3 }));
  app.sim.setSettings({ units });
  try {
    t0 = Date.now();
    assert.deepEqual([...await raw(app.server.port, 3, Buffer.from([3, 0x0B, 0xB7, 0, 2]))], [0x83, 0x0B]);
    assert.ok(Date.now() - t0 >= 280);
    assert.ok((await floats(await app.client(4), 3060, 1))[0] > 0, 'the other meters still answer');
  } finally { app.sim.setSettings({ units: units.map(u => ({ ...u, present: true })) }); }
});

test('the RS-485 bus is shared: a 100-register read holds it for its serial time', async () => {
  const c = await app.client(1);
  const t0 = Date.now();
  await c.readHoldingRegisters(R(3000), 100);
  assert.ok(Date.now() - t0 >= 110, `≈ ${(219 * 11 / 19200 * 1000).toFixed(0)} ms at 19200 baud`);
});

test('writes: read-only → 02, the demand peak too (read-only, reset only by a setup command)', async () => {
  const c = await app.client(1);
  await assert.rejects(c.writeRegisters(R(3060), toF32(1)), e => e.modbusCode === 2);
  await assert.rejects(c.writeRegisters(R(3770), toF32(0)), e => e.modbusCode === 2);
  assert.ok((await floats(c, 3770, 1))[0] >= 0);
});

test('a bad-quality tag reads 0xFFC00000 (float N/A); comm loss drops the connection', async () => {
  const f = await app.api('POST', '/api/faults', { target: 'MainHz', type: 'quality', params: { quality: 'bad' } });
  await sleep(1200);
  const c = await app.client(1);
  assert.deepEqual((await c.readHoldingRegisters(R(3110), 2)).data, [0xFFC0, 0x0000]);
  await app.api('DELETE', '/api/faults/' + f.id);
  const g = await app.api('POST', '/api/faults', { target: 'device', type: 'commLoss' });
  await sleep(100);
  assert.equal(await raw(app.server.port, 1, Buffer.from([3, 0x0B, 0xB7, 0, 2]), 500), null);
  await app.api('DELETE', '/api/faults/' + g.id);
});

test('voltage sag: MSB-1 drops 58 V for the whole event, never above nominal', async () => {
  const c = await app.client(1);
  await app.api('POST', '/api/scenarios/voltage-sag/run');
  await sleep(1500);
  for (let i = 0; i < 6; i++) { const [v] = await floats(c, 3026, 1); assert.ok(v < 440 && v > 400, 'V L-L ' + v); await sleep(500); }
  await app.api('POST', '/api/scenarios/voltage-sag/stop');
});

test('the N/A value of a bad tag follows the unit word order', async () => {
  const f = app.sim.injectFault({ target: 'MainHz', type: 'quality', params: { quality: 'bad' } });
  const units = app.sim.cfg.settings.units;
  await sleep(1200);
  app.sim.setSettings({ units: units.map(u => ({ ...u, wordOrder: 'lowFirst' })) });
  const c = await app.client(1);
  assert.deepEqual((await c.readHoldingRegisters(R(3110), 2)).data, [0x0000, 0xFFC0]);
  app.sim.setSettings({ units });
  app.sim.clearFault(f.id);
});
