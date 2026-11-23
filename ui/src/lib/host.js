import { useEffect, useState } from 'react';
import { sim } from './api.js';

const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const number = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;

/* Display only data reported by the simulator host, never the browser's OS/CPU or URL as hardware.
 * Flat fields are the announced /host contract; nested variants allow older deployments to migrate.
 */
export function hostDetails(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  /* The real sim reports measured figures under container{}; flat fields are the console's mock shape. */
  const h = { ...base, ...(base.container && typeof base.container === 'object' ? base.container : {}) };
  const os = text(h.os) || text(h.OS) || [text(h.os?.name) || text(h.os?.type) || text(h.os?.platform), text(h.os?.release)].filter(Boolean).join(' ');
  const cpu = text(h.cpu) || text(h.cpu?.model) || text(h.cpuModel);
  const cores = number(h.cores ?? h.cpu?.cores ?? h.cpu?.logicalCores);
  const memoryBytes = number(h.memoryBytes ?? h.memory?.totalBytes ?? h.memory?.total ?? (typeof h.memory === 'number' ? h.memory : null));
  const uptime = number(h.uptimeSec ?? h.uptimeSeconds ?? h.uptime);
  return {
    label: text(base.hostLabel) || text(h.hostname),
    description: text(base.hostDescription),
    hostname: text(h.hostname), os: os || null, cpu, cores, memoryBytes, uptime,
    docker: text(h.dockerVersion) || text(base.dockerEngine) || text(h.docker?.version),
  };
}
export function memoryLabel(bytes) { return bytes === null ? null : `${(bytes / 1024 ** 3).toLocaleString(undefined, { maximumFractionDigits: 1 })} GiB RAM`; }
export function uptimeLabel(seconds) {
  if (seconds === null) { return null; }
  const min = Math.floor(seconds / 60), hours = Math.floor(min / 60), days = Math.floor(hours / 24);
  return days ? `${days}d ${hours % 24}h` : hours ? `${hours}h ${min % 60}m` : `${min}m`;
}

/* A missing /host must never break a tab. Poll independently of the console's refresh selector.
 * A failed poll retains, but explicitly marks, last-known host details. Bound requests time out.
 */
export function useHost() {
  const [state, set] = useState({ data: null, error: null, receivedAt: null });
  useEffect(() => {
    let active = true, controller;
    const pull = async () => {
      controller?.abort();
      const request = new AbortController(); controller = request;
      const timeout = setTimeout(() => request.abort(), 8000);
      try {
        const data = await sim.host({ signal: request.signal });
        if (!data || typeof data !== 'object' || Array.isArray(data)) { throw new Error('Host metadata unavailable'); }
        if (active && controller === request) { set({ data, error: null, receivedAt: Date.now() }); }
      } catch (error) {
        if (active && controller === request) { set(prev => ({ ...prev, error: error.message || 'Host metadata unavailable' })); }
      } finally { clearTimeout(timeout); }
    };
    pull(); const timer = setInterval(pull, 30000);
    return () => { active = false; clearInterval(timer); controller?.abort(); };
  }, []);
  return state;
}

/** A frozen or disconnected view never presents last-known engine state as a current live fact. */
export function simulatorStatus({ paused, timeFactor, refresh, error, receivedAt, now = Date.now(), hasState }) {
  if (refresh === 0 || refresh === '0') { return { tone: 'neutral', text: 'View frozen', detail: 'Engine state is last known' }; }
  if (error) { return { tone: 'unavailable', text: 'Connection lost', detail: 'Engine state unavailable' }; }
  const interval = refresh === 'live' ? 15000 : Math.max(15000, Number(refresh) + 10000);
  if (receivedAt && now - receivedAt > interval) { return { tone: 'unavailable', text: 'State stale', detail: 'Waiting for simulator update' }; }
  if (!hasState || typeof paused !== 'boolean') { return { tone: 'neutral', text: 'Connecting', detail: 'Waiting for simulator state' }; }
  if (paused) { return { tone: 'paused', text: 'Paused', detail: 'Simulation clock stopped' }; }
  return { tone: 'running', text: 'Running', detail: `Simulation clock${Number.isFinite(timeFactor) ? ' at ' + timeFactor + '×' : ''}` };
}
