/* The three protocols without sockets: the MT-SICS parser and answers, the continuous output frame against
 * hand-computed bytes, and the shared-data session (read, write, callback, login). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScale, SETTINGS_DEFAULTS } from '../src/scale.ts';
import { parseSics, sicsCommand, weightLine, COMMANDS } from '../src/sics.ts';
import { encodeFrame, decodeFrame, checksum, statusA, statusB, statusC, digits6 } from '../src/continuous.ts';
import { createSession, FIELDS } from '../src/shared-data.ts';

function rig(over = {}) {
  const s = { ...SETTINGS_DEFAULTS, powerUpZero: false, ...over };
  const sc = createScale({ settings: () => s, rng: () => 0.5 });
  const run = ms => sc.step(sc.time + ms);
  const settle = () => { for (let i = 0; i < 400 && !sc.stable; i++) { run(50); } };
  run(1000);
  /* waitStable runs the model forward instead of waiting on the clock */
  const ctx = {
    scale: sc, ident: () => ({ serial: 'WS60-26-000141', model: 'WS-60', software: '1.0.0', type: 'WS-60' }),
    waitStable: async ms => { const end = sc.time + ms; while (!sc.stable && sc.time < end) { run(50); } return sc.stable; },
    apply: p => { for (const [k, v] of Object.entries(p)) { if (v === undefined) { continue; } if (typeof v === 'number' && !(v >= 0)) { throw new Error('bad'); } s[k] = v; } },
    stableTimeoutMs: 3000
  };
  const cmd = async line => (await sicsCommand(ctx, line)).lines;
  return { s, sc, run, settle, ctx, cmd };
}

/* ── MT-SICS ── */

test('MT-SICS parser: known commands, quoted text, ES for unknown or lowercase, ET for bad bytes or long lines', () => {
  assert.deepEqual(parseSics('S'), { ok: true, cmd: 'S', args: [] });
  assert.deepEqual(parseSics('D "FILL 25 kg"'), { ok: true, cmd: 'D', args: ['FILL 25 kg'] });
  assert.deepEqual(parseSics('TA 1.20 kg'), { ok: true, cmd: 'TA', args: ['1.20', 'kg'] });
  assert.deepEqual(parseSics('XYZ'), { ok: false, error: 'ES' });
  assert.deepEqual(parseSics('s'), { ok: false, error: 'ES' });
  assert.deepEqual(parseSics('S\u0001'), { ok: false, error: 'ET' });
  assert.deepEqual(parseSics('D "' + 'x'.repeat(300) + '"'), { ok: false, error: 'ET' });
  assert.equal(weightLine('S', 'S', '12.34', 'kg'), 'S S      12.34 kg');
  assert.equal(weightLine('S', 'D', '-0.05', 'kg'), 'S D      -0.05 kg');
});

test('MT-SICS weights: S waits for stable, SI answers at once (S / D), + and - out of range', async () => {
  const { sc, run, settle, cmd } = rig();
  assert.deepEqual(await cmd('SI'), ['S S       0.00 kg']);
  sc.addLoad(12.34); run(100);
  assert.deepEqual(await cmd('SI'), [(await cmd('SI'))[0]]);
  assert.match((await cmd('SI'))[0], /^S D {1,}\d+\.\d\d kg$/);
  assert.deepEqual(await cmd('S'), ['S S      12.34 kg']);
  sc.addLoad(50); settle();
  assert.deepEqual(await cmd('S'), ['S +']);
  assert.deepEqual(await cmd('SI'), ['S +']);
  sc.unload(); settle();
  sc.addLoad(0.5); settle(); await cmd('Z'); sc.unload(); settle();
  assert.deepEqual(await cmd('SI'), ['S -']);
});

test('MT-SICS zero and tare: Z, ZI, T, TI, TA, TAC', async () => {
  const { sc, settle, cmd } = rig();
  sc.addLoad(0.3); settle();
  assert.deepEqual(await cmd('Z'), ['Z A']);
  assert.deepEqual(await cmd('S'), ['S S       0.00 kg']);
  sc.addLoad(5); settle();
  assert.deepEqual(await cmd('Z'), ['Z +']);
  assert.deepEqual(await cmd('T'), ['T S       5.00 kg']);
  assert.deepEqual(await cmd('S'), ['S S       0.00 kg'], 'net after tare');
  assert.deepEqual(await cmd('TA'), ['TA A       5.00 kg']);
  assert.deepEqual(await cmd('TA 1.2 kg'), ['TA A       1.20 kg']);
  assert.deepEqual(await cmd('S'), ['S S       3.80 kg']);
  assert.deepEqual(await cmd('TA 2 lb'), ['TA A       2.00 lb'], 'preset tare in lb, answered in lb');
  assert.deepEqual(await cmd('TA 99 kg'), ['TA +']);
  assert.deepEqual(await cmd('TA x kg'), ['EL']);
  assert.deepEqual(await cmd('TAC'), ['TAC A']);
  assert.deepEqual(await cmd('S'), ['S S       5.00 kg']);
  sc.addLoad(1);
  assert.match((await cmd('TI'))[0], /^TI D +\d+\.\d\d kg$/);
  assert.match((await cmd('ZI'))[0], /^ZI [+]$/, 'ZI outside the zero range');
});

test('MT-SICS identification, D, DY, M21, SU / SIU and EL / ES', async () => {
  const { s, sc, settle, cmd } = rig();
  assert.deepEqual(await cmd('@'), ['I4 A "WS60-26-000141"']);
  assert.deepEqual(await cmd('I4'), ['I4 A "WS60-26-000141"']);
  assert.deepEqual(await cmd('I3'), ['I3 A "1.0.0"']);
  assert.deepEqual(await cmd('I2'), ['I2 A "WS-60 60.00 kg"']);
  assert.match((await cmd('I1'))[0], /^I1 A "012"/);
  const i0 = await cmd('I0');
  assert.equal(i0.length, COMMANDS.length);
  assert.equal(i0[0], 'I0 B 0 "@"');
  assert.match(i0[i0.length - 1], /^I0 A 2 "SU"$/);
  assert.deepEqual(await cmd('D "FILL"'), ['D A']);
  assert.equal(sc.status().display, 'FILL');
  assert.deepEqual(await cmd('DW'), ['DW A']);
  assert.deepEqual(await cmd('DY'), ['DY A 25.00 kg 0.05 kg 0.05 kg']);
  assert.deepEqual(await cmd('DY 20 kg 0.1 kg 0.2 kg'), ['DY A']);
  assert.deepEqual([s.targetKg, s.tolPlus, s.tolMinus, s.tolMode], [20, 0.1, 0.2, 'weight']);
  assert.deepEqual(await cmd('DY 20 kg 1 % 1 %'), ['DY A']);
  assert.deepEqual(await cmd('DY'), ['DY A 20.00 kg 1 % 1 %']);
  assert.deepEqual(await cmd('DY 20 kg 1 % 0.1 kg'), ['EL'], 'mixed tolerance units');
  /* the unit codes of the MT-SICS manual: 0 g, 1 kg, 2 t, 7 lb, 8 oz, 26 piece */
  assert.deepEqual(await cmd('M21'), ['M21 B 0 1', 'M21 A 1 1']);
  assert.deepEqual(await cmd('M21 1 7'), ['M21 A']);
  assert.deepEqual(await cmd('M21 1'), ['M21 A 1 7']);
  assert.equal(s.unit, 'lb');
  sc.addLoad(10); settle();
  assert.deepEqual(await cmd('SU'), ['SU S      22.04 lb']);
  assert.deepEqual(await cmd('S'), ['S S      10.00 kg'], 'S stays in the host unit');
  assert.deepEqual(await cmd('SIU'), ['SU S      22.04 lb']);
  for (const bad of ['M21 1 5', 'M21 1 kg', 'M21 2 1', 'M21 1 1 1']) { assert.deepEqual(await cmd(bad), ['M21 L'], bad); }
  assert.deepEqual(await cmd('M21 1 26'), ['M21 A'], 'the custom unit counts pieces');
  assert.deepEqual(await cmd('SU'), ['SU S        200 pcs']);
  assert.deepEqual(await cmd('S 1'), ['EL']);
  assert.deepEqual(await cmd('PRINT'), ['ES']);
  const r = await sicsCommand(rig().ctx, 'SIR');
  assert.equal(r.repeat, true);
});

/* ── continuous weight output ── */

test('continuous frame: 12.34 kg gross stable, checksum, by hand', () => {
  const f = encodeFrame({ weight: 12.34, tare: 0, step: 0.01, unit: 'kg', net: false, motion: false, outOfRange: false, zeroNotCaptured: false, checksum: true });
  /* STX, SWA 0x2C (bit 5, build x1 = 01, dp 100 = XXXX.XX), SWB 0x30 (bit 5, kg), SWC 0x20, 001234, 000000, CR;
     sum = 2 + 44 + 48 + 32 + 298 + 288 + 13 = 725; 725 & 0x7F = 85; -85 & 0x7F = 43 = 0x2B */
  assert.deepEqual([...f], [0x02, 0x2c, 0x30, 0x20, 0x30, 0x30, 0x31, 0x32, 0x33, 0x34, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x0d, 0x2b]);
  assert.equal(checksum(f.subarray(0, 17)), 0x2b);
  assert.equal([...f].reduce((a, b) => a + b, 0) & 0x7f, 0);
});

test('continuous frame: -2.50 lb net in motion, tare 1.20 lb, d = 0.02, by hand', () => {
  const f = encodeFrame({ weight: -2.5, tare: 1.2, step: 0.02, unit: 'lb', net: true, motion: true, outOfRange: false, zeroNotCaptured: false, checksum: true });
  /* SWA 0x34 (build x2 = 10, dp 100), SWB 0x2B (net, negative, motion; lb), SWC 0x20; 000250 000120;
     sum 2 + 52 + 43 + 32 + 295 + 291 + 13 = 728; 728 & 0x7F = 88; checksum 40 = 0x28 */
  assert.deepEqual([...f], [0x02, 0x34, 0x2b, 0x20, ...Buffer.from('000250000120'), 0x0d, 0x28]);
  const d = decodeFrame(f);
  assert.deepEqual([d.weight, d.tare, d.net, d.negative, d.motion, d.kg, d.checksumOk, d.fixedBits], [-2.5, 1.2, true, true, true, false, true, true]);
});

test('continuous frame: grams (XXXXX0), out of range, zero not captured, print request, expand, no checksum', () => {
  const f = encodeFrame({ weight: 12340, tare: 0, step: 10, unit: 'g', net: false, motion: false, outOfRange: true, zeroNotCaptured: true, printRequest: true, expand: true, checksum: false });
  assert.equal(f.length, 17);
  assert.equal(f[1], 0x29, 'SWA: build x1, dp 001');
  assert.equal(f[2], 0x20 | 0x04 | 0x10 | 0x40, 'SWB: out of range, kg (metric), zero not captured');
  assert.equal(f[3], 0x20 | 0x01 | 0x08 | 0x10, 'SWC: g, print request, expand x10');
  assert.equal(f.toString('ascii', 4, 10), '012340');
  assert.equal(statusA(0.5), 0x20 | (3 << 3) | 3, 'x5 build, one decimal');
  assert.equal(statusA(0.00001), 0x20 | (1 << 3) | 7);
  assert.equal(statusB({ net: false, weight: 0, step: 0.01, outOfRange: false, motion: false, unit: 'oz', zeroNotCaptured: false }), 0x20);
  assert.equal(statusC({ unit: 't' }), 0x22);
  assert.equal(statusC({ unit: 'oz' }), 0x23);
  assert.equal(statusC({ unit: 'custom' }), 0x27);
  assert.equal(digits6(1234567, 1), '999999');
});

/* ── shared data ── */

function session(over = {}) {
  const r = rig(over);
  const out = [];
  let closed = false;
  const ss = createSession({ scale: r.sc, apply: r.ctx.apply, send: l => out.push(l), close: () => { closed = true; } });
  const say = line => { const n = out.length; ss.handle(line); return out.slice(n); };
  return { ...r, ss, out, say, closed: () => closed };
}

test('shared data: read one or more fields, units, errors, sequence numbers', () => {
  const { sc, settle, say } = session();
  sc.addLoad(12.34); settle();
  assert.deepEqual(say('read wt0101'), ['00R001~12.34~kg~']);
  assert.deepEqual(say('r wt0102 wt0103'), ['00R002~12.34~kg~kg~~']);
  assert.deepEqual(say('read sp0105 sp0111 sp0113'), ['00R003~25.00~kg~0.05~kg~0~~']);
  assert.deepEqual(say('read st0101 st0107 st0108'), ['00R004~0~~0~~0~~']);
  assert.deepEqual(say('read ce0126 ce0127'), ['00R005~1~d~0.3~s~']);
  assert.deepEqual(say('read xx9999'), ['99R006~unknown field xx9999~']);
  assert.deepEqual(say('frobnicate'), ['99R007~unknown command frobnicate~']);
  assert.deepEqual(say('noop'), ['00R008~~']);
  assert.match(say('help')[0], /^00R009~user pass read/);
  assert.equal(FIELDS.length, 22);
});

test('shared data: writes to sp and ce change the live scale; wt and st are read-only', () => {
  const { s, sc, settle, say } = session();
  assert.deepEqual(say('write sp0105=20.5 sp0111=0.1'), ['00R001~OK~']);
  assert.deepEqual([s.targetKg, s.tolPlus], [20.5, 0.1]);
  assert.deepEqual(say('w sp0109 0.3'), ['00R002~OK~']);
  assert.equal(s.spillKg, 0.3);
  assert.deepEqual(say('write ce0126=3 ce0127=1.5'), ['00R003~OK~']);
  assert.deepEqual([s.motionBandD, s.motionPeriodS], [3, 1.5]);
  assert.deepEqual(say('write sp0113=1'), ['00R004~OK~']);
  assert.equal(s.tolMode, 'percent');
  assert.deepEqual(say('read sp0111'), ['00R005~0.1~%~']);
  assert.deepEqual(say('write sp0111=0.2 sp0113=0'), ['00R006~OK~']);
  assert.deepEqual([s.tolMode, s.tolPlus], ['weight', 0.2]);
  s.unit = 'lb';
  assert.deepEqual(say('write sp0111=2 sp0113=1'), ['00R007~OK~'], 'the tolerance is read in the mode of the same write');
  assert.deepEqual([s.tolMode, s.tolPlus], ['percent', 2]);
  s.unit = 'kg';
  assert.deepEqual(say('write wt0101=5'), ['99R008~wt0101 is read-only~']);
  assert.deepEqual(say('write ce0127=99'), ['99R009~ce0127: motion period is 0.1 to 10 s~']);
  assert.deepEqual(say('write sp0105=abc'), ['99R010~sp0105: abc is not a weight >= 0~']);
  s.unit = 'lb';
  say('write sp0113=0');
  assert.deepEqual(say('write sp0105=50'), ['00R012~OK~'], 'in the display unit, lb');
  assert.ok(Math.abs(s.targetKg - 22.6796185) < 1e-9);
  s.unit = 'kg';
  sc.addLoad(22.68); settle();
  assert.equal(sc.status().latched, true);
  assert.deepEqual(say('write sp0107=1'), ['00R013~OK~']);
  assert.equal(sc.status().latched, false, 'latch reset');
});

test('shared data: callback sends the current values, then every change; xcallback stops it', () => {
  const { sc, settle, say, ss, out } = session();
  assert.deepEqual(say('callback st0102 wt0102'), ['00R001~OK~', '00C002~st0102=0^wt0102=0.00']);
  ss.poll();
  assert.equal(out.length, 2, 'nothing changed');
  sc.addLoad(25); settle();
  ss.poll();
  assert.deepEqual(out.slice(2), ['00C003~st0102=1^wt0102=25.00'], 'the produce latch and the weight in one callback');
  assert.deepEqual(say('xcallback'), ['00R004~OK~']);
  sc.unload(); settle(); ss.poll();
  assert.equal(out.length, 4);
});

test('shared data: login when a user is set; quit closes', () => {
  const { say, closed } = session({ sharedUser: 'admin', sharedPass: 'scale' });
  assert.deepEqual(say('read wt0101'), ['99R001~not logged in~']);
  say('user admin');
  assert.deepEqual(say('pass wrong'), ['99R003~access denied~']);
  say('user admin');
  assert.deepEqual(say('pass scale'), ['00R005~Access OK~']);
  assert.deepEqual(say('read wt0103'), ['00R006~kg~~']);
  assert.deepEqual(say('quit'), ['00R007~bye~']);
  assert.equal(closed(), true);
});
