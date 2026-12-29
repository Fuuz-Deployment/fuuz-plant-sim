import React, { useEffect, useMemo, useState } from 'react';
import { useConsole } from '../lib/console.js';
import { usePoll } from '../lib/refresh.js';
import { sim, standalone, describeError } from '../lib/api.js';
import { int, pct, duration } from '../lib/format.js';
import { Badge, Banner, Icon, Kpi, Progress } from '../components/ui.jsx';

/* Scenarios: what is the plant carrying, and what should the analytics find? GROUND TRUTH.
 * /scenarios, /scenarios/inject|clear, /sensor-fault, /backfill. Nothing here reaches the OPC UA
 * wire; sim_truth is read only by the scorer. */
const FAULTS = [
  ['COMMS', 'Comms loss (Bad quality)'], ['STALE', 'Stale (Uncertain)'], ['FLATLINE', 'Flatline'], ['DRIFT', 'Drift'],
  ['SPIKE', 'Spike, still Good'], ['COUNTER_RESET', 'Counter reset']
];
const PHASE_KIND = { incipient: 'neutral', detectable: 'proposed', failed: 'alarm' };

export default function Scenarios() {
  const { live, plantKey } = useConsole();
  const scen = usePoll(() => sim.scenarios(), [plantKey]);
  const list = scen.data || [];
  const active = list.filter(s => s.active).sort((a, b) => b.p - a.p);
  const machines = live.state?.machines || [];
  const sensor = machines.flatMap(m => (m.sensorFaults || []).map(f => ({ ...f, machine: m.code })));
  const simNow = live.state ? Date.parse(live.state.simTime) : Date.now();

  return (
    <>
      <div className="truth-banner" role="note">
        <Icon name="warning" size={22} />
        <div><b>Ground truth: the analytics never see this.</b> Failures injected here are written to <span className="mono">sim_truth</span>, which only the scorer reads. Nothing on this page goes over OPC UA.</div>
      </div>
      <div className="page-head">
        <div>
          <h1>Scenarios</h1>
          <div className="question">Which failures is the plant carrying, and how far along are they? Inject, pin or repair them here.</div>
        </div>
      </div>
      {scen.error ? <Banner kind="error">{scen.error}</Banner> : null}
      <div className="kpis">
        <Kpi k="Active failures" v={int(active.length)} sub={int(list.length) + ' failure modes in this plant'} />
        <Kpi k="Detectable (P → F)" v={int(active.filter(a => a.phase === 'detectable').length)} sub="What the analytics should be catching" />
        <Kpi k="Failed" v={int(active.filter(a => a.phase === 'failed').length)} alert={active.some(a => a.phase === 'failed')} sub="Past F: the machine faults" />
        <Kpi k="Sensor faults" v={int(sensor.length)} sub="Not failures: an alert on one counts as false" />
      </div>

      <section className="card" style={{ marginTop: 16 }} aria-label="Active failures">
        <div className="card-head"><h2>Active failures</h2><span className="hint">P-F progress: 0 at onset, P = detectable, 1 = functional failure</span></div>
        <div className="table-wrap" style={{ padding: 8 }}>
          {active.length ? (
            <table className="dense">
              <thead><tr><th>WorkUnit</th><th>Failure mode</th><th>Phase</th><th style={{ minWidth: 200 }}>Progress</th><th>Truth id</th><th className="r">Action</th></tr></thead>
              <tbody>
                {active.map(a => (
                  <tr key={a.truthId || a.machine + a.failureMode}>
                    <td><span className="mono" style={{ fontWeight: 500 }}>{a.machine}</span><div className="faint mono" style={{ fontSize: 11 }}>{a.moduleCode || 'WorkUnit'}</div></td>
                    <td>{a.name}<div className="faint" style={{ fontSize: 11 }}>{a.category}{a.usageDriven ? ' · usage-driven' : ''}</div></td>
                    <td><Badge kind={PHASE_KIND[a.phase] || 'neutral'}>{a.phase}</Badge>{a.hold ? <> <Badge kind="mes" title="Progress frozen (demo pin)">Pinned</Badge></> : null}</td>
                    <td><div className="pf"><Progress value={a.p * 100} kind={'pf-' + a.phase} label={'P-F progress ' + a.name} /><span className="num">{pct(a.p, 0)}</span></div></td>
                    <td className="mono faint" style={{ fontSize: 11 }}>{a.truthId}</td>
                    <td className="r"><ClearButton machine={a.machine} failureMode={a.failureMode} onDone={scen.reload} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <div className="empty">No failure is active. Inject one below; random failures also start on their own at the plant's fault rate.</div>}
        </div>
      </section>

      <div className="two-col" style={{ marginTop: 16 }}>
        <InjectCard list={list} onDone={scen.reload} />
        <SensorCard machines={machines} active={sensor} simNow={simNow} />
      </div>
      {!standalone && <BackfillCard list={list} />}
    </>
  );
}

function ClearButton({ machine, failureMode, onDone }) {
  const [busy, setBusy] = useState(false);
  return (
    <button type="button" className="btn small" disabled={busy} onClick={async () => {
      setBusy(true);
      try { await sim.clear({ machine, failureMode }); } finally { setBusy(false); onDone(); }
    }}>Repair</button>
  );
}

function InjectCard({ list, onDone }) {
  const machines = [...new Set(list.map(s => s.machine))];
  const [machine, setMachine] = useState('');
  const m = machine || machines[0] || '';
  const modes = list.filter(s => s.machine === m);
  const [fm, setFm] = useState('');
  const f = modes.find(x => x.failureMode === fm) ? fm : modes[0]?.failureMode || '';
  const [startP, setStartP] = useState('0.3');
  const [pfHours, setPfHours] = useState('');
  const [hold, setHold] = useState(false);
  const [result, setResult] = useState(null);
  const okP = Number(startP) >= 0 && Number(startP) <= 1 && startP !== '';
  const okH = pfHours === '' || Number(pfHours) > 0;

  async function inject() {
    setResult({ busy: true });
    try {
      const r = await sim.inject({ machine: m, failureMode: f, startP: Number(startP), ...(pfHours ? { pfHours: Number(pfHours) } : {}), hold });
      setResult({ ok: true, msg: 'Injected ' + f + ' on ' + m + ' · truth ' + r.truthId });
      onDone();
    } catch (e) { setResult({ ok: false, msg: describeError(e) }); }
  }
  return (
    <section className="card card-pad stack" aria-label="Inject a failure mode">
      <div><h2 className="h2">Inject a failure mode</h2><div className="faint" style={{ fontSize: 12, marginTop: 4 }}>Starts it now on the chosen machine and writes the truth row.</div></div>
      <div className="form-grid">
        <div className="field"><label htmlFor="inj-m">WorkUnit</label>
          <select id="inj-m" className="select" value={m} onChange={e => { setMachine(e.target.value); setFm(''); }}>{machines.map(x => <option key={x}>{x}</option>)}</select></div>
        <div className="field"><label htmlFor="inj-f">Failure mode</label>
          <select id="inj-f" className="select" value={f} onChange={e => setFm(e.target.value)}>{modes.map(x => <option key={x.failureMode} value={x.failureMode}>{x.name}{x.moduleCode ? ' (' + x.moduleCode + ')' : ''}{x.active ? ' · active' : ''}</option>)}</select></div>
        <div className="field"><label htmlFor="inj-p">Start at P-F</label>
          <input id="inj-p" className="input num" type="number" min="0" max="1" step="0.05" value={startP} onChange={e => setStartP(e.target.value)} aria-invalid={!okP} /></div>
        <div className="field"><label htmlFor="inj-h">P → F hours</label>
          <input id="inj-h" className="input num" type="number" min="0" step="1" placeholder="profile default" value={pfHours} onChange={e => setPfHours(e.target.value)} aria-invalid={!okH} /></div>
      </div>
      <label className="switch"><input type="checkbox" checked={hold} onChange={e => setHold(e.target.checked)} />Pin it (freeze progress for a demo)</label>
      <div className="row">
        <button type="button" className="btn primary" disabled={!m || !f || !okP || !okH || result?.busy} onClick={inject}>Inject failure</button>
        {!okP ? <span style={{ color: 'var(--bad)', fontSize: 12 }}>Start is between 0 and 1.</span> : null}
      </div>
      {result && !result.busy ? <Banner kind={result.ok ? 'ok' : 'error'}>{result.msg}</Banner> : null}
    </section>
  );
}

function SensorCard({ machines, active, simNow }) {
  const [machine, setMachine] = useState('');
  const m = machine || machines[0]?.code || '';
  const tags = usePoll(() => (m ? sim.tags({ workunit: m }) : Promise.resolve([])), [m]);
  const signals = (tags.data || []).filter(t => !t.signal.startsWith('PLC/') && !t.signal.startsWith('Events/'));
  const [path, setPath] = useState('');
  const [fault, setFault] = useState('COMMS');
  const [holdSec, setHoldSec] = useState('120');
  const [result, setResult] = useState(null);
  const okHold = Number(holdSec) > 0;
  async function apply(body) {
    setResult({ busy: true });
    try { await sim.sensorFault(body); setResult({ ok: true, msg: body.fault === 'NONE' ? 'Cleared.' : body.fault + ' on ' + (body.path ? body.path.split('/').slice(-2).join('/') : body.machine) + ' for ' + body.holdSec + ' s (sim)' }); }
    catch (e) { setResult({ ok: false, msg: describeError(e) }); }
  }
  return (
    <section className="card card-pad stack" aria-label="Sensor fault">
      <div><h2 className="h2">Sensor fault</h2><div className="faint" style={{ fontSize: 12, marginTop: 4 }}>A broken sensor, not a broken machine. A good detector ignores it.</div></div>
      <div className="form-grid">
        <div className="field"><label htmlFor="sf-m">WorkUnit</label>
          <select id="sf-m" className="select" value={m} onChange={e => { setMachine(e.target.value); setPath(''); }}>{machines.map(x => <option key={x.code}>{x.code}</option>)}</select></div>
        <div className="field"><label htmlFor="sf-p">Signal</label>
          <select id="sf-p" className="select" value={path} onChange={e => setPath(e.target.value)}>
            <option value="">Every signal on {m}</option>
            {signals.map(t => <option key={t.path} value={t.path}>{(t.module ? t.module + ' · ' : '') + t.signal}</option>)}
          </select></div>
        <div className="field"><label htmlFor="sf-f">Fault</label>
          <select id="sf-f" className="select" value={fault} onChange={e => setFault(e.target.value)}>{FAULTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
        <div className="field"><label htmlFor="sf-h">Hold (s, sim)</label>
          <input id="sf-h" className="input num" type="number" min="1" value={holdSec} onChange={e => setHoldSec(e.target.value)} aria-invalid={!okHold} /></div>
      </div>
      <div className="row"><button type="button" className="btn primary" disabled={!m || !okHold || result?.busy} onClick={() => apply({ ...(path ? { path } : { machine: m }), fault, holdSec: Number(holdSec) })}>Apply sensor fault</button></div>
      {result && !result.busy ? <Banner kind={result.ok ? 'ok' : 'error'}>{result.msg}</Banner> : null}
      {active.length ? (
        <table className="dense">
          <thead><tr><th>Active</th><th>Fault</th><th className="r">Ends in</th><th className="r" /></tr></thead>
          <tbody>{active.map(a => (
            <tr key={a.machine + a.path + a.fault}>
              <td className="mono" style={{ fontSize: 11.5 }}>{a.machine} · {a.path === '*' ? 'all' : String(a.path).split('/').slice(-2).join('/')}</td>
              <td>{a.fault}</td>
              <td className="r num">{duration(Date.parse(a.until) - simNow)}</td>
              <td className="r">{a.path && a.path !== '*' ? <button type="button" className="btn small text" onClick={() => apply({ path: a.path, fault: 'NONE', holdSec: 1 })}>Clear</button> : null}</td>
            </tr>
          ))}</tbody>
        </table>
      ) : null}
    </section>
  );
}

/* Backfill: history into QuestDB by a separate headless engine, optionally with scheduled failures. */
function BackfillCard({ list }) {
  const [days, setDays] = useState('7');
  const [truth, setTruth] = useState(true);
  const [rows, setRows] = useState([]);
  const [jobId, setJobId] = useState(() => { try { return localStorage.getItem('plant-sim.backfill') || null; } catch { return null; } });
  const [error, setError] = useState(null);
  const job = usePoll(() => (jobId ? sim.backfillJob(jobId) : Promise.resolve(null)), [jobId]);
  const machines = useMemo(() => [...new Set(list.map(s => s.machine))], [list]);
  const okDays = Number(days) > 0 && Number(days) <= 400;
  const jd = job.data;
  useEffect(() => { if (job.error && /404/.test(job.error)) { setJobId(null); } }, [job.error]);

  async function start() {
    setError(null);
    try {
      const d = Number(days);
      const sc = rows.filter(r => r.machine && r.failureMode).map(r => ({ machine: r.machine, failureMode: r.failureMode, atDaysAgo: Number(r.at) || 1, ...(r.pfHours ? { pfHours: Number(r.pfHours) } : {}) }));
      const body = { days: d, truth };
      if (sc.length) {
        /* `at` is absolute sim time; the backfill window ends at the live start time */
        const plant = await sim.plant();
        const end = Date.parse(plant.startSimTime);
        body.scenarios = sc.map(({ atDaysAgo, ...s }) => ({ ...s, at: new Date(end - atDaysAgo * 86_400_000).toISOString() }));
      }
      const r = await sim.backfill(body);
      setJobId(r.jobId);
      try { localStorage.setItem('plant-sim.backfill', r.jobId); } catch { /* storage blocked */ }
    } catch (e) { setError(describeError(e)); }
  }
  const setRow = (i, patch) => setRows(rs => rs.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return (
    <section className="card card-pad stack" style={{ marginTop: 16 }} aria-label="Backfill">
      <div><h2 className="h2">Backfill history</h2><div className="faint" style={{ fontSize: 12, marginTop: 4 }}>A separate headless engine (same plant and seed) writes the days before the live start into QuestDB with <span className="mono">src=backfill</span>. The live plant is unaffected.</div></div>
      <div className="row" style={{ alignItems: 'flex-end', gap: 16 }}>
        <div className="field" style={{ width: 120 }}><label htmlFor="bf-d">Days</label><input id="bf-d" className="input num" type="number" min="1" max="400" value={days} onChange={e => setDays(e.target.value)} aria-invalid={!okDays} /></div>
        <label className="switch" style={{ marginBottom: 10 }}><input type="checkbox" checked={truth} onChange={e => setTruth(e.target.checked)} />Write ground truth</label>
        <button type="button" className="btn" onClick={() => setRows(rs => [...rs, { machine: machines[0] || '', failureMode: '', at: '3', pfHours: '' }])} style={{ marginBottom: 2 }}>Schedule a failure</button>
      </div>
      {rows.length ? (
        <table className="dense">
          <thead><tr><th>WorkUnit</th><th>Failure mode</th><th>Starts (days before live start)</th><th>P → F hours</th><th /></tr></thead>
          <tbody>{rows.map((r, i) => (
            <tr key={i}>
              <td><select className="select compact" value={r.machine} onChange={e => setRow(i, { machine: e.target.value, failureMode: '' })}>{machines.map(x => <option key={x}>{x}</option>)}</select></td>
              <td><select className="select compact" value={r.failureMode} onChange={e => setRow(i, { failureMode: e.target.value })}><option value="">Pick…</option>{list.filter(s => s.machine === r.machine).map(s => <option key={s.failureMode} value={s.failureMode}>{s.name}</option>)}</select></td>
              <td><input className="input num" style={{ minHeight: 32, width: 90 }} type="number" min="0" step="0.5" value={r.at} onChange={e => setRow(i, { at: e.target.value })} /></td>
              <td><input className="input num" style={{ minHeight: 32, width: 90 }} type="number" min="1" placeholder="default" value={r.pfHours} onChange={e => setRow(i, { pfHours: e.target.value })} /></td>
              <td className="r"><button type="button" className="btn small text" onClick={() => setRows(rs => rs.filter((_, k) => k !== i))}>Remove</button></td>
            </tr>
          ))}</tbody>
        </table>
      ) : null}
      <div className="row">
        <button type="button" className="btn primary" disabled={!okDays || jd?.status === 'running'} onClick={start}>{jd?.status === 'running' ? 'Backfill running…' : 'Start backfill'}</button>
        {rows.length ? <span className="faint" style={{ fontSize: 12 }}>Scheduled failures use the sim's <span className="mono">scenarios</span> backfill option.</span> : null}
      </div>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {jd ? (
        <div className="bf-job">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span><Badge kind={jd.status === 'done' ? 'existing' : jd.status === 'failed' ? 'alarm' : 'mes'}>{jd.status}</Badge> <span className="faint num">{new Date(jd.simFrom).toLocaleString()} → {new Date(jd.simTo).toLocaleString()}</span></span>
            <span className="num">{pct(jd.progress, 0)} · {int(jd.rowsPerSec)} rows/s</span>
          </div>
          <Progress value={jd.progress * 100} label="Backfill progress" />
          <div className="faint num" style={{ fontSize: 12 }}>Sim cursor {new Date(jd.simCursor).toLocaleString()}{jd.error ? ' · ' + jd.error : ''}</div>
          <div className="chips">{Object.entries(jd.rows || {}).filter(([, v]) => v).map(([k, v]) => <span key={k} className="fm"><span className="mono">{k}</span>&nbsp;{int(v)}</span>)}</div>
        </div>
      ) : null}
    </section>
  );
}

