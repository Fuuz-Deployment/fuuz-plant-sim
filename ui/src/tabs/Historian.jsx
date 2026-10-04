import React, { useMemo, useState } from 'react';
import { useConsole } from '../lib/console.js';
import { usePoll } from '../lib/refresh.js';
import { sim } from '../lib/api.js';
import { useTrend } from '../lib/useTrend.js';
import { RESOLUTIONS, autoResolution } from '../lib/qdb.js';
import { int, one, pct, unit as fmtUnit } from '../lib/format.js';
import { Banner, Segmented } from '../components/ui.jsx';
import TrendChart from '../components/TrendChart.jsx';

/* Historian: what did a signal actually do? Raw samples against the 1m/5m/1h rollups, with
 * quality kept visible (Bad ringed, never dropped). Tag search over the active plant's /tags. */
const RANGES = [
  { value: '1h', label: '1 h', ms: 3_600_000 }, { value: '6h', label: '6 h', ms: 6 * 3_600_000 },
  { value: '24h', label: '24 h', ms: 24 * 3_600_000 }, { value: '7d', label: '7 d', ms: 7 * 86_400_000 }, { value: '30d', label: '30 d', ms: 30 * 86_400_000 }
];
const NUMERIC = new Set(['Double', 'Int32', 'UInt32']);
const MAX = 6;
const short = t => (t.workunit + ' · ' + (t.module ? t.module.replace(t.workunit + '-', '').replace('-' + t.workunit, '') + ' · ' : '') + t.signal.replace('Status/', ''));

export default function Historian() {
  const { live, plantKey } = useConsole();
  const tags = usePoll(() => sim.tags(), [plantKey]);
  const numeric = useMemo(() => (tags.data || []).filter(t => NUMERIC.has(t.dataType) && !/^(PLC|Events)\//.test(t.signal) && t.signal !== 'Status/State'), [tags.data]);
  const store = 'plant-sim.historian.' + plantKey;
  const [picked, setPickedRaw] = useState(() => { try { return JSON.parse(localStorage.getItem(store)) || null; } catch { return null; } });
  const setPicked = fn => setPickedRaw(cur => { const next = fn(cur); try { localStorage.setItem(store, JSON.stringify(next)); } catch { /* storage blocked */ } return next; });
  const defaults = useMemo(() => numeric.filter(t => !t.standard && t.class === 'PROCESS' && t.push === '5m').slice(0, 2).map(t => t.path), [numeric]);
  const paths = (picked || defaults).filter(p => numeric.some(t => t.path === p));
  const [q, setQ] = useState('');
  const [range, setRange] = useState('6h');
  const [res, setRes] = useState('auto');
  const [overlay, setOverlay] = useState(false);
  const [view, setView] = useState('chart');
  const r = RANGES.find(x => x.value === range);
  const overlayOk = r.ms <= 24 * 3_600_000;
  const simNow = live.state ? Date.parse(live.state.simTime) : null;
  const trend = useTrend({ paths: paths.length ? paths : null, rangeMs: r.ms, simNow, res, overlay: overlay && overlayOk, everyMs: 15000 });
  const tagBy = new Map(numeric.map(t => [t.path, t]));

  const needle = q.trim().toLowerCase();
  const matches = needle ? numeric.filter(t => !paths.includes(t.path) && (t.path + ' ' + t.unit).toLowerCase().includes(needle)).slice(0, 12) : [];
  const add = p => { setPicked(cur => [...(cur || defaults).filter(x => x !== p), p].slice(-MAX)); setQ(''); };
  const remove = p => setPicked(cur => (cur || defaults).filter(x => x !== p));
  const resolved = res === 'auto' ? autoResolution(r.ms) : res;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Historian</h1>
          <div className="question">What did a signal really do? Compare raw samples with the rollups the MES receives, quality included.</div>
        </div>
      </div>
      <section className="card card-pad stack" aria-label="Signals and range">
        <div className="hist-search">
          <div className="search" style={{ width: '100%', flex: '1 1 auto' }}>
            <input className="input" type="search" value={q} onChange={e => setQ(e.target.value)} placeholder={'Search ' + int(numeric.length) + ' numeric tags: machine, module, signal or unit'} aria-label="Search tags" />
          </div>
          {matches.length ? (
            <ul className="hist-results" role="listbox" aria-label="Matching tags">
              {matches.map(t => (
                <li key={t.path}><button type="button" onClick={() => add(t.path)} disabled={paths.length >= MAX} title={paths.length >= MAX ? 'Up to ' + MAX + ' series; remove one first' : 'Add to the chart'}>
                  <span className="mono">{short(t)}</span><span className="faint">{fmtUnit(t.unit)} · {t.class}{t.push === '5m' ? ' · pushed every 5 min' : ''}</span>
                </button></li>
              ))}
            </ul>
          ) : null}
          {needle && !matches.length ? <div className="faint" style={{ fontSize: 12 }}>No numeric tag matches “{q}”.</div> : null}
        </div>
        <div className="chips">
          {paths.map((p, i) => <button key={p} type="button" className="chip-btn" style={{ '--c': 'var(--series-' + i + ')' }} onClick={() => remove(p)} title={p}>{tagBy.get(p) ? short(tagBy.get(p)) : p} ✕</button>)}
          {!paths.length ? <span className="faint">Search above to add up to {MAX} signals.</span> : null}
        </div>
        <div className="row" style={{ gap: 16 }}>
          <Segmented label="Range" value={range} onChange={setRange} options={RANGES.map(x => ({ value: x.value, label: x.label }))} />
          <Segmented label="Resolution" value={res} onChange={setRes} options={[{ value: 'auto', label: 'Auto', title: 'Raw ≤ 3 h, 1 min ≤ 36 h, 5 min ≤ 10 d, else 1 h' }, ...RESOLUTIONS.map(x => ({ value: x.id, label: x.label }))]} />
          {overlayOk ? <label className="switch"><input type="checkbox" checked={overlay} onChange={e => setOverlay(e.target.checked)} />Overlay {resolved === 'raw' ? '1 min rollup' : 'raw samples'}</label>
            : <span className="faint" style={{ fontSize: 12 }}>Raw overlay is available up to 24 h.</span>}
          <div style={{ marginLeft: 'auto' }}><Segmented label="View" value={view} onChange={setView} options={[{ value: 'chart', label: 'Chart' }, { value: 'table', label: 'Table' }]} /></div>
        </div>
      </section>

      <section className="card" style={{ marginTop: 16 }} aria-label="History">
        <div className="card-head">
          <h2>{view === 'chart' ? 'Trend' : 'Samples'}</h2>
          <span className="hint">{RESOLUTIONS.find(x => x.id === resolved).label}{res === 'auto' ? ' (auto)' : ''} · last {r.label} of sim time · {RESOLUTIONS.find(x => x.id === resolved).table}</span>
        </div>
        <div style={{ padding: 8 }}>
          {tags.error ? <Banner kind="error">{tags.error}</Banner> : null}
          {trend.error ? <Banner kind="error">{trend.error}</Banner> : null}
          {!trend.data && paths.length && !trend.error ? <div className="skeleton" style={{ height: 320 }} /> : null}
          {trend.data && view === 'chart' ? (
            <TrendChart from={trend.data.from} to={trend.data.to} quality label="Historian trend"
              series={trend.data.series.map(s => { const t = tagBy.get(s.path); return { key: s.path, label: t ? short(t) : s.path, unit: t?.unit, step: t?.class === 'COUNTER', data: s.data, overlay: s.overlay }; })} />
          ) : null}
          {trend.data && view === 'table' ? <SampleTable series={trend.data.series} tagBy={tagBy} /> : null}
          {trend.data?.series.some(s => s.data.truncated || s.overlay?.truncated) ? <div className="faint" style={{ padding: 8, fontSize: 12 }}>Raw history was cut at 20,000 samples per signal. Pick a shorter range or a rollup for the full span.</div> : null}
        </div>
        {trend.data ? <Summary series={trend.data.series} tagBy={tagBy} /> : null}
      </section>
    </>
  );
}

function stats(d) {
  if (!d) { return null; }
  if (d.res === 'raw') {
    const good = d.rows.filter(r => r.quality === 'Good' && r.v !== null);
    const vs = good.map(r => r.v);
    return { n: d.rows.length, bad: d.rows.filter(r => r.quality === 'Bad').length, unc: d.rows.filter(r => r.quality === 'Uncertain').length,
      min: vs.length ? Math.min(...vs) : null, max: vs.length ? Math.max(...vs) : null, avg: vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null };
  }
  const n = d.rows.reduce((a, r) => a + r.n, 0);
  const good = d.rows.reduce((a, r) => a + (r.n - r.nBad - r.nUnc), 0);
  const mins = d.rows.map(r => r.min).filter(v => v !== null);
  const maxs = d.rows.map(r => r.max).filter(v => v !== null);
  return { n, bad: d.rows.reduce((a, r) => a + r.nBad, 0), unc: d.rows.reduce((a, r) => a + r.nUnc, 0),
    min: mins.length ? Math.min(...mins) : null, max: maxs.length ? Math.max(...maxs) : null,
    avg: good ? d.rows.reduce((a, r) => a + (r.avg ?? 0) * (r.n - r.nBad - r.nUnc), 0) / good : null };
}

function Summary({ series, tagBy }) {
  return (
    <div className="table-wrap" style={{ padding: '0 8px 8px' }}>
      <table className="dense">
        <thead><tr><th>Signal</th><th className="r">Samples</th><th className="r">Bad</th><th className="r">Uncertain</th><th className="r">Min</th><th className="r">Mean (good)</th><th className="r">Max</th></tr></thead>
        <tbody>{series.map((s, i) => {
          const st = stats(s.data);
          const t = tagBy.get(s.path);
          return (
            <tr key={s.path}>
              <td><span className="dot" style={{ background: 'var(--series-' + i + ')' }} /><span className="mono" style={{ fontSize: 12 }}>{t ? short(t) : s.path}</span> <span className="faint">{fmtUnit(t?.unit)}</span></td>
              <td className="r num">{int(st.n)}</td>
              <td className="r num" style={{ color: st.bad ? 'var(--bad)' : undefined }}>{int(st.bad)}{st.n ? <span className="faint"> ({pct(st.bad / st.n)})</span> : null}</td>
              <td className="r num" style={{ color: st.unc ? 'var(--warn)' : undefined }}>{int(st.unc)}</td>
              <td className="r num">{one(st.min)}</td><td className="r num">{one(st.avg)}</td><td className="r num">{one(st.max)}</td>
            </tr>
          );
        })}</tbody>
      </table>
    </div>
  );
}

function SampleTable({ series, tagBy }) {
  const [which, setWhich] = useState(0);
  const s = series[Math.min(which, series.length - 1)];
  if (!s) { return null; }
  const raw = s.data.res === 'raw';
  const rows = s.data.rows.slice(-500).reverse();
  return (
    <div className="stack" style={{ gap: 8 }}>
      {series.length > 1 ? <Segmented label="Series" value={which} onChange={setWhich} options={series.map((x, i) => ({ value: i, label: tagBy.get(x.path)?.signal.replace('Status/', '') || 'Series ' + (i + 1) }))} /> : null}
      <div className="table-wrap" style={{ maxHeight: 480, overflowY: 'auto' }}>
        <table className="dense">
          <thead>{raw ? <tr><th>Sim time</th><th className="r">Value</th><th>Quality</th><th className="r">Status code</th></tr>
            : <tr><th>Bucket (sim)</th><th className="r">Mean</th><th className="r">Min</th><th className="r">Max</th><th className="r">Samples</th><th className="r">Bad</th><th className="r">Uncertain</th></tr>}</thead>
          <tbody>{rows.map(r => raw ? (
            <tr key={r.t} className={r.quality !== 'Good' ? 'q-' + r.quality : ''}><td className="num">{new Date(r.t).toLocaleString()}</td><td className="r num">{r.v === null ? '–' : one(r.v)}</td><td>{r.quality}</td><td className="r num faint">{r.q}</td></tr>
          ) : (
            <tr key={r.t} className={r.nBad ? 'q-Bad' : r.nUnc ? 'q-Uncertain' : ''}><td className="num">{new Date(r.t).toLocaleString()}</td><td className="r num">{one(r.avg)}</td><td className="r num">{one(r.min)}</td><td className="r num">{one(r.max)}</td><td className="r num">{int(r.n)}</td><td className="r num">{int(r.nBad)}</td><td className="r num">{int(r.nUnc)}</td></tr>
          ))}</tbody>
        </table>
      </div>
      <div className="faint" style={{ fontSize: 12 }}>Newest {int(rows.length)} of {int(s.data.rows.length)} {raw ? 'samples' : 'buckets'}. Bad rows are kept and tinted, never removed.</div>
    </div>
  );
}
