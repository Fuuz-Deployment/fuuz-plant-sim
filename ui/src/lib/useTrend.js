import { useEffect, useRef, useState } from 'react';
import { useRefresh } from './refresh.js';
import { loadSeries, loadStates, autoResolution } from './qdb.js';

/*
 * Trend data for a set of paths over the last `rangeMs` of SIM time, ending at `simNow`.
 * Reloads when the selection or range changes, and on the global refresh tick at most every
 * `everyMs` (QuestDB reads are heavier than the state stream). Keeps the last result on screen
 * while reloading or failing.
 *   res: 'auto' | 'raw' | '1m' | '5m' | '1h';  overlay: also load raw beside a rollup (or the rollup beside raw)
 */
export function useTrend({ paths, rangeMs, simNow, res = 'auto', overlay = false, workunit = null, everyMs = 10000 }) {
  const { tick } = useRefresh();
  const [state, setState] = useState({ data: null, error: null, loading: false, at: null });
  const last = useRef({ key: null, at: 0 });
  const seq = useRef(0);
  const nowRef = useRef(simNow);
  nowRef.current = simNow;
  const key = JSON.stringify([paths, rangeMs, res, overlay, workunit]);

  useEffect(() => {
    if (!nowRef.current || !paths) { return; }
    const changed = last.current.key !== key;
    if (!changed && Date.now() - last.current.at < everyMs) { return; }
    last.current = { key, at: Date.now() };
    const to = nowRef.current;
    const from = to - rangeMs;
    const chosen = res === 'auto' ? autoResolution(rangeMs) : res;
    const mine = ++seq.current;
    setState(s => ({ ...s, loading: true, ...(changed ? { data: null } : {}) }));
    Promise.all([
      Promise.all(paths.map(async p => {
        const main = await loadSeries(p, from, to, chosen);
        let extra = null;
        if (overlay) { extra = await loadSeries(p, from, to, chosen === 'raw' ? '1m' : 'raw'); }
        return { path: p, data: main, overlay: extra };
      })),
      workunit ? loadStates(workunit, from, to) : Promise.resolve(null)
    ]).then(([series, states]) => {
      if (mine === seq.current) { setState({ data: { from, to, res: chosen, series, states }, error: null, loading: false, at: Date.now() }); }
    }).catch(e => { if (mine === seq.current) { setState(s => ({ ...s, error: e.message, loading: false })); } });
  }, [key, tick, !!simNow]);   // eslint-disable-line react-hooks/exhaustive-deps

  return state;
}
