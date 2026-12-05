/* Modbus protocol behavior, with modbus-serial's CLIENT as the independent client. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startApp, sleep, until, f32lowFirst, f32highFirst, toF32Words, str } from './lib.mjs';

let app, c;
/* numModbus 8 here: the raw-socket tests open extra connections (the limit has its own test file) */
before(async () => { app = await startApp({ autoRun: false, numModbus: 8 }); c = await app.client(); await sleep(200); });
after(async () => { await app.stop(); });

const excCode = e => e?.modbusCode ?? (/Exception (\d+)/.exec(e?.message || '')?.[1] ? +/Exception (\d+)/.exec(e.message)[1] : null);

/* raw Modbus TCP request (for function codes modbus-serial does not send, like 23 and 8) */
function raw(port, unit, pdu, timeoutMs = 800) {
  return new Promise(res => {
    const s = net.connect(port, '127.0.0.1');
    const head = Buffer.alloc(7); head.writeUInt16BE(0x1234, 0); head.writeUInt16BE(0, 2); head.writeUInt16BE(pdu.length + 1, 4); head[6] = unit;
    const t = setTimeout(() => { s.destroy(); res(null); }, timeoutMs);
    s.on('connect', () => s.write(Buffer.concat([head, pdu])));
    s.on('data', d => { clearTimeout(t); s.destroy(); res(d); });
    s.on('error', () => { clearTimeout(t); res(null); });
  });
}

test('FC02 discrete inputs: DI, RI, UI (from F flags) and UO at FANUC fixed addresses', async () => {
  const di = (await c.readDiscreteInputs(0, 4)).data;
  assert.equal(di[0], true, 'DI[1] part present');
  const ri = (await c.readDiscreteInputs(10000, 2)).data;
  assert.deepEqual(ri.slice(0, 2), [false, true], 'RI[2] gripper open');
  const ui = (await c.readDiscreteInputs(20000, 8)).data;
  assert.deepEqual(ui.slice(0, 8), [true, true, true, false, false, false, false, true], 'UI follows F[1..8] at power-up');
  const uo = (await c.readDiscreteInputs(21000, 10)).data;
  assert.equal(uo[0], true, 'CMDENBL');
  assert.equal(uo[1], true, 'SYSRDY');
  assert.equal(uo[5], false, 'no FAULT');
  assert.equal(uo[6], true, 'ATPERCH at home');
});

test('FC01 / FC05 / FC15 coils: DO, RO, F read and write', async () => {
  await c.writeCoil(40, true);
  assert.equal((await c.readCoils(40, 1)).data[0], true);
  assert.equal(app.sim.get('DO').value[40], true, 'DO[41] in the store');
  await c.writeCoils(48, [true, false, true, true]);
  assert.deepEqual((await c.readCoils(48, 4)).data.slice(0, 4), [true, false, true, true]);
  await c.writeCoils(48, [false, false, false, false]);
  await c.writeCoil(40, false);
  assert.deepEqual((await c.readCoils(10000, 2)).data.slice(0, 2), [false, true], 'RO');
  assert.equal((await c.readCoils(20000, 1)).data[0], true, 'F[1]');
});

test('FC04 input registers: GI, GO, AI', async () => {
  assert.equal((await c.readInputRegisters(0, 1)).data[0], 1, 'GI[1]');
  const ai = (await c.readInputRegisters(2000, 4)).data;
  assert.ok(ai[0] >= 6000 && ai[0] <= 7000, 'AI[1] vacuum counts ' + ai[0]);
  assert.equal((await c.readInputRegisters(1000, 8)).data.length, 8);
});

test('FC03 / FC06 / FC16 holding registers through $SNPX_ASG: R[] int16 and float32, low word first', async () => {
  /* R[10] = 100 (preset) as int16 at wire 9, R[11] = 2.5 as float32 at wire 120-121 */
  assert.equal((await c.readHoldingRegisters(9, 1)).data[0], 100);
  assert.equal(f32lowFirst((await c.readHoldingRegisters(120, 2)).data), 2.5);
  await c.writeRegister(19, 1234);                       /* R[20] = 1234 via int16 view */
  assert.equal(app.sim.get('R').value[19], 1234);
  assert.equal(f32lowFirst((await c.readHoldingRegisters(138, 2)).data), 1234, 'same register seen through the float view');
  await c.writeRegisters(140, toF32Words(-12.75));        /* R[21] = -12.75 via float view */
  assert.equal(app.sim.get('R').value[20], -12.75);
  assert.equal((await c.readHoldingRegisters(20, 1)).data[0], (-13) & 0xFFFF, 'int16 view rounds');
  /* 1.0f reads as [0x0000, 0x3F80] with low word first (PROTOCOL.md §5) */
  await c.writeRegisters(142, toF32Words(1));
  assert.deepEqual((await c.readHoldingRegisters(142, 2)).data, [0x0000, 0x3F80]);
});

test('highFirst word order setting flips 32-bit values', async t => {
  t.after(() => app.sim.setSettings({ wordOrder: 'lowFirst' }));
  app.sim.setSettings({ wordOrder: 'highFirst' });
  assert.deepEqual((await c.readHoldingRegisters(142, 2)).data, [0x3F80, 0x0000]);
  assert.equal(f32highFirst((await c.readHoldingRegisters(120, 2)).data), 2.5);
  await c.writeRegisters(4000, [0, 75]);                  /* override int32 = 75, high word first */
  assert.equal(app.sim.get('Override').value, 75);
  app.sim.setSettings({ wordOrder: 'lowFirst' });
  assert.deepEqual((await c.readHoldingRegisters(4000, 2)).data, [75, 0]);
  await c.writeRegisters(4000, [100, 0]);
  assert.equal(app.sim.get('Override').value, 100);
});

test('POS[0] 50-word record, PR[1], PRG[1]', async () => {
  const pos = (await c.readHoldingRegisters(1000, 50)).data;
  assert.equal(f32lowFirst(pos.slice(0, 2)), 500, 'X at home');
  assert.equal(f32lowFirst(pos.slice(4, 6)), 600, 'Z at home');
  assert.equal(pos[25], 1, 'VALIDC'); assert.equal(pos[44], 1, 'VALIDJ');
  assert.equal(pos[45], 0xFFFF, 'UF -1');
  const pr = (await c.readHoldingRegisters(1050, 50)).data;
  assert.equal(f32lowFirst(pr.slice(2, 4)), 0, 'PR[1] Y');
  await c.writeRegisters(1050 + 4, toF32Words(650));     /* PR[1].Z */
  assert.equal(app.sim.get('PR1').value[2], 650);
  const prg = (await c.readHoldingRegisters(2000, 18)).data;
  assert.equal(prg[9], 0, 'status ABORTED (autoRun off)');
});

test('unsupported function codes (23, 8, 43, 22) answer exception 01 and post PRIO-490', async () => {
  for (const fc of [23, 8, 43, 22]) {
    const r = await raw(app.server.port, 1, Buffer.from([fc, 0, 0, 0, 1]));
    assert.ok(r, 'reply for FC' + fc);
    assert.equal(r[7], fc | 0x80);
    assert.equal(r[8], 1, 'exception 01 for FC' + fc);
  }
  const h = await app.api('GET', '/api/alarms/history');
  assert.ok(h.some(x => x.code === 'PRIO-490'), 'PRIO-490 in the alarm history');
});

test('exception 03 for bad quantities, 02 beyond 65535, unmapped reads 0 or 02 by setting', async () => {
  await assert.rejects(c.readHoldingRegisters(0, 126), e => excCode(e) === 3);
  await assert.rejects(c.readCoils(0, 2001), e => excCode(e) === 3);
  await assert.rejects(c.readHoldingRegisters(65530, 10), e => excCode(e) === 2);
  assert.deepEqual((await c.readHoldingRegisters(16384, 2)).data, [0, 0], 'HR 16385+ always 0');
  assert.deepEqual((await c.readDiscreteInputs(28000, 3)).data.slice(0, 3), [false, false, false]);
  app.sim.setSettings({ unmapped: 'exception' });
  await assert.rejects(c.readHoldingRegisters(16384, 2), e => excCode(e) === 2);
  await assert.rejects(c.readDiscreteInputs(28000, 3), e => excCode(e) === 2);
  app.sim.setSettings({ unmapped: 'zero' });
});

test('unit id: any by default, strict drops other ids (no reply)', async () => {
  const u7 = await app.client(7);
  assert.equal((await u7.readInputRegisters(0, 1)).data[0], 1, 'unit 7 answered under "any"');
  app.sim.setSettings({ unitIdPolicy: 'strict', unitId: 1 });
  await assert.rejects(u7.readInputRegisters(0, 1), e => /Timed out/i.test(e.message), 'unit 7 ignored');
  assert.equal((await c.readInputRegisters(0, 1)).data[0], 1, 'unit 1 still answered');
  app.sim.setSettings({ unitIdPolicy: 'any' });
  u7.close(() => {});
});
