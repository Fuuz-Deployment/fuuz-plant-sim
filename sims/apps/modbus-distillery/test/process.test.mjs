/* Plant behavior seen over Modbus, with time acceleration: batches, cuts, barrels, bottling, alarms, scenarios, faults. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, sleep, until, f32, u32, toF32 } from './lib.mjs';

const ir16 = async (c, a) => (await c.readInputRegisters(a, 1)).data[0];
const irF = async (c, a) => f32((await c.readInputRegisters(a, 2)).data, 0);
const ir32 = async (c, a) => u32((await c.readInputRegisters(a, 2)).data, 0);
const activeCodes = app => app.sim.alarms.list().filter(a => a.active).map(a => String(a.code));
const QUIET = { autoFaults: false };
/* keep the random utility faults out of the way */
const noRandom = app => app.sim.setRandomFaults([]);

test('a cook fills a fermenter and the batch ferments to completion: states, gravity, ABV, batch number', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  const c = await app.client();
  try {
    await sleep(400);                                    /* first publish */
    await c.writeRegisters(14, toF32(2));               /* SP_FermentHours = 2 h (test speed) */
    app.sim.setDevice({ timeFactor: 2400 });
    const fv1 = [], cook = [];
    let atComplete = null, maxTemp = 0;
    const firstBatch = await ir32(c, 4);
    await until(async () => {
      const s = await ir16(c, 1100), k = await ir16(c, 0);
      if (fv1[fv1.length - 1] !== s) { fv1.push(s); }
      if (cook[cook.length - 1] !== k) { cook.push(k); }
      if (s === 3) { maxTemp = Math.max(maxTemp, await irF(c, 1102)); }
      if (s === 4 && fv1.includes(2)) { atComplete = { sg: await irF(c, 1104), abv: await irF(c, 1106), batch: await ir32(c, 1110), vol: await irF(c, 1108) }; return true; }
      return false;
    }, 240000, 40);   /* a full fermenter cycle takes ~57 s here at 2400x; slow CI runners need far more */
    const seq = fv1.join(',');
    assert.match(seq, /4,5,6,0,1,2,3,4$/, 'FV1: Complete → Dropping → CIP → Empty → Filling → Pitched → Fermenting → Complete: ' + seq);
    /* One full cook, in order: from the first Filling (1) the steps only go up until Transfer (8), then back to Idle (0).
       At 2400x one tick can cover a short step (Cool to malt is ~9 sim-minutes, a fraction of a second here), so a
       sample may skip a step; it must never see one out of order. */
    const from = cook.indexOf(1), to = cook.indexOf(0, from);
    const run = from >= 0 && to > from ? cook.slice(from, to + 1) : [];
    assert.ok(run.length >= 4 && run[run.length - 2] === 8 && run.slice(0, -1).every((s, i, a) => i === 0 || s > a[i - 1]),
      'cooker steps in order, Filling → … → Transfer → Idle: ' + cook.join(','));
    assert.ok(atComplete.sg <= 1.0005 && atComplete.sg >= 0.997, 'final gravity ' + atComplete.sg);
    assert.ok(atComplete.abv > 7 && atComplete.abv < 10, 'distiller\'s beer ABV ' + atComplete.abv);
    assert.ok(atComplete.batch > firstBatch, 'FV1 carries the new cook batch');
    assert.ok(atComplete.vol > 40000, 'volume transferred ' + atComplete.vol);
    assert.ok(maxTemp > 30, 'exothermic rise to ' + maxTemp);
  } finally { await app.stop(); }
});

test('the doubler runs its cuts at the setpoints; hearts make proof gallons; barrels are filled at entry proof', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  const c = await app.client();
  try {
    await sleep(400);                                    /* first publish */
    app.sim.setDevice({ timeFactor: 1200 });
    const cuts = [];
    const hearts = [];
    const pg0 = await ir32(c, 310), filled0 = await ir32(c, 424), serial0 = await ir32(c, 418);
    await until(async () => {
      const r = (await c.readInputRegisters(201, 5)).data, cut = r[0], abv = f32(r, 3);   /* one read: at 1200x the cut can end between two */
      if (cuts[cuts.length - 1] !== cut) { cuts.push(cut); }
      if (cut === 4) { hearts.push(abv); }
      return /4,5,6,(0,)?1,2,3,4/.test(cuts.join(','));     /* Idle is skipped when the low wine tank already holds a charge */
    }, 240000, 40);
    assert.ok(hearts.length > 5);
    assert.ok(Math.min(...hearts) > 61 && Math.max(...hearts) <= 76, `hearts between the cuts: ${Math.min(...hearts)}..${Math.max(...hearts)}`);
    assert.ok((await ir32(c, 310)) > pg0, 'proof gallons produced (excise counter) rose');
    const filled = await ir32(c, 424);
    assert.ok(filled > filled0, 'barrels filled');
    assert.equal(await ir32(c, 418), serial0 + (filled - filled0), 'barrel serials follow the count');
    const proof = await irF(c, 416);
    assert.ok(proof > 119 && proof < 121, 'entry proof ' + proof);
    const kg = await irF(c, 420);
    assert.ok(kg > 175 && kg < 190, '53 gal barrel net weight ' + kg);
  } finally { await app.stop(); }
});

test('bottling counts only while running; the shift reset coil zeroes the counters; OEE is A x P x Q', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  const c = await app.client();
  try {
    await sleep(400);                                    /* first publish */
    app.sim.setDevice({ timeFactor: 60 });
    const g0 = await ir32(c, 512);
    await sleep(800);
    assert.ok((await ir32(c, 512)) > g0, 'good bottles counting');
    await c.writeCoil(4, false);
    await until(async () => (await ir16(c, 500)) === 0, 3000);
    await sleep(400);
    const g1 = await ir32(c, 512);
    await sleep(800);
    assert.equal(await ir32(c, 512), g1, 'no counts while stopped');
    assert.equal(await ir16(c, 536), 2, 'stop reason 2 (stopped)');
    await c.writeCoil(4, true);
    await c.writeCoil(6, true);
    await until(async () => (await ir32(c, 512)) < g1, 3000);
    /* right after the reset, performance comes from a handful of counts; give it time to settle instead of a fixed
       sleep (a slow runner gets fewer sim ticks into the same 1.5 s) */
    let oee, A, P, Q;
    const read = async () => { const w = (await c.readInputRegisters(504, 8)).data; [oee, A, P, Q] = [0, 2, 4, 6].map(i => f32(w, i)); };
    await until(async () => { await read(); return P > 90 && P <= 100 && Q > 97; }, 8000).catch(() => {});
    await read();
    assert.ok(Math.abs(oee - A * P * Q / 10000) < 0.2, `OEE ${oee} = ${A} x ${P} x ${Q}`);
    assert.ok(P > 90 && P <= 100 && Q > 97, `performance and quality: P ${P}, Q ${Q}`);
  } finally { await app.stop(); }
});

test('condenser water hot: the spirit safe limit alarm trips from the process and clears', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  const c = await app.client();
  try {
    await sleep(400);                                    /* first publish */
    app.sim.setDevice({ timeFactor: 100 });
    await app.api('POST', '/api/scenarios/condenser-water-hot/run');
    await until(async () => activeCodes(app).includes('303'), 8000);
    assert.ok((await irF(c, 226)) > 30, 'spirit safe above 30 °C');
    await until(async () => (await ir16(c, 600)) > 0, 2000);   /* an active alarm code is published */
    await until(async () => !activeCodes(app).includes('303'), 20000);
    assert.ok((await irF(c, 226)) < 30);
  } finally { await app.stop(); }
});

test('steam pressure drop: low-pressure alarm, beer still trips, then warms back up', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  const c = await app.client();
  try {
    await sleep(400);                                    /* first publish */
    app.sim.setDevice({ timeFactor: 100 });
    await app.api('POST', '/api/scenarios/steam-pressure-drop/run');
    await until(async () => (await ir16(c, 200)) === 3, 5000);
    await until(async () => activeCodes(app).includes('302'), 5000);
    assert.equal((await c.readDiscreteInputs(8, 1)).data[0], false, 'BLR_SteamOK off');
    await until(async () => (await ir16(c, 200)) === 1, 15000);
    await until(async () => (await ir16(c, 200)) === 2, 15000);
    assert.equal(activeCodes(app).includes('302'), false);
  } finally { await app.stop(); }
});

test('E-stop scenario: plant state 3, bottling faulted with reason 901, everything resumes after', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  const c = await app.client();
  try {
    await sleep(400);                                    /* first publish */
    app.sim.setDevice({ timeFactor: 20 });
    await app.api('POST', '/api/scenarios/plant-estop/run');
    await until(async () => (await ir16(c, 602)) === 3, 3000);
    await until(async () => (await ir16(c, 500)) === 3 && (await ir16(c, 536)) === 901, 3000);
    assert.equal(await ir16(c, 600), 901, 'active alarm code');
    assert.equal((await c.readDiscreteInputs(0, 1)).data[0], false, 'PL_Running off');
    await until(async () => (await ir16(c, 602)) === 1, 12000);
    await until(async () => (await ir16(c, 500)) === 1, 3000);
  } finally { await app.stop(); }
});

test('entry proof mis-keyed to 127: the next barrel trips the 125-proof alarm; it clears when set back', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  const c = await app.client();
  try {
    await sleep(400);                                    /* first publish */
    app.sim.setDevice({ timeFactor: 60 });
    await app.api('POST', '/api/scenarios/entry-proof-high/run');
    await until(async () => activeCodes(app).includes('402'), 10000);
    assert.ok((await irF(c, 416)) > 125);
    await until(async () => !activeCodes(app).includes('402'), 30000);
    assert.ok((await irF(c, 416)) < 121);
  } finally { await app.stop(); }
});

test('fermenter cooling failure: a fermenter near its peak heats past 34 °C, then recovers', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  try {
    app.sim.setDevice({ timeFactor: 3600 });
    await app.api('POST', '/api/scenarios/fermenter-cooling-failure/run');
    const code = await until(async () => activeCodes(app).find(x => /^21[1-6]$/.test(x)), 10000);
    const n = +code - 210;
    assert.ok(app.sim.get(`FV${n}_Temp`).value > 34);
    await until(async () => !activeCodes(app).includes(code), 30000);
  } finally { await app.stop(); }
});

test('random equipment faults (MTBF): the bottling line jams and the model clears it', async () => {
  const app = await startApp({ bottlingMtbfMin: 1 });
  noRandom(app);
  const c = await app.client();
  try {
    await sleep(400);                                    /* first publish */
    app.sim.setDevice({ timeFactor: 60 });
    await until(async () => (await ir16(c, 500)) === 3, 10000);
    const reason = await ir16(c, 536);
    assert.ok([501, 502].includes(reason), 'stop reason ' + reason);
    await until(async () => (await ir16(c, 500)) === 1, 15000);
    assert.ok(app.sim.alarms.history.some(h => h.event === 'cleared' && ['BT_LABELER_JAM', 'BT_CAPPER_FAULT'].includes(h.id)));
  } finally { await app.stop(); }
});

test('Standby holds the plant; release returns to Production; a stopped PLC freezes the heartbeat', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  const c = await app.client();
  try {
    await sleep(400);                                    /* first publish */
    app.sim.setDevice({ timeFactor: 20 });
    app.sim.setState('Standby');
    await until(async () => (await ir16(c, 602)) === 2 && (await ir16(c, 500)) === 0 && (await ir16(c, 200)) === 0, 3000);
    app.sim.releaseState();
    await until(async () => (await ir16(c, 602)) === 1, 3000);
    app.sim.setDevice({ run: 'stop' });
    await sleep(100);
    const hb = await ir16(c, 603);
    await sleep(1300);
    assert.equal(await ir16(c, 603), hb, 'heartbeat frozen while stopped');
    app.sim.setDevice({ run: 'run' });
    await until(async () => (await ir16(c, 603)) !== hb, 3000);
  } finally { await app.stop(); }
});

/* the model alone, advanced by hand */
test('full tanks lose the alcohol with the overflow: low wines and the receiver never pass their real strength', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  try {
    const m = app.sim.model;
    app.sim.write('CMD_FillAuto', false, 'client');
    app.sim.write('CMD_DoublerAuto', false, 'client');
    m.lw.vol = 19990; m.lw.lpa = 19990 * 0.58;
    for (let i = 0; i < 2000; i++) { m.tick(10); }
    assert.ok(m.lw.vol > 19990 && m.lw.vol <= 20000, 'full: ' + m.lw.vol);
    assert.ok(m.lw.lpa / m.lw.vol < 0.7, 'low wines ABV ' + m.lw.lpa / m.lw.vol);
    Object.assign(m.dbl, { state: 4, since: 0, potVol: 4000, potLpa: 1500, lpa0: 2320, d: 0.32 });
    m.sr.vol = 29990; m.sr.lpa = 29990 * 0.685;
    const pg = m.sr.pgTotal, lpa = m.sr.lpa;
    for (let i = 0; i < 200; i++) { m.tick(10); }
    assert.ok(m.sr.vol <= 30000 && m.sr.lpa / m.sr.vol < 0.75, 'receiver ABV ' + m.sr.lpa / m.sr.vol);
    assert.ok(Math.abs((m.sr.pgTotal - pg) * 3.785411784 / 2 - (m.sr.lpa - lpa)) < 0.01, 'proof gallons = what the receiver took');
  } finally { await app.stop(); }
});

test('mash bill: rye is limited to what corn leaves, malt is never negative, and the largest cooks still start', async () => {
  const app = await startApp(QUIET);
  noRandom(app);
  try {
    const m = app.sim.model;
    app.sim.write('SP_CornPct', 90, 'client'); app.sim.write('SP_RyePct', 39, 'client'); app.sim.write('SP_CookGrainKg', 15000, 'client');
    assert.deepEqual(m._mashBill(), { grain: 15000, corn: 13500, rye: 1500, malt: 0 });
    /* between cooks the hopper stood above the mill's restart level but below what the next cook needs */
    Object.assign(m.mill, { state: 0, hopper: 10000 });
    for (let i = 0; i < 200; i++) { m._mill(10); }
    assert.ok(m.mill.hopper >= 13500, 'the mill refills for the next cook: ' + m.mill.hopper);
  } finally { await app.stop(); }
});

test('a beer well smaller than one batch still takes it; longer fermentation and a smaller charge never run backwards', async () => {
  const app = await startApp({ ...QUIET, beerWellCapacityL: 20000 });
  noRandom(app);
  try {
    const m = app.sim.model, f = m.fv[0];
    Object.assign(f, { state: 4, vol: 50000, abv: 8.3, a: 1, hours: 80 });
    m.bw.vol = 900; m.bw.lpa = 70;
    m._fermenter(f, 10);
    assert.equal(f.state, 5, 'dropping');
    Object.assign(f, { state: 3, vol: 50000, og: 1.062, fg: 0.998, a: 0, abv: 0, hours: 0 });
    m._ferment(f, 40 * 3600, 48, 32, true);
    const abv = f.abv;
    m._ferment(f, 60, 168, 32, true);
    assert.ok(f.abv >= abv && f.co2 >= 0, `${abv} → ${f.abv}`);
    Object.assign(m.dbl, { state: 1, charged: 3000, potVol: 4000, potLpa: 1500 });
    app.sim.setSettings({ doublerChargeL: 2000 });
    const lw = m.lw.vol;
    m._doubler(10);
    assert.equal(m.lw.vol, lw, 'nothing flows back');
    assert.equal(m.dbl.state, 2, 'charged: heating');
  } finally { await app.stop(); }
});
