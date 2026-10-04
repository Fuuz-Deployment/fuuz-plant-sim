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
