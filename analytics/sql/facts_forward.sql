-- facts_forward.sql — the next plc_fact rows after the facts cursor, in forwarding order (per
-- WorkUnit in seq order; ts first so the cursor can be a timestamp). Local stand-in for the
-- store-and-forward path (contracts/harness-api.md § v1.3); Phase F uses the gateway queue instead.
--
-- @param $1 cursor  ISO  the facts watermark: last forwarded ts (exclusive)
-- @param $2 limit   n    the rate budget of this tick, plus one row to see where a timestamp ends
--
-- Output: ts, workunit, seq, fact_id, type, payload
SELECT ts, workunit, seq, fact_id, type, payload
FROM plc_fact
WHERE ts > $1
ORDER BY ts, workunit, seq
LIMIT $2
