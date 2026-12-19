# collector: OPC UA → QuestDB (local stand-in for gateway subscription A)

The collector runs while there is no Fuuz gateway (compose profile `local-collect`). It does what Phase F's
edge flow A will do on the gateway: it subscribes to the plant over OPC UA and stores every sample and every
mailbox record in QuestDB, using the shapes in `contracts/questdb.sql`.

```
GET /plant (poll, 5 s) ── changed? ──▶ GET /tags?subscription=A  +  GET /tags?subscription=B (fact rings only)
OPC UA monitored items (per-tag sampleMs) ─▶ deadband ─▶ signalPoint ─┐
  <WU>/Events/Ring     ─▶ RingTracker ─▶ eventPoint ─▶ machine_state | production_event | alarm_event | quality_measure
  <WU>/PLC/Facts/Ring  ─▶ RingTracker ─▶ factPoint  ─▶ plc_fact      ├─▶ pointToIlp ─▶ IlpWriter ─▶ POST /write?precision=ms
                                                                       ┘   (bounded buffer, backoff, 1 s / 5000-row batches)
```

| File | What |
|---|---|
| `src/points.mjs` | **The point builders, for agent G to lift.** Pure. It builds questdb-driver `write` points `{measurement, tags, fields, timestamp}` and serialises them to ILP with DDL-correct field types. It also holds `COLUMN_TYPES` / `SYMBOL_COLUMNS`, which a test checks against `contracts/questdb.sql`. |
| `src/deadband.mjs` | exception reporting per tag. It never hides a quality edge. |
| `src/rings.mjs` | ring consumer: dedupe by deterministic id, seq order per WorkUnit, loud `FactGap`/`EventGap`, re-baseline when a sequence goes backwards |
| `src/writer.mjs` | ILP over HTTP: batching, bounded two-queue buffer (events first, oldest raw signals dropped first), exponential backoff, isolation of 400 poison lines |
| `src/qdb.mjs` | applies the DDL (`splitSql`), seeds the last fact seq per WorkUnit, heals invalid materialized views |
| `src/collector.mjs`, `src/http.mjs`, `src/main.mjs` | OPC UA session and subscription, plant watch, `/health` + `/stats` on :4852 |

## Run

```bash
npm ci
OPCUA_ENDPOINT=opc.tcp://localhost:4850/UA/PlantSim SIM_CONTROL=http://localhost:4851 \
QDB_HTTP=http://localhost:9000 CONTROL_PORT=4852 npm start
```
| Env | Default | |
|---|---|---|
| `OPCUA_ENDPOINT` | `opc.tcp://localhost:4850/UA/PlantSim` | Security None, anonymous (namespace.md) |
| `SIM_CONTROL` | `http://localhost:4851` | control API (`/plant`, `/tags`) |
| `QDB_HTTP` | `http://localhost:9000` | ILP over HTTP and `/exec` |
| `CONTROL_PORT` | 4852 | |
| `FLUSH_MS` / `BATCH_ROWS` | 1000 / 5000 | a flush when either is reached |
| `MAX_BUFFER_ROWS` / `MAX_EVENT_ROWS` | 200000 / 50000 | buffer caps while QuestDB is down (about 60 MB at the caps) |
| `BACKOFF_MAX_MS` | 30000 | retry backoff 0.5 s × 2ⁿ up to this, ±20 % jitter |
| `PLANT_POLL_MS` | 5000 | how fast a plant swap is noticed |
| `PUBLISHING_MS` | 1000 | OPC UA publishing interval. Each item's samplingInterval is its tag's `sampleMs`. |
| `HEARTBEAT_MS` | 0 (off) | also store an unchanged value after this long |

On startup it applies `contracts/questdb.sql` (idempotent) **before** the first ILP write. ILP would
otherwise auto-create tables with guessed types and no dedup. It retries until QuestDB answers. Until then,
rows wait in the buffer.

## Rules it applies

- **Tags.** These are A tags from `/tags?subscription=A`, plus the `PLC/Facts/Ring` tags from `subscription=B`.
  The fact ring is on B, but `plc_fact` is the reconciliation source and must be filled locally too (PLAN §9).
  `PLC/Facts/Seq` is redundant with the ring's own seq and is not read. `Events/Ring` and `PLC/Facts/Ring` are
  decoded into their tables and **not** stored as `signal_raw` rows. Every other A tag goes to `signal_raw`,
  including `Events/Seq`, `Status/*` and `PLC/Cmd/LastResult`.
- **Namespace.** On subscribe, it reads the server's NamespaceArray. If `urn:plant-sim` is not at index 1
  (namespace.md), it logs a CONTRACT error and remaps `ns=1;` instead of silently reading nothing.
- **Deadband.** A sample is stored if it is the first since (re)subscribe, **or its quality differs from the last
  stored sample** (Good→Bad, Bad→Good, Good→Uncertain are always stored, even with an unchanged value), or a
  string, boolean or zero-deadband value changed, or |Δ| ≥ `deadband` against the **last stored** value (so a
  slow drift is still recorded). Bad samples are stored with `q` < 0 and no `v`.
- **Quality.** `q` is the OPC UA StatusCode as a **signed** INT32 (`code | 0`), so 0x808A0000 BadNotConnected
  becomes −2138439680.
- **Time.** `ts` is the OPC UA `sourceTimestamp` (sim time), falling back to serverTimestamp, then receipt.
  `rt` is the wall clock at receipt. Rings use each record's `occurredAt`.
- **Rings.** Per WorkUnit it keeps the last applied seq. It applies only seq > last, in order, and only records
  whose id is the deterministic `<WU>:<seq>` (facts) or `<WU>:E<seq>` (events). It reports a gap when the first
  new seq is above last+1, or when there is a hole inside a snapshot: `*** FactGap ***` / `*** EventGap ***` on
  stderr, plus counters in `/stats`. If seq goes backwards, the plant was re-applied: it re-baselines and applies
  the whole ring, and dedup keys absorb repeats. At subscribe time the fact seq is seeded from
  `max(seq) from plc_fact where ts >= plant.startSimTime`, so a gap that opened while the collector was down is
  still reported. Event seqs are not seeded, because no event table stores the seq; replays rely on dedup.
- **Plant swap.** If `/plant`'s `type|size|seed|appliedAt` changes, it terminates the subscription, refetches
  `/tags`, clears the deadband and ring state, and resubscribes. Lifetime counters in `/stats` are kept.
- **QuestDB down.** Rows stay buffered, and failed batches go back to the front in order. Event-class rows
  (facts, events) have their own cap and are flushed first. Raw signals are dropped **oldest first** at their cap.
  Every drop is counted per table, and the first drop of an outage is logged. A 400 (a malformed line or a type
  clash) is bisected down to the offending line. That line is dropped as `rejected` and logged with QuestDB's
  message. The rest is written.
- **Materialized views.** At start it heals any **invalid** MV by doing a FULL refresh, one view at a time,
  base first (see below).

## `GET /stats` (the console's Link & buffer tab)

```jsonc
{
  "service": "plant-sim-collector",
  "now": "2026-10-04T15:40:02.114Z", "startedAt": "…", "uptimeSec": 9,
  "opcua": {
    "endpoint": "opc.tcp://host.docker.internal:4850/UA/PlantSim",
    "connected": true, "reconnects": 0, "namespaceIndex": 1,
    "subscribedTags": 54,            // A tags + fact rings currently monitored
    "monitoredItems": 54, "badItems": 0,
    "samplingGroups": { "1000": { "items": 52, "revisedMs": 1000 }, "5000": { "items": 2, "revisedMs": 5000 } },
    "lastNotificationAt": "…", "lastSubscribeError": null      // or {at, message}
  },
  "plant": { "type": "steel-processing", "size": "S", "seed": 20261004, "appliedAt": "…" },   // null = no active plant
  "plantSwaps": 0,
  "control": { "url": "http://host.docker.internal:4851", "up": true, "lastError": null, "lastPollAt": "…" },
  "questdb": {
    "url": "http://questdb:9000",
    "up": true,                       // null until the first write attempt
    "ddl": { "applied": true, "statements": 13, "at": "…", "error": null, "mvRefreshed": [] },
    "lastFlush": { "at": "…", "rows": 52, "ms": 4 },           // last successful POST
    "lastError": null,                // {at, message, status} — status 400 = rejected line, null = network
    "consecutiveFailures": 0, "backoffMs": 0, "nextRetryAt": null
  },
  "buffer": {
    "rows": 0, "signalRows": 0, "eventRows": 0,                 // current depth
    "maxSignalRows": 200000, "maxEventRows": 50000, "highWater": 54,
    "dropped":  { "total": 0, "byTable": {} },                 // buffer full while QuestDB was down
    "rejected": { "total": 0, "byTable": {} }                  // refused by QuestDB (400)
  },
  "rowsPerSec": { "windowSec": 10, "total": 6.1, "byTable": { "signal_raw": 5.5, "plc_fact": 0.3, "machine_state": 0.3 } },
  "totals": {
    "written": { "total": 61, "byTable": { "signal_raw": 55, "plc_fact": 3, "machine_state": 3 } },
    "samplesReceived": 62,
    "deadband": { "seen": 60, "stored": 55, "suppressed": 5, "qualityEdges": 0 },
    "refusedPoints": 0, "unknownEventKinds": 0
  },
  "rings": {
    "facts":  { "snapshots": 4, "applied": 3, "duplicates": 0, "gaps": 0, "missing": 0, "rejected": 0, "resets": 0, "parseErrors": 0, "lastGap": null },
    "events": { "snapshots": 4, "applied": 3, "duplicates": 0, "gaps": 0, "missing": 0, "rejected": 0, "resets": 0, "parseErrors": 0, "lastGap": null },
    // lastGap = { "workunit": "RF02", "from": 4, "to": 9, "missing": 6, "at": "…" }
    "perWorkUnit": {
      "RF01": { "lastFactSeq": null, "factsApplied": 0, "factGaps": 0, "factsMissing": 0, "lastEventSeq": 3, "eventsApplied": 3, "eventGaps": 0, "eventsMissing": 0 },
      "RF02": { "lastFactSeq": 3, "factsApplied": 3, "factGaps": 0, "factsMissing": 0, "lastEventSeq": null, "eventsApplied": 0, "eventGaps": 0, "eventsMissing": 0 }
    }
  }
}
```
`rowsPerSec` is a 10 s sliding window of rows **accepted by QuestDB**, so it reads 0 during an outage even
though collection continues (watch `buffer.rows` grow). `perWorkUnit.<WU>.lastFactSeq` is the last fact seq
stored locally. The console's fact backlog is sim `factsSeq` minus the last seq Fuuz confirmed. That is a
Phase F number, not this one. `GET /health` → `{ok:true, opcuaConnected, questdbUp, ddlApplied,
subscribedTags, bufferRows, plant}`. It is always 200 while the process is alive. `POST /resubscribe` forces a
tag-list refresh.

## Points: the driver shape (for agent G)

`points.mjs` produces exactly what the gateway's questdb driver `write` takes (precision `ms`):
```js
{ measurement: 'plc_fact',
  tags:   { workunit: 'RF02', type: 'Count', src: 'live' },                       // SYMBOL columns, strings
  fields: { seq: 1187, fact_id: 'RF02:1187', payload: '{"workOrderNumber":…}', rt: 1791115391250000 },
  timestamp: 1791115391250 }                                                      // epoch ms (source time)
```
TIMESTAMP-typed fields (`rt`, `window_start`, …) are carried as **integer epoch microseconds**. Absent values
are omitted, never `null`. `driverWritePayload(points)` returns `{points, precision:'ms', flush:true}`.

### ILP typing: verified on 10.0.1, and the open driver question
ILP refuses a FLOAT into INT, LONG, TIMESTAMP, BOOLEAN or VARCHAR columns, and a STRING into TIMESTAMP:
`cast error from protocol type: FLOAT to column type: INT`. An integer (`5i`) into a DOUBLE column is accepted.
`t`-suffixed µs and `i`-suffixed µs both work for TIMESTAMP. Every contract table has INT, LONG or TIMESTAMP
fields (`q`, `seq`, `severity`, `rt`, `window_start` …), so the driver's `write` is safe **only if it sends
integer-valued JS numbers as ILP integers**. Its signature (`number|string|boolean`) cannot say which. That is
unverified until Phase F. `pointToIlp()` does not guess: it types every field from `COLUMN_TYPES`. **The safe
default for the edge flow is `writeRaw({data: toIlp(points).text})`.** Use `write` only after a Phase F probe
shows integers land in an INT column.

## PG-wire bind parameters: verified on 10.0.1 (`test/pg-params.test.mjs`)

These are sent the way the driver's `query` sends them: `{query, parameters:[{value}]}`, which becomes
`pg.query(text, values)` (extended protocol, untyped text parameters, so QuestDB infers each `$n` from context).

**Works**
- `$n` against SYMBOL / VARCHAR (`=`, `IN ($1,$2)`), numbers (also numeric strings), booleans (`ok = $1`),
  `LIMIT $1`.
- **Timestamps as ISO strings with no cast:** `ts >= $1 AND ts < $2`, `BETWEEN`, `ts IN $1` (an interval string
  such as `'2026-10-04T12:01'`). Accepted forms: `…Z`, 6-digit micros, `±hh:mm` offsets, and no zone (taken as UTC).
- `LATEST ON ts PARTITION BY stream` with `$n` filters, including an as-of `ts < $1` (the watermark query).
- `SAMPLE BY 1m FROM $1 TO $2 FILL(…)` with ISO strings. FROM/TO also take `$1::long*1000` (epoch ms) and
  `dateadd('m', -1, $1)`.
- `dateadd('m', -5, $1)`, `timestamp_floor('5m', $1)`, and `INSERT … VALUES ($1 … $8)` (a watermark row can be
  written over PG).

**Gotchas**
1. **`$1::timestamp` with an ISO string is an error**: `inconvertible value: … [STRING -> DOUBLE]`. Do not cast.
   Pass the ISO string bare.
2. **A bare epoch number is read as MICROseconds.** Epoch **ms** silently matches the wrong window, around 1970.
   Use `$1::long * 1000` or `$1 * 1000L`. `$1 * 1000` with an int literal fails with `Invalid date`. Pass µs
   numbers or strings as-is.
3. **`SAMPLE BY $1` is not allowed** (`time interval unit expected`). The stride must be literal text in the SQL.
4. **Function format strings must be literals**: `to_str(ts, $2)` fails with "no matching function".
5. **NULL needs a typed context**: `$1 IS NULL` fails (`bind variable cannot be used`), and so does
   `coalesce($1, …)` (`coalesce cannot be used with bind variables`). `ts >= NULL` returns no rows with no error.
   Build optional filters into the SQL text, not with NULL params.
6. **QUIRK: with a bound FROM, `SAMPLE BY 5m … FILL(NULL)` stops at the last bucket that has data.** Trailing
   empty buckets are missing (3 rows instead of 8). With literal FROM/TO you get all 8. At 1m and 2m strides it
   filled correctly. Do not rely on FILL to emit trailing empty windows. Generate the window list in the flow
   instead (the 5-min stream does this anyway).
7. A `$n` with no typing context (`select $1`) comes back as VARCHAR.

**Result row shape (node-postgres defaults)**

| QuestDB type | PG OID | wire text | node-postgres value |
|---|---|---|---|
| TIMESTAMP | 1114 (`timestamp`, **no zone**) | `2026-10-04 12:01:00.000000` (µs) | JS `Date`, **parsed in the process's local TZ** |
| LONG, `count()`, `sum(int)`, `ts::long` | 20 (int8) | `150` | **string** `'150'` |
| DOUBLE, `avg()` | 701 | `50.0` | number |
| INT | 23 | `-2138439680` | number |
| SYMBOL, VARCHAR | 1043 | | string, `null` for null |
| BOOLEAN | 16 | | boolean |

**TZ gotcha (proven):** the same query run under `TZ=America/Detroit` returns every TIMESTAMP shifted by +4 h.
Either the gateway process runs in UTC, or the SQL returns `to_str(ts,'yyyy-MM-ddTHH:mm:ss.SSSUUUZ')`
(unambiguous ISO) or `ts::long` (epoch µs, as a string). Which client library the Fuuz driver uses, and how it
renders int8 and timestamp, is a Phase F check. These are node-postgres defaults.

## QuestDB behaviour worth knowing (verified on 10.0.1)
- **TTL is measured from the newest row in the table, not the wall clock.** A row older than 14 days in
  `signal_raw` is dropped on arrival. Test fixtures must use recent timestamps.
- **`TRUNCATE TABLE signal_raw` invalidates `signal_1m`** (reason `truncate operation`) and, through it, 5m and
  1h. They then stop refreshing, and the write path shows no error. **A FULL refresh of a base view invalidates
  the views built on it.** So heal one view at a time, base first, waiting until each is `valid`
  (`healMaterializedViews`). TTL partition drops do **not** invalidate.
- The MVs refresh by themselves on new WAL commits (no `REFRESH` call needed). They were visible within seconds
  in the test.
- ILP empty tag value `module=` stores `''` (not null), as the contract wants for WorkUnit-level signals.

## Tests

```bash
npm test                 # everything that needs no QuestDB (QuestDB files are skipped)
npm run test:qdb         # + real QuestDB: QDB_HTTP (default :9200) and QDB_PG (default :9201)
QDB_HTTP=http://localhost:9200 npm run bench      # ingest benchmark (writer and OPC UA path)
```
`test/mock-plant.mjs` stands in for agent A's sim. It is a node-opcua server whose address space comes from
`resolvePlant()` on `contracts/fixtures`: RF01, plus RF02 re-bound from the same fixture. It serves Status/*,
Events/Ring and PLC/Facts/Ring with contract-shaped JSON, plus analog signals with a Bad-quality period. It
also mocks the control API's `/plant` and `/tags`. node-opcua takes about 50 s to import in the build
container, because of filesystem latency, so `npm test` runs every file in one process
(`--experimental-test-isolation=none`).

**Ingest (1500 synthetic tags, this container, QuestDB 10.0.1 native):** the write path alone (signalPoint →
ILP → 5000-row batches, one request in flight) sustained **≈74,500 rows/s** for 20 s, with 1.51 M rows all
visible within 0.1 s of the last flush. The full OPC UA path at 1 s sampling wrote **1,499 rows/s against a
demand of 1,500**, with buffer depth 0 and nothing dropped.
