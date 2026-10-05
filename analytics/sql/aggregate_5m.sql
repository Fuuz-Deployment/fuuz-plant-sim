-- aggregate_5m.sql — 5-minute statistics of every signal in the stream window, plus each signal's
-- last value before the window (so counter deltas can be taken across the window boundary).
-- The JSONata keeps the plant config's push:'5m' tags only.
--
-- @param $1 windowStart  ISO  inclusive
-- @param $2 windowEnd    ISO  exclusive (5-minute aligned)
--
-- Source: signal_5m (avg/min/max over GOOD samples; last_v, n, n_bad over all samples).
-- Output rows: k = 'w' (a window bucket) | 'p' (the latest bucket before windowStart, last_v only):
--   k, ts, path, workunit, module, signal, avg_v, min_v, max_v, last_v, n, n_bad
SELECT * FROM (
  SELECT 'w' k, ts, path, workunit, module, signal, avg_v, min_v, max_v, last_v, n, n_bad
  FROM signal_5m
  WHERE ts >= $1 AND ts < $2 AND signal !~ '^(Events|PLC)/'
  UNION ALL
  SELECT 'p' k, ts, path, workunit, module, signal, NULL::double avg_v, NULL::double min_v, NULL::double max_v, last_v, n, n_bad
  FROM (
    SELECT ts, path, workunit, module, signal, last_v, n, n_bad FROM signal_5m
    WHERE ts >= dateadd('d', -1, $1) AND ts < $1 AND signal !~ '^(Events|PLC)/'
    LATEST ON ts PARTITION BY path
  )
)
