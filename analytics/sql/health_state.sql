-- health_state.sql — the previous run's state of every indicator (hysteresis, dwell timers, open
-- signal), read back from asset_health. The JSONata parses detail.state.
--
-- @param $1 baseFrom   ISO  tEval − 14 d: an indicator not evaluated for 14 days starts fresh
-- @param $2 tEval      ISO  evaluation time; rows at or after it are ignored (a re-run is idempotent)
--
-- Output: workunit, module, indicator, status, score, ts, detail
SELECT ts, workunit, module, indicator, status, score, detail
FROM asset_health
WHERE ts >= $1 AND ts < $2
LATEST ON ts PARTITION BY workunit, module, indicator
