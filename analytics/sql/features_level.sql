-- features_level.sql — level features of every equipment signal (algorithms 2, 3 and 4, and the
-- inputs of 1, 5 and 7): a LOAD-NORMALISED BASELINE from running-only, settled 5-minute buckets,
-- the deviation from it now, its EWMA, and 24 h / 7 d regression sums for slope, R² and RUL.
--
-- @param $1 baseFrom   ISO  tEval − 14 d: the oldest bucket read
-- @param $2 tEval      ISO  evaluation time (the window end of the run); nothing at or after it is read
-- @param $3 tEvalMs    ms   tEval as epoch milliseconds (bound as $3::long)
--
-- Source: signal_5m (materialised view; good samples only) + machine_state (ASOF JOIN).
-- One statement, bounded: at most 14 days of 5-minute buckets of the active plant.
--
-- A bucket counts when
--   * it has no Bad and no Uncertain sample (sensor COMMS / STALE / FLATLINE / DRIFT-out-of-range drop out);
--   * its WorkUnit was Running or Slow for the whole bucket (temperatures: and for 15 min before it, so
--     they have settled; other signals follow the state at once, so a machine with short runs such as a
--     slitter still yields buckets — this is what catches the SL01 recoiler bearing);
--   * it is not a Status/Events/PLC standard node.
-- Bins ("load-normalised"): the speed/load regime sb (0 = Running at rate, 1 = Slow) × hour of day hb
-- for temperature signals (name contains 'Temp'; hb = -1 for all others). In these process models
-- speed and load are set by the state, so the state is the speed bin. (A Status/Speed quintile via a
-- second ASOF JOIN was tried: ASOF against a filtered sub-query takes > 60 s on QuestDB 10.0.1.)
-- The plant publishes no ambient temperature, so the hour-of-day bin is what takes the daily ambient
-- swing out of temperatures (algorithm 4 reads its rise over ambient from this deviation).
--
-- Baseline of a bin = its EARLIEST 72 running hours inside the 14-day horizon (864 buckets; 36 per
-- hour-of-day bin), never the last 24 h. A trailing baseline would learn a slow failure as normal; the
-- earliest window behaves like a commissioning baseline that slides out after 14 days. Two passes: the
-- second drops buckets beyond 3 sd of the first, so spikes and excursions do not widen it. An hour bin
-- with fewer than 6 baseline buckets falls back to the all-hours bin of the same state.
--
-- Output: one row per signal path:
--   path, workunit, module, signal
--   n7, n24, n0              counted buckets in the last 7 d / 24 h / 1 h
--   lvl                      mean level of the last 2 h (absolute; the ISO-zone input)
--   bm, bsd, bn              baseline mean, sd of bucket means, baseline buckets (over the last 24 h's bins)
--   d0 … d4                  mean deviation from the baseline in each of the last five hours (d0 newest)
--   ewma                     EWMA of the deviation, tau 2 h, over the last 12 h
--   ageh                     hours since the newest counted bucket
--   s24_*, s7_*              n, Σx, Σy, Σxx, Σxy, Σyy of (x = hours relative to tEval, y = deviation)
WITH
b5 AS (
  (SELECT dateadd('s', 299, ts) te, ts ts0, workunit, module, signal, path, avg_v y
   FROM signal_5m
   WHERE ts >= $1 AND ts < $2 AND n_bad = 0 AND n_uncertain = 0 AND avg_v IS NOT NULL
     AND signal !~ '^(Status|Events|PLC)/'
   ORDER BY te) TIMESTAMP(te)
),
g0 AS (
  SELECT b5.ts0 ts0, b5.workunit workunit, b5.module module, b5.signal signal, b5.path path, b5.y y,
         ms.state state, ms.ts sts,
         (b5.ts0::long - $3::long * 1000) / 3600000000.0 x,
         CASE WHEN b5.signal ~ 'Temp' THEN hour(b5.ts0) ELSE -1 END hb
  FROM b5 ASOF JOIN machine_state ms ON (workunit)
),
g AS (
  SELECT ts0, workunit, module, signal, path, y, state, x, hb,
         CASE WHEN state = 'Slow' THEN 1 ELSE 0 END sb
  FROM g0
  WHERE state IN ('Running', 'Slow') AND sts <= CASE WHEN signal ~ 'Temp' THEN dateadd('m', -15, ts0) ELSE ts0 END
),
gr AS (
  SELECT path, sb, hb, y, x,
         row_number() OVER (PARTITION BY path, sb, hb ORDER BY ts0) rn,
         row_number() OVER (PARTITION BY path, sb ORDER BY ts0) rnp
  FROM g WHERE x < -24
),
bl1 AS (
  SELECT path, sb, hb, avg(y) m, stddev_samp(y) sd FROM gr
  WHERE rn <= CASE WHEN hb >= 0 THEN 36 ELSE 864 END GROUP BY path, sb, hb
),
bl AS (
  SELECT gr.path path, gr.sb sb, gr.hb hb, count() n, avg(gr.y) m, stddev_samp(gr.y) sd
  FROM gr JOIN bl1 ON (path, sb, hb)
  WHERE gr.rn <= CASE WHEN gr.hb >= 0 THEN 36 ELSE 864 END AND abs(gr.y - bl1.m) <= 3 * coalesce(bl1.sd, 0) + 1e-9
  GROUP BY gr.path, gr.sb, gr.hb
),
bp1 AS (
  SELECT path, sb, avg(y) m, stddev_samp(y) sd FROM gr WHERE rnp <= 864 GROUP BY path, sb
),
bp AS (
  SELECT gr.path path, gr.sb sb, count() n, avg(gr.y) m, stddev_samp(gr.y) sd
  FROM gr JOIN bp1 ON (path, sb)
  WHERE gr.rnp <= 864 AND abs(gr.y - bp1.m) <= 3 * coalesce(bp1.sd, 0) + 1e-9
  GROUP BY gr.path, gr.sb
),
cur AS (
  SELECT g.path path, g.workunit workunit, g.module module, g.signal signal, g.x x, g.y y,
         CASE WHEN b.n >= 6 THEN b.m ELSE p.m END bm,
         CASE WHEN b.n >= 6 THEN b.sd ELSE p.sd END bsd,
         CASE WHEN b.n >= 6 THEN b.n ELSE p.n END bn
  FROM g LEFT JOIN bl b ON (path, sb, hb) LEFT JOIN bp p ON (path, sb)
  WHERE g.x >= -168
),
d AS (
  SELECT path, workunit, module, signal, x, y, bm, bsd, bn, y - bm dev FROM cur WHERE bm IS NOT NULL
)
SELECT path, workunit, module, signal,
  count() n7,
  sum(CASE WHEN x >= -24 THEN 1 ELSE 0 END) n24,
  sum(CASE WHEN x >= -1 THEN 1 ELSE 0 END) n0,
  avg(CASE WHEN x >= -2 THEN y END) lvl,
  avg(CASE WHEN x >= -24 THEN bm END) bm,
  avg(CASE WHEN x >= -24 THEN bsd END) bsd,
  min(CASE WHEN x >= -24 THEN bn END) bn,
  avg(CASE WHEN x >= -1 THEN dev END) d0,
  avg(CASE WHEN x >= -2 AND x < -1 THEN dev END) d1,
  avg(CASE WHEN x >= -3 AND x < -2 THEN dev END) d2,
  avg(CASE WHEN x >= -4 AND x < -3 THEN dev END) d3,
  avg(CASE WHEN x >= -5 AND x < -4 THEN dev END) d4,
  sum(CASE WHEN x >= -12 THEN exp(x / 2.0) * dev END) / sum(CASE WHEN x >= -12 THEN exp(x / 2.0) END) ewma,
  -max(x) ageh,
  sum(CASE WHEN x >= -24 THEN 1 ELSE 0 END) s24_n,
  sum(CASE WHEN x >= -24 THEN x END) s24_x,
  sum(CASE WHEN x >= -24 THEN dev END) s24_y,
  sum(CASE WHEN x >= -24 THEN x * x END) s24_xx,
  sum(CASE WHEN x >= -24 THEN x * dev END) s24_xy,
  sum(CASE WHEN x >= -24 THEN dev * dev END) s24_yy,
  count() s7_n,
  sum(x) s7_x,
  sum(dev) s7_y,
  sum(x * x) s7_xx,
  sum(x * dev) s7_xy,
  sum(dev * dev) s7_yy
FROM d
GROUP BY path, workunit, module, signal
