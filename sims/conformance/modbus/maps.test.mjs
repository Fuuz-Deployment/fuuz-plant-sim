/*
 * Vendor register maps vs the sims: each fact below is copied from the vendor's own document (cited per row) and
 * asserted twice, against the sim's tag map and against live reads over Modbus TCP (pymodbus, probe.py).
 *
 * Sources (downloaded to sims/conformance/.cache/modbus/, not vendored: vendor copyright; SOURCES.md area "modbus"):
 *   [PM-XLSX] Schneider Electric, PM556x_PublicModbusRegisterList_10th_August-23.xlsx, revision sheet rev 1.4
 *             (2022-04-05, PM5560 firmware 4.1.8); sheets "Register List" (row numbers below), "Data Types",
 *             "References" (R = read, W = write, C = written only through a setup command)
 *   [PM-UM]   Schneider Electric, PowerLogic PM5500/PM5600/PM5700 user manual HRB1684301-18 (12/2025)
 *   [FENA]    ABB, FENA-01/-11/-21 Ethernet adapter module user's manual 3AUA0000093568 Rev E (2018-03-14)
 * Not checked here because no official document could be obtained or none exists:
 *   ACS880 primary control program firmware manual 3AUA0000085967 (not downloadable from ABB's library: the 16-bit
 *   FbEq scaling of 01.07 / 01.10 / 01.11 / 01.14 and the 46.xx defaults stay unverified), FANUC B-83284EN
 *   (customer portal only), and the maps that are this repo's own design (ai-datacenter, modbus-distillery).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { SKIP, start, probe, sleep, f32be, i64be, u32be, s16, utf8 } from './lib.mjs';

const rd = (address, count, unit = 1, fc = 3) => ({ op: 'read', fc, unit, address, count });

/* ───────────────────────────── PM5560 behind the Link150 ───────────────────────────── */

/* [PM-XLSX] "Register List": [register, description, units, size (registers), data type, access, xlsx row] */
const PM5560 = [
  [30, 'Meter Name', '', 20, 'UTF8', 'RWC', 4],
  [50, 'Meter Model', '', 20, 'UTF8', 'RWC', 5],
  [70, 'Manufacturer', '', 20, 'UTF8', 'RWC', 6],
  [90, 'Product ID Number', '', 1, 'INT16U', 'RWC', 7],
  [130, 'Serial Number', '', 2, 'INT32U', 'R', 10],
  [1637, 'Present Firmware Version (DLF Format) X.Y.T', '', 1, 'INT16U', 'R', 15],
  [2014, 'Number of Phases', '', 1, 'INT16U', 'RWC', 60],
  [2015, 'Number of Wires', '', 1, 'INT16U', 'RWC', 61],
  [2016, 'Power System Configuration', '', 1, 'INT16U', 'RWC', 62],
  [2700, 'Active Energy Delivered (Into Load)', 'kWh', 2, 'FLOAT32', 'R', 142],
  [2702, 'Active Energy Received (Out of Load)', 'kWh', 2, 'FLOAT32', 'R', 143],
  [2708, 'Reactive Energy Delivered', 'kVARh', 2, 'FLOAT32', 'R', 146],
  [2716, 'Apparent Energy Delivered', 'kVAh', 2, 'FLOAT32', 'R', 150],
  [3000, 'Current A', 'A', 2, 'FLOAT32', 'R', 184],
  [3002, 'Current B', 'A', 2, 'FLOAT32', 'R', 185],
  [3004, 'Current C', 'A', 2, 'FLOAT32', 'R', 186],
  [3006, 'Current N', 'A', 2, 'FLOAT32', 'R', 187],
  [3010, 'Current Avg', 'A', 2, 'FLOAT32', 'R', 189],
  [3020, 'Voltage A-B', 'V', 2, 'FLOAT32', 'R', 196],
  [3022, 'Voltage B-C', 'V', 2, 'FLOAT32', 'R', 197],
  [3024, 'Voltage C-A', 'V', 2, 'FLOAT32', 'R', 198],
  [3026, 'Voltage L-L Avg', 'V', 2, 'FLOAT32', 'R', 199],
  [3028, 'Voltage A-N', 'V', 2, 'FLOAT32', 'R', 200],
  [3030, 'Voltage B-N', 'V', 2, 'FLOAT32', 'R', 201],
  [3032, 'Voltage C-N', 'V', 2, 'FLOAT32', 'R', 202],
  [3036, 'Voltage L-N Avg', 'V', 2, 'FLOAT32', 'R', 203],
  [3054, 'Active Power A', 'kW', 2, 'FLOAT32', 'R', 214],
  [3056, 'Active Power B', 'kW', 2, 'FLOAT32', 'R', 215],
  [3058, 'Active Power C', 'kW', 2, 'FLOAT32', 'R', 216],
  [3060, 'Active Power Total', 'kW', 2, 'FLOAT32', 'R', 217],
  [3068, 'Reactive Power Total', 'kVAR', 2, 'FLOAT32', 'R', 221],
  [3076, 'Apparent Power Total', 'kVA', 2, 'FLOAT32', 'R', 225],
  [3084, 'Power Factor Total', '', 2, '4Q_FP_PF', 'R', 230],
  [3110, 'Frequency', 'Hz', 2, 'FLOAT32', 'R', 239],
  [3204, 'Active Energy Delivered (Into Load)', 'Wh', 4, 'INT64', 'R', 255],
  [3208, 'Active Energy Received (Out of Load)', 'Wh', 4, 'INT64', 'R', 256],
  [3220, 'Reactive Energy Delivered', 'VARh', 4, 'INT64', 'R', 259],
  [3766, 'Present Demand (Demand Channel 1, Active Power)', 'kW', 2, 'FLOAT32', 'R', 303],
  [3770, 'Peak Demand (Demand Channel 1, Active Power)', 'kW', 2, 'FLOAT32', 'R', 305],
  [21300, 'THD Current A', '%', 2, 'FLOAT32', 'R', 2723],
  [21330, 'THD Voltage A-N', '%', 2, 'FLOAT32', 'R', 2739]
];
const PM_FORMAT = { FLOAT32: 'float32', '4Q_FP_PF': 'float32', INT64: 'int64', INT16U: 'uint16', INT32U: 'uint32', UTF8: 'string' };
/* [PM-XLSX] "Data Types": N/A values */
const PM_NA = { float32: [0xFFC0, 0x0000], uint16: [0xFFFF], int64: [0x8000, 0, 0, 0] };
/*
 * Conventions the Schneider documents do not state, asserted as the sim's documented choice (PROTOCOL.md §1, "U"):
 * wire address = register − 1, and 32-bit values high word first.
 */
const wire = reg => reg - 1;

describe('PM5560 register list [PM-XLSX] vs the Link150 preset', { skip: SKIP }, () => {
  let s;
  before(async () => { s = await start('energy-link150'); await sleep(1500); });
  after(async () => { await s?.stop(); });

  test('map: every listed register is served at register − 1 with the listed type, size, units and access, on all four units', () => {
    const tags = s.sim.tags();
    for (const unit of [1, 2, 3, 4]) {
      for (const [reg, what, units, size, type, access, row] of PM5560) {
        const t = tags.find(x => +x.address?.unit === unit && x.address.table === 'holdingRegister' && +x.address.address === wire(reg));
        const at = `unit ${unit} register ${reg} ${what} (xlsx row ${row})`;
        assert.ok(t, at + ': no tag');
        assert.equal(t.address.format, PM_FORMAT[type], at + ': format');
        if (type === 'UTF8') { assert.equal(+t.address.words, size, at + ': size'); }
        assert.equal(t.unit || '', units, at + ': units');
        assert.equal(!!t.writable, access.includes('W') && !access.includes('C'), at + `: access ${access} (WC = written only through a setup command)`);
      }
    }
  });

  test('live: identity registers hold the listed defaults (model "PM5560", "Schneider Electric", product ID 15235, 3 phases, 4 wires, system 11)', async () => {
    const rs = await probe(s.port, [rd(wire(50), 20), rd(wire(70), 20), rd(wire(90), 1), rd(wire(2014), 3), rd(wire(130), 2)]);
    assert.equal(utf8(rs[0].values), 'PM5560', 'row 5 default PM5560 = "PM5560"');
    assert.equal(utf8(rs[1].values), 'Schneider Electric', 'row 6 default');
    assert.equal(rs[2].values[0], 15235, 'row 7: PM5560 = 15235');
    assert.deepEqual(rs[3].values, [3, 4, 11], 'rows 60-62 defaults 3, 4, 11');
    assert.equal(u32be(rs[4].values), s.sim.get('MainSerial').value, 'row 10 INT32U serial');
  });

  test('live: FLOAT32 high word first decodes to the model value; INT64 Wh agrees with FLOAT32 kWh; 4Q PF of a lagging load is in (0, 1); frequency in 42-70 Hz', async () => {
    const [kw, wh, kwh, pf, hz] = await probe(s.port, [rd(wire(3060), 2), rd(wire(3204), 4), rd(wire(2700), 2), rd(wire(3084), 2), rd(wire(3110), 2)]);
    const model = s.sim.get('MainKw').value;
    assert.ok(Math.abs(f32be(kw.values) - model) / model < 0.05, `3060 ${f32be(kw.values)} vs ${model}`);
    const e = Number(i64be(wh.values)), k = f32be(kwh.values);
    assert.ok(Math.abs(e / 1000 - k) < 2, `3204 ${e} Wh vs 2700 ${k} kWh`);
    const p = f32be(pf.values);
    assert.ok(p > 0 && p < 1, '4Q FP PF quadrant 1: 0 < x < 1, got ' + p);
    const f = f32be(hz.values);
    assert.ok(f >= 42 && f <= 70, 'row 239 range 42-70 Hz, got ' + f);
  });

  test('live: N/A values from the "Data Types" sheet for bad data (FLOAT32 0xFFC00000, INT16U 0xFFFF, INT64 0x8000000000000000)', async () => {
    const api = (m, p, b) => fetch(`http://127.0.0.1:${s.ctx.port}${p}`, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());
    const faults = [];
    for (const target of ['MainHz', 'MainProductId', 'MainWhDel']) { faults.push(await api('POST', '/api/faults', { target, type: 'quality', params: { quality: 'bad' } })); }
    try {
      await sleep(1500);
      const [hz, pid, wh] = await probe(s.port, [rd(wire(3110), 2), rd(wire(90), 1), rd(wire(3204), 4)]);
      assert.deepEqual(hz.values, PM_NA.float32);
      assert.deepEqual(pid.values, PM_NA.uint16);
      assert.deepEqual(wh.values, PM_NA.int64);
    } finally { for (const f of faults) { await api('DELETE', '/api/faults/' + f.id); } }
  });

  test('live: peak demand (access R) refuses a Modbus write', async () => {
    const [w] = await probe(s.port, [{ op: 'write', fc: 16, unit: 1, address: wire(3770), values: [0, 0] }]);
    assert.ok(w.exc, JSON.stringify(w));
  });

  test('[PM-UM] p.129-130: the read-only TCP filter level lists FC 43, so the meter identifies itself over FC43/14', async () => {
    const [id] = await probe(s.port, [{ op: 'devid', unit: 2, code: 1, object: 0 }]);
    assert.equal(id.objects['0'], 'Schneider Electric');
    assert.equal(id.objects['1'], 'PM5560');
  });
});

/* ───────────────────────────── ACS880 + FENA-21, ABB Drives profile – Enhanced ───────────────────────────── */

/* [FENA] p.104-105 "ABB Drives profile - Enhanced" register table: [6-digit register, contents, writable by the client] */
const FENA_ENHANCED = [
  [400001, 'ABB Drives Profile Control', true],
  [400002, 'ABB Drives Profile Reference 1', true],
  [400003, 'ABB Drives Profile Reference 2', true],
  [400051, 'ABB Drives Profile Status', false],
  [400052, 'ABB Drive Profile Actual 1', false],
  [400053, 'ABB Drive Profile Actual 2', false],
  [400054, 'DATA IN 1', false],
  [400055, 'DATA IN 2', false],
  [400056, 'DATA IN 3', false]
];
/* [FENA] pp.93-94 status word bits */
const SW = { RDY_ON: 0, RDY_RUN: 1, RDY_REF: 2, TRIPPED: 3, OFF_2_STA: 4, OFF_3_STA: 5, SWC_ON_INHIB: 6, ALARM: 7, AT_SETPOINT: 8, REMOTE: 9, ABOVE_LIMIT: 10, EXT_CTRL_LOC: 11, EXT_RUN_ENABLE: 12, FBA_ERROR: 15 };
const bit = (w, name) => (w >> SW[name]) & 1;
const H = reg => reg - 400001;     /* [FENA] p.100: 6-digit register 4xxxxx; wire address = register − 400001 (Modbus addressing model, AP §4.4) */

describe('ACS880 + FENA-21 [FENA] vs the drive preset', { skip: SKIP }, () => {
  let s;
  before(async () => { s = await start('energy-fena21'); await sleep(5000); });
  after(async () => { await s?.stop(); });
  const read = async (reg, n = 1) => (await probe(s.port, [rd(H(reg), n)]))[0].values;
  const cw = async v => { const [r] = await probe(s.port, [{ op: 'write', fc: 6, unit: 1, address: 0, values: [v] }]); assert.ok(r.ok, JSON.stringify(r)); };
  const until = async (fn, ms = 8000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { throw new Error('timed out'); } await sleep(300); } };

  test('map: Enhanced profile registers (p.104-105) and parameters at 400000 + 100 × group + index (p.105)', () => {
    const tags = s.sim.tags().filter(t => t.address?.table === 'holdingRegister');
    for (const [reg, what, w] of FENA_ENHANCED) {
      const t = tags.find(x => +x.address.address === H(reg));
      assert.ok(t, `${reg} ${what}: no tag`);
      assert.equal(!!t.writable, w, `${reg} ${what}: writable`);
    }
    const params = tags.filter(t => /^\d\d\.\d\d /.test(t.name));
    assert.ok(params.length >= 10);
    for (const t of params) { const [g, i] = t.name.slice(0, 5).split('.').map(Number); assert.equal(+t.address.address, H(400000 + 100 * g + i), t.name); }
    const ref1 = tags.find(x => +x.address.address === H(400002));
    assert.equal(ref1.address.format, 'int16', 'p.85: references are signed 16-bit, -32768..32767');
  });

  test('live: REF1 / ACT1 ±20000 = 46.01 speed scaling, 01.01 on the same scale (p.85, p.96-97)', async () => {
    const [scaling] = await read(404601);
    const [ref1] = await read(400002);
    await until(async () => bit((await read(400051))[0], 'AT_SETPOINT'));
    const [act1] = await read(400052);
    const [spd] = await read(400101);
    assert.ok(Math.abs(s16(act1) - ref1) < 200, `ACT1 ${act1} vs REF1 ${ref1}`);
    assert.ok(Math.abs(s16(spd) / 20000 * scaling - s.sim.get('DriveSpeed').value) < 20, `01.01 ${spd} at 46.01 = ${scaling} rpm`);
  });

  test('live: status word while running, after OFF1 (0x047E) and back (0x047F); bit meanings p.93-94, state machine p.95', async () => {
    let [sw] = await read(400051);
    for (const b of ['RDY_ON', 'RDY_RUN', 'RDY_REF', 'OFF_2_STA', 'OFF_3_STA', 'REMOTE', 'EXT_RUN_ENABLE']) { assert.equal(bit(sw, b), 1, b); }
    assert.equal(bit(sw, 'TRIPPED'), 0);
    await cw(0x047E);
    await until(async () => Math.abs(s16((await read(400052))[0])) < 100);
    [sw] = await read(400051);
    assert.equal(bit(sw, 'RDY_ON'), 1, 'READY TO SWITCH ON');
    assert.equal(bit(sw, 'RDY_RUN'), 0, 'OFF1 ACTIVE: SW bit 1 = 0');
    assert.equal(bit(sw, 'RDY_REF'), 0, 'operation inhibited');
    await cw(0x047F);
    await until(async () => bit((await read(400051))[0], 'AT_SETPOINT'));
  });

  test('live: ramp function generator bits (control word p.92, state machine p.95): RAMP_OUT_ZERO = 0 ramps to zero with operation enabled; RAMP_HOLD = 0 holds the speed', async () => {
    await cw(0x046F);        /* bits 0-3, 5, 6, 10: bit 4 RAMP_OUT_ZERO = 0 */
    await until(async () => Math.abs(s16((await read(400101))[0])) < 100);
    assert.equal(bit((await read(400051))[0], 'RDY_REF'), 1, 'still OPERATION ENABLED');
    await cw(0x047F);
    await sleep(1500);
    await cw(0x045F);        /* bit 5 RAMP_HOLD = 0 mid-ramp */
    await sleep(600);
    const [a] = await read(400101);
    await sleep(1500);
    const [b] = await read(400101);
    assert.ok(Math.abs(s16(a) - s16(b)) < 100 && s16(a) > 500 && s16(a) < 18000, `held at ${a} → ${b}`);
    await cw(0x047F);
    await until(async () => bit((await read(400051))[0], 'AT_SETPOINT'));
  });

  test('live: a write to a read-only parameter → exception 04 (p.114-115: internal error 0x70 Read-only is reported with 04); diagnostic registers 400090-400095 (p.114) are not implemented', async () => {
    const [w, diag] = await probe(s.port, [{ op: 'write', fc: 6, unit: 1, address: H(400101), values: [1] }, rd(H(400091), 1)]);
    assert.equal(w.exc, 4, JSON.stringify(w));
    assert.equal(diag.exc, 2, 'sim does not serve 400090-400095: ' + JSON.stringify(diag));
  });

  test('live: FC43 objects 0-4 (p.101): vendor name, product code, revision, vendor URL, product name', async () => {
    const [id] = await probe(s.port, [{ op: 'devid', unit: 1, code: 2, object: 0 }]);
    assert.deepEqual(Object.keys(id.objects).sort(), ['0', '1', '2', '3', '4']);
    assert.equal(id.objects['0'], 'ABB');
  });
});

/* ───────────────────────────── maps with no vendor document ───────────────────────────── */

test.skip('ai-datacenter: no vendor map; the EPMS / BMS map is this repo\'s design (PROTOCOL.md §3 [DESIGN]); protocol behaviour only (protocol.test.mjs)');
test.skip('modbus-distillery: no vendor map; a Productivity2000 tag map is user-defined, this one is ours (PROTOCOL.md §3-4); protocol behaviour only');
test.skip('modbus-fanuc-robot: FANUC B-83284EN (HMI device / Modbus TCP) is not publicly downloadable from FANUC; the fixed tables are from a secondary extract (PROTOCOL.md S1/S2); protocol behaviour only');
test.skip('ACS880 firmware manual 3AUA0000085967: not downloadable from library.abb.com; 16-bit parameter scalings (01.07, 01.10, 01.11, 01.14, 46.0x) unverified');
