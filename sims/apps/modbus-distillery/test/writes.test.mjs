/* settings.partialWrite, all-or-none writes with a read-only register in the request, rate-limited reject log.
   modbus-serial is the client. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, sleep, toF32, f32 } from './lib.mjs';

let app, c;
before(async () => { app = await startApp(); c = await app.client(); await sleep(200); });
after(async () => { await app.stop(); });

const code = async p => { try { await p; return 0; } catch (e) { return e.modbusCode; } };
const val = id => app.sim.get(id).value;

test('partialWrite merge (default) combines one word with the current one; exception refuses it with 02', async t => {
  t.after(() => app.sim.setSettings({ partialWrite: 'merge' }));
  await c.writeRegisters(2, toF32(65));                      /* SP_StrikeTemp */
  await c.writeRegister(3, toF32(70)[1]);                    /* high word only (low word first) */
  assert.ok(Math.abs(val('SP_StrikeTemp') - 70) < 0.01, 'merged: ' + val('SP_StrikeTemp'));
  app.sim.setSettings({ partialWrite: 'exception' });
  const before = val('SP_StrikeTemp');
  assert.equal(await code(c.writeRegister(3, toF32(60)[1])), 2);
  assert.equal(await code(c.writeRegisters(1, [toF32(9000)[1], toF32(60)[0]])), 2, 'end of one float + start of the next');
  assert.equal(val('SP_StrikeTemp'), before);
  await c.writeRegisters(2, toF32(60));
  assert.equal(val('SP_StrikeTemp'), 60);
  assert.equal(f32((await c.readHoldingRegisters(2, 2)).data, 0), 60);
  assert.throws(() => app.sim.setSettings({ partialWrite: 'sometimes' }), /partialWrite must be merge or exception/);
});

test('a rejected multi-tag write leaves every register unchanged', async () => {
  const before = (await c.readHoldingRegisters(0, 6)).data;
  /* grain 12000 ok, strike 70 ok, corn cook 200 out of range */
  assert.equal(await code(c.writeRegisters(0, [...toF32(12000), ...toF32(70), ...toF32(200)])), 3);
  assert.deepEqual((await c.readHoldingRegisters(0, 6)).data, before);
  assert.equal(await code(c.writeRegisters(0, [...toF32(12000), ...toF32(NaN)])), 3, 'NaN');
  assert.deepEqual((await c.readHoldingRegisters(0, 6)).data, before);
});

test('rejected writes: the first per register is logged, the rest are summarized', async () => {
  const rejects = app.server.rejects;
  rejects.flush(); rejects.flush();
  const from = app.sim.log.seq;
  const key = 'FC16 holding register 4 exception 03';
  const n0 = rejects.counts()[key] || 0;
  for (let i = 0; i < 3; i++) { assert.equal(await code(c.writeRegisters(4, toF32(500))), 3); }
  const lines = app.sim.log.since(from).filter(e => /rejected/.test(e.summary));
  assert.equal(lines.length, 1);
  assert.match(lines[0].summary, /write rejected: FC16 holding register 4 exception 03: SP_CornCookTemp: 500 outside 85..104/);
  assert.match(rejects.flush(), /2 more rejected writes in the last 10 s: FC16 holding register 4 exception 03 ×2/);
  assert.equal(rejects.counts()[key] - n0, 3);
});
