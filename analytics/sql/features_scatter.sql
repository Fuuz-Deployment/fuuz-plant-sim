-- features_scatter.sql — scatter (spread) of every equipment signal, hour by hour, for the
-- noise-type failure effects (check-ring cushion scatter, bend-angle scatter, arc-voltage scatter …).
--
-- @param $1 weekFrom   ISO  tEval − 7 d: the oldest minute read
-- @param $2 tEval      ISO  evaluation time; nothing at or after it is read
-- @param $3 tEvalMs    ms   tEval as epoch milliseconds (bound as $3::long)
--
-- Source: signal_1m (materialised view: per minute n, n_bad, n_uncertain, avg_v and sd_v of the GOOD
-- samples). The hourly standard deviation of the raw samples is POOLED exactly from the minutes:
--     N = Σ k,  S1 = Σ k·avg,  S2 = Σ ((k − 1)·sd² + k·avg²),  var = (S2 − S1²/N) / (N − 1)
-- with k = good samples in the minute. Minutes with any Bad/Uncertain sample are skipped. Hours with
-- fewer than 8 samples are skipped. One statement, bounded: 7 days of 1-minute rows.
--
-- Baseline = the EARLIEST 72 hours of the 7 days that are older than 24 h (two passes: the second keeps
-- hours whose sd is within 3× the first-pass mean, so an hour holding a SPIKE sample — which makes that
-- hour's sd enormous — does not widen the baseline).
--
-- Output: one row per signal path:
--   path, workunit, module, signal
--   bsd, bsdv, bh      baseline hourly sd (robust mean), the sd of those hourly sds, and the hours in it
--   h0 … h4            sd of the newest five hours with data (h0 newest)
--   a0, a1, a2         their ages in hours (x of the hour start, negative)
--   n0                 samples in the newest hour
WITH
m AS (
  SELECT ts, workunit, module, signal, path, (n - n_bad - n_uncertain) k, avg_v a, coalesce(sd_v, 0.0) s
  FROM signal_1m
  WHERE ts >= $1 AND ts < $2 AND n_bad = 0 AND n_uncertain = 0 AND avg_v IS NOT NULL
    AND signal !~ '^(Status|Events|PLC)/'
),
h AS (
  SELECT ts, workunit, module, signal, path, sum(k) n, sum(k * a) s1, sum((k - 1) * s * s + k * a * a) s2
  FROM m SAMPLE BY 1h
),
hv AS (
  SELECT ts, workunit, module, signal, path, n,
         sqrt(greatest((s2 - s1 * s1 / n) / (n - 1), 0.0)) sd,
         (ts::long - $3::long * 1000) / 3600000000.0 x
  FROM h WHERE n >= 8
),
hb AS (
  SELECT path, sd, row_number() OVER (PARTITION BY path ORDER BY x) rn FROM hv WHERE x < -24
),
b1 AS (SELECT path, avg(sd) m FROM hb WHERE rn <= 72 GROUP BY path),
b AS (
  SELECT hb.path path, avg(hb.sd) bsd, stddev_samp(hb.sd) bsdv, count() bh
  FROM hb JOIN b1 ON (path)
  WHERE hb.rn <= 72 AND hb.sd <= 3 * b1.m + 1e-12
  GROUP BY hb.path
),
r AS (
  SELECT path, workunit, module, signal, sd, x, n, row_number() OVER (PARTITION BY path ORDER BY x DESC) rk
  FROM hv WHERE x >= -24
)
SELECT r.path path, r.workunit workunit, r.module module, r.signal signal, b.bsd bsd, b.bsdv bsdv, b.bh bh,
  max(CASE WHEN r.rk = 1 THEN r.sd END) h0,
  max(CASE WHEN r.rk = 2 THEN r.sd END) h1,
  max(CASE WHEN r.rk = 3 THEN r.sd END) h2,
  max(CASE WHEN r.rk = 4 THEN r.sd END) h3,
  max(CASE WHEN r.rk = 5 THEN r.sd END) h4,
  max(CASE WHEN r.rk = 1 THEN r.x END) a0,
  max(CASE WHEN r.rk = 2 THEN r.x END) a1,
  max(CASE WHEN r.rk = 3 THEN r.x END) a2,
  max(CASE WHEN r.rk = 1 THEN r.n END) n0
FROM r LEFT JOIN b ON (path)
WHERE r.rk <= 5
GROUP BY r.path, r.workunit, r.module, r.signal, b.bsd, b.bsdv, b.bh
