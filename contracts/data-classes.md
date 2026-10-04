# Data classes: what goes where

| Class | Source on the wire | Edge store (QuestDB) | To mesIsa95 | Cadence |
|---|---|---|---|---|
| **Raw signals** | every tag on subscription A | `signal_raw` (+ MVs `signal_1m/5m/1h`) | never raw | — |
| **Events** | `Events/Ring` per WorkUnit (sub A) | `machine_state`, `production_event`, `alarm_event`, `quality_measure` | via the 5-min stream (summaries) | 5 min |
| **Real-time facts** | `PLC/Facts/Ring` per WorkUnit (sub B, **store-and-forward**) | `plc_fact` | `coilLineRouter` 320/321/323/314/328, critical alarms → `OperationalSignal` | real time |
| **5-min push** | computed by the edge flow from QuestDB | `asset_health`, `sync_state` | `OperationalSignal`, `Equipment` usage counters, `edgeTelemetry` models | 5 min, watermark |
| **Ground truth** | never on the wire. The sim writes it directly over ILP. | `sim_truth` | never | — |

## Event ring
`Events/Seq` + `Events/Ring` (JSON array, the last **128** events, oldest first) on every WorkUnit.
They work like the fact ring: deterministic `id` = `<WorkUnit>:E<seq>`, and the consumer dedupes on
`id`. Subscription A has no store-and-forward, because the edge flow is local to the gateway.

```json
{ "id": "RF02:E5531", "seq": 5531, "kind": "state", "occurredAt": "2026-10-04T14:03:11.250Z", "workUnit": "RF02",
  "data": { "state": "Fault", "prevState": "Running", "reason": "JAM", "uow": "C-2610-00042", "job": "TEST-WO-2101" } }
```

| kind | data → QuestDB table/columns |
|---|---|
| `state` | `state, prevState, reason, uow, job` → `machine_state` |
| `production` | `kind` (below), `uow, job, seq, qty, lengthM, weightKg, good, scrapReason, detail` → `production_event` (event_id = ring id) |
| `alarm` | `module, code, severity, active, text` → `alarm_event` |
| `quality` | `characteristic, value, target, lsl, usl, inSpec, uow, job` → `quality_measure` |

Production kinds: `uow_start`, `uow_end`, `cut_line_start`, `cut_line_done`, `stack`, `bundle`,
`mult` (slitter, one per strand per pass), `changeover_start`, `changeover_end`, `tool_change`,
`scrap`, `phase_start`, `phase_end`, `batch_start`, `batch_end`.
**There is no per-piece event.** Per-piece values (cut length, peak tonnage, shot weight) are
`perCycle` signals in `signal_raw`. Pieces are counted by `Status/GoodCount` and by Count facts.
This keeps the event rate bounded at about 1/s per WorkUnit.

## Real-time list (store-and-forward) and why
| Fact | Why it cannot wait 5 minutes |
|---|---|
| Stop / Resume | It drives the Work Center Board state, the downtime prompt for the operator, and OEE availability |
| Count | It drives job progress, cut-line completion, LengthSinceMount quality checks and Smartcut advice |
| CommandAck / CommandFailed | It closes the MES → PLC command loop. A failed LoadCutLine must reach the operator now. |
| ToolingChanged | Job-start gates check tooling (TOOLING_MISMATCH) |
| CriticalAlarm (severity 5) | Safety, e.g. a press brake stopping time over its limit, or an overload trip |

Everything else is analysis, and 5 minutes is fine for it.

## 5-minute push (edge flow `psPush5m`)
One stream per target, each with its own watermark in `sync_state`:

| Stream | Content | Target in mesIsa95 | Deterministic id |
|---|---|---|---|
| `health` | per asset/indicator: score, status, RUL, confidence, evidence. **Opens, updates or resolves** a signal on a status change (with hysteresis); rows that only update an open signal still refresh severity/confidence/payload. | `OperationalSignal` (Maintenance category; SignalType per detector) | `ps:<workunit>:<module>:<indicator>:<openedAt>` |
| `usage` | strokes, knife cut-km, blade cuts, run hours (latest value) | `Equipment` usage counters | the Equipment row |
| `aggregate` | 5-min stats for tags with `push: '5m'`: avg/min/max/last/n/n_bad; counters as deltas | `edgeTelemetry.EquipmentSignalAggregate` (new module) | `<path>:<windowStart>` |
| `quality` | per unit of work: count, mean, min, max, out-of-spec count per characteristic | `edgeTelemetry.UowQualitySummary` | `<workunit>:<uow>:<characteristic>` |

**Not pushed:** OEE (the core computes it from state history and counts), raw samples, per-piece values.

Run: `[watermark, min(now − 2 min, watermark + maxChunk))`. maxChunk is 1 h by default, so one run
pushes at most 12 windows and a long outage drains over several runs. The watermark row is written
**after** the push succeeds. **Backfill is the same flow catching up, not a separate path.**

## Volumes (steel processing, size M, defaults)
| | per day |
|---|---|
| `signal_raw` rows (before deadband ≈ 300/s) | ≈ 8–15 M (deadband cuts it to about a third) |
| facts → MES | ≈ 3–6 k |
| aggregate rows → MES (about 120 push tags × 288 windows) | ≈ 35 k |
| health rows → MES | ≈ 9 k (most are updates of open signals) |
