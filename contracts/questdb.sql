-- plant-sim edge store — QuestDB 10.0.1 DDL (contract, wave 0).
--
-- Verified by applying it to a running QuestDB 10.0.1 (contracts/test/questdb-ddl.test.mjs).
-- Every statement is idempotent (IF NOT EXISTS), so the collector / harness / gateway setup can
-- apply the whole file on every start.
--
-- CONVENTIONS
--   * Every table is a WAL table with DEDUP UPSERT KEYS. Replays from gateway store-and-forward,
--     collector restarts and backfill re-runs therefore converge instead of duplicating.
--   * Hierarchy columns are SYMBOLs holding the MES app's Equipment CODES (never sim-internal keys):
--     site = Site code, area = Area code, line = ProductionLine/ProcessCell code,
--     workunit = WorkUnit/Unit code, module = EquipmentModule code ('' when the signal is on the WorkUnit).
--   * `path` is the full OPC UA browse path of the tag (contracts/namespace.md) and is the
--     identity of a signal — it is the dedup key, the hierarchy columns are for querying.
--   * Quality `q` is the OPC UA StatusCode as a SIGNED 32-bit INT:
--        good       q >= 0 AND q < 1073741824   (0x00000000..0x3FFFFFFF)
--        uncertain  q >= 1073741824             (0x40000000..0x7FFFFFFF)
--        bad        q < 0                       (0x80000000.. has the sign bit set)
--     Bad samples are STORED, never dropped. Aggregates exclude them and count them separately.
--   * Values: numeric/boolean/enum/counter -> v DOUBLE (booleans 0/1, enums the state index);
--     strings -> vs VARCHAR (v null).
--   * `src` = live | backfill | replay. Backfilled history is real data for every consumer, the
--     column exists so a demo can show which is which.
--   * `rt` = receive time (when the collector/gateway wrote it). rt - ts is arrival latency,
--     which is how store-and-forward replay becomes visible.

-- ─── raw signals (local only, never pushed) ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS signal_raw (
  ts        TIMESTAMP,
  site      SYMBOL CAPACITY 64,
  area      SYMBOL CAPACITY 256,
  line      SYMBOL CAPACITY 1024,
  workunit  SYMBOL CAPACITY 4096,
  module    SYMBOL CAPACITY 8192,
  signal    SYMBOL CAPACITY 4096,
  path      SYMBOL CAPACITY 65536,
  v         DOUBLE,
  vs        VARCHAR,
  q         INT,
  src       SYMBOL CAPACITY 8,
  rt        TIMESTAMP
) TIMESTAMP(ts) PARTITION BY DAY TTL 14 DAYS WAL
  DEDUP UPSERT KEYS(ts, path);

-- ─── events ────────────────────────────────────────────────────────────────────────────
-- Machine state transitions. reason uses the app's DowntimeReason codes where one applies.
CREATE TABLE IF NOT EXISTS machine_state (
  ts          TIMESTAMP,
  site        SYMBOL, area SYMBOL, line SYMBOL,
  workunit    SYMBOL CAPACITY 4096,
  state       SYMBOL CAPACITY 32,
  prev_state  SYMBOL CAPACITY 32,
  reason      SYMBOL CAPACITY 256,
  uow         VARCHAR,           -- unit of work id (coil lot, heat, batch, shot lot …)
  job         VARCHAR,           -- work order number when MES-driven
  src         SYMBOL CAPACITY 8,
  rt          TIMESTAMP
) TIMESTAMP(ts) PARTITION BY MONTH WAL
  DEDUP UPSERT KEYS(ts, workunit);

-- Production: uow_start, uow_end, piece, cycle, stack, bundle, mult, changeover_start/end,
-- tool_change, scrap … (kinds enumerated in contracts/data-classes.md).
CREATE TABLE IF NOT EXISTS production_event (
  ts            TIMESTAMP,
  site          SYMBOL, area SYMBOL, line SYMBOL,
  workunit      SYMBOL CAPACITY 4096,
  kind          SYMBOL CAPACITY 64,
  event_id      VARCHAR,         -- the event-ring id <workunit>:E<seq> (data-classes.md)
  uow           VARCHAR,
  job           VARCHAR,
  seq           INT,             -- cut-line / step sequence when applicable
  qty           DOUBLE,
  length_m      DOUBLE,
  weight_kg     DOUBLE,
  good          BOOLEAN,
  scrap_reason  SYMBOL CAPACITY 256,
  detail        VARCHAR,         -- JSON for anything kind-specific
  src           SYMBOL CAPACITY 8,
  rt            TIMESTAMP
) TIMESTAMP(ts) PARTITION BY DAY WAL
  DEDUP UPSERT KEYS(ts, event_id);

CREATE TABLE IF NOT EXISTS alarm_event (
  ts        TIMESTAMP,
  site      SYMBOL, area SYMBOL, line SYMBOL,
  workunit  SYMBOL CAPACITY 4096,
  module    SYMBOL CAPACITY 8192,
  code      SYMBOL CAPACITY 1024,
  severity  INT,                 -- 1..5, 5 = critical (critical alarms are also real-time facts)
  active    BOOLEAN,
  text      VARCHAR,
  event_id  VARCHAR,
  src       SYMBOL CAPACITY 8,
  rt        TIMESTAMP
) TIMESTAMP(ts) PARTITION BY MONTH WAL
  DEDUP UPSERT KEYS(ts, event_id);

CREATE TABLE IF NOT EXISTS quality_measure (
  ts              TIMESTAMP,
  site            SYMBOL, area SYMBOL, line SYMBOL,
  workunit        SYMBOL CAPACITY 4096,
  characteristic  SYMBOL CAPACITY 1024,
  value           DOUBLE,
  target          DOUBLE,
  lsl             DOUBLE,
  usl             DOUBLE,
  in_spec         BOOLEAN,
  uow             VARCHAR,
  job             VARCHAR,
  src             SYMBOL CAPACITY 8,
  rt              TIMESTAMP
) TIMESTAMP(ts) PARTITION BY MONTH WAL
  DEDUP UPSERT KEYS(ts, workunit, characteristic);

-- ─── PLC interface logs (contracts/plc-interface.md) ───────────────────────────────────
-- Every fact exactly as the PLC (sim) emitted it. This is the reconciliation source for the
-- cloud-cut demo: every row here must appear in mesIsa95 exactly once with ts as its time.
CREATE TABLE IF NOT EXISTS plc_fact (
  ts        TIMESTAMP,           -- fact.occurredAt (source time)
  workunit  SYMBOL CAPACITY 4096,
  seq       LONG,
  fact_id   VARCHAR,             -- <workunit>:<seq>
  type      SYMBOL CAPACITY 32,
  payload   VARCHAR,             -- JSON
  src       SYMBOL CAPACITY 8,
  rt        TIMESTAMP
) TIMESTAMP(ts) PARTITION BY MONTH WAL
  DEDUP UPSERT KEYS(ts, workunit, seq);

CREATE TABLE IF NOT EXISTS plc_command (
  ts        TIMESTAMP,           -- when the sim received it
  workunit  SYMBOL CAPACITY 4096,
  seq       LONG,
  code      VARCHAR,             -- MES commandCode (echoed in the ack)
  type      SYMBOL CAPACITY 32,
  payload   VARCHAR,
  result    SYMBOL CAPACITY 8,   -- Acknowledged | Failed
  message   VARCHAR,
  rt        TIMESTAMP
) TIMESTAMP(ts) PARTITION BY MONTH WAL
  DEDUP UPSERT KEYS(ts, workunit, seq);

-- ─── algorithm outputs (analytics/, written by the 5-min edge flow) ────────────────────
CREATE TABLE IF NOT EXISTS asset_health (
  ts          TIMESTAMP,         -- window end of the run that computed it
  site        SYMBOL, area SYMBOL, line SYMBOL,
  workunit    SYMBOL CAPACITY 4096,
  module      SYMBOL CAPACITY 8192,
  indicator   SYMBOL CAPACITY 256,   -- e.g. vibration_zone, bearing_temp_rise, knife_wear, health_index
  value       DOUBLE,
  score       DOUBLE,            -- 0..100, 100 = healthy
  status      SYMBOL CAPACITY 8, -- Good | Watch | Alert | Alarm (after hysteresis)
  rul_h       DOUBLE,            -- null unless the trend is significant
  confidence  DOUBLE,            -- 0..1
  failure_mode SYMBOL CAPACITY 256,
  detail      VARCHAR,           -- JSON evidence (slope, r2, baseline, zone …)
  run_id      VARCHAR
) TIMESTAMP(ts) PARTITION BY MONTH WAL
  DEDUP UPSERT KEYS(ts, workunit, module, indicator);

-- ─── sync watermarks (one stream per push target) ──────────────────────────────────────
-- Append-only log. The current watermark of a stream is its latest ok=true row:
--   SELECT stream, window_end FROM sync_state WHERE ok LATEST ON ts PARTITION BY stream;
-- Writing the watermark AFTER a successful push is what makes delivery at-least-once; the
-- deterministic ids on the Fuuz side make it exactly-once in effect.
CREATE TABLE IF NOT EXISTS sync_state (
  ts          TIMESTAMP,
  stream      SYMBOL CAPACITY 64,
  window_start TIMESTAMP,
  window_end  TIMESTAMP,
  rows        LONG,
  ok          BOOLEAN,
  message     VARCHAR,
  run_id      VARCHAR
) TIMESTAMP(ts) PARTITION BY MONTH WAL;

-- ─── ground truth (ONLY analytics/score reads this) ────────────────────────────────────
CREATE TABLE IF NOT EXISTS sim_truth (
  ts            TIMESTAMP,       -- onset
  truth_id      VARCHAR,
  site          SYMBOL, area SYMBOL, line SYMBOL,
  workunit      SYMBOL CAPACITY 4096,
  module        SYMBOL CAPACITY 8192,
  failure_mode  SYMBOL CAPACITY 256,
  p_ts          TIMESTAMP,       -- detectable (P on the P-F curve)
  f_ts          TIMESTAMP,       -- functional failure (forces Fault)
  cleared_ts    TIMESTAMP,       -- repaired / cleared (null while active)
  affected      VARCHAR,         -- JSON array of signal paths
  injected_by   SYMBOL CAPACITY 8, -- random | manual | scenario
  src           SYMBOL CAPACITY 8
) TIMESTAMP(ts) PARTITION BY MONTH WAL
  DEDUP UPSERT KEYS(ts, truth_id);

-- ─── rollups (materialized views, refreshed incrementally by QuestDB) ──────────────────
-- Aggregates use GOOD samples only; bad/uncertain are counted, never averaged.
-- avg_v is the arithmetic mean of stored samples. Samples are deadband/on-change, so this is
-- NOT time-weighted; analytics/ computes time-weighted means where it matters (see data-classes.md).
CREATE MATERIALIZED VIEW IF NOT EXISTS signal_1m AS (
  SELECT ts, site, area, line, workunit, module, signal, path,
    avg(CASE WHEN q >= 0 AND q < 1073741824 THEN v END)      AS avg_v,
    min(CASE WHEN q >= 0 AND q < 1073741824 THEN v END)      AS min_v,
    max(CASE WHEN q >= 0 AND q < 1073741824 THEN v END)      AS max_v,
    stddev_samp(CASE WHEN q >= 0 AND q < 1073741824 THEN v END) AS sd_v,
    last(v)                                                  AS last_v,
    count()                                                  AS n,
    sum(CASE WHEN q < 0 THEN 1 ELSE 0 END)                   AS n_bad,
    sum(CASE WHEN q >= 1073741824 THEN 1 ELSE 0 END)         AS n_uncertain
  FROM signal_raw
  SAMPLE BY 1m
) PARTITION BY DAY TTL 30 DAYS;

-- 5-minute and hourly roll up from the 1-minute view. avg of avgs is weighted by n_good so it
-- stays a true mean of the underlying good samples.
CREATE MATERIALIZED VIEW IF NOT EXISTS signal_5m AS (
  SELECT ts, site, area, line, workunit, module, signal, path,
    sum(avg_v * (n - n_bad - n_uncertain)) / sum(n - n_bad - n_uncertain) AS avg_v,
    min(min_v) AS min_v,
    max(max_v) AS max_v,
    last(last_v) AS last_v,
    sum(n) AS n,
    sum(n_bad) AS n_bad,
    sum(n_uncertain) AS n_uncertain
  FROM signal_1m
  SAMPLE BY 5m
) PARTITION BY DAY TTL 180 DAYS;

CREATE MATERIALIZED VIEW IF NOT EXISTS signal_1h AS (
  SELECT ts, site, area, line, workunit, module, signal, path,
    sum(avg_v * (n - n_bad - n_uncertain)) / sum(n - n_bad - n_uncertain) AS avg_v,
    min(min_v) AS min_v,
    max(max_v) AS max_v,
    last(last_v) AS last_v,
    sum(n) AS n,
    sum(n_bad) AS n_bad,
    sum(n_uncertain) AS n_uncertain
  FROM signal_5m
  SAMPLE BY 1h
) PARTITION BY MONTH;
