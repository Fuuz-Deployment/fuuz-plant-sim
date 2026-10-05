#!/usr/bin/env node
/* q.mjs — ad-hoc SQL over PG wire (dev helper). usage: TZ=UTC node tools/q.mjs "<sql>" [param ...] */
import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.QDB_PG || 'postgres://admin:quest@localhost:9601/qdb' });
await c.connect();
try {
  const t0 = Date.now();
  const r = await c.query(process.argv[2], process.argv.slice(3));
  const rows = r.rows.map(x => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])));
  if (process.env.JSON) { console.log(JSON.stringify(rows)); } else { console.table(rows.slice(0, Number(process.env.LIMIT || 80))); }
  console.error(rows.length + ' rows in ' + (Date.now() - t0) + ' ms');
} finally { await c.end(); }
