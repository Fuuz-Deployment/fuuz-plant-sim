/* Building behavior seen over Modbus, with time acceleration: schedule, optimal start, setpoints, plants, lighting, alarms. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, runTo, runFor, f32, toF32 } from './lib.mjs';

const ir16 = async (c, a) => (await c.readInputRegisters(a, 1)).data[0];
const irF = async (c, a) => f32((await c.readInputRegisters(a, 2)).data, 0);
const di = async (c, a) => (await c.readDiscreteInputs(a, 1)).data[0];
const coil = async (c, a) => (await c.readCoils(a, 1)).data[0];
const activeIds = app => app.sim.alarms.list().filter(a => a.active).map(a => a.id);
const activeCodes = app => app.sim.alarms.list().filter(a => a.active).map(a => String(a.code));
/* record the values a tag takes while the clock runs */
function record(app, id) {
  const seen = [app.val(id)];
  const fn = batch => { for (const v of batch) { if (v.id === id && seen.at(-1) !== v.value) { seen.push(v.value); } } };
  app.sim.on('values', fn);
  return { seen, stop: () => app.sim.off('values', fn) };
}
const Z102 = 220, Z101 = 200;

test('July weekday: cooldown before 07:00, occupied day with zones in band, chiller and tower carry the load, evening setback', async () => {
  const app = await startApp();
  const c = await app.client();
  try {
    const modes = record(app, 'BLD_Mode');
    await runTo(app, 7 * 60 + 30);
    modes.stop();
    assert.ok(modes.seen.includes(3), 'optimal start cooled the building down first: ' + modes.seen.join(','));
    assert.equal(await ir16(c, 0), 1, 'occupied at 07:30');
    assert.equal(await di(c, 0), true, 'BLD_Occupied');
    assert.equal(await di(c, 3), true, 'AHU-1 fan proven');
    await runTo(app, 14 * 60);
    for (let i = 0; i < 8; i++) {
      const t = await irF(c, 200 + 20 * i), lo = await irF(c, 202 + 20 * i), hi = await irF(c, 204 + 20 * i);
      assert.ok(t > lo - 1.5 && t < hi + 1.5, `zone ${i} at ${t.toFixed(1)} within ${lo}..${hi}`);
    }
    assert.equal(await ir16(c, 400), 2, 'chiller running');
    const tons = await irF(c, 406), chws = await irF(c, 402), kw = await irF(c, 410);
    assert.ok(tons > 20 && tons < 150, 'chiller load ' + tons);
    assert.ok(Math.abs(chws - 44) < 1.5, 'CHWS at setpoint ' + chws);
    assert.ok(kw / tons > 0.4 && kw / tons < 1.2, 'kW/ton ' + kw / tons);
    assert.ok(await irF(c, 420) < 92, 'tower holds condenser water');
    assert.ok(await irF(c, 122) > 20, 'AHU-1 cooling valve open');
    assert.equal(await di(c, 5), false, 'no economizer on a hot afternoon');
    assert.ok(await irF(c, 600) > 120, 'building demand kW ' + await irF(c, 600));
    assert.ok(await ir16(c, 15) > 50, 'people in the building');
    await runTo(app, 19 * 60);
    assert.equal(await ir16(c, 0), 0, 'unoccupied at 19:00');
    assert.ok([0, 2].includes(await ir16(c, 100)), 'AHU-1 off or night cycling');
    assert.equal(await di(c, 30), false, 'office lights swept off');
  } finally { await app.stop(); }
});

test('a setpoint written over Modbus moves the zone: down and back up', async () => {
  /* the setpoint's effect, not the weather's: with random fronts and clouds a hot, clear day keeps the zone at 69 */
  const app = await startApp({ settings: { weatherVariability: 0 } });
  const c = await app.client();
  try {
    await runTo(app, 10 * 60);
    const cfm0 = await irF(c, Z102 + 6), t0 = await irF(c, Z102);
    await c.writeRegisters(2, toF32(67));                       /* Z102_SP */
    /* the zone settles around 68.5 and drifts with the people in it: look for the lowest on the way, and at the end
       only for a clear drop */
    const temps = record(app, 'Z102_Temp');
    await runFor(app, 60);
    temps.stop();
    const t1 = await irF(c, Z102), low = Math.min(...temps.seen);
    assert.ok(low < 69, 'Z102 cooled toward 67 (+1 deadband): lowest ' + low);
    assert.ok(t1 < t0 - 2.5, `Z102 stayed cooler: ${t0} → ${t1}`);
    assert.ok(await irF(c, Z102 + 6) > cfm0, 'VAV opened for more cooling air');
    assert.equal(await irF(c, Z102 + 4), 68, 'effective cooling setpoint 67 + 1');
    await c.writeRegisters(2, toF32(76));
    await runFor(app, 90);
    const t2 = await irF(c, Z102);
    assert.ok(t2 > t1 + 3, `Z102 warmed toward 76: ${t1} → ${t2}`);
  } finally { await app.stop(); }
});

test('chiller trip: valves open wide, supply air and zones rise, zone high temperature alarms; recovery', async () => {
  const app = await startApp();
  const c = await app.client();
  try {
    await runTo(app, 13 * 60);
    app.sim.runScenario('chiller-trip');
    await runFor(app, 75);
    assert.equal(await ir16(c, 400), 3, 'chiller tripped');
    assert.ok(activeIds(app).includes('CH1_TRIP'));
    assert.ok(await irF(c, 122) > 95, 'AHU-1 cooling valve wide open');
    assert.ok(await irF(c, 102) > 62, 'AHU-1 supply air above setpoint: ' + await irF(c, 102));
    const hi = activeIds(app).filter(id => /_HI_TEMP$/.test(id));
    assert.ok(hi.length >= 1, 'zone high temperature alarms: ' + activeIds(app).join(','));
    assert.ok(await ir16(c, 2) > 0 && await di(c, 1), 'alarm code and AlarmActive bit');
    await runFor(app, 120);
    assert.equal(await ir16(c, 400), 2, 'chiller back');
    await runFor(app, 60);
    assert.ok(!activeIds(app).some(id => /_HI_TEMP$/.test(id)), 'zones recovered: ' + activeIds(app).join(','));
  } finally { await app.stop(); }
});

test('filters load with airflow: dirty filter alarm and status bit, fan speeds up; the filter-replaced coil resets it', async () => {
  const app = await startApp({ settings: { filterLoadingPerDay: 10 } });
  const c = await app.client();
  try {
    await runTo(app, 9 * 60);
    const dp0 = await irF(c, 166);
    await runFor(app, 360);
    const dp1 = await irF(c, 166);
    assert.ok(dp1 > dp0 && dp1 > 1.0, `AHU-2 filter dP rose ${dp0} → ${dp1}`);
    assert.ok(activeCodes(app).includes('132'), 'filter alarm 132: ' + activeCodes(app).join(','));
    assert.equal(await di(c, 8), true, 'AHU2_FilterDirty');
    await c.writeCoil(6, true);
    await runFor(app, 5);
    assert.equal(await coil(c, 6), false, 'the controller resets the command');
    assert.ok(await irF(c, 166) < 0.5, 'clean filter dP ' + await irF(c, 166));
    assert.equal(await di(c, 8), false);
  } finally { await app.stop(); }
});

test('January weekday: optimal start warmup, boiler on outside-air reset, chiller locked out, exterior lights by daylight', async () => {
  const app = await startApp({ preset: 'acme-columbus-b1-january' });
  const c = await app.client();
  try {
    assert.equal(await di(c, 38), true, 'parking lights on before dawn');
    const modes = record(app, 'BLD_Mode');
    await runTo(app, 8 * 60);
    modes.stop();
    assert.ok(modes.seen.includes(2), 'warmup before occupancy: ' + modes.seen.join(','));
    assert.equal(await ir16(c, 0), 1);
    assert.equal(await ir16(c, 401), 2, 'boiler firing');
    assert.equal(await ir16(c, 400), 4, 'chiller locked out on outside air');
    const oat = await irF(c, 4), hwssp = await irF(c, 434), hws = await irF(c, 430);
    assert.ok(oat < 45, 'a January morning: ' + oat);
    assert.ok(hwssp > 150 && Math.abs(hws - hwssp) < 6, `HWS ${hws} on reset ${hwssp}`);
    assert.ok(await irF(c, 438) > 0, 'gas flowing');
    for (let i = 0; i < 8; i++) { const t = await irF(c, 200 + 20 * i); assert.ok(t > 66 && t < 77, `zone ${i} warmed: ${t}`); }
    await runTo(app, 12 * 60);
    assert.equal(await di(c, 38), false, 'parking lights off at noon');
    assert.ok(await irF(c, 118) > 20, 'economizer brings in cold outside air for the interior load: OA damper ' + await irF(c, 118));
  } finally { await app.stop(); }
});

test('after hours: a zone override runs its air handler on occupied setpoints, then expires', async () => {
  const app = await startApp({ settings: { overrideMin: 45 } });
  const c = await app.client();
  try {
    await runTo(app, 20 * 60);
    assert.equal(await ir16(c, 0), 0);
    await c.writeCoil(10, true);                                 /* Z101 override */
    await runFor(app, 20);
    assert.equal(await ir16(c, 100), 1, 'AHU-1 runs occupied for the override');
    assert.equal(await irF(c, Z101 + 4), 73, 'Z101 occupied cooling setpoint');
    assert.equal(await irF(c, 224), 85, 'Z102 keeps its unoccupied setpoint');
    assert.equal(await di(c, 30), true, 'Z101 lights follow the override');
    await runFor(app, 40);
    assert.equal(await coil(c, 10), false, 'override expired and reset');
    assert.notEqual(await ir16(c, 100), 1);
  } finally { await app.stop(); }
});

test('fire alarm shuts the air handlers down; equipment fault alarm; the acknowledge coil', async () => {
  const app = await startApp();
  const c = await app.client();
  try {
    await runTo(app, 9 * 60);
    app.sim.raiseAlarm('FIRE_ALARM');
    await runFor(app, 2);
    assert.equal(await ir16(c, 0), 5, 'fire shutdown');
    assert.equal(await di(c, 2), true);
    assert.equal(await di(c, 3), false, 'AHU-1 fan off');
    assert.equal(await ir16(c, 2), 901, 'top alarm code');
    app.sim.clearAlarm('FIRE_ALARM');
    app.sim.raiseAlarm('AHU2_SF_FAIL');
    await runFor(app, 5);
    assert.equal(await ir16(c, 0), 1);
    assert.equal(await ir16(c, 151), 3, 'AHU-2 fan failed');
    assert.equal(await irF(c, 176), 0, 'no supply airflow');
    await c.writeCoil(0, true);
    await runFor(app, 1);
    assert.equal(await coil(c, 0), false);
    assert.ok(app.sim.alarms.list().filter(a => a.active).every(a => a.acked), 'all acknowledged');
  } finally { await app.stop(); }
});

test('a tripped freeze stat is reset over Modbus: enable off once the mixed air is warm, then on', async () => {
  const app = await startApp({ preset: 'acme-columbus-b1-january', opcua: false });
  const c = await app.client();
  const enable = app.sim.tag('AHU1_Enable').address.address;
  try {
    const a = app.sim.model.ahu[1];
    app.sim.raiseAlarm('AHU1_FREEZE');
    a.mat = 35;
    await c.writeCoil(enable, false);
    app.sim.model.tick(1);
    assert.ok(activeIds(app).includes('AHU1_FREEZE'), 'still cold: stays tripped');
    a.mat = 45;
    app.sim.model.tick(1);
    assert.ok(!activeIds(app).includes('AHU1_FREEZE'), 'reset');
    await c.writeCoil(enable, true);
    app.sim.raiseAlarm('AHU1_FREEZE');
    app.sim.model.tick(1);
    assert.ok(activeIds(app).includes('AHU1_FREEZE'), 'an enabled unit stays tripped');
  } finally { await app.stop(); }
});

test('a schedule across midnight: occupied Monday 22:00 to Tuesday 06:00, not before', async () => {
  const app = await startApp({ opcua: false });
  try {
    const m = app.sim.model, at = {};
    app.sim.write('SP_OccStartMin', 1320, 'client'); app.sim.write('SP_OccEndMin', 360, 'client'); app.sim.write('SP_OccDays', 2, 'client');
    app.sim.setSettings({ optimalStart: false });
    for (const [k, iso] of Object.entries({ monEarly: '2026-07-13T05:00Z', monNoon: '2026-07-13T12:00Z', monNight: '2026-07-13T23:30Z', tueEarly: '2026-07-14T03:00Z', tueDay: '2026-07-14T07:00Z', tueNight: '2026-07-14T23:00Z' })) {
      m.clock = () => new Date(iso);
      m._schedule();
      at[k] = m.bld.occupied;
      if (k === 'tueEarly') { assert.ok(m._occFraction(m.zones[0]) > 0.5, 'people are in after midnight'); }
    }
    assert.deepEqual(at, { monEarly: false, monNoon: false, monNight: true, tueEarly: true, tueDay: false, tueNight: false });
  } finally { await app.stop(); }
});

test('heat wave: the weather itself is 15 °F warmer', async () => {
  const app = await startApp({ opcua: false });
  try {
    const m = app.sim.model;
    m._weather(0);
    const before = m.wx.oat;
    app.sim.runScenario('heat-wave');
    for (let i = 0; i < 40 && app.sim.cfg.settings.weatherOffsetF !== 15; i++) { await new Promise(r => setTimeout(r, 50)); }
    m._weather(0);
    assert.ok(Math.abs(m.wx.oat - before - 15) < 1, `${before} → ${m.wx.oat}`);
  } finally { await app.stop(); }
});
