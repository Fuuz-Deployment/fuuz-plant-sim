import test from 'node:test';
import assert from 'node:assert/strict';
import { LAYOUT, TTL_TABLES, DB, CATALOG_DB, RAW_DB, ensureSchema } from '../src/schema.mjs';
import { iso, ms } from '../src/influxdb.mjs';

test('tables, databases and the columns Fuuz reads: identity columns are tags, the rest fields', () => {
  assert.deepEqual(TTL_TABLES, ['tag_history', 'events']);
  assert.deepEqual([LAYOUT.tag_history.db, LAYOUT.events.db, LAYOUT.tags.db, LAYOUT.tag_raw.db], [DB, DB, CATALOG_DB, RAW_DB]);
  assert.deepEqual(LAYOUT.tag_history.tags, ['site', 'asset', 'tag']);
  assert.deepEqual(LAYOUT.events.tags, ['site', 'asset', 'tag', 'kind', 'state']);
  assert.deepEqual([...LAYOUT.tag_history.tags, ...LAYOUT.tag_history.fields], ['site', 'asset', 'tag', 'value', 'unit', 'quality', 'source']);
});

test('ensureSchema: history with its retention, the catalog kept, reset deletes the history first', async () => {
  const calls = [];
  const idb = {
    dropDatabase: async db => calls.push(['drop', db]),
    ensureDatabase: async (db, h) => calls.push(['ensure', db, h]),
    write: async (db, lines) => calls.push(['write', db, lines.length])
  };
  const catalog = { tags: [{ site: 'S', asset: 'A', tag: 'A.T', unit: 'degC', description: '', dataType: 'float32', decimals: 1, range: { min: 0, max: 10 },
    alarms: [{ type: 'hi', limit: 8 }], source: { app: 'x', protocol: 'Modbus TCP', endpoint: 'e', address: 'a' } }] };
  await ensureSchema(idb, catalog, { ttlHours: 24 });
  assert.deepEqual(calls, [['ensure', DB, 24], ['ensure', CATALOG_DB, 0], ['write', CATALOG_DB, 1]]);
  calls.length = 0;
  await ensureSchema(idb, catalog, { reset: true, ttlHours: 0 });
  assert.deepEqual(calls[0], ['drop', DB]);
  assert.deepEqual(calls[1], ['ensure', DB, 0]);
});

test('InfluxDB times have no zone and are UTC', () => {
  assert.equal(iso('2026-11-24T00:00:00'), '2026-11-24T00:00:00Z');
  assert.equal(iso('2026-11-24T00:00:00.5Z'), '2026-11-24T00:00:00.5Z');
  assert.equal(ms('2026-11-24T00:00:00.874'), Date.parse('2026-11-24T00:00:00.874Z'));
  assert.equal(ms(null), null);
});
