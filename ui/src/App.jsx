import React, { useState, useEffect, useCallback, useMemo } from 'react';
import SimulatorBanner from './components/SimulatorBanner.jsx';
import { useHost } from './lib/host.js';
import { ConsoleContext } from './lib/console.js';
import Plant from './tabs/Plant.jsx';
import Floor from './tabs/Floor.jsx';
import WorkUnit from './tabs/WorkUnit.jsx';
import Scenarios from './tabs/Scenarios.jsx';
import Historian from './tabs/Historian.jsx';
import Analytics from './tabs/Analytics.jsx';
import Link from './tabs/Link.jsx';
import { Icon, Badge } from './components/ui.jsx';
import { RefreshContext, REFRESH_OPTIONS, pollMs } from './lib/refresh.js';
import { ThemeContext, initialTheme, applyTheme, chosenTheme } from './lib/theme.js';
import { useLiveState, useSimClock } from './lib/live.js';
import { sim, standalone } from './lib/api.js';
import { clock, day, sameDay, timeFactor } from './lib/format.js';

/* THE TAB REGISTRY. Adding a view is one entry here plus one file in tabs/. The shell knows nothing
 * about any particular view; each tab owns its loading and its failure handling, so one dead
 * service degrades one tab instead of blanking the console.
 *
 * `ready: false` entries are not built yet (Gateway is Phase F) or not in the Kōjō app. They are NOT shown in the nav (no
 * dead tabs) and a deep link to one lands on the Plant tab. Scenarios is last: it is ground truth. */
export const TABS = [
  { id: 'plant',     label: 'Plant',         component: Plant, ready: true },
  { id: 'floor',     label: 'Floor',         component: Floor, ready: true },
  { id: 'workunit',  label: 'WorkUnit',      component: WorkUnit,  ready: true },
  { id: 'historian', label: 'Historian',     component: Historian, ready: !standalone },
  { id: 'analytics', label: 'Analytics',     component: Analytics, ready: !standalone },
  { id: 'link',      label: 'Link & buffer', component: Link,      ready: !standalone },
  { id: 'scenarios', label: 'Scenarios',     component: Scenarios, ready: true },
  { id: 'gateway',   label: 'Gateway',       ready: false, phase: 'F', about: 'Phase F: device and subscription status' }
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
  const host = useHost();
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

  /* with no ?theme and no saved choice, follow the system's light/dark preference live, as the Kōjō hub does */
  useEffect(() => {
    let mq; try { mq = window.matchMedia('(prefers-color-scheme: light)'); } catch { return undefined; }
    const on = e => { if (chosenTheme()) { return; } const t = e.matches ? 'light' : 'dark'; document.documentElement.setAttribute('data-theme', t); setTheme(t); };
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  const toggleTheme = () => { const next = theme === 'dark' ? 'light' : 'dark'; applyTheme(next); setTheme(next); };
  const go = useCallback(hash => { location.hash = hash; }, []);

  const refreshCtx = useMemo(() => ({ tick, refresh }), [tick, refresh]);
  const health = usePollAt(refreshCtx, () => sim.health());
  const types = usePollAt(refreshCtx, () => sim.plantTypes(), { once: true });
  const healthPlant = health.data?.plant || null;
  const healthKey = healthPlant ? healthPlant.type + '|' + healthPlant.size + '|' + healthPlant.seed : null;
  /* `event: plant` (a swap completed) refreshes health at once instead of on the next poll */
  const live = useLiveState(refresh, tick, healthKey, health.reload);
  const plant = live.state?.plant || healthPlant;
  const plantKey = live.plantKey;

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
            <SimulatorBanner host={host} plantName={plant ? typeName(plant.type) : null} paused={paused} tf={tf} refresh={refresh} error={live.error || (!live.state && health.error)} observation={live.state || health.data} mock={health.data?.mock} />
            <header className="topbar">
              <div className="brand"><span className="brand-mark" aria-hidden="true">PS</span>Plant Simulator <small>operations console</small></div>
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
            <nav aria-label="Console views"><div className="nav" role="tablist" aria-label="Console views">
              {NAV.map(t => (
                <button key={t.id} id={'tab-' + t.id} aria-controls="console-panel" tabIndex={t.id === current.id ? 0 : -1} onKeyDown={e => moveTab(e, t.id, go)} type="button" role="tab" aria-selected={t.id === current.id} onClick={() => go('#' + t.id)}>{t.label}</button>
              ))}
            </div></nav>
            <main className="content"><section role="tabpanel" id="console-panel" aria-labelledby={'tab-' + current.id}>
              <Body />
            </section></main>
          </div>
        </ConsoleContext.Provider>
      </RefreshContext.Provider>
    </ThemeContext.Provider>
  );
}

/* WAI-ARIA tab keyboard pattern: move focus and activate the destination. */
function moveTab(event, id, go) {
  const index = NAV.findIndex(tab => tab.id === id);
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? NAV.length - 1
    : event.key === 'ArrowRight' ? (index + 1) % NAV.length
    : event.key === 'ArrowLeft' ? (index - 1 + NAV.length) % NAV.length : null;
  if (next === null) { return; }
  event.preventDefault();
  go('#' + NAV[next].id);
  document.getElementById('tab-' + NAV[next].id)?.focus();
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
  const text = offline ? 'Offline' : refresh === 'live' && transport === 'stream' ? 'Streaming' : refresh === 0 || refresh === '0' ? 'View frozen' : 'Polling';
  const color = offline ? 'var(--bad)' : text === 'Streaming' ? 'var(--ok)' : 'var(--text-3)';
  return (
    <span className="row" style={{ gap: 6, fontSize: 12, color: 'var(--text-2)', marginRight: 8 }} title={error || (text === 'Streaming' ? 'Machine state streams from /stream' : 'Polling the control API')}>
      <i style={{ width: 8, height: 8, borderRadius: '50%', background: color, display: 'inline-block' }} />{text}
    </span>
  );
}
