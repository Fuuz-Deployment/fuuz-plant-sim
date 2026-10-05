-- usage_counters.sql — the latest value of every signal now and 24 h ago (algorithm 6, usage-based
-- PM %, and the `usage` push stream). The JSONata keeps only the counters the plant config names
-- (usage-driven failure-mode counters, pushed COUNTER tags, Status/RunHours).
--
-- @param $1 baseFrom     ISO  tEval − 14 d: the oldest bucket read
-- @param $2 tEval        ISO  evaluation time; nothing at or after it is read
-- @param $3 recentFrom   ISO  tEval − 24 h
--
-- Source: signal_5m, LATEST ON per path, buckets with no Bad/Uncertain sample only (so a counter
-- frozen by a COMMS fault is not read). last_v of the newest clean bucket is the value; tEval is a
-- 5-minute boundary, so every bucket read is complete. Two bounded statements fused by a join.
-- Output: path, workunit, module, signal, v (latest), ts (bucket start), v24 (latest before tEval − 24 h)
WITH
cur AS (
  SELECT ts, path, workunit, module, signal, last_v v FROM signal_5m
  WHERE ts >= $1 AND ts < $2 AND n_bad = 0 AND n_uncertain = 0 AND last_v IS NOT NULL AND signal !~ '^(Events|PLC)/'
  LATEST ON ts PARTITION BY path
),
old AS (
  SELECT ts, path, last_v v FROM signal_5m
  WHERE ts >= $1 AND ts < $3 AND n_bad = 0 AND n_uncertain = 0 AND last_v IS NOT NULL AND signal !~ '^(Events|PLC)/'
  LATEST ON ts PARTITION BY path
)
SELECT cur.path path, cur.workunit workunit, cur.module module, cur.signal signal, cur.v v, cur.ts ts, old.v v24
FROM cur LEFT JOIN old ON (path)
