import React, { useMemo, useState } from 'react';
import { useConsole } from '../lib/console.js';
import { usePoll } from '../lib/refresh.js';
import { sim } from '../lib/api.js';
import { int, one, pct, duration, unit, clock } from '../lib/format.js';
import { STATES, PRODUCING, DARK_INK, label, stateVar, exceptionRank, RANK_WHY } from '../lib/states.js';
import { Badge, Banner, Icon, Kpi, ModeBadge, Progress, Search } from '../components/ui.jsx';
import EChart, { axisStyle, baseOption, TIME_LABELS } from '../components/EChart.jsx';

/* Floor: what needs attention right now? Exceptions first (Fault / alarms / Starved / Blocked),
 * then Area › Line › WorkUnit tiles. Live from /stream (or /state on the poll tick).
 * Ground truth (activeFailures) is deliberately NOT shown here; only the Scenarios tab may. */
const TOP_N = 6;

export default function Floor() {
  const { live, plantKey, go } = useConsole();
  const open = code => go('#workunit/' + encodeURIComponent(code));
  const plantDetail = usePoll(() => sim.plant(), [plantKey]);
  const [q, setQ] = useState('');
  const [area, setArea] = useState('');
  const [showAll, setShowAll] = useState(false);

  const state = live.state;
  const nodes = plantDetail.data?.nodes || [];
  const nodeBy = useMemo(() => new Map(nodes.map(n => [n.code, n])), [nodes]);
  const procBy = useMemo(() => new Map((plantDetail.data?.machines || []).map(m => [m.code, m.process?.type])), [plantDetail.data]);
  const now = state ? Date.parse(state.simTime) : Date.now();

  const all = state?.machines || [];
  const needle = q.trim().toLowerCase();
  const machines = all.filter(m => (!area || m.areaCode === area)
    && (!needle || [m.code, m.name, m.state, m.reason, m.uow?.id, m.uow?.materialCode, m.job?.workOrderNumber, ...(m.alarms || []).map(a => a.code)].join(' ').toLowerCase().includes(needle)));

  const exceptions = machines.map(m => ({ m, rank: exceptionRank(m) })).filter(x => x.rank !== null)
    .sort((a, b) => a.rank - b.rank || Date.parse(a.m.stateSince) - Date.parse(b.m.stateSince));

  const areas = useMemo(() => {
    const order = nodes.filter(n => n.level === 'Area').map(n => n.code);
    const codes = [...new Set([...order, ...all.map(m => m.areaCode)])];
    return codes.filter(c => all.some(m => m.areaCode === c));
  }, [nodes, all]);

  if (!state) {
    return (
      <>
        <FloorHead q={q} setQ={setQ} area={area} setArea={setArea} areas={[]} nodeBy={nodeBy} />
        {live.error ? <Banner kind="error">{live.error}</Banner> : <div className="card skeleton" style={{ height: 240 }} />}
      </>
    );
  }

  const producing = all.filter(m => PRODUCING.has(m.state)).length;
  const allExc = all.filter(m => exceptionRank(m) !== null);
  const faulted = all.filter(m => m.state === 'Fault').length;
  const cantRun = all.filter(m => m.state === 'Starved' || m.state === 'Blocked').length;
  const good = all.reduce((a, m) => a + (m.goodCount || 0), 0);
  const scrap = all.reduce((a, m) => a + (m.scrapCount || 0), 0);
  const longest = allExc.filter(m => !PRODUCING.has(m.state)).sort((a, b) => Date.parse(a.stateSince) - Date.parse(b.stateSince))[0];
  const shown = showAll ? exceptions : exceptions.slice(0, TOP_N);

  return (
    <>
      <FloorHead q={q} setQ={setQ} area={area} setArea={setArea} areas={areas} nodeBy={nodeBy} />
      {live.error ? <div style={{ marginBottom: 16 }}><Banner kind="warn">Showing the last known state. {live.error}</Banner></div> : null}

      <div className="kpis">
        <Kpi k="Producing" v={int(producing)} unit={'/ ' + int(all.length)} sub={pct(all.length ? producing / all.length : 0, 0) + ' of machines running or slow'} />
        <Kpi k="Need attention" v={int(allExc.length)} alert={allExc.length > 0} sub={faulted + ' faulted · ' + cantRun + ' starved or blocked'} />
        <Kpi k="Longest stop" v={longest ? duration(now - Date.parse(longest.stateSince)) : '–'} sub={longest ? longest.code + ' · ' + label(longest.state) + (longest.reason ? ' · ' + longest.reason : '') : 'No machine is stopped on an exception'} />
        <Kpi k="Good pieces" v={int(good)} sub={'Scrap ' + pct(good + scrap ? scrap / (good + scrap) : 0) + ' · since counters started'} />
      </div>

      <div className="floor-top" style={{ marginTop: 16 }}>
        <section className="card" aria-label="Needs attention">
          <div className="card-head">
            <h2>Needs attention</h2>
            <span className="hint">Faults and alarms first, then lines that cannot run</span>
            {exceptions.length > TOP_N ? (
              <div className="right"><button type="button" className="btn small text" onClick={() => setShowAll(s => !s)}>{showAll ? 'Show top ' + TOP_N : 'Show all ' + exceptions.length}</button></div>
            ) : null}
          </div>
          {exceptions.length ? (
            <div className="tiles" style={{ padding: 16 }}>
              {shown.map(({ m, rank }) => <MachineTile key={m.code} m={m} now={now} proc={procBy.get(m.code)} why={RANK_WHY[rank]} exception onOpen={() => open(m.code)} />)}
            </div>
          ) : (
            <div className="attention-empty"><span className="dot" />{needle || area ? 'Nothing in this selection needs attention.' : 'Nothing needs attention: no faults, alarms, starved or blocked machines.'}</div>
          )}
        </section>
        <ProducingChart history={live.history} total={all.length} />
      </div>

      {areas.filter(a => !area || a === area).map(a => {
        const ms = machines.filter(m => m.areaCode === a);
        if (!ms.length) { return null; }
        return <Area key={a} open={open} code={a} machines={ms} nodeBy={nodeBy} now={now} procBy={procBy} defaultOpen={all.length <= 40 || ms.some(m => exceptionRank(m) !== null)} />;
      })}
      {!machines.length ? <div className="empty">No machine matches “{q}”.</div> : null}
    </>
  );
}

function FloorHead({ q, setQ, area, setArea, areas, nodeBy }) {
  return (
    <div className="page-head">
      <div>
        <h1>Floor</h1>
        <div className="question">What needs attention on the floor right now?</div>
      </div>
      <div className="actions">
        <Search value={q} onChange={setQ} placeholder="Find a machine, coil, job or alarm" label="Search machines" />
        {areas.length > 1 ? (
          <select className="select" value={area} onChange={e => setArea(e.target.value)} aria-label="Area">
            <option value="">All areas</option>
            {areas.map(a => <option key={a} value={a}>{nodeBy.get(a)?.name || a}</option>)}
          </select>
        ) : null}
      </div>
    </div>
  );
}

function Area({ code, machines, nodeBy, now, procBy, defaultOpen, open: openWu }) {
  const [open, setOpen] = useState(defaultOpen);
  const node = nodeBy.get(code);
  const lines = [...new Set(machines.map(m => m.lineCode))];
  const mix = STATES.map(s => [s, machines.filter(m => m.state === s).length]).filter(([, n]) => n);
  return (
    <section className="area" aria-label={node?.name || code}>
      <div className="area-head">
        <button type="button" className="toggle" onClick={() => setOpen(o => !o)} aria-expanded={open}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} />
          <h3>{node?.name || code}</h3>
        </button>
        <span className="code">{code}</span>
        <span className="faint">{machines.length} {machines.length === 1 ? 'WorkUnit' : 'WorkUnits'}</span>
        <div className="mix" aria-label="State mix">
          {mix.map(([s, n]) => <span key={s} className="m" style={{ '--st': stateVar(s) }}><i />{n} {label(s).toLowerCase()}</span>)}
        </div>
      </div>
      {open ? (
        <div className="lines">
          {lines.map(l => {
            const ms = machines.filter(m => m.lineCode === l);
            return (
              <div key={l} className="line-group" style={{ '--n': Math.min(ms.length, 4) }}>
                <div className="line-head"><span>{nodeBy.get(l)?.name || l}</span><span className="code">{l}</span></div>
                <div className="tiles">
                  {ms.map(m => <MachineTile key={m.code} m={m} now={now} proc={procBy.get(m.code)} exception={exceptionRank(m) !== null} onOpen={() => openWu(m.code)} />)}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

const sevClass = s => 'chip sev' + Math.max(1, Math.min(5, s || 1));

/* One machine: state band, identity + mode, speed, unit of work, job progress, counts, alarms. */
export function MachineTile({ m, now, proc, why, exception, onOpen }) {
  const since = now - Date.parse(m.stateSince);
  const flow = proc === 'continuousFlow';
  const job = m.job;
  const jobPct = job && job.quantity ? (job.done / job.quantity) * 100 : 0;
  /* a machine that is running but alarming is tinted by its worst alarm, not by its (green) state */
  const sev = Math.max(0, ...(m.alarms || []).map(a => a.severity || 0));
  const tone = exception && sev >= 3 && m.state !== 'Fault' && !['Starved', 'Blocked', 'Maintenance'].includes(m.state) ? (sev >= 4 ? 'var(--bad)' : 'var(--warn)') : undefined;
  return (
    <article className={'tile' + (exception ? ' exception' : '') + (onOpen ? ' openable' : '')} style={{ '--st': stateVar(m.state), '--tone': tone }} aria-label={m.code + ' ' + m.state}
      {...(onOpen ? { role: 'link', tabIndex: 0, title: 'Open ' + m.code, onClick: onOpen, onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } } } : {})}>
      <div className={'band' + (DARK_INK.has(m.state) ? ' dark-ink' : '')}>
        <span className="state">{label(m.state)}</span>
        {m.reason ? <span className="reason">{m.reason}</span> : null}
        <span className="since" title={'In this state since ' + clock(Date.parse(m.stateSince)) + ' (sim time)'}>{duration(since)}</span>
      </div>
      <div className="tile-body">
        <div className="tile-id">
          <span className="code">{m.code}</span>
          <span className="name" title={m.name}>{m.name}</span>
          <ModeBadge mode={m.mode} />
        </div>
        <div className="speed">
          <span className="v">{one(m.speed)}</span><span className="u">{unit(m.speedUnit)}</span>
          {why ? <span className="of">{why}</span> : null}
        </div>
        {m.uow ? (
          <div className="meter">
            <span className="lbl" title={m.uow.materialCode}><span className="mono">{m.uow.id}</span> <span className="faint">{m.uow.materialCode}</span></span>
            <span className="val">{int(m.uow.remainingPct)}% left</span>
            <Progress value={m.uow.remainingPct} kind="uow" label={'Unit of work ' + m.uow.id + ' remaining'} />
          </div>
        ) : null}
        {m.mode === 'mesDriven' ? (job && job.quantity ? (
          <div className="meter">
            <span className="lbl"><span className="mono">{job.workOrderNumber}</span> <span className="faint">cut line {job.cutLineSeq}{job.lengthM ? ' · ' + job.lengthM + ' m' : ''}</span></span>
            <span className="val">{int(job.done)} / {int(job.quantity)}</span>
            <Progress value={jobPct} kind="job" label={'Cut line progress ' + job.workOrderNumber} />
          </div>
        ) : <div className="faint" style={{ fontSize: 12 }}>{job ? 'Job ' + job.workOrderNumber + ' loaded, waiting for a cut line' : 'Waiting for the MES to load a job'}</div>) : null}
        {!flow ? (
          <div className="counts">
            <span>Good <b>{int(m.goodCount)}</b></span>
            <span>Scrap <b>{int(m.scrapCount)}</b> <span className="faint">({pct(m.goodCount + m.scrapCount ? m.scrapCount / (m.goodCount + m.scrapCount) : 0)})</span></span>
          </div>
        ) : <div className="counts"><span>Run hours <b>{int(m.runHours)}</b></span></div>}
        {m.alarms?.length ? (
          <div className="chips" aria-label="Active alarms">
            {m.alarms.slice().sort((a, b) => b.severity - a.severity).map(a => (
              <span key={a.code} className={sevClass(a.severity)} title={(a.text ? a.text + ' · ' : '') + (a.moduleCode ? a.moduleCode + ' · ' : '') + 'severity ' + a.severity + ' since ' + clock(Date.parse(a.since)) + ' (sim time)'}>
                {a.code}<span className="sev">S{a.severity}</span>
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </article>
  );
}

/* One chart per view: share of machines producing over time, with the exception count. */
function ProducingChart({ history, total }) {
  const last = history[history.length - 1];
  const option = t => {
    const data = history.map(p => [p.t, p.total ? Math.round((p.producing / p.total) * 1000) / 10 : 0]);
    const exc = history.map(p => [p.t, p.exceptions]);
    return {
      ...baseOption(t),
      grid: { left: 44, right: 36, top: 40, bottom: 64 },
      legend: { ...baseOption(t).legend, data: ['Producing', 'Need attention'] },
      tooltip: {
        ...baseOption(t).tooltip,
        formatter: ps => {
          const p = history[ps[0]?.dataIndex];
          if (!p) { return ''; }
          const rows = STATES.filter(s => p.counts[s]).map(s =>
            '<span style="display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px;background:' + t.state(s) + '"></span>' + label(s) + ': <b>' + p.counts[s] + '</b>');
          return '<div style="font-weight:500;margin-bottom:4px">' + new Date(p.t).toLocaleString() + ' <span style="opacity:.6">sim</span></div>'
            + 'Producing <b>' + p.producing + ' / ' + p.total + '</b> (' + Math.round((p.producing / (p.total || 1)) * 100) + '%)<br/>'
            + 'Need attention <b>' + p.exceptions + '</b><div style="margin-top:6px;line-height:1.6">' + rows.join('<br/>') + '</div>';
        }
      },
      xAxis: { type: 'time', ...axisStyle(t), axisLabel: { ...axisStyle(t).axisLabel, formatter: TIME_LABELS, hideOverlap: true, showMinLabel: false, showMaxLabel: false }, splitLine: { show: false } },
      yAxis: [
        { type: 'value', min: 0, max: 100, interval: 25, ...axisStyle(t), axisLabel: { ...axisStyle(t).axisLabel, formatter: '{value}%' } },
        { type: 'value', min: 0, max: Math.max(1, total), minInterval: 1, ...axisStyle(t), splitLine: { show: false }, position: 'right' }
      ],
      dataZoom: [
        { type: 'inside', filterMode: 'none' },
        { type: 'slider', height: 18, bottom: 8, filterMode: 'none', borderColor: t.border, fillerColor: 'rgba(128,128,128,0.15)',
          textStyle: { color: t.text3, fontSize: 10 }, handleStyle: { color: t.surface, borderColor: t.text3 },
          dataBackground: { lineStyle: { color: t.text3, opacity: 0.4 }, areaStyle: { color: t.text3, opacity: 0.08 } },
          selectedDataBackground: { lineStyle: { color: t.state('Running') }, areaStyle: { color: t.state('Running'), opacity: 0.15 } } }
      ],
      series: [
        {
          name: 'Producing', type: 'line', step: 'end', showSymbol: false, data, color: t.state('Running'),
          lineStyle: { width: 2 },
          markArea: { silent: true, itemStyle: { color: t.badSoft }, label: { show: false }, data: [[{ yAxis: 0 }, { yAxis: 50 }]] },
          markLine: { silent: true, symbol: 'none', lineStyle: { color: t.ok, type: 'dashed' }, label: { color: t.ok, fontSize: 11, formatter: 'Target 80%', position: 'insideEndTop' }, data: [{ yAxis: 80 }] }
        },
        { name: 'Need attention', type: 'line', step: 'end', yAxisIndex: 1, showSymbol: false, data: exc, color: t.bad, lineStyle: { width: 1.25, opacity: 0.85 } }
      ]
    };
  };
  return (
    <section className="card" aria-label="Producing share">
      <div className="card-head">
        <h2>Producing share</h2>
        <span className="hint">{history.length > 1 ? 'Sim time · shaded below 50% · drag or scroll to zoom' : 'Collecting…'}</span>
        {last ? <div className="right"><Badge kind="neutral">{last.producing} / {last.total} now</Badge></div> : null}
      </div>
      <div style={{ padding: '8px 12px 4px' }}>
        <EChart option={option} height={260} label="Share of machines producing over sim time, with the number needing attention" deps={[history, total]} />
      </div>
    </section>
  );
}
