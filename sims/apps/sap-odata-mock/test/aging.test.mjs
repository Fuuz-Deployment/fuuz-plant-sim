/* Aging (src/aging.ts): service/mockdata.json records the day data/ was made, and the server serves the data with every
 * /Date(ms)/ moved by the days since then. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { start, SERVICE_PATH } from '../src/server.ts';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { ageDays, madeOn, shiftDates, agedCopy, sweepStaleCopies, COPY_PREFIX } from '../src/aging.ts';
import { Store } from '@fuuz-sims/sap-ecc/src/ecc/store.ts';
import { seed } from '@fuuz-sims/sap-ecc/src/ecc/seed.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, '..', 'data');
const MADE = path.join(HERE, '..', 'service', 'mockdata.json');
const DAY = 864e5;
const FULL = 'Basic ' + Buffer.from('RFC_FUUZ:Fuuz-Sim-1').toString('base64');
const ms = v => +/\/Date\((-?\d+)/.exec(v)[1];
const orders = () => JSON.parse(fs.readFileSync(path.join(DATA, 'ProductionOrderSet.json'), 'utf8'));

test('service/mockdata.json names the day the committed data was made (the ECC seed of that day has the same dates)', () => {
  const made = madeOn(MADE);
  assert.match(made, /^\d{4}-\d{2}-\d{2}$/);
  const [y, m, d] = made.split('-').map(Number);
  const store = new Store(':memory:');
  try {
    seed(store, { now: new Date(y, m - 1, d, 12) });
    for (const o of orders()) {
      const k = store.rows('AFKO').get(o.OrderNumber.padStart(12, '0'));
      assert.ok(k, o.OrderNumber);
      assert.equal(ms(o.StartDate), Date.UTC(+k.GSTRP.slice(0, 4), +k.GSTRP.slice(4, 6) - 1, +k.GSTRP.slice(6, 8)), `${o.OrderNumber} start`);
    }
  } finally { store.close(); }
  assert.ok(!fs.readdirSync(DATA).includes('mockdata.json'), 'the record is not in data/');
});

test('shiftDates moves every /Date(ms)/ by whole days; ageDays counts UTC days', () => {
  assert.equal(shiftDates('{"a":"/Date(0)/","b":"/Date(86400000+0100)/","c":null,"d":"x"}', 2), `{"a":"/Date(${2 * DAY})/","b":"/Date(${3 * DAY}+0100)/","c":null,"d":"x"}`);
  assert.equal(shiftDates('"/Date(5)/"', 0), '"/Date(5)/"');
  assert.equal(ageDays('2026-12-12', Date.UTC(2026, 11, 12, 23, 59)), 0);
  assert.equal(ageDays('2026-12-12', Date.UTC(2027, 0, 1, 0, 1)), 20);
  assert.equal(ageDays('', Date.now()), 0);
});

test('a fixed clock N days after madeOn: the served dates are N days later; age: false serves them as committed', async () => {
  const made = madeOn(MADE);
  const n = 100;
  const now = Date.parse(made + 'T12:00:00Z') + n * DAY;
  const committed = orders();
  const get = async (s, p) => { const r = await fetch(`http://127.0.0.1:${s.port}${SERVICE_PATH}${p}`, { headers: { authorization: FULL, accept: 'application/json' } }); assert.equal(r.status, 200); return (await r.json()).d; };
  const s = await start({ port: 0, host: '127.0.0.1', clock: () => now });
  try {
    assert.equal(s.agedDays, n);
    const root = await (await fetch(`http://127.0.0.1:${s.port}/`)).json();
    assert.equal(root.agedDays, n);
    assert.equal(root.dataMadeOn, made);
    const all = await get(s, '/ProductionOrderSet?$format=json');
    assert.equal(all.results.length, committed.length);
    for (const o of committed) {
      const a = all.results.find(x => x.OrderNumber === o.OrderNumber);
      assert.equal(ms(a.StartDate), ms(o.StartDate) + n * DAY, `${o.OrderNumber} start`);
      assert.equal(ms(a.FinishDate), ms(o.FinishDate) + n * DAY, `${o.OrderNumber} finish`);
    }
    const op = (await get(s, "/ProductionOrderSet('1000000')?$format=json&$expand=Operations")).Operations.results[0];
    const committedOp = JSON.parse(fs.readFileSync(path.join(DATA, 'OperationSet.json'), 'utf8')).find(x => x.OrderNumber === '1000000' && x.OperationNumber === op.OperationNumber);
    assert.equal(ms(op.ScheduledStart), ms(committedOp.ScheduledStart) + n * DAY);
  } finally { await s.stop(); }
  assert.deepEqual(orders(), committed, 'data/ itself is not changed');
  const u = await start({ port: 0, host: '127.0.0.1', clock: () => now, age: false });
  try {
    assert.equal(u.agedDays, 0);
    const one = await get(u, "/ProductionOrderSet('1000000')?$format=json");
    assert.equal(one.StartDate, committed.find(o => o.OrderNumber === '1000000').StartDate);
  } finally { await u.stop(); }
});

test('aged copies: removed on remove(); a killed run\'s copy is swept on the next start; live, unmarked and user folders are kept', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sap-odata-aging-'));
  try {
    const data = path.join(tmp, 'user-data');                    /* a data folder a user configured: only read */
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, 'OrderSet.json'), '[{"d":"/Date(0)/"}]');
    const c = agedCopy(data, 1, tmp);
    assert.ok(path.basename(c.root).startsWith(COPY_PREFIX) && c.dir === path.join(c.root, 'data'));
    assert.equal(fs.readFileSync(path.join(c.dir, 'OrderSet.json'), 'utf8'), '[{"d":"/Date(86400000)/"}]');
    c.remove();
    assert.equal(fs.existsSync(c.root), false, 'remove() takes the copy away');
    /* a run that was killed: its copy names a pid that is gone */
    const dead = await new Promise(res => { const p = spawn(process.execPath, ['-e', '0']); p.on('exit', () => res(p.pid)); });
    const killed = agedCopy(data, 1, tmp);
    fs.writeFileSync(path.join(killed.root, 'owner.json'), JSON.stringify({ pid: dead }));
    const live = agedCopy(data, 1, tmp);                          /* this process: running */
    const old = fs.mkdtempSync(path.join(tmp, COPY_PREFIX));      /* an older version's copy: no owner.json */
    const other = fs.mkdtempSync(path.join(tmp, 'something-else-'));
    fs.writeFileSync(path.join(other, 'owner.json'), JSON.stringify({ pid: dead }));
    assert.deepEqual(sweepStaleCopies(tmp, pid => pid !== dead), [killed.root]);
    for (const d of [live.root, old, other, data]) { assert.ok(fs.existsSync(d), d + ' kept'); }
    assert.deepEqual(sweepStaleCopies(tmp), [], 'nothing more to sweep (the real pid check: this process is alive)');
    live.remove();
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the server removes its aged copy on stop', async () => {
  /* this process's copies only (other test files run in parallel processes) */
  const ours = () => fs.readdirSync(os.tmpdir()).filter(n => { if (!n.startsWith(COPY_PREFIX)) { return false; } try { return JSON.parse(fs.readFileSync(path.join(os.tmpdir(), n, 'owner.json'), 'utf8')).pid === process.pid; } catch { return false; } });
  const before = new Set(ours());
  const s = await start({ port: 0, host: '127.0.0.1', clock: () => Date.parse('2030-01-01T00:00:00Z') });
  const mine = ours().filter(n => !before.has(n));
  assert.ok(s.agedDays > 0 && mine.length >= 1, 'a copy while it runs');
  await s.stop();
  for (const n of mine) { assert.equal(fs.existsSync(path.join(os.tmpdir(), n)), false, n + ' removed'); }
});
