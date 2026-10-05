/*
 * score.mjs — score detections against ground truth (contracts/harness-api.md § Score report).
 * Local only: this is the one place that reads sim_truth. Nothing here feeds back into detection.
 *
 * Definitions (README § Scoring):
 *  - failure      a sim_truth episode whose F (f_ts) falls inside [from, to).
 *  - detection    an indicator entering Alert/Alarm on the failure's asset (its module, or its WorkUnit's
 *                 own signals, or — for a WorkUnit-level mode — any module of that WorkUnit), starting at
 *                 or after onset and before F. firstAlert = the earliest such start; leadH = F − firstAlert.
 *  - 24 h target  detected with leadH ≥ 24 among failures whose P→F (f_ts − p_ts) is ≥ 24 h. Failures with
 *                 a shorter P→F are reported (shortPF) but excluded from that ratio, as agreed in the brief.
 *  - false alert  an asset health_index episode entering Alert/Alarm with no truth on that WorkUnit
 *                 active within ±24 h (active = onset … cleared, or … F + 24 h when never cleared, or open).
 *                 Sensor faults are not truths, so an alert they cause counts as false.
 *  - asset-weeks  WorkUnits × window length in weeks (the conservative denominator: modules are not
 *                 counted as separate assets).
 */
const H = 3600000;
const ms = v => (v === null || v === undefined || v === '' ? null : (typeof v === 'number' ? v : Date.parse(v)));
const median = a => { if (!a.length) { return null; } const s = [...a].sort((x, y) => x - y); const c = s.length; return c % 2 ? s[(c - 1) / 2] : (s[c / 2 - 1] + s[c / 2]) / 2; };
const r1 = v => (v === null || v === undefined ? null : Math.round(v * 10) / 10);
const ALERT = new Set(['Alert', 'Alarm']);

/* collapse truth rows (several per truth_id as it progresses) into one episode each */
export function truthEpisodes(rows) {
  const by = new Map();
  for (const r of rows) {
    const id = r.truth_id;
    const e = by.get(id) || { truthId: id, workunit: r.workunit, module: r.module || '', failureMode: r.failure_mode, injectedBy: r.injected_by, onset: ms(r.ts), p: null, f: null, cleared: null };
    e.p = e.p ?? ms(r.p_ts); e.f = e.f ?? ms(r.f_ts); e.cleared = e.cleared ?? ms(r.cleared_ts);
    if (ms(r.p_ts)) { e.p = ms(r.p_ts); }
    if (ms(r.f_ts)) { e.f = ms(r.f_ts); }
    if (ms(r.cleared_ts)) { e.cleared = ms(r.cleared_ts); }
    by.set(id, e);
  }
  return [...by.values()];
}

/* status rows (asset_health) → episodes of Alert/Alarm per (workunit, module, indicator) */
export function alertEpisodes(rows) {
  const by = new Map();
  for (const r of rows) {
    const k = r.workunit + '|' + (r.module || '') + '|' + r.indicator;
    if (!by.has(k)) { by.set(k, []); }
    by.get(k).push(r);
  }
  const out = [];
  for (const [k, list] of by) {
    list.sort((a, b) => ms(a.ts) - ms(b.ts));
    let cur = null;
    for (const r of list) {
      const t = ms(r.ts);
      if (ALERT.has(r.status)) {
        if (!cur) { const [workunit, module, indicator] = k.split('|'); cur = { workunit, module, indicator, start: t, end: t, peak: r.status, failureMode: r.failure_mode || null, modes: new Set() }; }
        for (const m of modesOf(r)) { cur.modes.add(m); }
        cur.end = t;
        if (r.status === 'Alarm') { cur.peak = 'Alarm'; }
      } else if (cur) { cur.end = t; out.push(cur); cur = null; }
    }
    if (cur) { cur.open = true; out.push(cur); }
  }
  return out;
}

/* an indicator's failure modes: the replay passes `modes`; asset_health rows carry them in detail */
function modesOf(r) {
  if (Array.isArray(r.modes)) { return r.modes; }
  if (typeof r.detail === 'string' && r.detail) { try { return JSON.parse(r.detail).modes || []; } catch { return []; } }
  return r.failure_mode ? [r.failure_mode] : [];
}
const assetMatch = (ep, tr) => ep.workunit === tr.workunit && (ep.module === tr.module || ep.module === '' || tr.module === '');

/*
 * Matching is by INDICATOR: the alerting indicator must watch a signal that the failure mode moves
 * (its FMEA modes include the truth's mode). An alert on the same machine from an unrelated indicator
 * is not a detection (that would credit, say, a tool-wear PM alert for a chuck leak). The lenient
 * asset-only match is reported alongside as `anyAlert` for reference.
 */
export function score({ truthRows, healthRows, from, to, workunits }) {
  const F0 = ms(from), F1 = ms(to);
  const truths = truthEpisodes(truthRows);
  const eps = alertEpisodes(healthRows.filter(r => r.indicator !== 'health_index'));
  const hiEps = alertEpisodes(healthRows.filter(r => r.indicator === 'health_index'));
  const failures = truths.filter(t => t.f !== null && t.f >= F0 && t.f < F1);
  const events = failures.map(t => {
    const any = eps.filter(e => assetMatch(e, t) && e.start >= t.onset && e.start < t.f).sort((a, b) => a.start - b.start);
    const cand = any.filter(e => e.workunit === t.workunit && e.modes.has(t.failureMode));
    const first = cand[0] || null;
    const pfH = t.p !== null ? (t.f - t.p) / H : null;
    return {
      truthId: t.truthId, workunit: t.workunit, module: t.module, failureMode: t.failureMode, injectedBy: t.injectedBy,
      onset: new Date(t.onset).toISOString(), p: t.p ? new Date(t.p).toISOString() : null, f: new Date(t.f).toISOString(),
      pfH: r1(pfH), shortPF: pfH !== null && pfH < 24,
      firstAlert: first ? new Date(first.start).toISOString() : null,
      leadH: first ? r1((t.f - first.start) / H) : null,
      indicator: first ? first.indicator : null,
      anyAlertLeadH: any[0] ? r1((t.f - any[0].start) / H) : null
    };
  });
  /* condition-based maintenance (contract v1.2): episodes repaired at a fraction of P→F never reach F
     (f_ts null, cleared_ts set). An indicator alert between onset and the repair is a detection, with its
     lead measured to the repair; reported apart from the run-to-failure events. */
  const planned = truths.filter(t => t.f === null && t.cleared !== null && t.cleared >= F0 && t.cleared < F1).map(t => {
    const cand = eps.filter(e => e.workunit === t.workunit && e.modes.has(t.failureMode) && e.start >= t.onset && e.start < t.cleared).sort((a, b) => a.start - b.start);
    const first = cand[0] || null;
    return {
      truthId: t.truthId, workunit: t.workunit, module: t.module, failureMode: t.failureMode, injectedBy: t.injectedBy,
      onset: new Date(t.onset).toISOString(), p: t.p ? new Date(t.p).toISOString() : null, cleared: new Date(t.cleared).toISOString(),
      firstAlert: first ? new Date(first.start).toISOString() : null,
      leadH: first ? r1((t.cleared - first.start) / H) : null, indicator: first ? first.indicator : null
    };
  });
  /* false alerts: asset-level episodes with no truth on the WorkUnit active within ±24 h */
  const active = (t, at) => {
    const end = t.cleared ?? (t.f !== null ? t.f + 24 * H : Infinity);
    return at >= t.onset - 24 * H && at <= end + 24 * H;
  };
  const inWin = hiEps.filter(e => e.start >= F0 && e.start < F1);
  const falseAlertList = inWin.filter(e => !truths.some(t => t.workunit === e.workunit && active(t, e.start)))
    .map(e => ({ workunit: e.workunit, module: e.module, indicator: e.indicator, at: new Date(e.start).toISOString(), until: new Date(e.end).toISOString(), status: e.peak }));
  /* stricter: indicator alerts that no truth OF A MODE THAT INDICATOR WATCHES explains (±24 h), merged per
     asset when they overlap in time. This is what an operator would call a wrong call. */
  const unexpl = eps.filter(e => e.start >= F0 && e.start < F1 && !truths.some(t => t.workunit === e.workunit && e.modes.has(t.failureMode) && active(t, e.start)))
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const e of unexpl) {
    const m = merged.find(x => x.workunit === e.workunit && x.module === e.module && e.start <= x.end + H);
    if (m) { m.end = Math.max(m.end, e.end); m.indicators.add(e.indicator); } else { merged.push({ workunit: e.workunit, module: e.module, start: e.start, end: e.end, indicators: new Set([e.indicator]) }); }
  }
  const unexplainedList = merged.map(m => ({ workunit: m.workunit, module: m.module, at: new Date(m.start).toISOString(), until: new Date(m.end).toISOString(), indicators: [...m.indicators] }));
  const nWu = workunits ? workunits.length : new Set(healthRows.map(r => r.workunit)).size;
  const assetWeeks = nWu * (F1 - F0) / (7 * 24 * H);
  const det = events.filter(e => e.leadH !== null);
  const eligible = events.filter(e => !e.shortPF);
  const det24 = eligible.filter(e => e.leadH !== null && e.leadH >= 24);
  const modes = [...new Set(events.map(e => e.failureMode))].sort();
  const byFailureMode = modes.map(m => {
    const ev = events.filter(e => e.failureMode === m);
    const d = ev.filter(e => e.leadH !== null);
    const el = ev.filter(e => !e.shortPF);
    return {
      failureMode: m, n: ev.length, detected: d.length, eligible24h: el.length,
      detected24h: el.filter(e => e.leadH !== null && e.leadH >= 24).length,
      medianLeadH: r1(median(d.map(e => e.leadH))),
      shortPF: ev.filter(e => e.shortPF).length,
      missed: ev.filter(e => e.leadH === null).map(e => e.truthId)
    };
  });
  return {
    window: { from: new Date(F0).toISOString(), to: new Date(F1).toISOString() },
    assetWeeks: r1(assetWeeks),
    summary: {
      failures: events.length,
      detectedBeforeF: det.length,
      detectedBeforeF24h: det24.length,
      eligible24h: eligible.length,
      pctDetected24hOfEligible: eligible.length ? Math.round(det24.length / eligible.length * 1000) / 10 : null,
      missed: events.length - det.length,
      falseAlerts: falseAlertList.length,
      falseAlertsPerAssetWeek: assetWeeks ? Math.round(falseAlertList.length / assetWeeks * 100) / 100 : null,
      medianLeadH: r1(median(det.map(e => e.leadH))),
      plannedRepairs: planned.length,
      caughtBeforePlannedRepair: planned.filter(e => e.leadH !== null).length,
      unexplainedAlerts: unexplainedList.length,
      unexplainedPerAssetWeek: assetWeeks ? Math.round(unexplainedList.length / assetWeeks * 100) / 100 : null,
      truthsInWindow: truths.filter(t => t.onset < F1 && (t.f === null || t.f >= F0)).length,
      workunits: nWu
    },
    byFailureMode,
    events,
    plannedRepairEvents: planned,
    falseAlertList,
    unexplainedList
  };
}

export const TRUTH_SQL = 'SELECT ts, truth_id, workunit, module, failure_mode, p_ts, f_ts, cleared_ts, injected_by FROM sim_truth WHERE ts < $2 ORDER BY ts';
export const HEALTH_SQL = "SELECT ts, workunit, module, indicator, status, failure_mode FROM asset_health WHERE ts >= $1 AND ts < $2 AND status IN ('Alert', 'Alarm', 'Watch', 'Good') ORDER BY ts";
