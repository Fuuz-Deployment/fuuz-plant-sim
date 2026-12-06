/*
 * The two modbus-energy presets over Modbus TCP (pymodbus, probe.py): the identity each preset reports, its value
 * encodings, its bad-quality values, its write protection and the drive's control / status word behavior, as the
 * app's README describes them. Protocol-level behavior shared by every Modbus sim is in protocol.test.mjs.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { SKIP, start, probe, sleep, f32be, i64be, u32be, s16, utf8 } from './lib.mjs';

const rd = (address, count, unit = 1, fc = 3) => ({ op: 'read', fc, unit, address, count });

/* ───────────────────────────── Link150 + 4 × PM5560 preset ───────────────────────────── */

/* the preset numbers its registers from 1: wire address = register − 1; 32-bit values high word first */
const wire = reg => reg - 1;

describe('Link150 + PM5560 preset', { skip: SKIP }, () => {
  let s;
  before(async () => { s = await start('energy-link150'); await sleep(1500); });
  after(async () => { await s?.stop(); });

  test('live: identity registers hold the preset\'s values (model "PM5560", "Schneider Electric", product ID 15235, 3 phases, 4 wires, system 11, serial)', async () => {
    const rs = await probe(s.port, [rd(wire(50), 20), rd(wire(70), 20), rd(wire(90), 1), rd(wire(2014), 3), rd(wire(130), 2)]);
    assert.equal(utf8(rs[0].values), 'PM5560');
    assert.equal(utf8(rs[1].values), 'Schneider Electric');
    assert.equal(rs[2].values[0], 15235);
    assert.deepEqual(rs[3].values, [3, 4, 11]);
    assert.equal(u32be(rs[4].values), s.sim.get('MainSerial').value, 'uint32 serial');
  });

  test('live: FLOAT32 high word first decodes to the model value; INT64 Wh agrees with FLOAT32 kWh; PF of a lagging load is in (0, 1); frequency in 42-70 Hz', async () => {
    const [kw, wh, kwh, pf, hz] = await probe(s.port, [rd(wire(3060), 2), rd(wire(3204), 4), rd(wire(2700), 2), rd(wire(3084), 2), rd(wire(3110), 2)]);
    const model = s.sim.get('MainKw').value;
    assert.ok(Math.abs(f32be(kw.values) - model) / model < 0.05, `3060 ${f32be(kw.values)} vs ${model}`);
    const e = Number(i64be(wh.values)), k = f32be(kwh.values);
    assert.ok(Math.abs(e / 1000 - k) < 2, `3204 ${e} Wh vs 2700 ${k} kWh`);
    const p = f32be(pf.values);
    assert.ok(p > 0 && p < 1, 'lagging PF: 0 < x < 1, got ' + p);
    const f = f32be(hz.values);
    assert.ok(f >= 42 && f <= 70, 'frequency 42-70 Hz, got ' + f);
  });

  test('live: a bad-quality tag reads as the sim\'s N/A value (FLOAT32 0xFFC00000, INT16U 0xFFFF, INT64 0x8000000000000000)', async () => {
    const api = (m, p, b) => fetch(`http://127.0.0.1:${s.ctx.port}${p}`, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());
    const faults = [];
    for (const target of ['MainHz', 'MainProductId', 'MainWhDel']) { faults.push(await api('POST', '/api/faults', { target, type: 'quality', params: { quality: 'bad' } })); }
    try {
      await sleep(1500);
      const [hz, pid, wh] = await probe(s.port, [rd(wire(3110), 2), rd(wire(90), 1), rd(wire(3204), 4)]);
      assert.deepEqual(hz.values, [0xFFC0, 0x0000]);
      assert.deepEqual(pid.values, [0xFFFF]);
      assert.deepEqual(wh.values, [0x8000, 0, 0, 0]);
    } finally { for (const f of faults) { await api('DELETE', '/api/faults/' + f.id); } }
  });

  test('live: the demand peak is read-only and refuses a Modbus write', async () => {
    const [w] = await probe(s.port, [{ op: 'write', fc: 16, unit: 1, address: wire(3770), values: [0, 0] }]);
    assert.ok(w.exc, JSON.stringify(w));
  });

  test('live: each meter identifies itself over FC43/14', async () => {
    const [id] = await probe(s.port, [{ op: 'devid', unit: 2, code: 1, object: 0 }]);
    assert.equal(id.objects['0'], 'Schneider Electric');
    assert.equal(id.objects['1'], 'PM5560');
  });
});

/* ───────────────────────────── ACS880 + FENA-21 preset ───────────────────────────── */

/* status word bits as the preset builds them (apps/modbus-energy/tools/make-presets.mjs) */
const SW = { RDY_ON: 0, RDY_RUN: 1, RDY_REF: 2, TRIPPED: 3, OFF_2_STA: 4, OFF_3_STA: 5, ALARM: 7, AT_SETPOINT: 8, REMOTE: 9, ABOVE_LIMIT: 10, EXT_RUN_ENABLE: 12 };
const bit = (w, name) => (w >> SW[name]) & 1;
const H = reg => reg - 400001;     /* the preset numbers holding registers 4xxxxx: wire address = register − 400001 */

describe('ACS880 + FENA-21 preset', { skip: SKIP }, () => {
  let s;
  before(async () => { s = await start('energy-fena21'); await sleep(5000); });
  after(async () => { await s?.stop(); });
  const read = async (reg, n = 1) => (await probe(s.port, [rd(H(reg), n)]))[0].values;
  const cw = async v => { const [r] = await probe(s.port, [{ op: 'write', fc: 6, unit: 1, address: 0, values: [v] }]); assert.ok(r.ok, JSON.stringify(r)); };
  const until = async (fn, ms = 8000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { throw new Error('timed out'); } await sleep(300); } };

  test('map: parameters sit at 400000 + 100 × group + index (as the preset description states); references are signed 16-bit', () => {
    const tags = s.sim.tags().filter(t => t.address?.table === 'holdingRegister');
    const params = tags.filter(t => /^\d\d\.\d\d /.test(t.name));
    assert.ok(params.length >= 10);
    for (const t of params) { const [g, i] = t.name.slice(0, 5).split('.').map(Number); assert.equal(+t.address.address, H(400000 + 100 * g + i), t.name); }
    const ref1 = tags.find(x => +x.address.address === H(400002));
    assert.equal(ref1.address.format, 'int16');
  });

  test('live: REF1 / ACT1 ±20000 = 46.01 speed scaling, 01.01 on the same scale', async () => {
    const [scaling] = await read(404601);
    const [ref1] = await read(400002);
    await until(async () => bit((await read(400051))[0], 'AT_SETPOINT'));
    const [act1] = await read(400052);
    const [spd] = await read(400101);
    assert.ok(Math.abs(s16(act1) - ref1) < 200, `ACT1 ${act1} vs REF1 ${ref1}`);
    assert.ok(Math.abs(s16(spd) / 20000 * scaling - s.sim.get('DriveSpeed').value) < 20, `01.01 ${spd} at 46.01 = ${scaling} rpm`);
  });

  test('live: status word while running, after OFF1 (0x047E) and back (0x047F)', async () => {
    let [sw] = await read(400051);
    for (const b of ['RDY_ON', 'RDY_RUN', 'RDY_REF', 'OFF_2_STA', 'OFF_3_STA', 'REMOTE', 'EXT_RUN_ENABLE']) { assert.equal(bit(sw, b), 1, b); }
    assert.equal(bit(sw, 'TRIPPED'), 0);
    await cw(0x047E);
    await until(async () => Math.abs(s16((await read(400052))[0])) < 100);
    [sw] = await read(400051);
    assert.equal(bit(sw, 'RDY_ON'), 1, 'ready to switch on');
    assert.equal(bit(sw, 'RDY_RUN'), 0, 'OFF1: SW bit 1 = 0');
    assert.equal(bit(sw, 'RDY_REF'), 0, 'operation inhibited');
    await cw(0x047F);
    await until(async () => bit((await read(400051))[0], 'AT_SETPOINT'));
  });

  test('live: ramp bits (app README "The drive"): RAMP_OUT_ZERO = 0 ramps to zero with operation enabled; RAMP_HOLD = 0 holds the speed', async () => {
    await cw(0x046F);        /* bits 0-3, 5, 6, 10: bit 4 RAMP_OUT_ZERO = 0 */
    await until(async () => Math.abs(s16((await read(400101))[0])) < 100);
    assert.equal(bit((await read(400051))[0], 'RDY_REF'), 1, 'still operation enabled');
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

  test('live: a write to a read-only parameter → exception 04 (app README); registers 400090-400095 are not served → 02', async () => {
    const [w, diag] = await probe(s.port, [{ op: 'write', fc: 6, unit: 1, address: H(400101), values: [1] }, rd(H(400091), 1)]);
    assert.equal(w.exc, 4, JSON.stringify(w));
    assert.equal(diag.exc, 2, 'sim does not serve 400090-400095: ' + JSON.stringify(diag));
  });

  test('live: FC43 objects 0-4: vendor name, product code, revision, vendor URL, product name', async () => {
    const [id] = await probe(s.port, [{ op: 'devid', unit: 1, code: 2, object: 0 }]);
    assert.deepEqual(Object.keys(id.objects).sort(), ['0', '1', '2', '3', '4']);
    assert.equal(id.objects['0'], 'ABB');
  });
});
