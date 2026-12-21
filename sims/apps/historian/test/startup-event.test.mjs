/* the startup event: written only when the events table has no tag column yet, and it carries every column */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureEventColumns } from '../src/feeder.ts';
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

test('events already has a tag column: nothing is written', async () => {
  const idb = fake(null);
  assert.equal(await ensureEventColumns(idb), false);
  assert.equal(idb.writes.length, 0);
});

test('any other InfluxDB error is not hidden', async () => {
  await assert.rejects(ensureEventColumns(fake('HTTP 401: unauthorized')), /401/);
});
