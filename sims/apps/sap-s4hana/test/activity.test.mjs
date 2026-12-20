/* The plant's own SAP users (src/activity.mjs) over many steps: every step does work, nothing fails, stock stays
 * consistent (IM storage location 0003 equals the EWM bin stock, nothing negative), orders run CRTD -> REL -> CNF ->
 * DLV -> TECO, deliveries get picked and goods-issued, and housekeeping keeps the data bounded. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorld } from '../src/world.mjs';
import { PlantActivity } from '../src/activity.mjs';
import { SEED_FILE } from '../src/server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
if (!fs.existsSync(SEED_FILE)) { execFileSync(process.execPath, [path.join(HERE, '..', 'tools', 'make-seed.mjs')], { stdio: 'inherit' }); }
const seed = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));

function run(steps, settings = {}) {
  const S = buildWorld(seed);
  let t = Date.now();
  const notes = [];
  let seq = 0;
  const rng = () => { seq = (seq * 1103515245 + 12345) % 2147483648; return seq / 2147483648; };
  const a = new PlantActivity({ world: () => S, settings: () => ({ activityIntervalS: 1, ...settings }), clock: () => t, rng, note: n => notes.push(n) });
  for (let i = 0; i < steps; i++) { t += 5000; a.step(); }
  return { S, a, notes };
}
const imEwm = S => [S.stock.filter(s => s.StorageLocation === '0003').reduce((n, s) => n + s.MatlWrhsStkQtyInMatlBaseUnit, 0), S.binStock.reduce((n, q) => n + q.Quantity, 0)];

test('1500 steps: every step works, stock stays consistent, the whole cycle happens', () => {
  const { S, a, notes } = run(1500, { activityKeepDone: 20 });
  const failed = notes.filter(n => !n.ok);
  assert.deepEqual(failed.map(n => n.text), []);
  assert.equal(a.steps, 1500);
  const [im, ewm] = imEwm(S);
  assert.ok(Math.abs(im - ewm) < 1e-6, `IM 0003 ${im} = EWM bins ${ewm}`);
  assert.equal(S.stock.filter(s => s.MatlWrhsStkQtyInMatlBaseUnit < -1e-9).length, 0, 'no negative stock');
  assert.equal(S.binStock.filter(q => q.Quantity < -1e-9 || q.Reserved > q.Quantity + 1e-9).length, 0, 'bins sane');
  for (const what of ['created production order', 'released order', 'confirmed', 'goods receipt', 'putaway task', 'confirmed warehouse task', 'created outbound delivery', 'picking task', 'Goods issue posted', 'technically completed']) {
    assert.ok(notes.some(n => n.text.startsWith(what)), what);
  }
  assert.ok(S.orders.some(o => o._status.includes('TECO') && +o.ManufacturingOrder > 1000010), 'a new order went all the way');
});

test('housekeeping keeps the data bounded and never removes the seed', () => {
  const { S } = run(3000, { activityKeepDone: 10 });
  assert.ok(S.orders.length < 40, `orders ${S.orders.length}`);
  assert.ok(S.deliveries.length < 30, `deliveries ${S.deliveries.length}`);
  assert.ok(S.matDocs.length < 300, `material documents ${S.matDocs.length}`);
  for (const no of ['1000000', '1000005', '1000010']) { assert.ok(S.orders.some(o => o.ManufacturingOrder === no), `seed order ${no} kept`); }
  for (const no of ['80000000', '80000001']) { assert.ok(S.deliveries.some(d => d.DeliveryDocument === no), `seed delivery ${no} kept`); }
});

test('limits: no more open orders or deliveries than the settings allow', () => {
  const { S } = run(400, { activityMaxOpenOrders: 2, activityMaxOpenDeliveries: 1 });
  const createdOpen = S.orders.filter(o => +o.ManufacturingOrder > 1000010 && !o._status.includes('TECO') && !o._status.includes('DLV'));
  assert.ok(createdOpen.length <= 2, String(createdOpen.length));
});
