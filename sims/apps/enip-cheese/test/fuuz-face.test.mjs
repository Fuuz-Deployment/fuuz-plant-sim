/*
 * The Fuuz face over the real protocol with st-ethernet-ip (the library the Fuuz ethernetIpPlc
 * driver is built on): every row of README "## Fuuz subscriptions" is read with exactly its
 * tag / type / scope and compared with the core. Plus identity, tag list, writes and PROGRAM mode.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { start, sleep, fuuzRows, logixString } from './lib.mjs';

const require = createRequire(import.meta.url);
const config = require('st-ethernet-ip/dist/config');
const { Controller, Tag } = require('st-ethernet-ip');

let ctx, plc;
const rows = fuuzRows();
/* README type → the type name st-ethernet-ip reports for the tag (Logix STRING is a structure) */
const WIRE = { BOOL: 'BOOL', SINT: 'SINT', INT: 'INT', DINT: 'DINT', REAL: 'REAL', STRING: 'STRUCT' };

before(async () => {
  ctx = await start({ timeFactor: 1 });
  config.EIP_PORT = ctx.port;
  plc = new Controller();
  await plc.connect('127.0.0.1', 0);
});
after(async () => {
  try { await Promise.race([plc.disconnect(), sleep(2000)]); } catch { /* */ }
  try { plc.destroy(); } catch { /* */ }
  await ctx.stop();
});

test('the README Fuuz table has 14-18 unique scalar points', () => {
  assert.ok(rows.length >= 14 && rows.length <= 18, `${rows.length} rows`);
  assert.equal(new Set(rows.map(r => r.key)).size, rows.length);
  for (const r of rows) {
    assert.match(r.key, /^[A-Za-z][A-Za-z0-9_]*$/);
    assert.ok(!r.tag.includes('['), `${r.key}: no array index`);
    assert.ok(WIRE[r.type], `${r.key}: type ${r.type}`);
  }
});

test('identity: 1756-L85E/B rev 35.11 in Run', () => {
  const p = plc.properties;
  assert.equal(p.name, '1756-L85E/B');
  assert.equal(p.version, '35.11');
  assert.equal(p.run, true);
  assert.equal(p.faulted, false);
});

test('tag list: the UDT tags and the program tags', () => {
  const names = plc.tagList.map(t => (t.program ? `Program:${t.program}.` : '') + t.name);
  for (const n of ['Bay1', 'Silo4', 'HTST', 'Vat1', 'Vat6', 'Cheddar', 'Mozz', 'Brine', 'Room3', 'Pkg', 'Plant', 'HMI', 'Program:Reception.RawMilk_L', 'Program:Vats.FillsEnabled', 'Program:Packaging.ShiftGood']) {
    assert.ok(names.includes(n), n);
  }
});

test('every Fuuz point reads with its tag, type and scope and matches the core', async () => {
  const byPath = new Map(ctx.sim.tags().filter(t => !t.address?.internal).map(t => [t.address.tagPath, t]));
  for (const r of rows) {
    const tag = new Tag(r.tag, r.scope);
    await plc.readTag(tag);
    const path = r.scope ? `Program:${r.scope}.${r.tag}` : r.tag;
    const core = byPath.get(path);
    assert.ok(core, `${r.key}: ${path} is a core tag`);
    assert.equal(tag.type, WIRE[r.type], `${r.key}: wire type`);
    const now = ctx.sim.get(core.id).value;
    if (r.type === 'STRING') { assert.equal(logixString(tag.value), now, r.key); }
    else if (r.type === 'REAL') { assert.ok(Math.abs(tag.value - now) <= Math.max(0.05, Math.abs(now) * 0.002), `${r.key}: ${tag.value} vs ${now}`); }
    else if (r.type === 'BOOL') { assert.equal(!!tag.value, !!now, r.key); }
    else { assert.ok(Math.abs(tag.value - now) <= 2, `${r.key}: ${tag.value} vs ${now}`); }
  }
});

test('values move: the batch id and phase text are plausible, heartbeat counts', async () => {
  const b = new Tag('Vat1.BatchID');
  await plc.readTag(b);
  assert.match(logixString(b.value), /^CH-\d{6}-V1-\d{2}$/);
  const hb = new Tag('Plant.Heartbeat');
  await plc.readTag(hb);
  const a = hb.value;
  await sleep(1300);
  await plc.readTag(hb);
  assert.ok(hb.value > a);
});

test('writes: a REAL setpoint and an HMI DINT command reach the plant logic', async () => {
  const sp = new Tag('Pkg.SpeedSP');
  await plc.readTag(sp);
  await plc.writeTag(sp, 3.2);
  assert.equal(Math.round(ctx.sim.get('Pkg_SpeedSP').value * 10) / 10, 3.2);
  const hold = new Tag('HMI.VatHold');
  await plc.readTag(hold);
  await plc.writeTag(hold, 2);
  await ctx.until(() => ctx.v('Vat2_Held'), 3000, 'vat 2 held');
  assert.equal(ctx.v('Vat2_PhaseText'), 'Held');
  await ctx.until(() => ctx.v('HMI_VatHold') === 0, 2000, 'HMI.VatHold reset');
  const res = new Tag('HMI.VatResume');
  await plc.readTag(res);
  await plc.writeTag(res, 2);
  await ctx.until(() => !ctx.v('Vat2_Held'), 3000, 'vat 2 resumed');
});

test('pallet label posting over EtherNet/IP: Request rises with the context, Ack clears it', async () => {
  const pre = ctx.sim.postings.view('PkgPalletLabel');
  ctx.sim.write('PkgPost_EveryN', 2, 'client');
  /* two more good blocks than the posting has counted so far */
  ctx.sim.write('Pkg_GoodCount', pre.count - pre.sinceLast + 2, 'ui');
  await ctx.until(() => ctx.v('PkgPost_Request') === true, 3000, 'PkgPost.Request');
  const read = async p => { const t = new Tag(p); await plc.readTag(t); return t.value; };
  assert.equal(await read('PkgPost.Request'), true);
  assert.equal(await read('PkgPost.Blocks'), 2);
  assert.equal(Math.round(await read('PkgPost.NetWeight') * 10) / 10, 36.6);
  assert.equal(logixString(await read('PkgPost.Product')), 'CHEDDAR 40LB BLOCK');
  const seq = await read('PkgPost.Seq');
  assert.ok(seq >= 1);
  const ack = new Tag('PkgPost.Ack');
  await plc.readTag(ack);
  await plc.writeTag(ack, true);
  await ctx.until(() => ctx.v('PkgPost_Request') === false && ctx.v('PkgPost_Ack') === false, 3000, 'request and ack cleared');
  assert.equal(ctx.sim.postings.history.find(h => h.seq === seq).state, 'acked');
  ctx.sim.write('PkgPost_EveryN', 0, 'client');
});

test('a write to a read-only process value is overwritten by the logic', async () => {
  const t = new Tag('Plant.YieldPct');
  await plc.readTag(t);
  const was = t.value;
  await plc.writeTag(t, 55);
  await plc.readTag(t);
  assert.ok(Math.abs(t.value - was) < 0.5);
});

test('major-fault scenario: the controller shows faulted, then runs again', async () => {
  ctx.sim.runScenario('major-fault');
  await plc.readControllerProps();
  assert.equal(plc.properties.faulted, true);
  ctx.sim.clearAlarm('MAJOR_FAULT_T04_C20');
  ctx.sim.stopScenario('major-fault');
  await plc.readControllerProps();
  assert.equal(plc.properties.faulted, false);
  assert.equal(plc.properties.run, true);
});
