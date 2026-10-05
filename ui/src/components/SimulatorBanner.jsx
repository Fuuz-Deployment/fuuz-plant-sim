import React, { useEffect, useRef, useState } from 'react';
import { hostDetails, memoryLabel, uptimeLabel, simulatorStatus } from '../lib/host.js';

export default function SimulatorBanner({ host, plantName, paused, tf, refresh, error, observation, mock }) {
  const ref = useRef(null);
  const [now, setNow] = useState(Date.now);
  const lastSeen = useRef(null);
  const lastObservation = useRef(null);
  if (observation && observation !== lastObservation.current) { lastObservation.current = observation; lastSeen.current = Date.now(); }
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  useEffect(() => {
    const update = () => document.documentElement.style.setProperty('--sim-banner-height', `${ref.current?.getBoundingClientRect().height || 0}px`);
    update(); const resize = new ResizeObserver(update); resize.observe(ref.current);
    return () => { resize.disconnect(); document.documentElement.style.removeProperty('--sim-banner-height'); };
  }, []);
  const h = hostDetails(host.data);
  const fallbackLabel = import.meta.env.VITE_SIM_HOST_LABEL || 'Local simulator host';
  const fallbackDescription = import.meta.env.VITE_SIM_HOST_DESCRIPTION || null;
  const status = simulatorStatus({ paused, timeFactor: tf, refresh, error, receivedAt: lastSeen.current, now, hasState: !!observation });
  const details = [h.hostname && h.hostname !== h.label ? h.hostname : null, h.os, h.cpu, h.cores !== null ? `${h.cores} cores` : null, memoryLabel(h.memoryBytes), h.uptime !== null ? `uptime ${uptimeLabel(h.uptime)}` : null, h.docker ? `Docker ${h.docker}` : null].filter(Boolean);
  return (
    <aside className="sim-banner" aria-label="Simulator identity and local hardware" ref={ref}>
      <div className="sim-identity">
        <span className="sim-mark" aria-hidden="true">SIM</span>
        <div className="sim-heading">
          <strong>LIVE PRODUCTION SIMULATOR</strong>
          <span className="sim-boundary">Not part of Fuuz · Represents a physical facility — not a real plant</span>
        </div>
        <div className="sim-live" aria-label="Simulator state">
          <span className={`sim-state ${status.tone}`} title={status.detail}><i aria-hidden="true" />{status.text}</span>
          <span className="sim-factor">{Number.isFinite(tf) ? `${tf}× time` : 'Clock pending'}</span>
          <span className="sim-plant">{plantName || 'Plant not yet reported'}</span>
          {mock ? <span className="sim-fixture">Mock API</span> : null}
        </div>
      </div>
      <div className="sim-host">
        <span>Running on local hardware <strong>{h.label || fallbackLabel}</strong></span>
        {h.description || fallbackDescription ? <span className="sim-description">{h.description || fallbackDescription}</span> : null}
        {details.length ? <span className="sim-hardware">{details.join(' · ')}</span> : <span className="sim-host-note">{host.error ? 'Hardware details unavailable' : host.data ? 'Hardware details not reported' : 'Loading hardware details…'}</span>}
        {host.error && host.data ? <span className="sim-host-note">Last-known hardware · refresh unavailable</span> : null}
        {!h.label && !host.error && host.data ? <span className="sim-host-note">Host name not reported</span> : null}
      </div>
    </aside>
  );
}
