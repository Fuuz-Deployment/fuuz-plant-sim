import React, { useState } from 'react';
import { useConsole } from '../lib/console.js';
import { usePoll } from '../lib/refresh.js';
import { harness, describeError } from '../lib/api.js';
import { int, one, pct, clock } from '../lib/format.js';
import { Badge, Banner, Kpi, Progress, Search } from '../components/ui.jsx';
import EChart, { axisStyle, baseOption } from '../components/EChart.jsx';
import { StatusPill } from './WorkUnit.jsx';

/* Analytics: which assets are degrading, and is the detection any good?
 * The harness (contracts/harness-api.md) runs exactly what the 5-minute edge flow will run. */
const TOP = 12;
const H = 'analytics harness';

export default function Analytics() {
  const { go, live } = useConsole();
  const health = usePoll(() => harness.health(), [], { service: H });
  const table = usePoll(() => harness.healthTable(), [], { service: H });
  const signals = usePoll(() => harness.signals(), [], { service: H });
  const score = usePoll(() => harness.scoreLatest(), [], { service: H });
  const [run, setRun] = useState(null);
  const [scoring, setScoring] = useState(null);
  const rows = table.data || [];
  const assetKey = r => r.workunit + '/' + (r.module || '');
  const worstBy = new Map();
  rows.forEach(r => { const k = assetKey(r); if (!worstBy.has(k) || worstBy.get(k).score > r.score) { worstBy.set(k, r); } });
  const assets = [...worstBy.values()];
  const s = score.data?.summary;
  const down = health.error && !health.data;

  async function runNow() {
    setRun({ busy: true });
    try {
      const r = await harness.run();
      const list = Object.entries(r).filter(([k]) => k !== 'ms');
      setRun({ ok: list.every(([, v]) => v.ok), msg: list.map(([k, v]) => k + ': ' + (v.ok ? v.windows + ' windows' : v.message)).join(' · ') });
      table.reload(); signals.reload();
    } catch (e) { setRun({ ok: false, msg: describeError(e, H) }); }
  }
  async function scoreNow() {
    setScoring({ busy: true });
    try {
      /* score the last 14 days of SIM time, ending at the sim clock */
      const to = live.state ? Date.parse(live.state.simTime) : Date.now();
      await harness.score({ from: new Date(to - 14 * 86_400_000).toISOString(), to: new Date(to).toISOString() });
      setScoring(null); score.reload();
    } catch (e) { setScoring({ error: describeError(e, H) }); }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Analytics</h1>
          <div className="question">Which assets are degrading, and is the detection any good?</div>
        </div>
        {!down ? (
          <div className="actions">
            {health.data ? <span className="faint num" style={{ fontSize: 12 }}>Every {health.data.schedule?.everySec} s · next {health.data.schedule?.nextRunAt ? clock(Date.parse(health.data.schedule.nextRunAt)) : '–'}</span> : null}
            <button type="button" className="btn primary" onClick={runNow} disabled={run?.busy}>{run?.busy ? 'Running…' : 'Run now'}</button>
          </div>
        ) : null}
      </div>
      {down ? <Banner kind="error">{health.error} The harness runs the 5-minute analytics (agent F, <span className="mono">analytics/</span>); start it to fill this view.</Banner> : null}
      {run && !run.busy ? <div style={{ marginBottom: 16 }}><Banner kind={run.ok ? 'ok' : 'warn'}>{run.msg}</Banner></div> : null}
      {health.data?.sink?.offline ? <div style={{ marginBottom: 16 }}><Banner kind="warn"><span><b>Sink offline</b> since {clock(Date.parse(health.data.sink.since))}: pushes fail and watermarks hold. See Link &amp; buffer.</span></Banner></div> : null}

      <div className="kpis">
        <Kpi k="Assets in Alarm" v={int(assets.filter(a => a.status === 'Alarm').length)} alert={assets.some(a => a.status === 'Alarm')} sub={int(assets.filter(a => a.status === 'Alert').length) + ' in Alert · ' + int(assets.length) + ' assets scored'} />
        <Kpi k="Open signals" v={int((signals.data || []).length)} sub="OperationalSignals open in the sink" />
        <Kpi k="Caught before failure" v={s ? pct(s.failures ? s.detectedBeforeF / s.failures : 0, 0) : '–'} sub={s ? s.detectedBeforeF + ' of ' + s.failures + ' · ' + s.detectedBeforeF24h + ' with 24 h warning' : 'No score report yet'} />
        <Kpi k="False alerts / asset-week" v={s ? one(s.falseAlertsPerAssetWeek) : '–'} alert={s && s.falseAlertsPerAssetWeek >= 1} sub="Target below 1.0" />
      </div>

      <div className="an-grid" style={{ marginTop: 16 }}>
        <HealthTable rows={rows} error={table.error} onOpen={wu => go('#workunit/' + encodeURIComponent(wu))} />
        <RulChart rows={rows} />
      </div>
      <SignalsTable list={signals.data} error={signals.error} />
      <ScoreCard report={score.data} error={score.error} onScore={scoreNow} scoring={scoring} />
    </>
  );
}

function HealthTable({ rows, error, onOpen }) {
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const needle = q.trim().toLowerCase();
  const list = rows.filter(r => !needle || [r.workunit, r.module, r.indicator, r.failureMode, r.status].join(' ').toLowerCase().includes(needle));
  const shown = all ? list : list.slice(0, TOP);
  return (
    <section className="card" aria-label="Health table">
      <div className="card-head">
        <h2>Health, worst first</h2><span className="hint">{int(rows.length)} indicators · latest run</span>
        <div className="right"><Search value={q} onChange={setQ} placeholder="Filter assets" /></div>
      </div>
      <div className="table-wrap" style={{ padding: 8 }}>
        {error && !rows.length ? <Banner kind="warn">{error}</Banner> : null}
        <table className="dense">
          <thead><tr><th>Asset</th><th>Indicator</th><th style={{ minWidth: 140 }}>Score</th><th>Status</th><th className="r">RUL</th><th className="r">Conf.</th></tr></thead>
          <tbody>{shown.map(r => (
            <tr key={r.workunit + r.module + r.indicator + (r.failureMode || '')} className="clickable" onClick={() => onOpen(r.workunit)} title={'Open ' + r.workunit}>
              <td><span className="mono" style={{ fontWeight: 500 }}>{r.workunit}</span><div className="faint mono" style={{ fontSize: 11 }}>{r.module || 'WorkUnit'}</div></td>
              <td><span className="mono" style={{ fontSize: 12 }}>{r.indicator}</span><div className="faint" style={{ fontSize: 11 }}>{r.failureMode || ''}</div></td>
              <td><div className="pf"><Progress value={r.score} kind={'score s-' + r.status} label={'Score ' + r.indicator} /><span className="num">{Math.round(r.score)}</span></div></td>
              <td><StatusPill status={r.status} /></td>
              <td className="r num">{r.rulH !== null && r.rulH !== undefined ? one(r.rulH) + ' h' : <span className="faint">–</span>}</td>
              <td className="r num faint">{r.confidence !== null && r.confidence !== undefined ? pct(r.confidence, 0) : '–'}</td>
            </tr>
          ))}</tbody>
        </table>
        {list.length > TOP ? <div style={{ padding: 8 }}><button type="button" className="btn small text" onClick={() => setAll(a => !a)}>{all ? 'Show worst ' + TOP : 'Show all ' + list.length}</button></div> : null}
        {!rows.length && !error ? <div className="empty">No health rows yet: the harness has not run on this plant.</div> : null}
      </div>
    </section>
  );
}

/* One chart: remaining useful life of the assets that have a significant trend. */
function RulChart({ rows }) {
  const list = rows.filter(r => r.rulH !== null && r.rulH !== undefined).sort((a, b) => a.rulH - b.rulH).slice(0, 12).reverse();
  const option = t => ({
    ...baseOption(t),
    grid: { left: 150, right: 32, top: 36, bottom: 36 },
    legend: { show: false },
    tooltip: { ...baseOption(t).tooltip, trigger: 'axis', axisPointer: { type: 'shadow' },
      formatter: ps => { const r = list[ps[0].dataIndex]; return '<b>' + r.workunit + (r.module ? ' · ' + r.module : '') + '</b><br/>' + r.indicator + (r.failureMode ? ' (' + r.failureMode + ')' : '') + '<br/>RUL <b>' + one(r.rulH) + ' h</b> · confidence ' + pct(r.confidence, 0); } },
    xAxis: { type: 'value', name: 'hours', nameLocation: 'end', ...axisStyle(t), min: 0 },
    yAxis: { type: 'category', data: list.map(r => r.workunit + (r.module ? ' · ' + r.module.replace(r.workunit + '-', '') : '')), ...axisStyle(t), axisLabel: { ...axisStyle(t).axisLabel, fontFamily: 'Roboto Mono, monospace', fontSize: 11 } },
    series: [{
      type: 'bar', barMaxWidth: 16,
      data: list.map(r => ({ value: r.rulH, itemStyle: { color: r.rulH < 24 ? t.bad : r.rulH < 72 ? t.warn : t.ok, borderRadius: [0, 3, 3, 0] } })),
      label: { show: true, position: 'right', color: t.text2, fontSize: 11, formatter: p => one(p.value) + ' h' },
      markArea: { silent: true, data: [[{ xAxis: 0, itemStyle: { color: t.badSoft } }, { xAxis: 24 }], [{ xAxis: 24, itemStyle: { color: t.warnSoft } }, { xAxis: 72 }]] },
      markLine: { silent: true, symbol: 'none', lineStyle: { color: t.bad, type: 'dashed' }, label: { color: t.bad, fontSize: 11, formatter: '24 h' }, data: [{ xAxis: 24 }] }
    }]
  });
  return (
    <section className="card" aria-label="Remaining useful life">
      <div className="card-head"><h2>Remaining useful life</h2><span className="hint">Only where the trend is significant (R² gate); shaded under 24 h and 72 h</span></div>
      <div style={{ padding: '4px 8px' }}>
        {list.length ? <EChart option={option} height={Math.max(220, 60 + list.length * 30)} label="Remaining useful life by asset" deps={[rows]} replace={['series', 'yAxis']} />
          : <div className="empty">No asset has a significant degradation trend right now.</div>}
      </div>
    </section>
  );
}

function SignalsTable({ list, error }) {
  return (
    <section className="card" style={{ marginTop: 16 }} aria-label="Open signals">
      <div className="card-head"><h2>Open OperationalSignals</h2><span className="hint">What the 5-minute push has opened in the sink (mesIsa95 in Phase F)</span></div>
      <div className="table-wrap" style={{ padding: 8 }}>
        {error && !list ? <Banner kind="warn">{error}</Banner> : null}
        {list && list.length ? (
          <table className="dense">
            <thead><tr><th>Equipment</th><th>Signal type</th><th className="r">Severity</th><th className="r">Confidence</th><th>Detected (sim)</th><th className="r">RUL</th><th>Id</th></tr></thead>
            <tbody>{list.map(x => (
              <tr key={x.id}>
                <td className="mono" style={{ fontWeight: 500 }}>{x.equipmentCode}</td>
                <td className="mono" style={{ fontSize: 12 }}>{x.signalType}</td>
                <td className="r"><Badge kind={x.severity >= 4 ? 'alarm' : 'proposed'}>{x.severity}</Badge></td>
                <td className="r num">{pct(x.confidence, 0)}</td>
                <td className="num">{new Date(x.detectedAt).toLocaleString()}</td>
                <td className="r num">{x.payload?.rulH !== null && x.payload?.rulH !== undefined ? one(x.payload.rulH) + ' h' : '–'}</td>
                <td className="mono faint" style={{ fontSize: 11 }}>{x.id}</td>
              </tr>
            ))}</tbody>
          </table>
        ) : list ? <div className="empty">No signal is open.</div> : null}
      </div>
    </section>
  );
}

function ScoreCard({ report, error, onScore, scoring }) {
  const s = report?.summary;
  return (
    <section className="card" style={{ marginTop: 16 }} aria-label="Score">
      <div className="card-head">
        <h2>Score against ground truth</h2>
        <span className="hint">{report ? new Date(report.window.from).toLocaleDateString() + ' → ' + new Date(report.window.to).toLocaleDateString() + ' · ' + one(report.assetWeeks) + ' asset-weeks' : 'Detections vs sim_truth'}</span>
        {!error || report ? <div className="right"><button type="button" className="btn small" onClick={onScore} disabled={scoring?.busy}>{scoring?.busy ? 'Scoring…' : 'Score again'}</button></div> : null}
      </div>
      <div style={{ padding: 16 }} className="stack">
        {scoring?.error ? <Banner kind="error">{scoring.error}</Banner> : null}
        {!report && !error ? <div className="empty">No score report yet. Backfill some history with failures (Scenarios), then score.</div> : null}
        {error && !report ? <Banner kind="warn">{error}</Banner> : null}
        {s ? (
          <>
            <div className="score-strip">
              {[['Failures', int(s.failures)], ['Before F', int(s.detectedBeforeF)], ['With 24 h warning', int(s.detectedBeforeF24h)], ['Missed', int(s.missed), s.missed > 0],
                ['False alerts', int(s.falseAlerts)], ['Per asset-week', one(s.falseAlertsPerAssetWeek), s.falseAlertsPerAssetWeek >= 1], ['Median lead', s.medianLeadH !== null ? one(s.medianLeadH) + ' h' : '–']].map(([k, v, bad]) => (
                <div key={k} className={'c' + (bad ? ' bad' : '')}><span className="v num">{v}</span><span className="k">{k}</span></div>
              ))}
            </div>
            <div className="two-col">
              <div className="table-wrap">
                <table className="dense">
                  <thead><tr><th>Failure mode</th><th className="r">n</th><th style={{ minWidth: 120 }}>Detected</th><th className="r">Median lead</th><th>Missed on</th></tr></thead>
                  <tbody>{report.byFailureMode.map(b => (
                    <tr key={b.failureMode}>
                      <td className="mono" style={{ fontSize: 12 }}>{b.failureMode}</td>
                      <td className="r num">{b.n}</td>
                      <td><div className="pf"><Progress value={b.n ? (b.detected / b.n) * 100 : 0} kind={'score s-' + (b.detected === b.n ? 'Good' : b.detected ? 'Alert' : 'Alarm')} label={'Detected ' + b.failureMode} /><span className="num">{b.detected}/{b.n}</span></div></td>
                      <td className="r num">{b.medianLeadH !== null ? one(b.medianLeadH) + ' h' : '–'}</td>
                      <td className="mono faint" style={{ fontSize: 11 }}>{b.missed.join(', ') || '–'}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <div className="table-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}>
                <table className="dense">
                  <thead><tr><th>Failure</th><th>F (sim)</th><th className="r">Lead</th><th>Indicator</th></tr></thead>
                  <tbody>{report.events.map(e => (
                    <tr key={e.truthId}>
                      <td><span className="mono" style={{ fontWeight: 500 }}>{e.workunit}</span> <span className="faint mono" style={{ fontSize: 11 }}>{e.failureMode}</span></td>
                      <td className="num">{new Date(e.f).toLocaleDateString()}</td>
                      <td className="r num">{e.leadH !== null && e.leadH !== undefined ? <span style={{ color: e.leadH >= 24 ? 'var(--ok)' : 'var(--warn)' }}>{one(e.leadH)} h</span> : <Badge kind="alarm">missed</Badge>}</td>
                      <td className="mono faint" style={{ fontSize: 11 }}>{e.indicator || '–'}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
