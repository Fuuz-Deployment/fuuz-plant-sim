import React, { useEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import { createStage, webglAvailable } from './engine.js';
import { makeMaterials } from './materials.js';

/*
 * The 3D plant floor for one simulator: mounts the stage, builds the scene module once, and feeds it the live state
 * on every update. Tapping a machine opens its main setpoint through the same HMI hook as the 2D drawing.
 * scene: a module with build(stage, M) -> { update(s, state), pick: { key: setpointTagId } } and SIZE [w, d].
 */
const CSS = `
.p3-host { position: relative; width: 100%; height: clamp(420px, calc(100dvh - 250px), 820px); border-radius: 10px; overflow: hidden; background: #101010; }
.p3-tag { position: absolute; left: 0; top: 0; background: rgba(16,16,16,.86); border: 1px solid #4A4A4A; border-radius: 4px; padding: 4px 7px 5px; color: #fff;
  font: 500 10.5px/1.35 Roboto, 'Helvetica Neue', Arial, system-ui, sans-serif; white-space: nowrap; backdrop-filter: blur(3px); will-change: transform; box-shadow: 0 4px 14px rgba(0,0,0,.35); }
.p3-tag::after { content: ''; position: absolute; left: 50%; bottom: -5px; width: 8px; height: 8px; background: inherit; border: inherit; border-top: 0; border-left: 0; transform: translateX(-50%) rotate(45deg); }
.p3-tag .h { display: flex; align-items: center; gap: 5px; font: 600 11px/1.3 Roboto, 'Helvetica Neue', Arial, sans-serif; }
.p3-tag .h em { font: 500 9.5px Roboto, Arial, sans-serif; font-style: normal; letter-spacing: .06em; text-transform: uppercase; color: #D2D2D2; margin-left: 4px; }
.p3-tag .r { display: flex; justify-content: space-between; gap: 10px; color: #ABABAB; font-size: 10px; }
.p3-tag .r b { color: #fff; font: 500 10px 'Roboto Mono', ui-monospace, monospace; }
.p3-tag .d { width: 7px; height: 7px; border-radius: 50%; background: #8A8A8A; flex: none; }
.p3-tag .d.ok { background: #5ED67C; } .p3-tag .d.warn { background: #FFD04D; } .p3-tag .d.err { background: #FF9890; } .p3-tag .d.info { background: #7FBFFF; }
.p3-tag.warn { border-color: rgba(255,208,77,.6); } .p3-tag.err { border-color: #FF9890; animation: p3-blink 1s steps(1) infinite; }
@keyframes p3-blink { 50% { border-color: #4A4A4A; } }
.p3-host.compact .p3-tag .r { display: none; }
@media (max-width: 600px) {
  .p3-host { height: min(68dvh, 560px); }
  .p3-tag { font-size: 9px; padding: 2px 5px 3px; border-radius: 5px; }
  .p3-tag .h { font-size: 9.5px; gap: 4px; } .p3-tag .h em { display: none; } .p3-tag .d { width: 6px; height: 6px; }
  .p3-hint { display: none; }
}
.p3-host.notags .p3-tag { display: none !important; }
.p3-ctl { position: absolute; right: 10px; top: 10px; display: flex; gap: 6px; z-index: 2; }
.p3-ctl button { font: 500 11.5px Roboto, Arial, sans-serif; color: #F5F5F5; background: rgba(34,34,34,.9); border: 1px solid #4A4A4A; border-radius: 4px; padding: 5px 9px; cursor: pointer; }
.p3-ctl button:hover { border-color: #8C8C8C; background: #3D3426; } .p3-ctl button[aria-pressed="true"] { background: #FF9804; border-color: #FF9804; color: #1A1A1A; }
.p3-hint { position: absolute; left: 12px; bottom: 10px; font: 11px Roboto, Arial, sans-serif; color: #ABABAB; pointer-events: none; }
`;

export default function Plant3D({ scene: sceneModule, s, state, hmi }) {
  const hostRef = useRef(null);
  const built = useRef(null);
  const live = useRef({ s, state });
  live.current = { s, state };
  const [failed, setFailed] = useState(() => !webglAvailable());
  const [tagsMode, setTagsMode] = useState('compact');

  useEffect(() => {
    if (failed || !hostRef.current) { return undefined; }
    let stage;
    try {
      stage = createStage(hostRef.current, {
        size: sceneModule.SIZE,
        onPick: key => { const sp = built.current?.pick?.[key]; if (sp) { hmi?.setpoint(sp); } }
      });
      const M = makeMaterials();
      built.current = sceneModule.build(stage, M);
      built.current.stage = stage;
      built.current.update(live.current.s, live.current.state);
    } catch (e) {
      console.error('3D plant floor failed', e);
      setFailed(true);
    }
    return () => { built.current = null; try { stage?.dispose(); } catch { /* already gone */ } };
  }, [sceneModule, failed]);

  useEffect(() => { try { built.current?.update(s, state); } catch (e) { console.error(e); } }, [s, state]);

  if (failed) { return null; }
  const cycle = () => setTagsMode(m => (m === 'compact' ? 'full' : m === 'full' ? 'none' : 'compact'));
  return (
    <Box sx={{ position: 'relative' }}>
      <style>{CSS}</style>
      <div ref={hostRef} className={'p3-host' + (tagsMode === 'compact' ? ' compact' : tagsMode === 'none' ? ' notags' : '')} role="img" aria-label="3D plant floor, live" />
      <div className="p3-ctl">
        <button type="button" onClick={cycle} title="Readouts over the machines: names and status, full readings, or hidden">Tags: {tagsMode === 'full' ? 'readings' : tagsMode === 'compact' ? 'names' : 'off'}</button>
        <button type="button" onClick={() => built.current?.stage?.resetView()} title="Back to the starting view">Reset view</button>
      </div>
      <div className="p3-hint">Drag to orbit · scroll or pinch to zoom · right-drag or two fingers to pan · tap a machine to change its setpoint</div>
    </Box>
  );
}

export const failedFallback = () => !webglAvailable();
