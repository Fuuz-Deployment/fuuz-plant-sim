/*
 * service.mjs — POST /score: read asset_health (what the harness wrote) and sim_truth over a window
 * (sim time) and score them with score.mjs. Detail JSON is read only for Alert/Alarm rows (it carries the
 * indicator's failure modes, which the indicator match needs).
 */
import { score } from './score.mjs';

const TRUTH = 'SELECT ts, truth_id, workunit, module, failure_mode, p_ts, f_ts, cleared_ts, injected_by FROM sim_truth WHERE ts < $2 ORDER BY ts';
const HEALTH = "SELECT ts, workunit, module, indicator, status, failure_mode, CASE WHEN status IN ('Alert', 'Alarm') THEN detail END detail FROM asset_health WHERE ts >= $1 AND ts < $2 ORDER BY ts";

export async function scoreWindow({ qdb, cfg, from, to }) {
  const f = new Date(Date.parse(from)).toISOString(), t = new Date(Date.parse(to)).toISOString();
  if (!(Date.parse(t) > Date.parse(f))) { throw Object.assign(new Error('score needs from < to (ISO, sim time)'), { status: 400 }); }
  const p = [{ value: f }, { value: t }];
  /* asset_health rows a little past `to` close episodes that are still open at the window end */
  const [truthRows, healthRows] = await Promise.all([
    qdb.query({ query: TRUTH, parameters: p }),
    qdb.query({ query: HEALTH, parameters: [{ value: f }, { value: t }] })
  ]);
  const workunits = cfg ? [...new Set(cfg.assets.map(a => a.workunit))] : null;
  const rep = score({ truthRows, healthRows, from: f, to: t, workunits });
  if (cfg) { rep.plantType = cfg.plantType; rep.size = cfg.size; }
  rep.scoredAt = new Date().toISOString();
  return rep;
}
