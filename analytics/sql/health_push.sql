-- health_push.sql — what the `health` stream pushes for its window: every evaluation in
-- (windowStart, windowEnd] that carried a signal action (open / update / resolve, kept in
-- detail.action + detail.signal) and every health_index row (→ EquipmentHealthSnapshot).
-- asset_health is the outbox: evaluations keep running while the cloud link is down, and the push
-- replays them in maxChunk steps when it is back.
--
-- @param $1 windowStart  ISO  the stream watermark (exclusive)
-- @param $2 windowEnd    ISO  the window end (inclusive: an evaluation at tEval = window end belongs to it)
--
-- Output: ts, workunit, module, indicator, status, score, rul_h, confidence, failure_mode, detail
SELECT ts, workunit, module, indicator, status, score, rul_h, confidence, failure_mode, detail
FROM asset_health
WHERE ts > $1 AND ts <= $2 AND (indicator = 'health_index' OR detail ~ '"action":"')
ORDER BY ts
