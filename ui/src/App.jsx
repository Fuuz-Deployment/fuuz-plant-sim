import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { ConsoleContext } from './lib/console.js';
import Plant from './tabs/Plant.jsx';
import Floor from './tabs/Floor.jsx';
import { Icon, Badge } from './components/ui.jsx';
import { RefreshContext, REFRESH_OPTIONS, pollMs } from './lib/refresh.js';
import { ThemeContext, initialTheme, applyTheme } from './lib/theme.js';
import { useLiveState, useSimClock } from './lib/live.js';
import { sim } from './lib/api.js';
import { clock, day, sameDay, timeFactor } from './lib/format.js';

/* THE TAB REGISTRY. Adding a view is one entry here plus one file in tabs/. The shell knows nothing
 * about any particular view; each tab owns its loading and its failure handling, so one dead
 * service degrades one tab instead of blanking the console.
 *
 * `ready: false` entries are wave 2. They are NOT shown in the nav (no dead tabs) and a deep link
 * to one lands on the Plant tab. Flip `ready` and add `component` when the tab is built. */
export const TABS = [
  { id: 'plant',     label: 'Plant',         component: Plant, ready: true },
  { id: 'floor',     label: 'Floor',         component: Floor, ready: true },
  { id: 'workunit',  label: 'WorkUnit',      ready: false, wave: 2, about: 'trends from QuestDB, state timeline, facts, commands, health sub-scores' },
  { id: 'scenarios', label: 'Scenarios',     ready: false, wave: 2, about: 'inject failure modes and sensor faults (ground truth, labelled)' },
  { id: 'historian', label: 'Historian',     ready: false, wave: 2, about: 'raw vs 1m/5m/1h, Bad samples ringed' },
  { id: 'analytics', label: 'Analytics',     ready: false, wave: 2, about: 'health table, RUL, last score vs truth' },
  { id: 'link',      label: 'Link & buffer', ready: false, wave: 2, about: 'Cut WAN / Restore, backlog, watermark lag, drain chart' },
  { id: 'gateway',   label: 'Gateway',       ready: false, wave: 2, about: 'Phase F: device and subscription status' }
];
const NAV = TABS.filter(t => t.ready);

/* #tab/rest?query */
function parseHash() {
  const h = (location.hash || '').replace(/^#/, '');
  const [p, q] = h.split('?');
  const [tab, ...rest] = p.split('/').filter(Boolean);
  return { tab: tab || 'plant', rest: rest.map(decodeURIComponent), params: new URLSearchParams(q || '') };
}

export default function App() {
  const [route, setRoute] = useState(parseHash);
  const [theme, setTheme] = useState(initialTheme);
  const [refresh, setRefresh] = useState(() => {
    try { const v = localStorage.getItem('plant-sim.refresh'); if (v) { return v === 'live' ? 'live' : Number(v); } } catch { /* storage blocked */ }
    return 'live';
  });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const onHash = () => setRoute(parseHash());
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const ms = pollMs(refresh);
    try { localStorage.setItem('plant-sim.refresh', String(refresh)); } catch { /* storage blocked */ }
    if (!ms) { return undefined; }
    const h = setInterval(() => setTick(t => t + 1), ms);
    return () => clearInterval(h);
  }, [refresh]);

  const toggleTheme = () => { const next = theme === 'dark' ? 'light' : 'dark'; applyTheme(next); setTheme(next); };
  const go = useCallback(hash => { location.hash = hash; }, []);

  const refreshCtx = useMemo(() => ({ tick, refresh }), [tick, refresh]);
  const health = usePollAt(refreshCtx, () => sim.health());
  const types = usePollAt(refreshCtx, () => sim.plantTypes(), { once: true });
  const plant = health.data?.plant || null;
  const plantKey = plant ? plant.type + '|' + plant.size + '|' + plant.seed : null;
  const live = useLiveState(refresh, tick, plantKey);

  /* the stream carries the freshest clock; health is the fallback */
  const simTime = live.state?.simTime || health.data?.simTime;
  const tf = live.state?.timeFactor ?? health.data?.timeFactor;
  const paused = live.state?.paused ?? health.data?.paused;
  const typeName = id => (types.data || []).find(t => t.id === id)?.name || id;

  const ctx = { health, types, plant, plantKey, typeName, live, go, route, reloadHealth: health.reload };
  const current = NAV.find(t => t.id === route.tab) || NAV[0];
  const Body = current.component;

  return (
    <ThemeContext.Provider value={theme}>
      <RefreshContext.Provider value={refreshCtx}>
        <ConsoleContext.Provider value={ctx}>
          <div className="shell">
            <header className="topbar">
              <div className="brand"><span className="brand-mark">P</span>plant-sim <small>operations console</small></div>
              <ActivePlant plant={plant} name={plant ? typeName(plant.type) : null} error={health.error} mock={health.data?.mock} />
              <SimClock simTime={simTime} tf={tf} paused={paused} />
              <div className="grow" />
              <div className="tools">
                <Connection transport={live.transport} error={live.error || health.error} refresh={refresh} />
                <label className="faint" htmlFor="refresh" style={{ fontSize: 12 }}>Refresh</label>
                <select id="refresh" className="select compact" value={String(refresh)} title="How often the console refreshes. Live streams machine state."
                        onChange={e => setRefresh(e.target.value === 'live' ? 'live' : Number(e.target.value))}>
                  {REFRESH_OPTIONS.map(o => <option key={o.value} value={String(o.value)}>{o.label}</option>)}
                </select>
                <button type="button" className="icon-btn" onClick={toggleTheme} title={theme === 'dark' ? 'Switch to light' : 'Switch to dark'} aria-label="Toggle light or dark theme">
                  <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
                </button>
              </div>
            </header>
            <nav className="nav" role="tablist" aria-label="Console views">
              {NAV.map(t => (
                <button key={t.id} type="button" role="tab" aria-selected={t.id === current.id} onClick={() => go('#' + t.id)}>{t.label}</button>
              ))}
            </nav>
            <main className="content" role="tabpanel" aria-label={current.label}>
              <Body />
            </main>
          </div>
        </ConsoleContext.Provider>
      </RefreshContext.Provider>
    </ThemeContext.Provider>
  );
}

/* usePoll reads the tick from context, but App is above the provider; this is the same hook with
 * the tick passed in. `once` loads on mount only (plant types change only with a sim release). */
function usePollAt(refreshCtx, fn, { once = false } = {}) {
  const [s, set] = useState({ data: null, error: null });
  const run = useCallback(() => {
    fn().then(data => set({ data, error: null })).catch(e => set(prev => ({ data: prev.data, error: e.message || String(e) })));
  }, []);                     // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { run(); }, [run, once ? 0 : refreshCtx.tick]);  // eslint-disable-line react-hooks/exhaustive-deps
  return { ...s, reload: run };
}

function ActivePlant({ plant, name, error, mock }) {
  if (!plant) {
    return <div className="plant-chip muted">{error ? 'Simulator offline' : 'No active plant'}</div>;
  }
  return (
    <div className="plant-chip" title={'Active plant: ' + plant.type + ', size ' + plant.size + ', seed ' + plant.seed}>
      <span className="name">{name}</span>
      <Badge kind="neutral">Size {plant.size}</Badge>
      <span className="faint mono">seed {plant.seed}</span>
      {mock ? <Badge kind="mock" title="The console is talking to ui/mock, not the simulator">Mock API</Badge> : null}
    </div>
  );
}

function SimClock({ simTime, tf, paused }) {
  const { sim: simMs, wall } = useSimClock(simTime, tf, paused);
  if (simMs === null) { return null; }
  const showDay = !sameDay(simMs, wall);
  return (
    <div className="clock num" title="Sim time runs at the time factor; wall time is this browser's clock">
      <span><span className="k">Sim</span>{showDay ? day(simMs) + ' ' : ''}{clock(simMs)}</span>
      <span className="wall"><span className="k">Wall</span>{clock(wall)}</span>
      {paused ? <Badge kind="proposed">Paused</Badge> : <Badge kind="neutral" title="Time factor: sim seconds per wall second">{timeFactor(tf)}</Badge>}
    </div>
  );
}

function Connection({ transport, error, refresh }) {
  const offline = !!error;
  const text = offline ? 'Offline' : refresh === 'live' && transport === 'stream' ? 'Streaming' : refresh === 0 || refresh === '0' ? 'Paused' : 'Polling';
  const color = offline ? 'var(--bad)' : text === 'Streaming' ? 'var(--ok)' : 'var(--text-3)';
  return (
    <span className="row" style={{ gap: 6, fontSize: 12, color: 'var(--text-2)', marginRight: 8 }} title={error || (text === 'Streaming' ? 'Machine state streams from /stream' : 'Polling the control API')}>
      <i style={{ width: 8, height: 8, borderRadius: '50%', background: color, display: 'inline-block' }} />{text}
    </span>
  );
}
