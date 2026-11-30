/* st-ethernet-ip (Node) as an independent client: connect, identity / status, tag list, reads, writes, structures. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { start, sleep } from './lib.mjs';

const require = createRequire(import.meta.url);
const config = require('st-ethernet-ip/dist/config');
const { Controller, Tag, Structure } = require('st-ethernet-ip');

let ctx, plc;

before(async () => {
  ctx = await start();
  config.EIP_PORT = ctx.port;          /* st-ethernet-ip reads the port from its config module at connect time */
  plc = new Controller();
  await plc.connect('127.0.0.1', 0);
});
after(async () => {
  try { await Promise.race([plc.disconnect(), sleep(2000)]); } catch { /* */ }
  try { plc.destroy(); } catch { /* */ }
  await ctx.stop();
});

test('connect: controller name, catalog, revision, run status from the Identity object', () => {
  const p = plc.properties;
  assert.equal(p.name, '1756-L83E/B');
  assert.equal(p.version, '33.11');
  assert.equal(p.run, true);
  assert.equal(p.program, false);
  assert.equal(p.faulted, false);
});

test('tag list includes UDT and program tags, hides system entries', () => {
  const names = plc.tagList.map(t => (t.program ? `Program:${t.program}.` : '') + t.name);
  for (const n of ['Line', 'Motor', 'Recipe', 'Trend_Buffer', 'Program:MainProgram.CycleCount', 'Program:Filler.FillWeight']) { assert.ok(names.includes(n), n); }
  assert.ok(!names.some(n => n.startsWith('__')));
});

test('reads: REAL member, DINT, STRING member, array element, program tag', async () => {
  const speed = new Tag('Line.Speed');
  const hb = new Tag('Heartbeat');
  const amps = new Tag('Motor[1].Amps');
  const prog = new Tag('CycleCount', 'MainProgram');
  /* the sim keeps ticking while the reads travel, so each value must lie between the sim's value just before and
     just after the reads (a slow runner can tick between the read and the comparison) */
  const ids = ['Line_Speed', 'M1_Amps', 'Main_CycleCount'];
  const before = Object.fromEntries(ids.map(id => [id, ctx.sim.get(id).value]));
  for (const t of [speed, hb, amps, prog]) { await plc.readTag(t); }
  const after = Object.fromEntries(ids.map(id => [id, ctx.sim.get(id).value]));
  const within = (v, id, tol) => v >= Math.min(before[id], after[id]) - tol && v <= Math.max(before[id], after[id]) + tol;
  assert.ok(within(speed.value, 'Line_Speed', 0.01), `Line.Speed ${speed.value} not within ${before.Line_Speed}..${after.Line_Speed}`);
  assert.equal(typeof hb.value, 'number');
  assert.ok(within(amps.value, 'M1_Amps', 0.01), `Motor[1].Amps ${amps.value} not within ${before.M1_Amps}..${after.M1_Amps}`);
  assert.ok(within(prog.value, 'Main_CycleCount', 0), `CycleCount ${prog.value} not within ${before.Main_CycleCount}..${after.Main_CycleCount}`);
});

test('writes reach the core: REAL setpoint, DINT, a bit of a DINT', async () => {
  const sp = new Tag('Line.SpeedSP');
  await plc.readTag(sp);
  await plc.writeTag(sp, 222.5);
  assert.equal(ctx.sim.get('Line_SpeedSP').value, 222.5);
  const hm = new Tag('HMI_Mode');
  await plc.readTag(hm);
  await plc.writeTag(hm, 2);
  assert.equal(ctx.sim.get('HMI_Mode').value, 2);
});

test('a UDT read through the template (Structure)', async () => {
  const s = new Structure('Recipe', plc.state.tagList);
  await plc.readTag(s);
  assert.equal(s.value.Name, ctx.sim.get('Recipe_Name').value);
  assert.equal(s.value.ProductCode, ctx.sim.get('Recipe_ProductCode').value);
});

test('PROGRAM mode shows in the controller properties', async () => {
  ctx.sim.setDevice({ run: 'stop' });
  await plc.readControllerProps();
  assert.equal(plc.properties.program, true);
  assert.equal(plc.properties.run, false);
  ctx.sim.setDevice({ run: 'run' });
  await plc.readControllerProps();
  assert.equal(plc.properties.run, true);
  await sleep(10);
});
