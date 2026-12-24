/* the feeder's writes: the startup event (only when the events table has no tag column yet, with every column) and an interrupted backfill */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureEventColumns, fill, loadCatalog } from '../src/feeder.ts';
import { createModel, minuteOf, MINUTE } from '../src/model.ts';
import { DB } from '../src/schema.ts';

const fake = (error) => {
  const writes = [];
  return { writes, query: async () => { if (error) { throw new Error(error); } return []; }, write: async (db, lines) => { writes.push([db, ...lines]); } };
};

test('a fresh database (no events table, or no tag column): one startup row with every column', async () => {
  for (const err of ['HTTP 500: Schema error: No field named tag. Valid fields are events.asset, events.kind', 'HTTP 500: table \'events\' not found']) {
    const idb = fake(err);
    assert.equal(await ensureEventColumns(idb, Date.parse('2026-12-20T00:00:00Z')), true);
    assert.equal(idb.writes.length, 1);
    const [db, line] = idb.writes[0];
    assert.equal(db, DB);
    assert.match(line, /^events,site=HISTORIAN,asset=historian,tag=startup,kind=system,state=START /);
    for (const f of ['code=', 'severity=0i', 'message=', 'value=0', 'source="system"']) { assert.ok(line.includes(f), f); }
    assert.ok(line.endsWith(' ' + Date.parse('2026-12-20T00:00:00Z') + '000000'));
  }
});

test('a backfill cut off between requests leaves no hole: resumed from its last minute it holds every row and event', async () => {
  const model = createModel({ catalog: loadCatalog(), seed: '20261203' });
  const m0 = minuteOf(Date.parse('2026-11-27T05:00:00Z')), m1 = m0 + 600;
  const store = async (from, into, requests) => {
    let n = 0;
    await fill({ write: async (_db, lines) => { if (n++ === requests) { throw new Error('cut off'); } for (const l of lines) { into.add(l); } } }, model, from, m1, { batch: 5000 });
  };
  const whole = new Set(), got = new Set();
  await store(m0, whole);
  await assert.rejects(store(m0, got, 2), /cut off/);
  const last = Math.max(...[...got].filter(l => l.startsWith('tag_history')).map(l => +l.slice(l.lastIndexOf(' ') + 1, -6)));
  assert.ok(last < (m1 - 1) * MINUTE);
  await store(minuteOf(last), got);
  assert.ok([...whole].some(l => l.startsWith('events')));
  assert.deepEqual([...got].sort(), [...whole].sort());
});

test('events already has a tag column: nothing is written', async () => {
  const idb = fake(null);
  assert.equal(await ensureEventColumns(idb), false);
  assert.equal(idb.writes.length, 0);
});

test('any other InfluxDB error is not hidden', async () => {
  await assert.rejects(ensureEventColumns(fake('HTTP 401: unauthorized')), /401/);
});
