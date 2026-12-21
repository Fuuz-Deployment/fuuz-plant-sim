/* Writes are all or none; settings.partialWrite; rejected writes logged rate-limited. modbus-serial is the client. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, sleep, toF32Words, f32lowFirst } from './lib.mjs';

let app, c;
before(async () => { app = await startApp({ autoRun: false, numModbus: 8 }); c = await app.client(); await sleep(200); });
after(async () => { await app.stop(); });

const R = () => app.sim.get('R').value;

test('a NaN float in the request → 03 and nothing is written, including the valid values before it', async () => {
  await c.writeRegisters(100, toF32Words(1.5));                       /* R[1] = 1.5 (float32 area) */
  const before = R().slice(0, 3);
  await assert.rejects(c.writeRegisters(100, [...toF32Words(7), ...toF32Words(NaN)]), e => e.modbusCode === 3);
  assert.deepEqual(R().slice(0, 3), before);
  assert.equal(f32lowFirst((await c.readHoldingRegisters(100, 2)).data), 1.5);
  /* across two $SNPX_ASG areas: R[99]@1.1, R[100]@1.1 (int16) and R[1] (float32) */
  const r9x = [R()[98], R()[99]];
  await assert.rejects(c.writeRegisters(98, [5, 6, ...toF32Words(Infinity)]), e => e.modbusCode === 3);
  assert.deepEqual([R()[98], R()[99]], r9x, 'int16 registers in the same request not written');
  /* PR[1].Z */
  const pr = [...app.sim.get('PR1').value];
  await assert.rejects(c.writeRegisters(1050 + 4, toF32Words(NaN)), e => e.modbusCode === 3);
  assert.deepEqual(app.sim.get('PR1').value, pr);
  await c.writeRegisters(98, [5, 6, ...toF32Words(2.5)]);
  assert.deepEqual([R()[98], R()[99], R()[0]], [5, 6, 2.5]);
});

test('read-only areas still accept writes with no effect', async () => {
  const pos = (await c.readHoldingRegisters(1000, 4)).data;
  await c.writeRegisters(1000, [1, 2, 3, 4]);
  assert.deepEqual((await c.readHoldingRegisters(1000, 4)).data, pos);
});

test('partialWrite merge (default) combines words; exception refuses one word of a 32-bit value with 02', async t => {
  t.after(() => app.sim.setSettings({ partialWrite: 'merge' }));
  await c.writeRegisters(4000, [50, 0]);
  await c.writeRegister(4000, 60);                                    /* low word only: merged */
  assert.equal(app.sim.get('Override').value, 60);
  app.sim.setSettings({ partialWrite: 'exception' });
  await assert.rejects(c.writeRegister(4000, 70), e => e.modbusCode === 2);
  await assert.rejects(c.writeRegister(101, 0), e => e.modbusCode === 2, 'one word of R[1] float32');
  await assert.rejects(c.writeRegisters(101, [0, 0]), e => e.modbusCode === 2, 'high word of R[1] + low word of R[2]');
  assert.equal(app.sim.get('Override').value, 60);
  assert.equal(R()[0], 2.5);
  await c.writeRegisters(4000, [80, 0]);
  assert.equal(app.sim.get('Override').value, 80);
  await c.writeRegister(5, 9);                                        /* R[6]@1.1 is one word: never partial */
  assert.equal(R()[5], 9);
  assert.throws(() => app.sim.setSettings({ partialWrite: 'never' }), /partialWrite must be merge or exception/);
});

test('rejected writes: the first per register is logged, the rest are summarized', async () => {
  const rejects = app.server.rejects;
  rejects.flush(); rejects.flush();
  const from = app.sim.log.seq;
  const n0 = rejects.counts()['FC16 holding register 100 exception 03'] || 0;
  for (let i = 0; i < 3; i++) { await assert.rejects(c.writeRegisters(100, toF32Words(NaN)), e => e.modbusCode === 3); }
  const lines = app.sim.log.since(from).filter(e => /rejected/.test(e.summary));
  assert.equal(lines.length, 1);
  assert.match(lines[0].summary, /write rejected: FC16 holding register 100 exception 03/);
  assert.match(rejects.flush(), /2 more rejected writes in the last 10 s: FC16 holding register 100 exception 03 ×2/);
  assert.equal(rejects.counts()['FC16 holding register 100 exception 03'] - n0, 3);
});
