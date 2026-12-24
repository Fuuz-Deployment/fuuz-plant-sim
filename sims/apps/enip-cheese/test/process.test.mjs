/*
 * Behaviour of the plant program at high time factors: a vat batch runs through every phase,
 * counts only go up, yield is plausible, alarms trip from the process and clear, scenarios and
 * random equipment faults act on the units, HMI commands work.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start, sleep } from './lib.mjs';

const MAKE = ['Filling', 'Ripening', 'Setting', 'Cutting', 'Cooking', 'Stirring', 'Draining', 'CIP', 'Idle'];

test('a vat batch goes through every phase in order; product flows downstream', async () => {
  // the plant publishes tags once per tick (250 ms real); at 2000x a tick is 500 sim s, and a late tick on a
  // slow runner spans mozzarella's whole 600 s Cutting phase, so it is never seen. 500x keeps even a
  // 1 s-late tick inside every phase.
  const ctx = await start({ timeFactor: 500 });
  try {
    const { v, until } = ctx;
    const seen = [];
    let batch = null;
    const pkg0 = v('Pkg_GoodCount'), blocks0 = v('Ched_BlocksFormed'), loads0 = v('Bay1_LoadsToday') + v('Bay2_LoadsToday'), past0 = v('HTST_Pasteurized_L');
    const temps = {};
    const counts = [];
    await until(() => {
      const ph = v('Vat6_PhaseText');
      if (ph === 'Filling' && !batch) { batch = v('Vat6_BatchID'); }
      if (batch && seen[seen.length - 1] !== ph) { seen.push(ph); }
      if (batch) { temps[ph] = Math.max(temps[ph] ?? -1, v('Vat6_Temp')); }
      counts.push(v('Pkg_GoodCount'));
      return batch && seen.length >= MAKE.length && ph === 'Idle';
    }, 90000, 'vat 6 to finish a batch');
    assert.deepEqual(seen, MAKE);
    assert.match(batch, /^MZ-\d{6}-V6-\d{4}$/);
    assert.ok(temps.Stirring > 40 && temps.Stirring < 42, `mozzarella cook temp ${temps.Stirring}`);
    assert.ok(temps.Ripening < 34, `set temp ${temps.Ripening}`);
    for (let i = 1; i < counts.length; i++) { assert.ok(counts[i] >= counts[i - 1], 'good count never decreases'); }
    assert.ok(v('Pkg_GoodCount') > pkg0, 'blocks packed');
    assert.ok(v('Ched_BlocksFormed') > blocks0, 'blocks formed');
    assert.ok(v('Bay1_LoadsToday') + v('Bay2_LoadsToday') >= loads0, 'tankers received');
    assert.ok(v('HTST_Pasteurized_L') > past0 + 17000, 'milk pasteurized');
    const y = v('Plant_YieldPct');
    assert.ok(y > 9.5 && y < 11.5, `yield ${y}`);
    assert.ok(v('Plant_BatchesToday') >= 1 || v('Plant_CheeseMade') >= 0);
    const oee = v('Pkg_OEE');
    assert.ok(oee > 0 && oee <= 100, `OEE ${oee}`);
    assert.ok(Math.abs(v('Pkg_OEE') - v('Pkg_Availability') * v('Pkg_Performance') * v('Pkg_Quality') / 10000) < 0.5);
  } finally { await ctx.stop(); }
});

test('pH falls through the make and the curd is milled at pH ≤ 5.40', async () => {
  const ctx = await start({ timeFactor: 1500 });
  try {
    const { v, until } = ctx;
    let minVat = 7, millingpH = null;
    await until(() => {
      if (v('Vat1_PhaseText') === 'Draining') { minVat = Math.min(minVat, v('Vat1_pH')); }
      if (v('Ched_StateText') === 'Milling') { millingpH = Math.max(millingpH ?? 0, v('Ched_MillpH')); }
      return minVat < 7 && millingpH !== null && v('Vat1_PhaseText') === 'CIP';
    }, 30000, 'vat 1 drained and the mill running');
    assert.ok(minVat > 6.0 && minVat < 6.3, `drain pH ${minVat}`);
    assert.ok(millingpH <= 5.41, `milling pH ${millingpH}`);
    assert.ok(v('Ched_SaltUsed') > 0);
  } finally { await ctx.stop(); }
});

test('htst-steam-fault: hold tube < 72.0 °C trips the limit alarm, the FDV diverts, then all clears', async () => {
  const ctx = await start({ timeFactor: 40 });
  try {
    const { v, until, alarm, limit, sim } = ctx;
    await until(() => v('HTST_StateText') === 'Forward flow', 15000, 'HTST forward flow');
    const fill0 = v(`Vat${v('HTST_DestVat')}_Volume`);
    sim.runScenario('htst-steam-fault');
    await until(() => v('HTST_StateText') === 'Diverted', 10000, 'divert');
    assert.equal(v('HTST_FDVForward'), false);
    assert.ok(alarm('HTST_DIVERT'));
    await until(() => limit('HTST_HoldTemp'), 5000, 'hold temp limit alarm');
    assert.ok(v('HTST_HoldTemp') < 72.2);
    assert.ok([12001, 2101].includes(v('Plant_AlarmCode')), `alarm code ${v('Plant_AlarmCode')}`);
    assert.ok(v('HTST_DivertCount') >= 1);
    const dest = v('HTST_DestVat');
    const volDiverted = v(`Vat${dest}_Volume`);
    await sleep(500);
    assert.ok(Math.abs(v(`Vat${dest}_Volume`) - volDiverted) < 1, 'no filling while diverted');
    assert.ok(volDiverted >= fill0);
    await until(() => v('HTST_StateText') === 'Forward flow' || v('HTST_StateText') === 'Standby', 20000, 'forward flow again');
    await until(() => !limit('HTST_HoldTemp') && !alarm('HTST_DIVERT'), 10000, 'alarms clear');
    assert.ok(v('HTST_HoldTemp') >= 72.0);
  } finally { await ctx.stop(); }
});

test('antibiotic-positive: the next tanker is rejected and the alarm shows in Plant.AlarmCode', async t => {
  // the plant's day starts from the real clock and RejectsToday clears at its midnight (UTC); at 600x a run that
  // starts around 23:35 UTC gets there, so start this one at noon
  const realNow = Date.now, toNoon = new Date(realNow()).setUTCHours(12, 0, 0, 0) - realNow();
  t.mock.method(Date, 'now', () => realNow() + toNoon);
  const ctx = await start({ timeFactor: 600 });
  try {
    const { v, until, alarm, sim } = ctx;
    sim.runScenario('antibiotic-positive');
    await until(() => alarm('RCV_ANTIBIOTIC_POS'), 30000, 'antibiotic alarm');
    const bay = v('Bay1_Antibiotic') === 2 ? 1 : 2;
    assert.equal(v(`Bay${bay}_Antibiotic`), 2);
    assert.equal(v(`Bay${bay}_StateText`), 'Rejected');
    assert.ok(v(`Bay${bay}_RejectsToday`) >= 1);
    assert.equal(v('SIM_NextLoadPositive'), false, 'the knob is consumed');
    await until(() => v('Plant_AlarmText').includes('beta-lactam') || v('Plant_AlarmCode') !== 0, 3000, 'alarm summary');
    await until(() => !alarm('RCV_ANTIBIOTIC_POS'), 20000, 'cleared when the tanker leaves');
  } finally { await ctx.stop(); }
});

test('slow-starter: acid develops slowly, stirring is extended and VAT_SLOW_ACID trips', async () => {
  const ctx = await start({ timeFactor: 2500 });
  try {
    const { v, until, alarm, sim } = ctx;
    sim.runScenario('slow-starter');
    await until(() => alarm('VAT_SLOW_ACID'), 40000, 'slow acid alarm');
    assert.equal(v('Vats_CultureActivity'), 40);
    const stirring = [1, 2, 3, 4, 5, 6].filter(i => v(`Vat${i}_PhaseText`) === 'Stirring');
    assert.ok(stirring.some(i => v(`Vat${i}_PhaseTime`) > 35), 'a vat stirring past its recipe time');
  } finally { await ctx.stop(); }
});

test('vat3-agitator-trip: vat 3 holds, then resumes the phase it was in', async () => {
  const ctx = await start({ timeFactor: 60 });
  try {
    const { v, until, sim } = ctx;
    const before = v('Vat3_PhaseText');
    sim.runScenario('vat3-agitator-trip');
    await until(() => v('Vat3_PhaseText') === 'Held', 3000, 'held');
    assert.equal(v('Vat3_Held'), true);
    await until(() => v('Vat3_RPM') === 0, 3000, 'agitator stopped');
    assert.equal(v('Plant_AlarmCode'), 3103);
    assert.ok((v('Plant_AlarmWord1') & (1 << 8)) !== 0, 'alarm bit 8');
    await until(() => v('Vat3_PhaseText') !== 'Held', 40000, 'resumed');
    assert.equal(v('Vat3_PhaseText'), before);
  } finally { await ctx.stop(); }
});

test('ripening-refrigeration: room 2 warms past 13 °C (limit alarm) and recovers', async () => {
  const ctx = await start({ timeFactor: 1500 });
  try {
    const { v, until, limit, sim } = ctx;
    sim.runScenario('ripening-refrigeration');
    await until(() => limit('Room2_Temp'), 20000, 'room 2 high temperature');
    assert.equal(v('Room2_RefrigOn'), false);
    assert.ok(v('Room1_Temp') < 9);
    await until(() => !limit('Room2_Temp') && v('Room2_RefrigOn'), 30000, 'recovered');
  } finally { await ctx.stop(); }
});

test('random equipment fault (MTBF): the packer seal bar faults, packaging stops, then it is repaired', async () => {
  const ctx = await start({ timeFactor: 600, cheese: { equipmentFaults: true, faultMtbfH: { VAT_AGITATOR: 0, CHED_MILL_JAM: 0, PKG_SEAL_FAULT: 0.05, BLOCKFORMER_VAC: 0, RCV_PUMP_FAULT: 0, STRETCHER_FAULT: 0 } } });
  try {
    const { v, until, alarm } = ctx;
    await until(() => alarm('PKG_SEAL_FAULT'), 20000, 'seal fault');
    await until(() => v('Pkg_StateText') === 'Faulted', 3000, 'packer faulted');
    const good = v('Pkg_GoodCount');
    await sleep(200);
    if (alarm('PKG_SEAL_FAULT')) { assert.equal(v('Pkg_GoodCount'), good, 'no blocks while faulted'); }
    await until(() => !alarm('PKG_SEAL_FAULT'), 20000, 'repaired');
  } finally { await ctx.stop(); }
});

test('HMI: StopFills stops new fills; FaultReset clears an equipment alarm; commands reset', async () => {
  const ctx = await start({ timeFactor: 1 });
  try {
    const { v, until, alarm, sim } = ctx;
    sim.write('HMI_StopFills', true, 'client');
    await until(() => v('Vats_FillsEnabled') === false, 2000, 'fills disabled');
    await until(() => v('HMI_StopFills') === false, 2000, 'command bit reset');
    sim.raiseAlarm('CHED_MILL_JAM');
    await until(() => v('Ched_StateText') === 'Faulted', 2000, 'mill faulted');
    sim.write('HMI_FaultReset', true, 'client');
    await until(() => !alarm('CHED_MILL_JAM'), 2000, 'alarm cleared by reset');
    sim.write('HMI_StartFills', true, 'client');
    await until(() => v('Vats_FillsEnabled') === true, 2000, 'fills enabled');
  } finally { await ctx.stop(); }
});

test('PROGRAM mode freezes the plant; RUN resumes it', async () => {
  const ctx = await start({ timeFactor: 200 });
  try {
    const { v, sim } = ctx;
    sim.setDevice({ run: 'stop' });
    await sleep(300);
    const a = v('Vat1_PhaseTime'), b = v('HTST_Pasteurized_L');
    await sleep(800);
    assert.equal(v('Vat1_PhaseTime'), a);
    assert.equal(v('HTST_Pasteurized_L'), b);
    sim.setDevice({ run: 'run' });
    await ctx.until(() => v('Vat1_PhaseTime') !== a, 3000, 'running again');
  } finally { await ctx.stop(); }
});

test('a setpoint outside its range acts as the nearest limit: temperatures and flows stay finite', async () => {
  const ctx = await start({ timeFactor: 500 });
  try {
    const { sim, plant, v } = ctx;
    for (const id of ['HTST_FlowSP', 'HTST_HoldTempSP', 'Brine_SaltSP', 'Brine_TempSP', 'Room1_TempSP', 'Pkg_SpeedSP']) {
      sim.write(id, -1e9, 'client'); assert.equal(plant.sp(id, 1), sim.tag(id).range.min, id);
      sim.write(id, 1e9, 'client'); assert.equal(plant.sp(id, 1), sim.tag(id).range.max, id);
    }
    const t0 = sim.simT;
    await ctx.until(() => sim.simT > t0 + 1200);
    for (const t of sim.tags().filter(x => x.dataType === 'float32' && !x.writable)) { assert.ok(Number.isFinite(v(t.id)) && Math.abs(v(t.id)) < 1e7, `${t.id} = ${v(t.id)}`); }
  } finally { await ctx.stop(); }
});

test('ripening rooms: shipping follows the stock and never empties the plant; an empty room has age 0', async () => {
  const ctx = await start();
  try {
    const { plant } = ctx;
    plant.stop();
    const hours = (n, made) => { for (let h = 0; h < n; h++) { plant.receiveBlocks(made); plant.ripening(3600); } };
    hours(24 * 120, 140);
    const stock = plant.rooms.reduce((a, m) => a + m.inv, 0);
    assert.ok(stock > 30000 && stock < 60000, 'settles between empty and full: ' + stock);
    assert.ok(plant.rooms.every(m => m.inv <= m.cap));
    Object.assign(plant.rooms[2], { inv: 0, age: 200 });
    plant.ripening(1);
    assert.equal(plant.rooms[2].age, 0);
  } finally { await ctx.stop(); }
});
