-- features_event.sql — level features of EVENT-LATCHED signals, without the running gate: a value the
-- PLC latches at an event while the machine is stopping or stopped (a press brake stopping time measured
-- at every stop) never falls in a fully-running bucket, so features_level.sql cannot see it. Hourly
-- means of the good samples, baseline from the earliest 72 such hours, deviation now, and 24 h / 7 d
-- regression sums for the trend and RUL (algorithm 7: stopping-time trend).
-- The JSONata applies it only to monitors with gate 'none' (plant config).
--
-- @param $1 weekFrom   ISO  tEval − 7 d: the oldest minute read
-- @param $2 tEval      ISO  evaluation time; nothing at or after it is read
-- @param $3 tEvalMs    ms   tEval as epoch milliseconds (bound as $3::long)
--
-- Source: signal_1m (n, n_bad, n_uncertain, avg_v of good samples). One bounded statement.
-- Output: path, workunit, module, signal, bm, bsd, bn (baseline hourly mean / sd / hours),
--         m0 … m4 (newest five hourly means), a0 (age of the newest, hours, negative), n24,
--         s24_n, s24_x, s24_y, s24_xx, s24_xy, s24_yy, s7_n … s7_yy  (x = hours, y = mean − bm)
WITH
m AS (
  SELECT ts, workunit, module, signal, path, (n - n_bad - n_uncertain) k, avg_v a
  FROM signal_1m
  WHERE ts >= $1 AND ts < $2 AND n_bad = 0 AND n_uncertain = 0 AND avg_v IS NOT NULL
    AND signal !~ '^(Status|Events|PLC)/'
),
h AS (
  SELECT ts, workunit, module, signal, path, sum(k) n, sum(k * a) / sum(k) y FROM m SAMPLE BY 1h
),
hx AS (
  SELECT ts, workunit, module, signal, path, n, y, (ts::long - $3::long * 1000) / 3600000000.0 x FROM h
),
hb AS (
  SELECT path, y, row_number() OVER (PARTITION BY path ORDER BY x) rn FROM hx WHERE x < -24
),
b1 AS (SELECT path, avg(y) m, stddev_samp(y) sd FROM hb WHERE rn <= 72 GROUP BY path),
b AS (
  SELECT hb.path path, avg(hb.y) bm, stddev_samp(hb.y) bsd, count() bn
  FROM hb JOIN b1 ON (path)
  WHERE hb.rn <= 72 AND abs(hb.y - b1.m) <= 3 * coalesce(b1.sd, 0) + 1e-9
  GROUP BY hb.path
),
d AS (
  SELECT hx.path path, hx.workunit workunit, hx.module module, hx.signal signal, hx.x x, hx.y - b.bm dev,
         b.bm bm, b.bsd bsd, b.bn bn,
         row_number() OVER (PARTITION BY hx.path ORDER BY hx.x DESC) rk
  FROM hx JOIN b ON (path)
)
SELECT path, workunit, module, signal, first(bm) bm, first(bsd) bsd, first(bn) bn,
  max(CASE WHEN rk = 1 THEN dev END) m0,
  max(CASE WHEN rk = 2 THEN dev END) m1,
  max(CASE WHEN rk = 3 THEN dev END) m2,
  max(CASE WHEN rk = 4 THEN dev END) m3,
  max(CASE WHEN rk = 5 THEN dev END) m4,
  max(CASE WHEN rk = 1 THEN x END) a0,
  sum(CASE WHEN x >= -24 THEN 1 ELSE 0 END) n24,
  sum(CASE WHEN x >= -24 THEN 1 ELSE 0 END) s24_n,
  sum(CASE WHEN x >= -24 THEN x END) s24_x,
  sum(CASE WHEN x >= -24 THEN dev END) s24_y,
  sum(CASE WHEN x >= -24 THEN x * x END) s24_xx,
  sum(CASE WHEN x >= -24 THEN x * dev END) s24_xy,
  sum(CASE WHEN x >= -24 THEN dev * dev END) s24_yy,
  count() s7_n, sum(x) s7_x, sum(dev) s7_y, sum(x * x) s7_xx, sum(x * dev) s7_xy, sum(dev * dev) s7_yy
FROM d
GROUP BY path, workunit, module, signal
