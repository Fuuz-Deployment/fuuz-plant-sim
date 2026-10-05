# Analytics harness API: `harness` `:4853`

The harness runs **exactly what the 5-minute edge flow will run**: the SQL in `analytics/sql/`
(over PG wire, with the questdb driver's `{query, parameters:[{value}]}` shape) and the JSONata in
`analytics/jsonata/`. Locally it pushes to a **sink** in place of mesIsa95, with the same payloads,
ids and watermarks, so the catch-up and backfill logic is proven before Phase F.
**The algorithm logic lives only in SQL and JSONata files.** JS only orchestrates.

Console path: `/api/harness/*`. No auth (local).

| Method | Path | Returns / effect |
|---|---|---|
| GET | `/health` | `{ok, qdb:{up, lastError}, schedule:{everySec, nextRunAt, running}, sink:{offline, since}}` |
| GET | `/streams` | `[{stream, watermark, lagSec, lastRun:{at, ok, windows, rows, ms, message}, pendingWindows, lastCatchUp:{from, to, windows, rows, startedAt, finishedAt}\|null}]` for `health`, `usage`, `aggregate`, `quality` (data-classes.md § 5-minute push). `lastCatchUp` is the most recent run that drained more than one window after the sink was offline: the server-side record of the outage result. |
| POST | `/run` | `{streams?:[…]}` runs once now and returns the per-stream results (same shape as `lastRun`) |
| GET | `/health-table` | latest `asset_health` per asset and indicator, ranked worst first: `[{workunit, module, indicator, value, score, status, rulH, confidence, failureMode, since, detail}]`. `?workunit=` narrows it. |
| GET | `/signals` | the OperationalSignal payloads currently **open in the sink**, which is what mesIsa95 would hold: `[{id, signalType, equipmentCode, severity, confidence, state, detectedAt, payload}]`. While the sink is offline it keeps showing the last delivered state; signals computed but not yet delivered are listed under `pending` (`{open:[…], pending:[…]}`). |
| GET | `/sink` | `?stream=&limit=100` → the last pushed payloads, as they would reach mesIsa95 |
| POST | `/sink/offline` | `{offline: true\|false}`. Simulates the cloud link being down: pushes fail, watermarks hold. Restoring catches up in `maxChunk` steps. This is the local rehearsal of the WAN-cut demo for the 5-minute stream. |
| GET | `/score/latest` | the last scoring report (below), or 404 |
| POST | `/score` | `{from, to}` (ISO, **sim time**) scores detections against `sim_truth` over the window. → report |

## Edge store monitoring and the offline model (v1.3)

The harness is the edge-side observer. It reads QuestDB directly, owns the forward watermarks and
knows the link state. The **link is down** while the sink is offline **or** netctl reports
`state: down` (`NETCTL_URL`, default `http://gateway:4860`; unreachable means up). A real WAN cut
therefore stops local forwarding too.

**`facts` stream (local stand-in for the store-and-forward path).** Every 10 s it forwards
`plc_fact` rows after its cursor to the sink, per WorkUnit in seq order, with the same
exactly-once rules as the Phase F cloud ingest. The cursor lives in `sync_state` (stream
`facts`, `window_end` = last forwarded ts, rows). While the link is down, the backlog grows. On
restore it drains at `FACTS_FORWARD_RATE` rows/s (default 50, the stand-in for the Fuuz write rate).
In Phase F the real gateway queue and the EdgeFactCursor replace it, with the same JSON shapes.

| Method | Path | Returns |
|---|---|---|
| GET | `/ingest` | edge store health. The shape is below; every figure is measured, not configured. |
| GET | `/offline-budget` | `?outageH=&writeRate=&reserveGb=` → the budget below |

`/ingest`:
```json
{ "at": "…", "link": { "up": true, "source": "netctl|sink|none", "since": "…" },
  "qdb": { "up": true, "version": "10.0.1", "tablesBytes": 0,
           "volume": { "path": "/qdb", "totalBytes": 0, "freeBytes": 0, "usedPct": 0 } | null,
           "walQueueTxns": 0, "suspendedTables": [] },
  "ingest": { "rowsPerSec": 0, "pointsPerSec": 0,
              "arrivalLatencyMs": { "p50": 0, "p95": 0 },
              "byTable": [{ "table": "signal_raw", "rowsPerSec": 0 }] },
  "tables": [{ "table": "signal_raw", "rows": 0, "bytes": 0, "ttlDays": 14, "oldest": "…", "newest": "…",
               "byDay": [{ "day": "2026-10-05", "rows": 0, "bytes": 0 }] }],
  "forward": { "streams": [{ "stream": "health|usage|aggregate|quality|facts", "watermark": "…",
                             "waitingRows": 0, "oldestUnsentAgeSec": 0, "forwardedRows24h": 0, "lastPushAt": "…" }],
               "totalWaitingRows": 0, "oldestUnsentAgeSec": 0 } }
```
- `pointsPerSec` is the `signal_raw` rate: one point is one tag sample. `rowsPerSec` covers all tables.
- `walQueueTxns` = Σ(sequencerTxn − writerTxn) from `wal_tables()`. That is QuestDB's write queue depth.
- `arrivalLatencyMs` = `rt − ts` over the last minute of `signal_raw`. It is the end-to-end write
  latency, and it shows store-and-forward replay.
- `volume` = `statfs` of the QuestDB data volume, mounted read-only at `/qdb`. It is null if the
  volume is not mounted.
- Sizes come from `table_partitions()`.

`/offline-budget`:
```json
{ "inputs": { "freeBytes": 0, "reserveBytes": 0, "growthBytesPerDay": 0, "outageH": 24,
              "writeRate": 50, "ingestRowsPerSec": 0, "scheduleSec": 300, "maxChunkMin": 60 },
  "disk": { "headroomDays": 0 },
  "retention": [{ "stream": "aggregate", "source": "signal_1m", "ttlDays": 30, "limitDays": 30 }],
  "maxOfflineDays": 0, "limitedBy": "disk|retention:<stream>",
  "catchUp": [{ "stream": "facts", "backlogRows": 0, "hours": 0 }],
  "catchUpHours": 0, "assumptions": ["…"] }
```
- **Headroom** = (free − reserve) ÷ growth per day (growth measured from the last complete days).
- **Retention limit per stream**: the TTL of the table the stream reads, minus its look-back. A
  longer outage silently loses the oldest unsent windows. That is the number that matters.
- **Catch-up:**
  - 5-min streams drain `maxChunk` per `schedule`, so hours = outageH × schedule ÷ (maxChunk −
    schedule), bounded below by rows ÷ writeRate;
  - facts: hours = backlogRows ÷ (writeRate − arrival rate).

**Score report:**
```json
{ "window": {"from": "…", "to": "…"}, "assetWeeks": 41.2,
  "summary": { "failures": 23, "detectedBeforeF": 19, "detectedBeforeF24h": 15, "missed": 4,
               "falseAlerts": 6, "falseAlertsPerAssetWeek": 0.15, "medianLeadH": 61.5 },
  "byFailureMode": [{ "failureMode": "gearboxBearingWear", "n": 4, "detected": 4, "medianLeadH": 88, "missed": [] }],
  "events": [{ "truthId": "…", "workunit": "RF02", "module": "RF02-STANDS", "failureMode": "…",
               "onset": "…", "p": "…", "f": "…", "firstAlert": "…", "leadH": 70.2, "indicator": "vibration_zone" }],
  "falseAlertList": [{ "workunit": "…", "indicator": "…", "at": "…", "status": "Alert" }] }
```
- A detection is an Alert/Alarm on the failure mode's WorkUnit or module, at or after onset, before
  F (or a reasonable match by indicator).
- A false alert is an Alert/Alarm with no active truth on that asset within ±24 h.
- Sensor faults are not failures. An alert caused by a sensor fault counts as false, which is the
  point.
