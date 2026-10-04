/*
 * PROOF: positional $1..$n bind parameters over PG wire on QuestDB 10.0.1, sent exactly the way the
 * gateway's questdb driver `query` function sends them:
 *     { query, parameters: [{ name?, value }], language: 'sql' }   →   pg: client.query(query, parameters.map(p => p.value))
 * (extended protocol, text-format parameters with unspecified type, so QuestDB infers each bind
 * variable's type from where it appears).
 *
 * Agents F (analytics SQL) and G (edge flows) depend on these findings; collector/README.md
 * § PG-wire bind parameters states them in prose. Needs a running QuestDB:
 *   QDB_HTTP=http://localhost:9200 QDB_PG=postgres://admin:quest@localhost:9201/qdb node --test test/pg-params.test.mjs
 * Without QDB_PG the whole file is skipped (npm test stays runnable with no QuestDB).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDdl, exec } from '../src/qdb.mjs';

const QDB_HTTP = process.env.QDB_HTTP;
const QDB_PG = process.env.QDB_PG;
const skip = !(QDB_HTTP && QDB_PG) && 'set QDB_HTTP and QDB_PG to run against a real QuestDB';

const P = 'PGTEST/SITE/AREA/LINE/WC/WU1/MOD/Sig';
/* 12:00 UTC three days ago: inside signal_raw's 14-day TTL (TTL is measured from the newest row in
   the table, so an old fixed date would be dropped on arrival), and a path nobody else writes. */
const DAY = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
const t0 = Date.parse(DAY + 'T12:00:00.000Z');
/* sync_state is append-only (no dedup keys), so its streams are unique per run */
const RUN = Date.now().toString(36);
const SA = 'pgtest_a_' + RUN, SB = 'pgtest_b_' + RUN, SC = 'pgtest_c_' + RUN;
const iso = ms => new Date(ms).toISOString();

test('PG-wire $n bind parameters (QuestDB 10.0.1, node-postgres)', { skip, timeout: 60000 }, async t => {
  const { default: pg } = await import('pg');
  await applyDdl(QDB_HTTP);
  /* 150 samples, 1 s apart, 12:00:00 .. 12:02:29, v = 50 + i%10, one Bad at 12:01:00; plus sync_state rows */
  const lines = [];
  for (let i = 0; i < 150; i++) {
    const q = i === 60 ? -2138439680 : 0;
    lines.push(`signal_raw,site=PGT,area=PGA,line=PGL,workunit=WU1,module=MOD,signal=Sig,path=${P},src=live v=${50 + (i % 10)},q=${q}i,rt=${(t0 + i * 1000 + 40) * 1000}t ${t0 + i * 1000}`);
  }
  lines.push(`sync_state,stream=${SA} window_start=${t0 * 1000}t,window_end=${(t0 + 300000) * 1000}t,rows=10i,ok=t,run_id="r1" ${t0 + 301000}`);
  lines.push(`sync_state,stream=${SA} window_start=${(t0 + 300000) * 1000}t,window_end=${(t0 + 600000) * 1000}t,rows=0i,ok=f,message="wan down",run_id="r2" ${t0 + 601000}`);
  lines.push(`sync_state,stream=${SB} window_start=${t0 * 1000}t,window_end=${(t0 + 60000) * 1000}t,rows=3i,ok=t,run_id="r3" ${t0 + 61000}`);
  const w = await fetch(QDB_HTTP + '/write?precision=ms', { method: 'POST', body: lines.join('\n') + '\n' });
  assert.equal(w.status, 204);
  for (let i = 0; i < 80; i++) {
    const j = await exec(QDB_HTTP, `select count() c from signal_raw where path = '${P}'`);
    if (j.dataset[0][0] === 150) { break; }
    await new Promise(r => setTimeout(r, 250));
  }

  const client = new pg.Client({ connectionString: QDB_PG });
  await client.connect();
  t.after(() => client.end());
  /* exactly the driver's shape */
  const driverQuery = ({ query, parameters = [] }, opts = {}) => client.query({ text: query, values: parameters.map(p => p.value), ...opts });
  const q = (query, values, opts) => driverQuery({ query, parameters: values.map(value => ({ value })), language: 'sql' }, opts);
  const count = async (query, values) => Number((await q(query, values)).rows[0].c);

  await t.test('symbols: =, IN, and as the only filter', async () => {
    assert.equal(await count('select count() c from signal_raw where path = $1', [P]), 150);
    assert.equal(await count('select count() c from signal_raw where workunit in ($1, $2) and path = $3', ['WU1', 'NOPE', P]), 150);
  });

  await t.test('timestamps as ISO strings work WITHOUT a cast (Z, 6-digit micros, offsets, no zone = UTC)', async () => {
    const W = 'select count() c from signal_raw where path = $1 and ts >= $2 and ts < $3';
    assert.equal(await count(W, [P, iso(t0 + 60000), iso(t0 + 90000)]), 30);
    assert.equal(await count(W, [P, DAY + 'T12:01:00.000000Z', DAY + 'T12:01:30.000000Z']), 30);
    assert.equal(await count(W, [P, DAY + 'T07:01:00.000-05:00', DAY + 'T07:01:30.000-05:00']), 30);
    assert.equal(await count(W, [P, DAY + 'T12:01:00', DAY + 'T12:01:30']), 30);
    assert.equal(await count('select count() c from signal_raw where path = $1 and ts between $2 and $3', [P, iso(t0), iso(t0 + 9000)]), 10);
    assert.equal(await count("select count() c from signal_raw where path = $1 and ts in $2", [P, DAY + 'T12:01']), 60, 'interval literal as a param');
  });

  await t.test('GOTCHA: $n::timestamp on an ISO string is an error', async () => {
    await assert.rejects(q('select count() c from signal_raw where ts >= $1::timestamp', [iso(t0)]), /inconvertible value.*STRING -> DOUBLE/);
  });

  await t.test('GOTCHA: a bare epoch NUMBER is read as MICROseconds; epoch ms needs ::long * 1000 (or * 1000L)', async () => {
    const W = 'select count() c from signal_raw where path = $1 and ts >= $2';
    assert.equal(await count(W, [P, t0 + 60000]), 150, 'epoch ms taken as µs = 1970 → matches everything (WRONG window)');
    assert.equal(await count(W, [P, (t0 + 60000) * 1000]), 90, 'epoch µs works');
    assert.equal(await count('select count() c from signal_raw where path = $1 and ts >= $2::long * 1000', [P, t0 + 60000]), 90);
    assert.equal(await count('select count() c from signal_raw where path = $1 and ts >= $2 * 1000L', [P, t0 + 60000]), 90);
    await assert.rejects(q('select count() c from signal_raw where ts >= $1 * 1000', [t0]), /Invalid date/, 'int literal 1000 → Invalid date; use 1000L or ::long');
    assert.equal(await count(W, [P, String((t0 + 60000) * 1000)]), 90, 'µs as a numeric string also works');
  });

  await t.test('LATEST ON … PARTITION BY with $n filters (watermarks)', async () => {
    const r = await q('select stream, window_end from sync_state where ok and stream in ($1, $2) latest on ts partition by stream order by stream', [SA, SB]);
    assert.equal(r.rows.length, 2);
    assert.equal(r.rows[0].window_end.toISOString(), iso(t0 + 300000), 'the failed run did not move pgtest_a');
    const asOf = await q('select stream, window_end from sync_state where ok and stream = $1 and ts < $2 latest on ts partition by stream', [SA, iso(t0 + 300500)]);
    assert.equal(asOf.rows.length, 0, 'as-of before the first ok row');
  });

  await t.test('SAMPLE BY with FROM $1 TO $2 works with ISO strings; the stride itself cannot be a param', async () => {
    const r = await q('select ts, count() n, avg(v) a from signal_raw where path = $3 sample by 1m from $1 to $2 fill(null)', [iso(t0 - 120000), iso(t0 + 300000), P]);
    assert.deepEqual(r.rows.map(x => [x.ts.toISOString().slice(11, 16), x.n === null ? null : Number(x.n)]),
      [['11:58', null], ['11:59', null], ['12:00', 60], ['12:01', 60], ['12:02', 30], ['12:03', null], ['12:04', null]]);
    const e = await q('select ts, count() n from signal_raw where path = $3 sample by 1m from $1::long*1000 to $2::long*1000', [t0, t0 + 180000, P]);
    assert.equal(e.rows.length, 3, 'epoch ms via ::long*1000 in FROM/TO');
    const d = await q("select ts, count() n from signal_raw where path = $2 sample by 1m from dateadd('m', -1, $1) to $1", [iso(t0 + 120000), P]);
    assert.equal(d.rows.length, 1, 'expressions over a param in FROM/TO');
    await assert.rejects(q('select ts, count() n from signal_raw sample by $1', ['1m']), /time interval unit expected/);
    await assert.rejects(q('select ts, count() n from signal_raw sample by 1m from $1::timestamp to $2::timestamp', [iso(t0), iso(t0 + 60000)]), /inconvertible value/);
  });

  await t.test('QUIRK (observed): with a BOUND FROM, SAMPLE BY 5m FILL(NULL) omits trailing empty buckets; literals do not', async () => {
    const lit = await q(`select ts, count() n from signal_raw where path = $1 sample by 5m from '${iso(t0 - 600000)}' to '${iso(t0 + 1800000)}' fill(null)`, [P]);
    const bound = await q('select ts, count() n from signal_raw where path = $3 sample by 5m from $1 to $2 fill(null)', [iso(t0 - 600000), iso(t0 + 1800000), P]);
    assert.equal(lit.rows.length, 8, 'literal FROM/TO: 11:50 … 12:25');
    if (bound.rows.length === lit.rows.length) {
      t.diagnostic('quirk NOT reproduced on this build: bound FROM/TO filled every bucket');
    } else {
      assert.equal(bound.rows.at(-1).ts.toISOString(), iso(t0), 'bound: buckets stop at the last bucket with data (12:00)');
      t.diagnostic(`bound FROM/TO returned ${bound.rows.length} buckets vs ${lit.rows.length} with literals — do not rely on FILL for trailing empty windows`);
    }
  });

  await t.test('result row shape and types as node-postgres returns them', async () => {
    const r = await q('select ts, rt, path, v, q, vs, src from signal_raw where path = $1 and ts = $2', [P, iso(t0 + 60000)]);
    assert.deepEqual(r.fields.map(f => [f.name, f.dataTypeID]), [['ts', 1114], ['rt', 1114], ['path', 1043], ['v', 701], ['q', 23], ['vs', 1043], ['src', 1043]]);
    const row = r.rows[0];
    assert.ok(row.ts instanceof Date, 'TIMESTAMP (1114) → JS Date …');
    assert.equal(row.v, 50); assert.equal(row.q, -2138439680); assert.equal(row.vs, null); assert.equal(row.src, 'live');
    const raw = await q('select ts, rt, v, q from signal_raw where path = $1 and ts = $2', [P, iso(t0 + 60000)], { types: { getTypeParser: () => x => x } });
    assert.deepEqual(raw.rows[0], { ts: DAY + ' 12:01:00.000000', rt: DAY + ' 12:01:00.040000', v: '50.0', q: '-2138439680' },
      '… but on the wire it is text with NO zone and µs precision, so node-postgres parses it in the process LOCAL time zone');
    const agg = await q("select count() n, sum(q) sq, avg(v) a, max(ts) mx, max(ts)::long us, to_str(max(ts), 'yyyy-MM-ddTHH:mm:ss.SSSUUUZ') s from signal_raw where path = $1", [P]);
    await assert.rejects(q('select to_str(max(ts), $2) s from signal_raw where path = $1', [P, 'yyyy-MM-dd']), /no matching function .to_str./, 'format strings must be literals, not params');
    assert.deepEqual(agg.fields.map(f => [f.name, f.dataTypeID]), [['n', 20], ['sq', 20], ['a', 701], ['mx', 1114], ['us', 20], ['s', 1043]]);
    assert.equal(typeof agg.rows[0].n, 'string', 'LONG (int8, OID 20) → string in node-postgres');
    assert.equal(agg.rows[0].n, '150');
    assert.equal(agg.rows[0].us, String((t0 + 149000) * 1000), 'ts::long = epoch µs (string)');
    assert.equal(agg.rows[0].s, DAY + 'T12:02:29.000000Z', 'to_str(ts, …Z) = unambiguous ISO');
    const b = await q('select ok, rows, window_start from sync_state where stream = $1 and ok = $2', [SA, true]);
    assert.deepEqual(b.fields.map(f => [f.name, f.dataTypeID]), [['ok', 16], ['rows', 20], ['window_start', 1114]]);
    assert.equal(b.rows[0].ok, true);
    const lone = await q('select $1 x, $2 y', ['hello', 5]);
    assert.deepEqual(lone.fields.map(f => f.dataTypeID), [1043, 1043], 'a bind variable with no typing context is VARCHAR');
    assert.deepEqual(lone.rows[0], { x: 'hello', y: '5' });
  });

  await t.test('GOTCHA: node-postgres in a non-UTC process shifts every TIMESTAMP by the local offset', async () => {
    const { execFileSync } = await import('node:child_process');
    const script = `import pg from 'pg'; const c = new pg.Client(${JSON.stringify(QDB_PG)}); await c.connect();
      const r = await c.query("select ts from signal_raw where path = $1 and ts = $2", [${JSON.stringify(P)}, ${JSON.stringify(iso(t0))}]);
      console.log(r.rows[0].ts.toISOString()); await c.end();`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ: 'America/Detroit' }, cwd: new URL('..', import.meta.url).pathname }).toString().trim();
    const shiftH = (Date.parse(out) - t0) / 3600000;
    assert.ok(shiftH === 4 || shiftH === 5, `TZ=America/Detroit read ${iso(t0)} as ${out} (+${shiftH} h)`);
  });

  await t.test('GOTCHA: a NULL param needs a typed context; optional filters must be built in the SQL text', async () => {
    assert.equal(await count('select count() c from signal_raw where path = $1', [null]), 0);
    assert.equal(await count('select count() c from signal_raw where ts >= $1', [null]), 0, 'ts >= NULL → no rows, no error');
    await assert.rejects(q('select count() c from signal_raw where $1 is null', [null]), /bind variable cannot be used/);
    await assert.rejects(q("select count() c from signal_raw where ts >= coalesce($1, '1970-01-01')", [null]), /coalesce cannot be used with bind variables/);
  });

  await t.test('numbers, booleans, LIMIT, dateadd/timestamp_floor over a param, INSERT with $1..$8', async () => {
    assert.equal(await count('select count() c from signal_raw where path = $1 and v > $2', [P, 57]), 30);
    assert.equal(await count('select count() c from signal_raw where path = $1 and v > $2', [P, '57']), 30, 'numeric string coerces');
    assert.equal(await count('select count() c from signal_raw where path = $1 and q = $2', [P, -2138439680]), 1);
    assert.equal(await count('select count() c from sync_state where stream = $1 and ok = $2', [SA, false]), 1);
    assert.equal((await q('select ts from signal_raw where path = $1 limit $2', [P, 3])).rows.length, 3);
    assert.equal((await q("select dateadd('m', -5, $1) x", [iso(t0)])).rows[0].x.toISOString(), iso(t0 - 300000));
    assert.equal((await q("select timestamp_floor('5m', $1) x", [iso(t0 + 431000)])).rows[0].x.toISOString(), iso(t0 + 300000));
    await q('insert into sync_state(ts, stream, window_start, window_end, rows, ok, message, run_id) values($1, $2, $3, $4, $5, $6, $7, $8)',
      [iso(t0 + 901000), SC, iso(t0 + 600000), iso(t0 + 900000), 7, true, 'ok', 'r4']);
    let got = 0;
    for (let i = 0; i < 40 && !got; i++) { got = await count('select count() c from sync_state where stream = $1', [SC]); if (!got) { await new Promise(r => setTimeout(r, 250)); } }
    assert.equal(got >= 1, true, 'INSERT … VALUES($1..$8) lands (WAL, visible after apply)');
  });
});
