/* Robot behavior seen over Modbus: UOP handshake, PNS, the cycle, alarms in ALM[], RESET, limits, faults. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startApp, sleep, until, pulse, f32lowFirst, str } from './lib.mjs';

/* addresses (0-based wire) */
const F = k => 20000 + k - 1;            /* flag coil driving UI[k] */
const UO = k => 21000 + k - 1;
const uo = async (c, k) => (await c.readDiscreteInputs(UO(k), 1)).data[0];
const prgStatus = async c => (await c.readHoldingRegisters(2009, 1)).data[0];
const cycleCount = async c => (await c.readHoldingRegisters(0, 1)).data[0];   /* R[1] as int16 */

test('PLC handshake over F[] flags: abort, RESET, PNS strobe + SNO/SNACK, PROD_START, PROGRUN, cycles count', async () => {
  const app = await startApp({ autoRun: false, cycleTimeS: 1 });
  app.sim.setDevice({ timeFactor: 5 });
  const c = await app.client();
  try {
    await sleep(150);
    assert.equal(await uo(c, 1), true, 'CMDENBL with *IMSTP *HOLD *SFSPD ENBL held on');
    assert.equal(await prgStatus(c), 0, 'ABORTED');
    await pulse(c, F(5));                                       /* FAULT RESET */
    /* PNS 3: bits PNS1, PNS2 → UI[9], UI[10] */
    await c.writeCoils(F(9), [true, true, false, false, false, false, false, false]);
    await c.writeCoil(F(17), true);                             /* PNSTROBE rising */
    await sleep(60);
    const sno = (await c.readDiscreteInputs(UO(11), 9)).data;
    assert.deepEqual(sno.slice(0, 8), [true, true, false, false, false, false, false, false], 'SNO echoes 3');
    assert.equal(sno[8], true, 'SNACK pulse');
    assert.equal((await c.readInputRegisters(1000, 1)).data[0], 3, 'GO[1] = selected PNS');
    await c.writeCoil(F(17), false);
    await pulse(c, F(18));                                      /* PROD_START falling edge */
    assert.equal(await uo(c, 3), true, 'PROGRUN');
    assert.equal(await uo(c, 10), true, 'BUSY');
    assert.equal(await prgStatus(c), 2, 'RUNNING');
    const name = str((await c.readHoldingRegisters(2000, 8)).data);
    assert.equal(name, 'PNS0003');
    const ys = new Set();
    await until(async () => { ys.add(Math.round(f32lowFirst((await c.readHoldingRegisters(1002, 2)).data))); return (await cycleCount(c)) >= 2; }, 6000);
    assert.ok(ys.size >= 3, 'POS[0].Y moves between pick and place: ' + ys.size + ' distinct values');
    assert.ok(app.sim.get('R').value[1] > 0, 'R[2] cycle time');
    assert.equal(app.sim.get('R').value[2] + app.sim.get('R').value[3], app.sim.get('R').value[0], 'good + rejected = cycles');
    assert.equal((await c.readInputRegisters(1002, 1)).data[0], await cycleCount(c), 'GO[3] = cycle count');
    /* CSTOPI aborts */
    await pulse(c, F(4));
    assert.equal(await prgStatus(c), 0);
    assert.equal(await uo(c, 3), false);
  } finally { await app.stop(); }
});

test('HOLD pauses, START resumes; start without CMDENBL raises INTP-105', async () => {
  const app = await startApp({ autoRun: true, cycleTimeS: 4 });
  const c = await app.client();
  try {
    await until(async () => (await prgStatus(c)) === 2, 2000);
    await c.writeCoil(F(2), false);                             /* drop *HOLD */
    await sleep(80);
    assert.equal(await uo(c, 4), true, 'PAUSED');
    assert.equal(await uo(c, 5), true, 'HELD');
    assert.equal(await uo(c, 1), false, 'no CMDENBL while held');
    await c.writeCoil(F(2), true);
    await pulse(c, F(6));                                       /* START */
    assert.equal(await prgStatus(c), 2, 'resumed');
    assert.equal(await uo(c, 5), false);
    /* drop ENBL, abort, then try PROD_START */
    await pulse(c, F(4));
    await c.writeCoil(F(8), false);
    await pulse(c, F(18));
    assert.equal(await uo(c, 6), true, 'FAULT');
    const alm = (await c.readHoldingRegisters(3000, 12)).data;
    assert.deepEqual([alm[0], alm[1]], [12, 105], 'ALM[1] = INTP-105');
    assert.equal(alm[4], 11, 'severity ABORT.L');
    await c.writeCoil(F(8), true);
  } finally { await app.stop(); }
});

test('an alarm fills ALM[1] and FAULT; FAULT RESET clears it; *IMSTP off keeps SRVO-037', async () => {
  const app = await startApp({ autoRun: true, cycleTimeS: 4 });
  const c = await app.client();
  try {
    await until(async () => (await prgStatus(c)) === 2, 2000);
    await app.api('POST', '/api/alarms/SRVO_050/raise', {});    /* collision, from the UI */
    await sleep(60);
    assert.equal(await uo(c, 6), true, 'FAULT');
    assert.equal(await uo(c, 2), false, 'SYSRDY off (servo alarm)');
    assert.equal(await uo(c, 3), false, 'not running');
    const rec = (await c.readHoldingRegisters(3000, 100)).data;
    assert.equal(rec[0], 11); assert.equal(rec[1], 50); assert.equal(rec[4], 54, 'SERVO');
    assert.ok(rec[5] >= 2026, 'year'); assert.ok(rec[6] >= 1 && rec[6] <= 12, 'month');
    assert.match(str(rec.slice(11, 51)), /^SRVO-050 Collision Detect alarm/);
    assert.equal(str(rec.slice(91, 100)), 'SERVO');
    assert.equal((await c.readInputRegisters(1001, 1)).data[0], 11050, 'GO[2] alarm code');
    const hist = (await c.readHoldingRegisters(3100, 2)).data;
    assert.deepEqual(hist, [11, 50], 'ALM[E1] history');
    await pulse(c, F(5));                                       /* FAULT RESET */
    assert.equal(await uo(c, 6), false, 'FAULT cleared');
    assert.equal(await uo(c, 2), true, 'SYSRDY back');
    assert.deepEqual((await c.readHoldingRegisters(3000, 2)).data, [0, 0], 'ALM[1] empty');
    assert.equal((await app.api('GET', '/api/alarms')).active.filter(a => a.active).length, 0);
    /* *IMSTP off: SRVO-037 survives a reset */
    await c.writeCoil(F(1), false);
    await sleep(80);
    await pulse(c, F(5));
    assert.deepEqual((await c.readHoldingRegisters(3000, 2)).data, [11, 37]);
    await c.writeCoil(F(1), true);
    await pulse(c, F(5));
    assert.equal(await uo(c, 6), false);
  } finally { await app.stop(); }
});

test('uopSource "dout": DO[3] START, DO[5] RESET (S14 pattern); "none": flags do nothing', async () => {
  const app = await startApp({ autoRun: false, uopSource: 'dout' });
  const c = await app.client();
  try {
    /* doutMap {2:4, 4:6, 5:5, 6:3}: *HOLD from DO[4]; IMSTP/SFSPD/ENBL unmapped (off) → no CMDENBL */
    await c.writeCoil(3, true);                                 /* DO[4] → *HOLD */
    await sleep(60);
    assert.equal((await c.readDiscreteInputs(20001, 1)).data[0], true, 'UI[2] follows DO[4]');
    assert.equal((await c.readDiscreteInputs(20000, 1)).data[0], false, 'UI[1] not mapped');
    app.sim.setSettings({ doutMap: { 1: 10, 2: 4, 3: 11, 4: 6, 5: 5, 6: 3, 8: 12 } });
    await c.writeCoils(9, [true, true, true]);                  /* DO[10..12] → *IMSTP, *SFSPD, ENBL */
    await pulse(c, 4);                                          /* DO[5] → RESET (clears the IMSTP alarm) */
    assert.equal(await uo(c, 1), true, 'CMDENBL');
    await pulse(c, 2);                                          /* DO[3] → START (falling edge) */
    assert.equal(await prgStatus(c), 2);
    app.sim.setSettings({ uopSource: 'none' });
    await pulse(c, F(4));                                       /* CSTOPI through flags: ignored now */
    assert.equal(await prgStatus(c), 2);
  } finally { await app.stop(); }
});

test('minimum pulse width: a short START is ignored', async () => {
  const app = await startApp({ autoRun: false, minPulseMs: 200 });
  const c = await app.client();
  try {
    await sleep(100);
    await pulse(c, F(6), 40);
    assert.equal(await prgStatus(c), 0, 'ignored');
    await pulse(c, F(6), 260);
    assert.equal(await prgStatus(c), 2, 'accepted');
  } finally { await app.stop(); }
});

test('numModbus 2: a third connection closes the oldest', async () => {
  const app = await startApp();
  try {
    const a = await app.client(); const b = await app.client();
    await a.readCoils(0, 1); await b.readCoils(0, 1);
    const third = await app.client();
    await third.readCoils(0, 1);
    await sleep(100);
    assert.equal(a.isOpen, false, 'oldest closed');
    assert.equal(b.isOpen, true);
    assert.equal((await app.api('GET', '/api/clients')).length, 2);
  } finally { await app.stop(); }
});

test('device faults: latency, protocol error (exception 04 + PRIO-490), power off and on', async () => {
  const app = await startApp();
  try {
    let c = await app.client();
    let f = await app.api('POST', '/api/faults', { target: 'device', type: 'latency', params: { ms: 300 } });
    const t0 = Date.now(); await c.readCoils(0, 1);
    assert.ok(Date.now() - t0 >= 280);
    await app.api('DELETE', '/api/faults/' + f.id);
    f = await app.api('POST', '/api/faults', { target: 'device', type: 'protocolError', params: { rate: 1 } });
    await assert.rejects(c.readCoils(0, 1), e => e.modbusCode === 4);
    await app.api('DELETE', '/api/faults/' + f.id);
    assert.ok((await app.api('GET', '/api/alarms/history')).some(h => h.code === 'PRIO-490'), 'PRIO-490 posted');
    assert.ok((await c.readHoldingRegisters(3100, 2)).data[0] === 13, 'PRIO-490 heads ALM[E1] history (facility PRIO = 13)');
    f = await app.api('POST', '/api/faults', { target: 'device', type: 'powerOff' });
    await sleep(100);
    await assert.rejects(app.client(), /ECONNREFUSED|Port Not Open/);
    await app.api('DELETE', '/api/faults/' + f.id);
    await sleep(150);
    c = await app.client();
    assert.equal((await c.readDiscreteInputs(21001, 1)).data[0], true, 'SYSRDY after power on');
    const log = await app.api('GET', '/api/log');
    assert.ok(log.some(e => /power off/.test(e.summary)));
    assert.ok(log.some(e => e.dir === 'in' && /FC1 Read Coils/.test(e.summary)));
  } finally { await app.stop(); }
});

test('the preset validates and rename is reported on the Device page (Modbus has no identity object)', async () => {
  const app = await startApp();
  try {
    const d = await app.api('PUT', '/api/device', { name: 'ROBOT-07' });
    assert.equal(d.name, 'ROBOT-07');
    assert.equal(app.sim.tags().length, 56);
    assert.ok(app.sim.cfg.alarms.find(a => a.code === 'PRIO-490'));
  } finally { await app.stop(); }
});

test('preset defaults (auto-run) keep cycling with no tick errors across many cycle boundaries', async () => {
  /* regression: _advance() kept stepping the finished sequence after _cycleDone() started the next one */
  const app = await startApp();
  app.sim.setDevice({ timeFactor: 20 });
  const c = await app.client();
  try {
    const c0 = await cycleCount(c);
    await until(async () => (await cycleCount(c)) >= c0 + 3, 8000);
    const errors = app.sim.log.since(0).filter(e => e.dir === 'error' && /tick failed/.test(e.summary));
    assert.equal(errors.length, 0, errors[0]?.summary);
  } finally { await app.stop(); }
});

test('inputs written together count together: PNS bits with the strobe, *IMSTP with RESET', async () => {
  const app = await startApp({ autoRun: false });
  const c = await app.client();
  try {
    await sleep(150);
    await c.writeCoils(F(9), [true, true, false, false, false, false, false, false, true]);
    await sleep(60);
    assert.equal((await c.readInputRegisters(1000, 1)).data[0], 3, 'GO[1] = PNS 3 from the same write as the strobe');
    await c.writeCoil(F(1), false);
    await sleep(80);
    assert.equal(await uo(c, 6), true, 'SRVO-037');
    await c.writeCoils(F(1), [true, true, true, false, true]);
    await sleep(80);
    assert.equal(await uo(c, 6), false, '*IMSTP and RESET raised in one write clear it');
  } finally { await app.stop(); }
});

test('Running from the UI needs CMDENBL; GO[2] is the top active alarm and a warning does not replace it', async () => {
  const app = await startApp({ autoRun: false });
  const c = await app.client();
  const go2 = async () => (await c.readInputRegisters(1001, 1)).data[0];
  try {
    await sleep(150);
    app.sim.raiseAlarm('SRVO_050');
    assert.equal(await go2(), 11050);
    app.sim.model.set('Running');
    assert.notEqual(await prgStatus(c), 2, 'a faulted robot does not start');
    app.sim.raiseAlarm('PRIO_490');
    assert.notEqual(await go2(), 13490, 'WARN is not an active alarm');
    app.sim.clearAlarm('INTP_105');
    assert.equal(await go2(), 11050);
    await pulse(c, F(5));
    assert.equal(await go2(), 0);
  } finally { await app.stop(); }
});

test('the cycle counters restart together before R[1] passes INT16', async () => {
  const app = await startApp({ autoRun: true });
  try {
    await until(() => app.sim.model.sequence);
    const r = [...app.sim.get('R').value];
    r[0] = 32767; r[2] = 32000; r[3] = 767;
    app.sim.write('R', r, 'model');
    app.sim.model._cycleDone();
    const after = app.sim.get('R').value;
    assert.equal(after[0], 1);
    assert.equal(after[2] + after[3], 1);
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
