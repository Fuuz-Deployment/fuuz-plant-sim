# analytics/ — the 5-minute edge analytics (agent F)

Condition monitoring, usage counters, 5-minute aggregates and per-coil quality, computed from
QuestDB at the edge and pushed to mesIsa95 every 5 minutes by watermark. **All algorithm logic is in
[`sql/`](sql/) and [`jsonata/`](jsonata/)**; the JavaScript in [`harness/`](harness/) only loads those
files, binds parameters, runs SQL then JSONata, writes ILP, pushes to a sink and moves watermarks —
exactly the four things the Phase F edge flow can do (questdb `query`, standard JSONata, `writeRaw`,
push to mesIsa95).

```
analytics/
  sql/            one bounded statement per file; parameters declared in the header (-- @param $n name)
  jsonata/        standard JSONata, one transform per file, input/output documented in the header
  config/         detectors.json (thresholds, ISO classes, hysteresis) + plants/<type>-<size>.json (generated)
  harness/        server.mjs (HTTP :4853), cli.mjs, streams.mjs (watermarks, windows), pipeline.mjs,
                  sink.mjs (mesIsa95 stand-in), qdb.mjs (driver shapes), files.mjs, sqlfile.mjs, config.mjs,
                  link.mjs (WAN state), facts.mjs (facts stream), ingest.mjs + budget.mjs (v1.3 monitoring)
  score/          score.mjs (the only reader of sim_truth), service.mjs (POST /score), replay.mjs,
                  scenarios/<plantType>.json (scoring datasets), reports/ (score reports)
  tools/          build-config.mjs (plant config from the profiles), dataset.mjs (14-day backfill with
                  scenarios), prepare.mjs (datasets + feature cache), q.mjs / sqltry.mjs / eval-once.mjs /
                  debug-state.mjs (dev helpers)
  test/           jsonata (fixed inputs), sql (real QuestDB), catchup (WAN-cut rehearsal), server (API shapes),
                  v13 (offline budget, netctl link, facts outage)
```

## Run

```bash
npm install
TZ=UTC PLANT_TYPE=metal-fab PLANT_SIZE=M QDB_HTTP=http://localhost:9600 \
  QDB_PG=postgres://admin:quest@localhost:9601/qdb npm start            # :4853, runs every 5 min
node harness/cli.mjs run | streams | signals | offline on|off | score --from <ISO> --to <ISO>
TZ=UTC PLANT_TYPE=metal-fab START_AT=2026-09-20T00:00:00Z node harness/cli.mjs run --local --drain
npm test        # unit + SQL + catch-up + API tests; the QuestDB ones need the test instance:
                #   ../tools/qdb-local.sh start agentF-test 9650   (they skip when it is down)
```
Env: `PORT` 4853 · `QDB_HTTP` · `QDB_PG` · `PLANT_TYPE`/`PLANT_SIZE`, or `SIM_URL` (the sim's active
plant, followed on swaps, and its sim clock) · `CLOCK` sim|data|wall (default sim with SIM_URL, else
the newest signal_raw time) · `SCHEDULE_SEC` 300 (0 = off) · `MAX_CHUNK_MIN` 60 · `START_AT` (first
watermark when a stream has none; default now − 1 h) · `FAST_CATCHUP=1` (drain back-to-back) ·
`SINK_FILE` · `NETCTL_URL` (http://gateway:4860; empty = no WAN probe) · `FACTS_FORWARD_RATE` 50 rows/s ·
`FACTS_EVERY_SEC` 10 (0 = off) · `QDB_VOLUME` /qdb. Always `TZ=UTC`. Docker: `docker/Dockerfile.harness`
(sets `SIM_URL=http://host.docker.internal:4851`, the engine on this computer, `SINK_FILE=/data/sink.jsonl`; compose mounts the QuestDB volume
read-only at `/qdb`).

## Edge store monitoring and the offline model (contract v1.3)

- **Link** ([harness/link.mjs](harness/link.mjs)): down while the sink is offline OR `GET $NETCTL_URL/wan`
  says `state: down` (polled at most every 5 s; unreachable = up). A down link stops every stream: the
  5-minute streams fail their push and hold their watermarks; health keeps evaluating locally.
- **`facts` stream** ([harness/facts.mjs](harness/facts.mjs), `sql/facts_forward.sql`, `sql/facts_backlog.sql`):
  every 10 s forwards the plc_fact rows after its cursor, per WorkUnit in seq order, at most
  `FACTS_FORWARD_RATE` × elapsed seconds per tick. A batch always ends on a complete timestamp, so the ts
  cursor never splits rows: exactly once. Cursor = `sync_state` stream `facts` (window_end = last forwarded
  ts, rows), written after the sink accepted the batch. In `/streams` with `waitingRows` and `lastCatchUp`.
  `POST /facts/tick {elapsedSec}` runs one step by hand. Limit: a fact landing in QuestDB with a ts older
  than the cursor (late replay) is not forwarded; Phase F keys the cursor on (WorkUnit, seq).
- **`GET /ingest`** ([harness/ingest.mjs](harness/ingest.mjs)): rows/bytes/ttlDays/byDay per table from
  `tables()` + `table_partitions()` (MONTH-partitioned tables: rows per day by `SAMPLE BY 1d`, bytes apportioned
  by rows); rows/s and points/s from row-count samples taken every 10 s (TTL drops clamp to 0); `walQueueTxns`
  = Σ(sequencerTxn − writerTxn) of `wal_tables()` and the suspended tables; arrival latency p50/p95 = rt − ts
  over the newest minute of signal_raw (sort + `LIMIT k, k+1`: QuestDB has no percentile for this);
  `statfs(QDB_VOLUME)`; `qdb.memory` from the Prometheus endpoint (`QDB_METRICS_URL`; jvmUsed = `questdb_memory_jvm_total` − `questdb_memory_jvm_free`, jvmMax = `questdb_memory_jvm_max`, native = `questdb_memory_mem_used`; null when unreachable — the test instance needs `metrics.enabled=true` in its server.conf for the non-null assertion); per stream waitingRows / oldestUnsentAgeSec / forwardedRows24h (sync_state) / lastPushAt.
  waitingRows for `aggregate` counts all signal_5m buckets after the watermark (a superset of the pushed tags).
- **`GET /offline-budget?outageH=&writeRate=&reserveGb=`** ([harness/budget.mjs](harness/budget.mjs)):
  headroom = (free − reserve) ÷ growth/day, growth = mean bytes of the last ≤ 3 complete data days (all
  tables; TTL drops not netted out, so conservative), or the current rate extrapolated when there is no
  complete day (said in `assumptions`). Retention per stream = TTL of the table it reads − its look-back:
  health → asset_health (no TTL; evaluation continues locally), usage → signal_5m (180 − 14 d),
  aggregate → signal_5m (180 − 1 d), quality → quality_measure (no TTL; 7 d look-back), facts → plc_fact
  (no TTL). Catch-up: 5-min streams `outageH × schedule ÷ (maxChunk − schedule)`, bounded below by rows ÷
  writeRate (rows/h = forwarded in the last 24 h ÷ 24); facts `backlog ÷ (writeRate − arrival rate)`.

## The 5-minute run (what the edge flow `psPush5m` does)

Per stream, every run: window `[wm, end)`, `end = floor5(min(now − 2 min, wm + maxChunk))`; compute;
push; **only after a successful push** write `sync_state ok=true` (the new watermark). A failed push
writes `ok=false` and the watermark holds; later runs catch up in `maxChunk` steps (12 windows).

| Stream | Queries (all bounded, no per-tag loops) | Transform | Pushed |
|---|---|---|---|
| `health` | `features_level` + `features_scatter` + `features_event` + `usage_counters` + `health_state` at tEval; then `health_push` over (wm, end] | `indicators` → `health_state` → `ilp_asset_health` (writeRaw); `health_push` | OperationalSignal (latest state per id) + EquipmentHealthSnapshot |
| `usage` | `usage_counters` at end | `usage_push` | usage counters (one record per Equipment counter) |
| `aggregate` | `aggregate_5m` over [wm, end) | `aggregate_push` | EquipmentSignalAggregate per push:'5m' tag × 5-min bucket |
| `quality` | `quality_uow` over [wm, end) | `quality_push` | UowQualitySummary per unit of work × characteristic |
| watermark | `watermarks` (startup) | `ilp_sync_state` (writeRaw) | — |

**Health is a state stream.** It evaluates once per run at `tEval = end` (live: every 5 min; a catch-up
run of 12 windows evaluates once, at its end). `asset_health` is the outbox: each row keeps its signal
action and payload in `detail`, and `health_push` replays everything recorded in (wm, end]. While the
sink is offline the run still evaluates at `floor5(now − 2 min)` and writes asset_health, so the local
health table keeps moving and nothing is lost: on restore the recorded actions are pushed, collapsed
to the latest state per signal id (mesIsa95 upserts by id).

Run context (bound by name; Phase F computes the same with JSONata date math): `tEval`/`windowEnd` (ISO),
`tEvalMs` (epoch ms, bound as `$n::long`), `windowStart`, `baseFrom` = tEval − 14 d, `weekFrom` = tEval − 7 d,
`recentFrom` = tEval − 24 h. Timestamps are always bare ISO strings (contracts/questdb-notes.md).

## Algorithms (PLAN §7/§8)

| # | Algorithm | SQL | JSONata |
|---|---|---|---|
| 2 | **Load-normalised baseline**: running-only 5-min buckets (ASOF JOIN machine_state; temperatures also 15 min settled; no bad/uncertain sample); bins = speed/load regime (Running vs Slow) × hour of day for temperatures; baseline = the bin's earliest 72 running hours in the 14-day horizon (never the last 24 h), two-pass 3-sd robust; current = median of the last five hourly deviations (≥ 3 needed); z = dev / baseline sd | `features_level.sql` | `indicators.jsonata` |
| 1 | **Vibration RMS → ISO 10816 zone** A–D per machine class (`detectors.json iso10816.byArchetype`), worse of zone and baseline deviation | 〃 | 〃 |
| 3 | **EWMA (τ 2 h) + 24 h / 7 d least-squares slope → RUL** to the Alarm limit, reported only when R² ≥ 0.6 (24 h) or ≥ 0.5 (7 d), else null | 〃 (regression sums) | 〃 |
| 4 | **Thermal rise over ambient per unit of load**: temperature deviation from the hour-of-day, load-binned baseline (the plant publishes no ambient tag; the hour bin carries the ambient sine), minus the scope's **common mode** (median deviation of the other temperatures of the same machine or module: a new lot's melt or mould setpoint moves every zone, a failing heater only one) | 〃 | 〃 |
| 5 | **Hydraulic**: filter dP (slope/RUL), case drain, oil temperature, reservoir level, pressure | 〃 | 〃 |
| 6 | **Usage-based PM %**: counter ÷ the failure mode's `usageDriven.pAt` (from the archetype); Watch 75 %, Alert 90 %, Alarm at P + 50 % of P→F; RUL from the 24 h usage rate | `usage_counters.sql` | 〃 |
| 7 | **Stopping-time trend** (press brake per cycle; blanking-press brake latched at each stop → `features_event.sql`, no running gate) with RUL; **imbalance** (Y1/Y2 parallelism, corner tonnage imbalance, current imbalance — derived monitors) | `features_level.sql`, `features_event.sql` | 〃 |
| — | **Scatter**: hourly sd pooled exactly from signal_1m (minute n/avg/sd), ratio to the baseline spread, gated by a z against the baseline's hour-to-hour spread variability (× 2 for continuous signals, whose spread carries the operating profile; per-cycle values need × 1) | `features_scatter.sql` | 〃 |
| 8 | **Health index with hysteresis and minimum dwell** → asset_health rows, OperationalSignal open/update/resolve, EquipmentHealthSnapshot | `health_state.sql` (previous state) | `health_state.jsonata` |

**What drives the detectors (generic, data only).** `tools/build-config.mjs` reads the resolved plant
(paths, units, ranges, push flags) and the archetypes' failure modes as an **FMEA**: which signals a
mode moves, the direction, the at-F magnitude (evaluated with the machine running and the instance's
params) and the usage counter of usage-driven modes. Algorithm choice is by metadata
(`detectors.json algorithms`: unit `mm/s` → vibration zone, signal `…StoppingTime` → stop time,
`Parallelism|Imbalance|Corner` → imbalance, hydraulic archetype signals → hydraulic, unit `degC` → thermal
rise, else baseline; noise-type effects → scatter). Thresholds are fractions of the most sensitive
mode's magnitude (Watch 0.12, Alert 0.25, Alarm 0.6; or 0.08 with z ≥ 12) **and** a z-score gate (3/4/6).
(A tried refinement — capping the z denominator at 2 × the baseline's successive-difference noise — made
compressor Power alert every evening on its demand profile: 0.38 false alerts/asset-week on metal-fab. Removed.)
It never reads sim_truth. Per-plant config is the generated JSON in `config/plants/`.

**Hysteresis** (`detectors.json hysteresis`): Watch at once, Alert after 1.5 h above, Alarm after 0.5 h;
down only when below the exit threshold (× 0.7) for 4 h and after 6 h in the status (a usage counter reset
drops at once); no data holds the status. A signal opens at Alert, updates every run, resolves at Good.

**Sensor faults**: bad/uncertain samples are excluded by the views and the bucket filters (COMMS, STALE,
FLATLINE, DRIFT once out of range); SPIKE is absorbed by the 5-hour median and the robust baselines;
DRIFT while still in range lasts minutes to ~2 h: it can spoil two hourly values, which the 5-hour median (3 needed) and the 1.5 h Alert dwell absorb.
A COUNTER_RESET fault on a PM counter is not told apart from a tool change (it under-reads PM %: a late
PM call, never a false one).

## Payload shapes (for agent G → Fuuz models)

**OperationalSignal** (`health`; id `ps:<workunit>:<module>:<indicator>:<openedAt ISO>`):
```json
{ "id": "ps:MILL-01:SPINDLE-MILL-01:vibration_zone.SpindleVibration:2026-09-23T16:00:00.000Z",
  "signalType": "VibrationZone", "category": "Maintenance", "equipmentCode": "SPINDLE-MILL-01",
  "workunit": "MILL-01", "module": "SPINDLE-MILL-01", "severity": 3, "confidence": 0.86,
  "state": "Open", "detectedAt": "…", "updatedAt": "…", "resolvedAt": "… (Resolved only)",
  "payload": { "indicator": "vibration_zone.SpindleVibration", "status": "Alert", "score": 22, "value": 4.9,
               "unit": "mm/s", "rulH": 31.5, "failureModes": ["spindleBearingWear"],
               "evidence": { "baseline": 1.29, "baselineSd": 0.04, "dev": 3.6, "ewma": 3.6, "z": 90, "zone": "D",
                             "isoClass": "I", "limitAlert": 1.1, "limitAlarm": 2.7, "slope24": 0.05, "r2_24": 0.8,
                             "slope7": …, "r2_7": …, "hourly": [3.6, 3.5, 3.5], "n24": 160 } } }
```
severity: Watch 2, Alert 3, Alarm 4 (5 is reserved for the real-time critical alarm). signalType per
detector: `VibrationZone`, `BaselineDeviation`, `ThermalRise`, `HydraulicCondition`, `StoppingTimeTrend`,
`LoadImbalance`, `ScatterIncrease`, `UsageBasedPM`.

**EquipmentHealthSnapshot** (`health`; id `<equipmentCode>:<at>`): `{ id, equipmentCode, workunit, module, at,
healthIndex (0–100), status, rulH, confidence, failureMode, worstIndicator, counts:{watch, alert, alarm,
learning, noData}, indicators:[{indicator, status, score, value, rulH}] }` (non-Good indicators only).

**Usage counter** (`usage`; id `<equipmentCode>:<counter>`): `{ id, equipmentCode, workunit, module, counter,
value, unit, at, pmPct?, pAt?, failureMode? }`.

**EquipmentSignalAggregate** (`aggregate`; id `<path>:<bucketStart>`): `{ id, path, equipmentCode, workunit,
module, signal, unit, class, windowStart, windowEnd, avg, min, max, last, n, nBad, delta? }` — avg/min/max
over good samples; `delta` for COUNTER tags (a counter that went down restarts from 0). Buckets with no
sample (value inside its deadband) are not sent.

**UowQualitySummary** (`quality`; id `<workunit>:<uow>:<characteristic>`): `{ id, workunit, uow,
characteristic, job, count, mean, min, max, outOfSpec, outOfSpecPct, target, lsl, usl, firstAt, lastAt, asOf }`.

## Scoring (POST /score, score/replay.mjs)

`score.mjs` follows contracts/harness-api.md, made precise:
- a **failure** is a truth episode with F inside the window; a **detection** is an indicator entering
  Alert/Alarm on that WorkUnit, **whose FMEA modes include the failure mode** (match by indicator: an
  unrelated alert on the same machine is not credited), after onset and before F; `leadH = F − first alert`;
- the **24 h target** counts failures whose P→F (truth) is ≥ 24 h; shorter ones are listed as `shortPF`;
- **planned repairs** (contract v1.2, `f_ts` null, `cleared_ts` set): an alert between onset and the
  repair is "caught before planned repair", lead to the repair; never a false alert;
- a **false alert** (contract) is an asset health_index episode entering Alert/Alarm with no truth on that
  WorkUnit active within ±24 h. Stricter, also reported: **unexplained alerts** = indicator alerts no
  truth *of a mode that indicator watches* explains, merged per asset;
- asset-weeks = WorkUnits × weeks (modules are not counted as assets: the conservative denominator).

Datasets: `tools/dataset.mjs` runs the sim's backfill engine in-process (the code behind POST /backfill,
including its `scenarios` extension) for 14 days with `score/scenarios/<type>.json`: natural onsets
(`startP 0`, the whole onset→P→F curve) and late-life injections (`remainH` running hours to F; the
effect starts part-way up the exp curve, which is a visible step at injection), plus the sim's random
onsets and random sensor faults (faultRate 1).

## Non-standard features relied on

- **JSONata** (npm `jsonata` 2.x, standard library only): `$eval` (parse the detail JSON), `$fromMillis`,
  `$toMillis`, `$replace` with a regex and a function replacement (ILP escaping), `$sort` with a comparator,
  positional binding `#$i`, group-by object constructors. No Fuuz-only functions.
- **QuestDB 10.0.1**: ASOF JOIN against `machine_state`; a CTE re-designated with `TIMESTAMP(te)`; window
  function `row_number() OVER (PARTITION BY … ORDER BY …)`; `LATEST ON … PARTITION BY` (one and three
  columns); `SAMPLE BY 1h` on a sub-query; regex `~`/`!~`; `UNION ALL` with `NULL::double`;
  `dateadd`, `hour`, `first`/`last`, `stddev_samp`, `exp`, `sqrt`, `greatest`, `least`; the materialised
  views `signal_1m`/`signal_5m`. Not usable: `approx_percentile` (non-negative values only), `median`,
  `percentile_*` (absent), ASOF against a filtered sub-query (minutes). The harness alone uses `wal_tables()`
  to wait for its own writes.
