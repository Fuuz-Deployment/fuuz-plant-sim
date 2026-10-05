-- facts_backlog.sql — what the facts stream has not forwarded yet: rows after the cursor and the
-- oldest of them (GET /ingest forward.streams, GET /streams).
--
-- @param $1 cursor  ISO  the facts watermark (exclusive)
--
-- Output: n, oldest
SELECT count() n, min(ts) oldest FROM plc_fact WHERE ts > $1
