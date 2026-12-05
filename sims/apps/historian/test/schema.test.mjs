import test from 'node:test';
import assert from 'node:assert/strict';
import { ddl, ttlDays, TTL_TABLES } from '../src/schema.mjs';

test('tag_history and events are daily partitions with a TTL in whole days; 0 means no TTL', () => {
  assert.deepEqual(TTL_TABLES, ['tag_history', 'events']);
  assert.equal(ttlDays(0), 0);
  assert.equal(ttlDays(24), 1);
  assert.equal(ttlDays(36), 2);
  const [hist, events] = ddl(24);
  assert.match(hist, /PARTITION BY DAY TTL 1 DAYS WAL/);
  assert.match(events, /PARTITION BY DAY TTL 1 DAYS WAL/);
  for (const sql of ddl(0).slice(0, 2)) { assert.doesNotMatch(sql, /TTL/); }
});
