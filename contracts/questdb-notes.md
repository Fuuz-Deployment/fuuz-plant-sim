# QuestDB 10.0.1: how to read and write it (verified)

Everything here was measured on QuestDB 10.0.1 by agent B in wave 1. The tests are in
`collector/test/pg-params.test.mjs` and `qdb-e2e`. **analytics/ and edge/ must follow these rules.**
Breaking them returns wrong data without an error.

## Writing: use `writeRaw` with ILP, not the driver's `write`
- ILP **refuses a float into INT, LONG, TIMESTAMP, BOOLEAN or VARCHAR columns**, and a string into
  TIMESTAMP.
- The gateway driver's `write` takes fields as `number|string|boolean`, so it cannot mark a number
  as an integer (`42i`) or a timestamp (`…t`). Every contract table has such columns: `q`, `seq`,
  `severity`, `rt`, `window_*`.
- **Rule:** edge flows build points with `collector/src/points.mjs` (the driver's point shape) and
  send `writeRaw({data: toIlp(points).text})`. Phase F probes whether `write` handles an INT
  field. Until that probe passes, `write` is not used for these tables.
- TIMESTAMP fields other than the designated `ts` are written as integer epoch **µs** (`…t`).
  The designated timestamp is epoch ms with `precision=ms`.

## Reading over PG wire (the driver's `query`, `$1..$n` positional)
| Do | Don't |
|---|---|
| Pass timestamps as **ISO strings, bare**: `ts >= $1 AND ts < $2` | `$1::timestamp` (fails: STRING → DOUBLE) |
| Epoch ms: `$1::long * 1000` | a bare epoch number. It is read as **µs**, matches 1970 and returns 0 rows **with no error**. |
| `SAMPLE BY 5m FROM $1 TO $2` with ISO strings | `SAMPLE BY $1`: the stride must be literal SQL |
| Build optional filters into the SQL text | `$1 IS NULL`, `coalesce($1, …)` (both rejected); `ts >= NULL` returns 0 rows silently |
| `LATEST ON ts PARTITION BY stream` with `$n` filters | rely on `FILL(NULL)` for **trailing** empty buckets when FROM is bound (it stops at the last bucket with data) |
| `dateadd('m', -5, $1)`, `timestamp_floor('5m', $1)`, `INSERT … VALUES ($1..$8)` | format strings as parameters (`to_str(ts, $2)` fails) |

**Result types with node-postgres** (the Fuuz driver's client is checked in Phase F):

| QuestDB | Arrives as |
|---|---|
| TIMESTAMP | JS `Date`, parsed in the **process's local time zone**. Run in UTC (`TZ=UTC`), or select `ts::long` (µs) or `to_str(ts,'yyyy-MM-ddTHH:mm:ss.SSSUUUZ')`. |
| LONG, `count()`, `sum()` of longs | **string** |
| DOUBLE, INT | number |
| SYMBOL, VARCHAR | string or null |
| BOOLEAN | boolean |

## Table behaviour
- **TTL is measured from the newest row in the table, not the wall clock.** Inserting rows older
  than the TTL into a table that already has newer rows drops them on arrival. Backfill must write
  oldest-first, or into an empty table.
- **Materialized views can silently stop refreshing.** `TRUNCATE` on a base table invalidates its
  views and every view built on them; writes still succeed. A FULL refresh of a base view
  invalidates its dependants. Repair one view at a time, base first:
  `REFRESH MATERIALIZED VIEW signal_1m FULL`, then `signal_5m`, then `signal_1h`. The collector does
  this on start. Tests that truncate must do the same. TTL drops do not invalidate views.
- Status-code reminder: Bad has the sign bit set (q < 0), Uncertain is q ≥ 0x40000000, and Good is
  everything else (questdb.sql header).

## Who writes which table
| Table | Writer, local build | Writer, Phase F |
|---|---|---|
| signal_raw, machine_state, production_event, alarm_event, quality_measure | collector (sub A tags and the Events ring) | edge flow A (same points module) |
| plc_fact | collector, which also reads the **sub-B `PLC/Facts/Ring` tags** | edge flow A, which also consumes sub B's ring locally |
| plc_command, sim_truth | **the sim itself** (a PLC-side diagnostic log and the answer key) | the sim itself |
| asset_health, sync_state | analytics harness | edge flow `psPush5m` |

Ring strings (`Events/Ring`, `PLC/Facts/Ring`) are **decoded into their tables, never stored as
`signal_raw` rows**.
