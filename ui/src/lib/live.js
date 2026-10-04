import { useEffect, useRef, useState } from 'react';
import { sim, describeError } from './api.js';
import { STATES, PRODUCING, exceptionRank } from './states.js';

const MAX_POINTS = 1800;

/* One history point: machine counts per state at a sim time. */
export function snapshot(t, machines) {
  const counts = Object.fromEntries(STATES.map(s => [s, 0]));
  let exceptions = 0;
  for (const m of machines) {
    counts[m.state] = (counts[m.state] || 0) + 1;
    if (exceptionRank(m) !== null) { exceptions += 1; }
  }
  const producing = machines.filter(m => PRODUCING.has(m.state)).length;
  return { t, counts, producing, total: machines.length, exceptions };
}

/* Rebuild recent state history from the event ring: walk state events newest → oldest, undoing
 * each transition (data.prevState) from the current states. Event ids are `<WorkUnit>:E<seq>`
 * (contracts/data-classes.md), which is how an event is tied to its machine. Alarms are not
 * replayed, so `exceptions` in reconstructed points counts state-based exceptions only. */
export function reconstruct(machines, events) {
  if (!machines?.length) { return []; }
  const cur = new Map(machines.map(m => [m.code, { ...m, alarms: [] }]));
  const states = (events || []).filter(e => e.kind === 'state' && e.data && e.data.prevState)
    .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
  const pts = [];
  for (const e of states) {
    const code = e.workUnit || String(e.id).replace(/:E\d+$/, '');
    const m = cur.get(code);
    if (!m) { continue; }
    pts.push(snapshot(Date.parse(e.occurredAt), [...cur.values()]));
    cur.set(code, { ...m, state: e.data.prevState });
  }
  if (states.length) { pts.push(snapshot(Date.parse(states[states.length - 1].occurredAt) - 1, [...cur.values()])); }
  return pts.reverse();
}

/*
 * Live plant state for the whole console. refresh === 'live' → SSE /stream (`event: state` every
 * wall second) with an automatic poll fallback while the stream is down; numeric → poll /state on
 * the global tick; 0 → frozen. Also keeps a client-side state-mix history for the Floor chart,
 * seeded from the event ring so the chart is not empty when the console opens.
 */
export function useLiveState(refresh, tick, healthKey, onPlant) {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const [transport, setTransport] = useState('poll');
  const [history, setHistory] = useState([]);
  /* the stream says which plant it is (state.plant); before the first frame, health does */
  const streamKey = state?.plant ? state.plant.type + '|' + state.plant.size + '|' + state.plant.seed : null;
  const plantKey = streamKey || healthKey;
  const seeded = useRef(null);
  const lastPoint = useRef(0);

  const accept = s => {
    setState(s);
    setError(null);
    const t = Date.parse(s.simTime);
    if (Number.isFinite(t) && t !== lastPoint.current) {
      lastPoint.current = t;
      setHistory(h => {
        const next = h.length && h[h.length - 1].t >= t ? h.filter(p => p.t < t) : h.slice();
        next.push(snapshot(t, s.machines));
        return next.length > MAX_POINTS ? next.slice(next.length - MAX_POINTS) : next;
      });
    }
  };

  /* a plant swap invalidates the history */
  useEffect(() => { setHistory([]); seeded.current = null; lastPoint.current = 0; }, [plantKey]);

  /* seed the history once per plant from the event ring */
  useEffect(() => {
    if (!state || !plantKey || seeded.current === plantKey) { return; }
    seeded.current = plantKey;
    sim.events({ limit: 2000 }).then(evs => {
      const past = reconstruct(state.machines, evs);
      if (past.length) { setHistory(h => [...past.filter(p => !h.length || p.t < h[0].t), ...h]); }
    }).catch(() => { /* history stays live-only; the Floor says "since the console opened" either way */ });
  }, [state, plantKey]);

  /* SSE */
  useEffect(() => {
    if (refresh !== 'live' || typeof EventSource === 'undefined') { return undefined; }
    const es = new EventSource(sim.streamUrl);
    let poller = null;
    const startPoll = () => {
      if (poller) { return; }
      poller = setInterval(() => sim.state().then(accept).catch(e => setError(describeError(e))), 2000);
    };
    es.addEventListener('plant', () => { if (onPlant) { onPlant(); } });
    es.addEventListener('state', ev => { try { accept(JSON.parse(ev.data)); setTransport('stream'); } catch { /* ignore a torn frame */ } });
    es.onopen = () => { setTransport('stream'); if (poller) { clearInterval(poller); poller = null; } };
    es.onerror = () => { setTransport('poll'); startPoll(); };
    return () => { es.close(); if (poller) { clearInterval(poller); } };
  }, [refresh]);              // eslint-disable-line react-hooks/exhaustive-deps

  /* polling */
  useEffect(() => {
    if (refresh === 'live' || !refresh) { return; }
    setTransport('poll');
    sim.state().then(accept).catch(e => setError(describeError(e)));
  }, [refresh, tick]);        // eslint-disable-line react-hooks/exhaustive-deps

  /* first paint when live: do not wait for the stream's first frame */
  useEffect(() => { sim.state().then(accept).catch(e => setError(describeError(e))); }, [plantKey]); // eslint-disable-line react-hooks/exhaustive-deps

  return { state, error, transport, history, plantKey };
}

/* Sim clock that advances between server updates (simTime + wall elapsed × factor). */
export function useSimClock(simTime, timeFactor, paused) {
  const base = useRef({ sim: null, wall: 0 });
  const [, force] = useState(0);
  useEffect(() => {
    const t = Date.parse(simTime);
    if (Number.isFinite(t)) { base.current = { sim: t, wall: Date.now() }; }
  }, [simTime]);
  useEffect(() => { const h = setInterval(() => force(x => x + 1), 1000); return () => clearInterval(h); }, []);
  if (base.current.sim === null) { return { sim: null, wall: Date.now() }; }
  const wall = Date.now();
  const simNow = paused ? base.current.sim : base.current.sim + (wall - base.current.wall) * (timeFactor || 1);
  return { sim: simNow, wall };
}
