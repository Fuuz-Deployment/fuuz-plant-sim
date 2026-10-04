import React, { useEffect, useState } from 'react';
import { useConsole } from '../lib/console.js';
import { usePoll, useRefresh } from '../lib/refresh.js';
import { harness, collector, netctl, describeError } from '../lib/api.js';
import { int, one, clock } from '../lib/format.js';
import { Badge, Banner, Icon } from '../components/ui.jsx';
import EChart, { axisStyle, baseOption, TIME_LABELS } from '../components/EChart.jsx';

/*
 * Link & buffer: the cloud-cut demo screen (PLAN §9). Built to be read on a projector.
 *   Cut WAN / Restore  → netctl (gateway profile). Without a gateway, the harness sink-offline
 *                        toggle is the local rehearsal of the 5-minute stream's outage.
 *   Local ingest       → collector /stats rowsPerSec (stays flat during a cut: the edge keeps writing)
 *   Fact backlog       → sim factsSeq − collector lastFactSeq per WorkUnit (local). Phase F: sim seq −
 *                        "Fuuz confirmed seq", which only the cloud ingest can report.
 *   5-minute lag       → harness /streams lagSec per stream (watermarks hold while the sink is down)
 *   Drain chart        → sampled here every refresh, kept for the session (module store)
 */
const store = { samples: [], outages: [], last: null };
const MAX = 3600;

const mmss = sec => {
  if (!Number.isFinite(sec) || sec < 0) { return '–'; }
  const s = Math.floor(sec); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(r).padStart(2, '0');
};
const lagText = sec => (!Number.isFinite(sec) ? '–' : sec < 3600 ? Math.round(sec / 60) + ' min' : one(sec / 3600) + ' h');

export default function Link() {
  const { live } = useConsole();
  const { tick } = useRefresh();
  const wan = usePoll(() => netctl.wan(), [], { service: 'netctl' });
  const hh = usePoll(() => harness.health(), [], { service: 'analytics harness' });
  const streams = usePoll(() => harness.streams(), [], { service: 'analytics harness' });
  const stats = usePoll(() => collector.stats(), [], { service: 'collector' });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [mode, setMode] = useState('drop');
  const [, force] = useState(0);
  useEffect(() => { const h = setInterval(() => force(x => x + 1), 1000); return () => clearInterval(h); }, []);

  const hasNetctl = !!wan.data && !wan.error;
  const sinkOffline = !!hh.data?.sink?.offline;
  const down = hasNetctl ? wan.data.state === 'down' : sinkOffline;
  const since = hasNetctl ? (down ? wan.data.since : null) : (sinkOffline ? hh.data.sink.since : null);
  const outageSec = since ? (Date.now() - Date.parse(since)) / 1000 : null;
  const via = hasNetctl ? 'netctl' : 'sink';

  const machines = live.state?.machines || [];
  const per = stats.data?.rings?.perWorkUnit || {};
  const backlog = stats.data ? machines.reduce((a, m) => a + Math.max(0, (m.factsSeq || 0) - (per[m.code]?.lastFactSeq ?? m.factsSeq)), 0) : null;
  const factsTotal = machines.reduce((a, m) => a + (m.factsSeq || 0), 0);
  const ingest = stats.data?.rowsPerSec?.total ?? null;
  const lagMax = streams.data ? Math.max(...streams.data.map(s => s.lagSec || 0)) : null;
  const pending = streams.data ? streams.data.reduce((a, s) => a + (s.pendingWindows || 0), 0) : null;

  /* sample once per tick into the session store, and track outages */
  useEffect(() => {
    if (!live.state) { return; }
    const t = Date.now();
    if (store.last && t - store.last < 900) { return; }
    store.last = t;
    store.samples.push({ t, ingest, lagMin: lagMax !== null ? lagMax / 60 : null, backlog, down, factsTotal });
    if (store.samples.length > MAX) { store.samples.shift(); }
    const open = store.outages[store.outages.length - 1];
    if (down && (!open || open.end)) { store.outages.push({ start: since ? Date.parse(since) : t, end: null, via, factsAtStart: factsTotal, peakLag: lagMax || 0, windowsAfter: 0, caughtUpAt: null }); }
    if (open && !open.end) {
      open.peakLag = Math.max(open.peakLag, lagMax || 0);
      if (!down) { open.end = t; open.factsDuring = factsTotal - open.factsAtStart; }
    }
    const lastO = store.outages[store.outages.length - 1];
    if (lastO && lastO.end && !lastO.caughtUpAt && lagMax !== null && lagMax <= 10 * 60) { lastO.caughtUpAt = t; }
    if (lastO && lastO.end && !lastO.caughtUpAt) { lastO.windowsAfter = Math.max(lastO.windowsAfter, (streams.data || []).reduce((a, s) => a + (s.lastRun?.ok ? s.lastRun.windows : 0), 0)); }
  }, [tick, live.state?.simTime]);   // eslint-disable-line react-hooks/exhaustive-deps

  async function act(fn) {
    setBusy(true); setActionError(null);
    try { await fn(); } catch (e) { setActionError(describeError(e, via === 'netctl' ? 'netctl' : 'analytics harness')); }
    setBusy(false); wan.reload(); hh.reload(); streams.reload();
  }
  const cut = () => act(() => (hasNetctl ? netctl.cut(mode) : harness.setOffline(true)));
  const restore = () => act(() => (hasNetctl ? netctl.restore() : harness.setOffline(false)));
  const harnessDown = hh.error && !hh.data;
  const canAct = hasNetctl || !harnessDown;
  /* an outage that began before this screen opened is counted from the first sample taken during it */
  const tracked = store.outages.length && !store.outages[store.outages.length - 1].end ? store.outages[store.outages.length - 1] : null;
  const curOutage = down ? (tracked || { start: since ? Date.parse(since) : Date.now(), factsAtStart: factsTotal, late: true }) : null;
  const lateStart = curOutage && store.samples.length && since && Date.parse(since) < store.samples[0].t;
  const lastDone = [...store.outages].reverse().find(o => o.end);

  return (
    <div className={'link-page' + (down ? ' is-down' : '')}>
      <section className={'link-hero ' + (down ? 'down' : 'up')} aria-label="Cloud link">
        <div className="hero-state">
          <div className="hero-k">{hasNetctl ? 'Cloud link (gateway WAN)' : 'Cloud sink (local rehearsal)'}</div>
          <div className="hero-v">{down ? (hasNetctl ? 'WAN CUT' : 'SINK OFFLINE') : (hasNetctl ? 'WAN UP' : 'SINK ONLINE')}</div>
          <div className="hero-sub">
            {down ? <>Outage <span className="timer num">{mmss(outageSec)}</span> · since {clock(Date.parse(since))}{hasNetctl && wan.data.mode ? ' · ' + wan.data.mode + ' mode' : ''}</>
              : <>Facts and 5-minute data flow to the cloud{lastDone ? ' · last outage ' + mmss((lastDone.end - lastDone.start) / 1000) : ''}</>}
          </div>
        </div>
        <div className="hero-actions">
          {canAct ? (down ? (
            <button type="button" className="btn hero-btn restore" onClick={restore} disabled={busy}><Icon name="check" size={22} />{hasNetctl ? 'Restore WAN' : 'Bring sink back'}</button>
          ) : (
            <>
              <button type="button" className="btn hero-btn cut" onClick={cut} disabled={busy}><Icon name="warning" size={22} />{hasNetctl ? 'Cut WAN' : 'Take sink offline'}</button>
              {hasNetctl ? (
                <label className="hero-mode">Mode&nbsp;
                  <select className="select compact" value={mode} onChange={e => setMode(e.target.value)} aria-label="Cut mode">
                    <option value="drop">drop (cable cut, timeouts)</option><option value="reject">reject (fast fail)</option>
                  </select>
                </label>
              ) : null}
            </>
          )) : null}
        </div>
      </section>

      {!hasNetctl ? (
        <Banner kind="info"><span><b>netctl is not reachable</b>: no gateway is running here, so the WAN cannot be cut. The button above takes the harness sink offline instead, which rehearses the 5-minute stream's outage and catch-up locally. With the gateway profile up, this screen cuts the real WAN.</span></Banner>
      ) : null}
      {actionError ? <Banner kind="error">{actionError}</Banner> : null}

      <div className="big-tiles">
        <BigTile k="Local ingest" v={ingest !== null ? one(ingest) : '–'} u="rows/s" ok={ingest > 0}
          sub={stats.error ? 'Collector unreachable' : down ? 'Still writing to QuestDB at the edge' : 'OPC UA → QuestDB at the edge'} />
        <BigTile k="Fact backlog" v={backlog !== null ? int(backlog) : '–'} u="facts" warn={backlog > 0}
          sub="Sim seq − last stored locally · Fuuz-confirmed seq comes in Phase F" />
        <BigTile k="5-minute lag" v={lagMax !== null ? lagText(lagMax) : '–'} warn={lagMax > 15 * 60} bad={lagMax > 60 * 60}
          sub={streams.error ? 'Harness unreachable' : int(pending) + ' windows waiting · watermark holds while down'} />
        <BigTile k={curOutage ? 'Facts since the cut' : 'Facts in last outage'} v={curOutage ? int(factsTotal - curOutage.factsAtStart) : lastDone ? int(lastDone.factsDuring) : '–'} u="facts"
          sub={curOutage ? (lateStart ? 'Counted since this screen opened · ' : '') + 'queued by store-and-forward, replayed on restore' : 'Replayed exactly once (deterministic ids)'} />
      </div>

      <section className="card" style={{ marginTop: 16 }} aria-label="Drain and catch-up">
        <div className="card-head"><h2>Drain and catch-up</h2><span className="hint">Wall time, sampled every refresh while this console is open · red = link down</span></div>
        <div style={{ padding: '8px 12px 4px' }}><DrainChart /></div>
      </section>

      <div className="two-col" style={{ marginTop: 16 }}>
        <section className="card" aria-label="5-minute streams">
          <div className="card-head"><h2>5-minute streams</h2><span className="hint">Watermark per stream (sim time)</span></div>
          <div className="table-wrap" style={{ padding: 8 }}>
            {streams.error && !streams.data ? <Banner kind="warn">{streams.error}</Banner> : null}
            <table className="dense">
              <thead><tr><th>Stream</th><th>Watermark</th><th className="r">Lag</th><th className="r">Waiting</th><th>Last run</th></tr></thead>
              <tbody>{(streams.data || []).map(s => (
                <tr key={s.stream}>
                  <td className="mono" style={{ fontWeight: 500 }}>{s.stream}</td>
                  <td className="num">{s.watermark ? clock(Date.parse(s.watermark)) : '–'}</td>
                  <td className="r num" style={{ color: s.lagSec > 3600 ? 'var(--bad)' : s.lagSec > 900 ? 'var(--warn)' : undefined }}>{lagText(s.lagSec)}</td>
                  <td className="r num">{int(s.pendingWindows)}</td>
                  <td>{s.lastRun ? <><Badge kind={s.lastRun.ok ? 'existing' : 'alarm'}>{s.lastRun.ok ? 'ok' : 'failed'}</Badge> <span className="faint hide-narrow" style={{ fontSize: 12 }}>{s.lastRun.message || (s.lastRun.windows + ' windows')}</span></> : <span className="faint">not run yet</span>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </section>
        <section className="card" aria-label="Last outage">
          <div className="card-head"><h2>Last outage and catch-up</h2><span className="hint">Measured by this console</span></div>
          <div style={{ padding: 16 }}>
            {lastDone ? (
              <dl className="facts big">
                <dt>Down</dt><dd>{clock(lastDone.start)} → {clock(lastDone.end)} ({mmss((lastDone.end - lastDone.start) / 1000)})</dd>
                <dt>Via</dt><dd>{lastDone.via === 'netctl' ? 'gateway WAN cut' : 'harness sink offline'}</dd>
                <dt>Facts during the outage</dt><dd>{int(lastDone.factsDuring)}</dd>
                <dt>Peak 5-minute lag</dt><dd>{lagText(lastDone.peakLag)}</dd>
                <dt>Caught up</dt><dd>{lastDone.caughtUpAt ? 'in ' + mmss((lastDone.caughtUpAt - lastDone.end) / 1000) + ' after restore' : 'catching up…'}</dd>
                <dt>Windows pushed in catch-up</dt><dd>{int(lastDone.windowsAfter)}</dd>
              </dl>
            ) : <div className="empty" style={{ padding: 16 }}>{curOutage ? 'Outage in progress. The result appears here once the link is back and the streams have caught up.' : 'No outage yet in this session. Cut the link to start the demo.'}</div>}
            <div className="faint" style={{ fontSize: 12, marginTop: 8 }}>The exactly-once proof (every fact in <span className="mono">plc_fact</span> present once in mesIsa95, no gaps) is <span className="mono">tools/reconcile.mjs</span>, wave 3.</div>
          </div>
        </section>
      </div>
    </div>
  );
}

function BigTile({ k, v, u, sub, ok, warn, bad }) {
  return (
    <div className={'card big-tile' + (bad ? ' bad' : warn ? ' warn' : ok ? ' ok' : '')}>
      <div className="k">{k}</div>
      <div className="v num">{v}{u ? <small>{u}</small> : null}</div>
      <div className="sub">{sub}</div>
    </div>
  );
}

function DrainChart() {
  const { tick } = useRefresh();
  const s = store.samples;
  const option = t => ({
    ...baseOption(t),
    grid: { left: 56, right: 64, top: 40, bottom: 56 },
    legend: { ...baseOption(t).legend, data: ['Local ingest', '5-minute lag', 'Fact backlog'] },
    xAxis: { type: 'time', ...axisStyle(t), axisLabel: { ...axisStyle(t).axisLabel, formatter: TIME_LABELS, hideOverlap: true, showMinLabel: false, showMaxLabel: false }, splitLine: { show: false } },
    yAxis: [
      { type: 'value', name: 'rows/s', min: 0, ...axisStyle(t) },
      { type: 'value', name: 'min / facts', min: 0, ...axisStyle(t), splitLine: { show: false }, position: 'right' }
    ],
    dataZoom: [{ type: 'inside', filterMode: 'none' }, { type: 'slider', height: 18, bottom: 8, filterMode: 'none', borderColor: t.border, textStyle: { color: t.text3, fontSize: 10 }, showDataShadow: false }],
    series: [
      { name: 'Local ingest', type: 'line', showSymbol: false, data: s.map(x => [x.t, x.ingest]), color: t.ok, lineStyle: { width: 2.5 }, areaStyle: { opacity: 0.1 },
        markArea: { silent: true, itemStyle: { color: t.badSoft }, label: { show: true, color: t.bad, fontSize: 12, position: 'insideTop', formatter: 'link down' },
          data: store.outages.map(o => [{ xAxis: o.start }, { xAxis: o.end || Date.now() }]) } },
      { name: '5-minute lag', type: 'line', yAxisIndex: 1, showSymbol: false, data: s.map(x => [x.t, x.lagMin !== null ? Math.round(x.lagMin * 10) / 10 : null]), color: t.warn, lineStyle: { width: 2.5 } },
      { name: 'Fact backlog', type: 'line', yAxisIndex: 1, step: 'end', showSymbol: false, data: s.map(x => [x.t, x.backlog]), color: t.series[0], lineStyle: { width: 1.5, type: 'dashed' } }
    ]
  });
  return s.length > 1 ? <EChart option={option} height={300} label="Ingest, lag and backlog over time" deps={[tick, s.length]} />
    : <div className="empty">Collecting samples…</div>;
}
