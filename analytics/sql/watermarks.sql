-- watermarks.sql — the current watermark of every push stream: its latest ok=true sync_state row
-- (contracts/questdb.sql § sync watermarks). A failed push writes ok=false and never moves it.
-- No parameters.
-- Output: stream, window_start, window_end, ts
SELECT ts, stream, window_start, window_end FROM sync_state WHERE ok LATEST ON ts PARTITION BY stream
