# Fuuz package: edge data reduction (`simsEdgeAgg`)

Slow edge data down with an edge flow, then historize it in the cloud. Raw 10 Hz data stays in the on-prem
[historian](../README.md#high-rate-edge-data); an edge flow on the device gateway aggregates each 5-minute window, and only
the aggregates go to Fuuz, into a data model that ships in this package.

```
historian-hf (Node) ──ILP 960 rows/s──▶ QuestDB tag_raw (on-prem, kept 4 h, ~3.5 M rows an hour)
                                              │
            simsEdgeAggregate (Edge flow on sims-gateway), cron */5:
              GET /exec  SELECT … SAMPLE BY 300s   (simsEdgeHistorian, HTTP Client)
              → 96 rows: avg, min, max, first, last, stddev, samples, good samples, quality per tag
              → POST /edge/aggregates               (simsEdgeIngestClient → simsEdgeIngestServer :5744)
                                              │  subscription sims.simsEdgeIngestServer.aggregates
                                              ▼
            simsEdgeAggregateStore (Integration flow, cloud)
              → upsert SimsEdgeAggregate (one row per tag per window)
              → upsert SimsEdgeAggregateBatch (one row per window: raw rows, aggregate rows, reduction)
```

| | Raw (on-prem) | Aggregated (Fuuz) |
|---|---|---|
| Rows per 5-minute window | 288 000 (96 tags × 10 Hz × 300 s) | 96 |
| Rows per day | about 83 million | 27 648 |
| Kept | 4 hours (QuestDB TTL) | as long as the tenant keeps them |

## Records

| Record | Ids |
|---|---|
| Devices | `simsEdgeHistorian` (HTTPClient, `http://172.30.0.124:9000`, Basic auth `admin` / `quest`), `simsEdgeIngestServer` (HTTPServer, port 5744), `simsEdgeIngestClient` (HTTPClient → `http://127.0.0.1:5744`) |
| Subscription | `sims.simsEdgeIngestServer.aggregates` (httpEndpoint, path `/edge/aggregates`, store and forward on) |
| Flows | `simsEdgeAggregate` (Edge, bound as `sims-gateway.simsEdgeAggregate`), `simsEdgeAggregateStore` (Integration), `simsEdgeAggregateVolume` (System), `simsEdgeAggregateBackfill` (System), `simsIngestHealth` (shared, Edge: answers `GET /` on the ingest server) |
| Data models | `SimsEdgeAggregate`, `SimsEdgeAggregateBatch` (transactional, create / update / delete / upsert) |
| Module | `simsEdgeAgg` in the Plant Simulators group |

`simsEdgeHistorian` points at the same QuestDB as the [historian package](../fuuz/README.md)'s `simsHistorian`. It is a
separate device so that this package installs on its own.

### `SimsEdgeAggregate`: one row per tag per window

`id` (`<site>.<tag with . for />.<windowStart>`, for example `SPARTANBURG.BIW-CV03.VibX.2026-12-04T10:00:00.000Z`),
`site`, `asset`, `tag`, `unit`, `windowStart`, `windowEnd`, `bucketSeconds`, `avg`, `min`, `max`, `first`, `last`,
`stddev` (sample standard deviation), `samples`, `goodSamples`, `goodPct`, `quality`, `gatewayId`, `receivedAt`.

`quality` is `GOOD` when every sample was GOOD, `UNCERTAIN` when at least 80 % were, and `BAD` otherwise.

### `SimsEdgeAggregateBatch`: one row per run

The `id` is `<gateway>.<windowStart>`. A failed run gets `<gateway>.error.<time>` and its `error` is set.

Fields: `windowStart`, `windowEnd`, `bucketSeconds`, `tags`, `rawRows`, `aggregateRows`, `reduction`
(raw rows per aggregate row), `rawRatePerSecond`, `error`, `aggregatedAt`, `receivedAt`.

## Flows

**`simsEdgeAggregate`** (Edge) runs `schedule → try { window and query → GET /exec → shape } catch { report } → POST`.

- **Window:** the last closed 5-minute window, ending at least 30 s before the run, so late samples are in. Run it by
  hand with `{ "windowEnd": "2026-12-04T10:05:00Z" }` to aggregate a given window again. The rows are upserted, so a
  re-run replaces them.
- **Query:** one QuestDB query computes every tag's aggregates:
  `SELECT ts, site, asset, tag, last(unit), count(), avg(value), min(value), max(value), first(value), last(value),
  stddev_samp(value), sum(CASE WHEN quality = 'GOOD' THEN 1 ELSE 0 END) FROM tag_raw WHERE ts >= … AND ts < …
  SAMPLE BY 300s ALIGN TO CALENDAR`.
- **No flow context:** the flow passes the window inside the SQL, which QuestDB returns as `query`. That way it needs
  nothing beyond the node types the other edge packages already run on the gateway.
- **Failures:** if the historian is down or refuses the logon, the catch path posts `{ error }`. The cloud then stores
  a failed batch instead of hearing nothing.

**`simsEdgeAggregateStore`** (Integration) listens to the ingest subscription. It upserts the rows in one mutation and
the window's summary in a second, then logs a line such as
`… 288000 raw rows on-prem -> 96 aggregate rows stored (3000:1)`. A message is a list of batches: after a cut, store
and forward hands on every batch the gateway held in one message, as an array (the subscription sets
`continuousValues: true`; see Status).

**Why the data goes through a subscription:** the gateway's flow user cannot write tenant models or start a tenant
flow. The edge flow therefore hands the data on through an HTTP Server subscription, the same pattern as the
MTConnect, i3X and AI pod packages.

**`simsEdgeAggregateVolume`** (System) takes `{ windows?: 288 }` (288 is the last 24 hours) and answers:

```json
{ "windows": 288, "failedRuns": 0, "from": "…", "to": "…", "rawRows": 82944000, "aggregateRows": 27648, "reduction": 3000,
  "rawRowsPerDay": 82944000, "aggregateRowsPerDay": 27648, "latest": { … },
  "onPrem": { "table": "tag_raw", "rows": 13824000, "oldest": "…", "newest": "…" } }
```

`onPrem` is a live count of the raw table, read through the historian device.

**`simsEdgeAggregateBackfill`** (System) redoes windows from the cloud, for example ones lost while the gateway was
down or before a fix. Run it with `{ "windowEnds": ["2026-12-04T20:05:00Z", "2026-12-04T20:20:00Z"] }` (the end of each
5-minute window, or one ISO string). For each window it runs the edge flow's own query and shape through the historian
device, then stores the batches with the store flow's two upserts, and answers:

```json
{ "stored": [{ "windowStart": "2026-12-04T20:00:00.000Z", "rawRows": 288000, "aggregateRows": 96 }, …],
  "skipped": [], "note": null }
```

- It works only while the raw rows are on-prem: the historian keeps them for its TTL (4 hours here). A window without
  raw rows is listed in `skipped` and left alone, so a late backfill never overwrites stored aggregates with an empty
  batch.
- It needs the gateway online (the historian is reached through it), and it fails the run if the historian does not
  answer.
- Upserts make a re-run harmless: the same window replaces its own rows.

## Settings ([config.json](config.json))

| Setting | Default | |
|---|---|---|
| `aggregate.cron` | `*/5 * * * *` | must fire once per window |
| `aggregate.windowMinutes` | `5` | the window each run aggregates |
| `aggregate.bucketSeconds` | `300` | `SAMPLE BY` bucket. Equal to the window gives one row per tag per run; `60` gives five, a 1-minute trend |
| `aggregate.settleSeconds` | `30` | how long after a window ends before it is aggregated |
| `ingest.port` | `5744` | the gateway's HTTP Server port (MTConnect 5741, i3X 5743, AI pod 5742) |
| `volumeWindows` | `288` | default window count for `simsEdgeAggregateVolume` |

The rate and tag count are settings of the historian's `historian-hf` feeder (`HISTORIAN_HF_ASSETS`, `HISTORIAN_HF_RATE_HZ`,
`HISTORIAN_HF_TTL_HOURS`), not of the package.

## Install

```powershell
node build.mjs                    # dist/fuuz-edge-aggregation.json
node package.mjs --emit ./out     # Package Builder definition + extras.graphql (subscription, edge flow binding)
```

To create the records in a tenant without a `.fuuz` file, for example in a training sandbox:

1. `SIMS_GATEWAY=<gateway id> node ../../../fuuz/tenant-emit.mjs --out <dir> build.mjs` writes the module, the
   devices and links, and the flows (created and deployed). The two models go to `<dir>/fuuz-edge.datamodels.json`,
   for the MCP tool `system_data_model_mutations` (create, then deploy).
2. Run `extras.graphql` from `package.mjs --emit` to add the subscription and the edge flow's gateway binding.
   Subscriptions are created, never upserted, because an upserted subscription gets no topic.
3. In Package Builder, open **Plant Sim Edge Aggregation**, lint it, then choose **Download as .fuuz File**.

**Prerequisites in the target tenant:**
- A device gateway with id `sims-gateway` (or retargeted with `SIMS_GATEWAY`) that reaches the historian on this computer.
- The historian running with its `historian-hf` feeder.
- The gateway's image is never pinned: use `:latest`.

## The exercise

1. Look at the raw data on-prem: open the QuestDB console (`http://localhost:9124`) and run
   `SELECT count() FROM tag_raw`, then the same query again a minute later. It grows by about 57 600 rows a minute.
2. Look at the edge flow on the gateway (`simsEdgeAggregate`): the query, the shape, the POST. Wait for the next
   5-minute mark, or run it by hand with `{ "windowEnd": … }`.
3. Look at the result in the cloud: in the data explorer, `SimsEdgeAggregate` has 96 new rows per window and
   `SimsEdgeAggregateBatch` has one row with `reduction` about 3000.
4. Run `simsEdgeAggregateVolume`: raw versus stored rows per day, and how much the on-prem table holds now.
5. Find the fault: trend `max` of `BIW-CV03/VibX` (and `avg` of `BIW-CV03/BrgTempDE`) over a couple of hours. The
   drive-end bearing is failing on a 2-hour cycle. Compare `max` with `avg` on any vibration tag: the short impulses
   show only in `max` and `stddev`. That is why the edge flow sends more than the average.
6. Cut the cord: stop the gateway's internet link (or the cloud flow) for a window or two, then bring it back. The
   subscription has store and forward on, so the gateway's buffer should deliver the missed batches. This is still to
   be verified on a tenant (see Status).

## Tests

These checks run in `npm test` in the historian folder, against the QuestDB stand-in. `npm run test:e2e` runs the same
checks against a real `questdb/questdb:10.0.1`.

- **Edge flow:** the window, query, device call and shape steps run as on the gateway, against ten minutes of 10 Hz
  data. Every aggregate is checked against the raw samples. Also covered: windows inside and outside the data, and a
  refused logon going down the catch path.
- **Cloud flows:** the parse, both upsert variable sets and the log line.
- **Volume flow:** checked with the on-prem count, including the cloud's `{ error: null }` answer on success
  (`$exists(null)` is true in JSONata, so the guard also tests for `null`).
- **Backfill flow:** windows with raw rows give the same aggregates as the edge flow, a window without raw rows is
  skipped, and a missing `windowEnds` or an unreachable historian fails the run.
- **Records:** the records themselves and the package selections.

## Status

0.1.0. Installed on the Bootcamp 301 sandbox tenant (gateway `bootcamp-gw`, retargeted with `SIMS_GATEWAY`) on
2026-12-04 and run end to end:

- The 5-minute edge run for 14:50–14:55 read 288 000 raw rows on-prem and stored 96 `SimsEdgeAggregate` rows plus
  one `SimsEdgeAggregateBatch` row with `reduction` 3000.
- The stored `BIW-CV03/VibX` row (count 3000, avg 2.9217, max 9.831, stddev 0.3094) matches the same query run
  straight on `tag_raw`.
- `upsert<Model>` with `{ where, create, update }` works on both models. The edge flow's node shapes work on the
  gateway.

Also tested here: every transform, on the stub and on a real QuestDB 10.0.1, and the high-rate feeder against a real
QuestDB (backfill, then live at about 960 rows/s).

Learned on the tenant:

- **Gateway flow sync:** a gateway loads a newly deployed edge flow at its next flow sync. A deploy that lands just
  after a sync (here one second after) is not picked up. Changing the flow's header, for example its log level,
  makes the gateway sync again.
- **Scheduling:** the `cronSchedule` node exists only in Edge (and Screen) flows. Integration and System flows use
  `schedule` instead, which needs a schedule record.

Cut the cord (bootcamp-gw, netctl on :4861, `mode: drop`), 2026-12-04:

| Cut (UTC) | Batches held by the gateway | Reached Fuuz |
|---|---|---|
| 20:03:45 to 20:17:22 | 2 (runs 20:07:51, 20:12:51) | only the newest: window 20:05, received 20:17:19 |
| 20:22:42 to 20:37:42 | 3 (runs 20:22:51, 20:27:51, 20:32:51) | only the newest: window 20:25, received 20:37:45 |

The gateway's queue (`subscriptionCache.db`) held every batch and marked every one sent, but with
`continuousValues: false` store and forward delivers only the newest held value per subscription: every earlier
window of the cut was lost. A batch is a message, not a reading, so the subscription now sets
`continuousValues: true`. The raw rows of a lost window are still in QuestDB; the edge flow only aggregates the
window that just closed, so it does not go back for them.

With `continuousValues: true` (gateway restarted to load it), a third cut, 21:08:18 to 21:23:18, held 3 batches and
the gateway delivered all three, but in one message whose value is an array of the batches.
`simsEdgeAggregateStore` 1.0.0 expected one batch per message and refused it (`gatewayId` got an array). From 1.1.0
the store flow reads a message as a list of batches and stores each one.

Fourth cut, 21:28:22 to 21:43:22, with both fixes: the gateway held the runs of 21:31:24, 21:36:24 and 21:41:24, and
at 21:43:55 one message brought all three. `SimsEdgeAggregateBatch` has the windows 21:25, 21:30 and 21:35, each
288000 raw rows -> 96 aggregate rows, aggregated during the cut and received after it; `SimsEdgeAggregate` has the
288 rows. Store and forward works end to end.

Still to confirm:

- that the Package Builder installer creates and deploys the two models (the sandbox install created them through
  the MCP tool)
