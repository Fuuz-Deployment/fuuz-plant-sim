-- quality_uow.sql — per unit of work and characteristic: count, mean, min, max and out-of-spec count,
-- for every unit of work that had a measurement in the stream window (its full history, bounded to
-- 7 days before the window). Re-pushing a unit of work as it grows is an upsert on the same id.
--
-- @param $1 windowStart  ISO  inclusive
-- @param $2 windowEnd    ISO  exclusive
--
-- Source: quality_measure. Output: workunit, uow, characteristic, n, mean, min_v, max_v, oos,
--         first_ts, last_ts, target, lsl, usl, job
WITH u AS (
  SELECT DISTINCT workunit, uow FROM quality_measure WHERE ts >= $1 AND ts < $2 AND uow IS NOT NULL
)
SELECT q.workunit workunit, q.uow uow, q.characteristic characteristic,
  count() n, avg(q.value) mean, min(q.value) min_v, max(q.value) max_v,
  sum(CASE WHEN q.in_spec THEN 0 ELSE 1 END) oos,
  min(q.ts) first_ts, max(q.ts) last_ts,
  last(q.target) target, last(q.lsl) lsl, last(q.usl) usl, last(q.job) job
FROM quality_measure q JOIN u ON (workunit, uow)
WHERE q.ts >= dateadd('d', -7, $1) AND q.ts < $2
GROUP BY q.workunit, q.uow, q.characteristic
