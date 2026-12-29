import React, { useMemo, useState } from 'react';
import { useConsole } from '../lib/console.js';
import { usePoll } from '../lib/refresh.js';
import { sim, harness, standalone } from '../lib/api.js';
import { useTrend } from '../lib/useTrend.js';
import { RESOLUTIONS, quality } from '../lib/qdb.js';
import { int, one, unit as fmtUnit, clock } from '../lib/format.js';
import { Badge, Banner, Progress, Segmented, Search } from '../components/ui.jsx';
import TrendChart from '../components/TrendChart.jsx';
import { MachineTile } from './Floor.jsx';
import { exceptionRank } from '../lib/states.js';

/* WorkUnit: how is this machine running, and why? Opened from a Floor tile (#workunit/<code>).
 * Live: /machines/:code. History: QuestDB (signal_raw / signal_1m / 5m / 1h + machine_state).
 * Health: the harness's latest asset_health for this WorkUnit. Ground truth is not shown here. */
export const RANGES = [
  { value: '1h', label: '1 h', ms: 3_600_000 },
  { value: '6h', label: '6 h', ms: 6 * 3_600_000 },
  { value: '24h', label: '24 h', ms: 24 * 3_600_000 },
  { value: '7d', label: '7 d', ms: 7 * 24 * 3_600_000 }
];
const NUMERIC = new Set(['Double', 'Int32', 'UInt32']);

export default function WorkUnit() {
  const { route, live, go, plantKey } = useConsole();
  const machines = live.state?.machines || [];
  const code = route.rest[0] || machines.find(m => exceptionRank(m) !== null)?.code || machines[0]?.code;
  const range = RANGES.find(r => r.value === route.params.get('range')) || RANGES[1];
  const summary = machines.find(m => m.code === code);
  const setRoute = (c, r) => go('#workunit/' + encodeURIComponent(c) + '?range=' + r);

  if (!machines.length) { return <><Head code={code} /><Banner kind={live.error ? 'error' : 'info'}>{live.error || 'Waiting for the plant…'}</Banner></>; }
  if (!summary) {
    return <><Head code={code} /><Banner kind="warn">{code} is not a WorkUnit of the active plant. Pick one: <select className="select" value="" onChange={e => setRoute(e.target.value, range.value)}><option value="">WorkUnit…</option>{machines.map(m => <option key={m.code} value={m.code}>{m.code}</option>)}</select></Banner></>;
  }
  return <Body key={code + '|' + plantKey} code={code} summary={summary} machines={machines} range={range} setRoute={setRoute} />;
}

function Head({ code, summary, children }) {
  const { go } = useConsole();
  return (
    <>
      <div className="crumbs"><button type="button" onClick={() => go('#floor')}>Floor</button><span>›</span><span>{code || 'WorkUnit'}</span></div>
      <div className="page-head">
        <div>
          <h1>{code}{summary ? <span className="faint" style={{ fontSize: 18, marginLeft: 12 }}>{summary.name}</span> : null}</h1>
          <div className="question">How is this machine running, and why? {standalone ? 'Live values and its PLC traffic.' : 'Live values, history, health and its PLC traffic.'}</div>
        </div>
        {children ? <div className="actions">{children}</div> : null}
      </div>
    </>
  );
}

function Body({ code, summary, machines, range, setRoute }) {
  const { live } = useConsole();
  const detail = usePoll(() => sim.machine(code), [code]);
  const tags = usePoll(() => sim.tags({ workunit: code }), [code]);
  const health = usePoll(() => (standalone ? Promise.resolve(null) : harness.healthTable(code)), [code], { service: 'analytics harness' });
  const plant = usePoll(() => sim.plant(), []);
  const moduleName = useMemo(() => new Map((plant.data?.nodes || []).map(n => [n.code, n.name])), [plant.data]);
  const numeric = useMemo(() => (tags.data || []).filter(t => NUMERIC.has(t.dataType) && !t.signal.startsWith('PLC/') && !t.signal.startsWith('Events/') && t.signal !== 'Status/State'), [tags.data]);
  const [picked, setPicked] = useState(null);
  const defaults = useMemo(() => {
    const own = numeric.filter(t => !t.standard && t.class === 'PROCESS');
    const pref = [...own.filter(t => t.push === '5m'), ...own.filter(t => t.push !== '5m')];
    return [...new Set(['Status/Speed', ...pref.map(t => t.signal + '|' + t.module)])].slice(0, 3);
  }, [numeric]);
  const sel = picked || defaults;
  const selTags = sel.map(k => numeric.find(t => (t.signal === k && t.signal.startsWith('Status/')) || t.signal + '|' + t.module === k)).filter(Boolean);
  const simNow = live.state ? Date.parse(live.state.simTime) : null;
  const trend = useTrend({ paths: selTags.length && !standalone ? selTags.map(t => t.path) : null, rangeMs: range.ms, simNow, workunit: code });
  const toggle = t => {
    const k = t.signal.startsWith('Status/') ? t.signal : t.signal + '|' + t.module;
    setPicked(cur => { const c = cur || defaults; return c.includes(k) ? c.filter(x => x !== k) : [...c, k].slice(-6); });
  };
  const keyOf = t => (t.signal.startsWith('Status/') ? t.signal : t.signal + '|' + t.module);
  const now = live.state ? Date.parse(live.state.simTime) : Date.now();

  return (
    <>
      <Head code={code} summary={summary}>
        <select className="select" value={code} onChange={e => setRoute(e.target.value, range.value)} aria-label="WorkUnit">
          {machines.map(m => <option key={m.code} value={m.code}>{m.code} · {m.name}</option>)}
        </select>
        {!standalone && <Segmented label="Range" value={range.value} onChange={v => setRoute(code, v)} options={RANGES.map(r => ({ value: r.value, label: r.label, title: 'Last ' + r.label + ' of sim time' }))} />}
      </Head>

      <div className="wu-top">
        <MachineTile m={summary} now={now} proc={plant.data?.machines?.find(m => m.code === code)?.process?.type} exception={exceptionRank(summary) !== null} />
        {!standalone && <HealthCard rows={health.data} error={health.error} />}
        <FactsCard m={summary} d={detail.data} />
      </div>

      {!standalone && <section className="card" style={{ marginTop: 16 }} aria-label="Trends">
        <div className="card-head">
          <h2>Trends</h2>
          <span className="hint">{trend.data ? RESOLUTIONS.find(r => r.id === trend.data.res).label + ' resolution (auto for ' + range.label + ') · sim time · Bad samples ringed' : 'QuestDB'}</span>
          <div className="right chips">
            {selTags.map((t, i) => <button key={t.path} type="button" className="chip-btn" onClick={() => toggle(t)} title="Remove from the trend" style={{ '--c': 'var(--series-' + i + ')' }}>{(t.module ? t.module + ' · ' : '') + t.signal.replace('Status/', '')} ✕</button>)}
          </div>
        </div>
        <div style={{ padding: '8px 8px 0' }}>
          {trend.error ? <Banner kind="error">{trend.error}</Banner> : null}
          {!selTags.length ? <div className="empty">Pick signals to trend with the Trend boxes in the signal list below.</div> : null}
          {trend.data && selTags.length ? (
            <TrendChart from={trend.data.from} to={trend.data.to} states={trend.data.states}
              series={trend.data.series.map(s => { const t = numeric.find(x => x.path === s.path); return { key: s.path, label: (t?.module ? t.module + ' · ' : '') + (t?.signal || s.path), unit: t?.unit, step: t?.class === 'COUNTER', data: s.data }; })}
              label={'Trends for ' + code} />
          ) : (selTags.length && !trend.error ? <div className="skeleton" style={{ height: 360, margin: 8 }} /> : null)}
          {trend.data?.series.some(s => s.data.truncated) ? <div className="faint" style={{ padding: '0 16px 8px', fontSize: 12 }}>Raw history was cut at 20,000 samples per signal; pick a shorter range for every sample.</div> : null}
        </div>
      </section>}

      <div className="wu-bottom">
        <SignalsCard detail={detail.data} tags={tags.data} moduleName={moduleName} selected={new Set(sel)} keyOf={keyOf} onToggle={toggle} />
        <ActivityCard d={detail.data} />
      </div>
    </>
  );
}

const STATUS_KIND = { Good: 'existing', Watch: 'neutral', Alert: 'proposed', Alarm: 'alarm' };
export const StatusPill = ({ status }) => <Badge kind={STATUS_KIND[status] || 'neutral'}>{status}</Badge>;

function HealthCard({ rows, error }) {
  const list = (rows || []).slice().sort((a, b) => a.score - b.score);
  return (
    <section className="card" aria-label="Health">
      <div className="card-head"><h2>Health</h2><span className="hint">Analytics harness · latest run</span></div>
      <div style={{ padding: '8px 16px 16px' }}>
        {error ? <Banner kind="warn">{error} Health scores appear once the harness runs.</Banner> : null}
        {rows && !list.length ? <div className="faint">No health indicators for this WorkUnit yet.</div> : null}
        {list.slice(0, 6).map(r => (
          <div key={r.module + r.indicator + (r.failureMode || '')} className="hrow">
            <div className="hrow-l">
              <span className="mono" style={{ fontWeight: 500 }}>{r.indicator}</span>
              <span className="faint">{r.module || 'WorkUnit'}{r.failureMode ? ' · ' + r.failureMode : ''}</span>
            </div>
            <div className="hrow-m"><Progress value={r.score} kind={'score s-' + r.status} label={r.indicator + ' score'} /></div>
            <span className="num" style={{ width: 36, textAlign: 'right' }}>{Math.round(r.score)}</span>
            <StatusPill status={r.status} />
            <span className="num faint" style={{ width: 72, textAlign: 'right' }} title="Remaining useful life (only when the trend is significant)">{r.rulH !== null && r.rulH !== undefined ? 'RUL ' + one(r.rulH) + ' h' : ''}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function FactsCard({ m, d }) {
  const rows = [
    ['Mode', m.mode === 'mesDriven' ? 'MES-driven' : 'Autonomous'],
    ['Tooling', m.tooling || '–'],
    ['Nominal speed', m.nominalSpeed !== undefined && m.nominalSpeed !== null ? one(m.nominalSpeed) + ' ' + fmtUnit(m.speedUnit) : '–'],
    ['Run hours', one(m.runHours)],
    ['Facts seq', int(m.factsSeq)],
    ['Last command', d?.commands?.length ? d.commands[d.commands.length - 1].type + ' · ' + d.commands[d.commands.length - 1].status : '–'],
    ['Sensor faults', m.sensorFaults?.length ? m.sensorFaults.map(s => s.fault).join(', ') : 'none']
  ];
  return (
    <section className="card" aria-label="Machine facts">
      <div className="card-head"><h2>Machine</h2><span className="hint mono">{m.archetype}</span></div>
      <dl className="facts">{rows.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl>
    </section>
  );
}

function SignalsCard({ detail, tags, moduleName, selected, keyOf, onToggle }) {
  const [q, setQ] = useState('');
  const byPath = new Map((tags || []).map(t => [t.path, t]));
  const needle = q.trim().toLowerCase();
  const signals = (detail?.signals || []).filter(s => !s.name.startsWith('Events/') && !s.name.startsWith('PLC/') && (!needle || (s.module + ' ' + s.name).toLowerCase().includes(needle)));
  const groups = new Map();
  signals.forEach(s => { const g = s.module || ''; if (!groups.has(g)) { groups.set(g, []); } groups.get(g).push(s); });
  const order = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  const qName = s => s.qualityName || quality(s.quality);
  return (
    <section className="card" aria-label="Signals">
      <div className="card-head">
        <h2>Signals</h2><span className="hint">{signals.length} live values · grouped by module</span>
        <div className="right"><Search value={q} onChange={setQ} placeholder="Filter signals" /></div>
      </div>
      <div className="table-wrap" tabIndex={0} style={{ padding: 8, maxHeight: 560, overflowY: 'auto' }}>
        <table className="dense">
          <thead><tr>{!standalone && <th style={{ width: 52 }}>Trend</th>}<th>Signal</th><th className="r">Value</th><th>Unit</th><th>Quality</th></tr></thead>
          {order.map(g => (
            <tbody key={g || 'wu'}>
              <tr className="group-row"><td colSpan={standalone ? 4 : 5}>{g ? <><span className="mono">{g}</span> <span className="faint">{moduleName.get(g) || ''}</span></> : 'WorkUnit and status'}</td></tr>
              {groups.get(g).map(s => {
                const t = byPath.get(s.path);
                const can = t && NUMERIC.has(t.dataType) && s.name !== 'Status/State';
                const ql = qName(s);
                return (
                  <tr key={s.path}>
                    {!standalone && <td>{can ? <input type="checkbox" aria-label={'Trend ' + s.name} checked={selected.has(keyOf(t))} onChange={() => onToggle(t)} /> : null}</td>}
                    <td className="mono" style={{ fontSize: 12 }}>{s.name}</td>
                    <td className="r num">{typeof s.value === 'number' ? (Number.isInteger(s.value) ? int(s.value) : one(s.value)) : typeof s.value === 'boolean' ? (s.value ? 'true' : 'false') : <span className="mono" style={{ fontSize: 11.5 }}>{String(s.value ?? '–').slice(0, 40)}</span>}</td>
                    <td className="faint">{fmtUnit(s.unit)}</td>
                    <td>{ql === 'Good' ? <span className="faint">Good</span> : <Badge kind={ql === 'Bad' ? 'alarm' : 'proposed'}>{ql}</Badge>}</td>
                  </tr>
                );
              })}
            </tbody>
          ))}
        </table>
        {!detail ? <div className="skeleton" style={{ height: 200 }} /> : null}
      </div>
    </section>
  );
}

function ActivityCard({ d }) {
  const [tab, setTab] = useState('events');
  const list = (d?.[tab] || []).slice().reverse();
  const describe = r => {
    if (tab === 'events') { const x = r.data || {}; return r.kind === 'state' ? (x.prevState + ' → ' + x.state + (x.reason ? ' · ' + x.reason : '')) : r.kind === 'alarm' ? (x.code + ' ' + (x.active ? 'raised' : 'cleared') + (x.text ? ' · ' + x.text : '')) : (x.kind || r.kind) + (x.uow ? ' · ' + x.uow : '') + (x.qty ? ' · qty ' + x.qty : ''); }
    if (tab === 'facts') { const p = r.payload || {}; return r.type === 'Count' ? p.pieces + ' pcs' + (p.workOrderNumber ? ' · ' + p.workOrderNumber + ' line ' + p.sequence : '') : r.type === 'Stop' ? 'state ' + p.state + (p.reasonHint ? ' · ' + p.reasonHint : '') : Object.entries(p).slice(0, 3).map(([k, v]) => k + ' ' + v).join(' · '); }
    return r.type + ' · ' + r.status + (r.message && r.message !== 'ok' ? ' · ' + r.message : '');
  };
  return (
    <section className="card" aria-label="PLC activity">
      <div className="card-head">
        <h2>Activity</h2>
        <div className="right"><Segmented label="Activity" value={tab} onChange={setTab} options={[{ value: 'events', label: 'Events' }, { value: 'facts', label: 'Facts' }, { value: 'commands', label: 'Commands' }]} /></div>
      </div>
      <div className="table-wrap" tabIndex={0} style={{ padding: 8, maxHeight: 560, overflowY: 'auto' }}>
        <table className="dense">
          <thead><tr><th>Sim time</th><th>Seq</th><th>{tab === 'events' ? 'Kind' : 'Type'}</th><th>Detail</th></tr></thead>
          <tbody>
            {list.map(r => (
              <tr key={(r.id || r.seq) + tab}>
                <td className="num" style={{ whiteSpace: 'nowrap' }}>{clock(Date.parse(r.occurredAt || r.receivedAt))}</td>
                <td className="num faint">{r.seq}</td>
                <td>{tab === 'events' ? r.kind : tab === 'commands' ? <Badge kind={r.status === 'Failed' ? 'alarm' : 'neutral'}>{r.type}</Badge> : r.type}</td>
                <td className="muted" style={{ fontSize: 12 }}>{describe(r)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {d && !list.length ? <div className="empty">{tab === 'commands' ? 'No commands received. Autonomous machines take none; MES-driven ones get them from the gateway (or the sim\'s command helper).' : 'Nothing yet.'}</div> : null}
      </div>
    </section>
  );
}

