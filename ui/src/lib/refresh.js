import React, { useState, useEffect, useContext, useCallback, useRef } from 'react';
import { describeError } from './api.js';

/* The global refresh control. `live` streams state over SSE (/stream) where a tab supports it and
 * polls everything else every 2 s; the numeric options poll; 0 pauses. One control governs every
 * tab's load on the services. */
export const REFRESH_OPTIONS = [
  { value: 'live', label: 'Live' },
  { value: 2000, label: '2 s' },
  { value: 5000, label: '5 s' },
  { value: 15000, label: '15 s' },
  { value: 60000, label: '60 s' },
  { value: 0, label: 'Paused' }
];
export const pollMs = refresh => (refresh === 'live' ? 2000 : Number(refresh) || 0);

export const RefreshContext = React.createContext({ tick: 0, refresh: 'live' });
export const useRefresh = () => useContext(RefreshContext);

/* Run `fn` now and on every global tick; keep the last good value on screen while a refresh is in
 * flight or failing, so a dead poll shows the last known state beside a clear error. */
export function usePoll(fn, deps = [], { enabled = true, service } = {}) {
  const { tick } = useRefresh();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [at, setAt] = useState(null);
  const seq = useRef(0);

  const run = useCallback(() => {
    if (!enabled) { return; }
    const mine = ++seq.current;
    setLoading(true);
    Promise.resolve().then(fn)
      .then(d => { if (mine === seq.current) { setData(d); setError(null); setAt(Date.now()); } })
      .catch(e => { if (mine === seq.current) { setError(describeError(e, service)); } })
      .finally(() => { if (mine === seq.current) { setLoading(false); } });
  }, [enabled, ...deps]);           // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { run(); }, [run, tick]);
  return { data, error, loading, at, reload: run, setData };
}
