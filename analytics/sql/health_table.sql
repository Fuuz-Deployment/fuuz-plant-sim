-- health_table.sql — the latest asset_health row per asset and indicator (console Health tab and
-- GET /health-table). Harness-side read, not part of the 5-minute flow.
--
-- @param $1 tEval   ISO  read rows before this time (the harness clock + 1 day)
--
-- Output: ts, workunit, module, indicator, value, score, status, rul_h, confidence, failure_mode, detail
SELECT ts, workunit, module, indicator, value, score, status, rul_h, confidence, failure_mode, detail
FROM asset_health
WHERE ts < $1
LATEST ON ts PARTITION BY workunit, module, indicator
