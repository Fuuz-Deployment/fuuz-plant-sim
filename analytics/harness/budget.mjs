/*
 * budget.mjs — the offline model (contracts/harness-api.md § v1.3, GET /offline-budget). Pure arithmetic.
 *
 *  headroomDays   = (free − reserve) ÷ growth per day
 *  retention      = TTL of the table a stream reads − that stream's look-back (null TTL = unlimited)
 *  maxOfflineDays = min(headroom, every retention limit); limitedBy names the binding one
 *  catch-up       5-min streams: outageH × schedule ÷ (maxChunk − schedule), bounded below by rows ÷ writeRate;
 *                 facts: backlog ÷ (writeRate − arrival rate) (never, when the arrival rate is not below it)
 */

/* the table each push stream reads to forward an old window, from analytics/sql/ */
export const STREAM_SOURCES = {
  health: { source: 'asset_health', lookbackDays: 0, sql: 'health_push.sql (evaluation keeps running locally while the link is down)' },
  usage: { source: 'signal_5m', lookbackDays: 14, sql: 'usage_counters.sql (LATEST ON over baseFrom = tEval − 14 d)' },
  aggregate: { source: 'signal_5m', lookbackDays: 1, sql: 'aggregate_5m.sql (window + the last bucket within 1 d before it)' },
  quality: { source: 'quality_measure', lookbackDays: 7, sql: 'quality_uow.sql (a unit of work\'s history up to 7 d before the window)' },
  facts: { source: 'plc_fact', lookbackDays: 0, sql: 'facts_forward.sql' }
};

const r2 = v => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);

export function computeBudget(i) {
  const assumptions = [];
  const scheduleSec = i.scheduleSec, chunkSec = i.maxChunkMin * 60;
  const headroomDays = i.freeBytes === null || i.freeBytes === undefined || !(i.growthBytesPerDay > 0)
    ? null : Math.max(0, (i.freeBytes - i.reserveBytes) / i.growthBytesPerDay);
  const retention = i.retention.map(r => ({
    stream: r.stream, source: r.source, ttlDays: r.ttlDays,
    limitDays: r.ttlDays === null || r.ttlDays === undefined ? null : Math.max(0, r.ttlDays - (r.lookbackDays || 0))
  }));
  let maxOfflineDays = headroomDays, limitedBy = headroomDays === null ? null : 'disk';
  for (const r of retention) {
    if (r.limitDays !== null && (maxOfflineDays === null || r.limitDays < maxOfflineDays)) { maxOfflineDays = r.limitDays; limitedBy = 'retention:' + r.stream; }
  }
  if (maxOfflineDays === null) { assumptions.push('no disk figure and no finite retention: the offline limit is unknown'); }
  const catchUp = [];
  for (const r of retention) {
    if (r.stream === 'facts') {
      const arrival = i.factsArrivalPerSec || 0;
      const backlog = arrival * i.outageH * 3600;
      const hours = i.writeRate > arrival ? backlog / (i.writeRate - arrival) / 3600 : null;
      if (hours === null) { assumptions.push(`facts arrive at ${r2(arrival)}/s, not below the write rate ${i.writeRate}/s: the backlog never drains`); }
      catchUp.push({ stream: 'facts', backlogRows: Math.round(backlog), hours: r2(hours) });
    } else {
      const rows = (i.rowsPerHour?.[r.stream] || 0) * i.outageH;
      const byChunk = chunkSec > scheduleSec ? i.outageH * scheduleSec / (chunkSec - scheduleSec) : null;
      const byRate = i.writeRate > 0 ? rows / i.writeRate / 3600 : null;
      const hours = byChunk === null ? null : Math.max(byChunk, byRate ?? 0);
      catchUp.push({ stream: r.stream, backlogRows: Math.round(rows), hours: r2(hours) });
    }
  }
  const catchUpHours = catchUp.some(c => c.hours === null) ? null : Math.max(0, ...catchUp.map(c => c.hours));
  return {
    inputs: {
      freeBytes: i.freeBytes ?? null, reserveBytes: i.reserveBytes, growthBytesPerDay: Math.round(i.growthBytesPerDay || 0), outageH: i.outageH,
      writeRate: i.writeRate, ingestRowsPerSec: r2(i.ingestRowsPerSec), scheduleSec, maxChunkMin: i.maxChunkMin
    },
    disk: { headroomDays: r2(headroomDays) },
    retention,
    maxOfflineDays: r2(maxOfflineDays), limitedBy,
    catchUp, catchUpHours: r2(catchUpHours),
    assumptions
  };
}
