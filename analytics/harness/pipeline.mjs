/*
 * pipeline.mjs — one health evaluation, the way the edge flow runs it:
 *   5 queries (features_level, features_scatter, features_event, usage_counters, health_state)
 *   → indicators.jsonata → health_state.jsonata → { rows, signals, snapshots }.
 * Bounded: the number of queries never depends on the number of tags.
 */
import { queryPayload, transform } from './files.mjs';
import { runContext } from './sqlfile.mjs';

export async function healthFeatures(qdb, tEval) {
  const ctx = runContext({ tEval });
  const [level, scatter, counters, events] = await Promise.all([
    qdb.query(queryPayload('features_level', ctx)),
    qdb.query(queryPayload('features_scatter', ctx)),
    qdb.query(queryPayload('usage_counters', ctx)),
    qdb.query(queryPayload('features_event', ctx))
  ]);
  return { level, scatter, counters, events };
}

export async function healthPrev(qdb, tEval) {
  return qdb.query(queryPayload('health_state', runContext({ tEval })));
}

/* features + prev rows → indicators + state rows/signals/snapshots (pure: JSONata only) */
export async function evaluateHealth({ cfg, tEval, runId, features, prev }) {
  const t = typeof tEval === 'number' ? tEval : Date.parse(tEval);
  const ctx = { tEval: new Date(t).toISOString(), tEvalMs: t, runId };
  const indicators = (await transform('indicators', { ctx, cfg: { detectors: cfg.detectors, monitors: cfg.monitors, usage: cfg.usage }, ...features })) || [];
  const out = await transform('health_state', { ctx, cfg: { detectors: cfg.detectors, assets: cfg.assets }, indicators: Array.isArray(indicators) ? indicators : [indicators], prev: prev || [] });
  return { indicators, ...out };
}

/* prev rows for the next in-memory evaluation (what health_state.sql would return after a write) */
export function rowsAsPrev(rows) {
  return (rows || []).map(r => ({ ts: r.ts, workunit: r.workunit, module: r.module, indicator: r.indicator, status: r.status, score: r.score, detail: JSON.stringify(r.detail) }));
}
