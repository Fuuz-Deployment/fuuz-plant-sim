/*
 * ScaleView.jsx — the weigh-scale simulator: an industrial weigh terminal (seven-segment-style weight display,
 * stable / net / zero annunciators, the target band and a produce lamp) on a stainless platform with the load drawn
 * on it, a feed chute that runs during a fill, and the tower light.
 * Below: add / remove weight, zero, tare, clear tare, the display unit; target, fine feed, spill and tolerances
 * (written through PUT /api/scale/settings, as Fuuz writes them, and read back); the fill sequence; the event log.
 * Original line art, no vendor artwork. Data: /api/scale and /api/scale/events on the UI port (apps/weigh-scale/src/routes.ts).
 */
import React, { useCallback, useEffect, useState } from 'react';
import Box from '@mui/material/Box';
import { api } from '../lib/live.js';
import { Btn, Pill, TextIn, SelectIn, Card, CardGrid } from '../components.jsx';
import { ViewStyles, RealDefs, Led, StackLight, Rj45, Screw, fix } from './parts.jsx';

const MONO = '"Roboto Mono", ui-monospace, monospace';
const SANS = 'Roboto, sans-serif';
const UNITS = ['kg', 'g', 'lb', 'oz', 't', 'custom'];
const dec = step => { const s = String(step); return s.includes('.') ? s.length - s.indexOf('.') - 1 : 0; };

function useScale() {
  const [st, setSt] = useState(null);
  const load = useCallback(async () => { try { setSt(await api('GET', '/api/scale')); } catch { /* the next poll retries */ } }, []);
  useEffect(() => { load(); const t = setInterval(load, 300); return () => clearInterval(t); }, [load]);
  return [st, load, setSt];
}

/* the terminal and the platform */
function Scale({ s, st }) {
  const on = s.powered && st?.powered;
  const shown = !st ? '' : !on ? '' : st.overload ? '- OL -' : st.underload ? '- UL -' : (st.tareActive ? st.net : st.gross).toFixed(dec(st.increment));
  const frac = st ? Math.max(0, Math.min(1, (st.loadKg || 0) / (st.capacityKg || 60))) : 0;
  const fill = st ? Math.max(0, Math.min(1, st.netKg / Math.max(0.01, st.targetKg || 1))) : 0;
  const band = st && st.targetKg > 0 ? { lo: Math.max(0, (st.targetKg - st.tolMinusKg) / st.targetKg), hi: Math.min(1.2, (st.targetKg + st.tolPlusKg) / st.targetKg) } : null;
  const boxH = 18 + frac * 140;
  const feeding = st?.feeding;
  return (
    <svg viewBox="0 0 1000 430" width="100%" role="img" aria-label={`Weigh scale ${s.device.name || ''}: ${shown || 'off'} ${st?.unitLabel || ''}, ${st?.stable ? 'stable' : 'in motion'}`} style={{ display: 'block' }}>
      <ViewStyles />
      <RealDefs />
      <defs>
        <linearGradient id="ws-ss" x1="0" x2="1"><stop offset="0" stopColor="#b9bec4" /><stop offset=".5" stopColor="#e3e6e9" /><stop offset="1" stopColor="#a9aeb4" /></linearGradient>
        <linearGradient id="ws-term" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#d7dade" /><stop offset="1" stopColor="#aeb3b9" /></linearGradient>
        <linearGradient id="ws-box" x1="0" x2="1"><stop offset="0" stopColor="#c89b5d" /><stop offset="1" stopColor="#9d7441" /></linearGradient>
        <style>{`.ws-flow { animation: ws-flow .5s linear infinite; } @keyframes ws-flow { to { stroke-dashoffset: -16 } } @media (prefers-reduced-motion: reduce) { .ws-flow { animation: none } }`}</style>
      </defs>

      {/* feed chute */}
      <rect x={150} y={18} width={90} height={40} rx={4} fill="#7b8189" stroke="#4a4f55" />
      <path d="M 170 58 L 220 58 L 205 90 L 185 90 Z" fill="#6b7178" stroke="#4a4f55" />
      {feeding && <line x1={195} y1={90} x2={195} y2={290 - boxH} stroke="#c9a56b" strokeWidth={st.fastFeed ? 9 : 3} strokeDasharray="6 10" className="ws-flow" />}
      <text x={250} y={44} fontSize={10} fill="var(--mes-text-secondary, #64748b)" fontFamily={SANS}>{feeding ? (st.fastFeed ? 'FAST FEED' : st.phase === 'spill' ? 'SPILL' : 'FINE FEED') : 'feed off'}</text>

      {/* load on the platform: a box that grows with the load */}
      {st && st.loadKg > 0.001 && <rect x={120} y={292 - boxH} width={150} height={boxH} rx={3} fill="url(#ws-box)" stroke="#6d5130" />}
      {/* platform */}
      <rect x={70} y={292} width={250} height={16} rx={3} fill="url(#ws-ss)" stroke="#7d838a" />
      <rect x={82} y={308} width={226} height={30} fill="#3d4247" />
      {[90, 290].map(x => <rect key={x} x={x} y={338} width={12} height={10} fill="#22262a" />)}
      <path d="M 300 330 C 360 330 380 300 420 300" stroke="#1d1f22" strokeWidth={4} fill="none" />

      {/* terminal */}
      <rect x={420} y={150} width={380} height={190} rx={10} fill="url(#ws-term)" stroke="#7b8087" />
      {[432, 788].map(x => <Screw key={x} x={x} y={162} />)}
      <rect x={440} y={172} width={340} height={70} rx={4} fill="#0b1410" stroke="#000" />
      <text x={760} y={224} fontSize={40} fill={on ? '#8dff9e' : '#14261a'} textAnchor="end" fontFamily={MONO} fontWeight={700}>{shown || (on ? '' : '')}</text>
      <text x={770} y={190} fontSize={11} fill={on ? '#8dff9e' : '#14261a'} textAnchor="end" fontFamily={MONO}>{on ? st?.unitLabel : ''}</text>
      {[['STABLE', on && st?.stable], ['NET', on && st?.tareActive], ['ZERO', on && st && Math.abs(st.gross) < st.increment / 2], ['FEED', on && st?.feeding]].map(([l, lit], i) => (
        <text key={l} x={450 + i * 52} y={190} fontSize={8.5} fill={lit ? '#8dff9e' : '#20402a'} fontFamily={SANS} fontWeight={700}>{l}</text>
      ))}
      {st?.display && on && <text x={450} y={236} fontSize={9} fill="#ffd27a" fontFamily={MONO}>{st.display}</text>}
      {/* target bar */}
      <rect x={440} y={252} width={340} height={14} rx={2} fill="#2b3035" />
      {band && <rect x={440 + 340 * band.lo / 1.2} y={252} width={340 * (band.hi - band.lo) / 1.2} height={14} fill="#2e7d32" opacity={0.55} />}
      <rect x={440} y={255} width={340 * Math.min(1.2, fill) / 1.2} height={8} fill={st?.inTolerance ? '#3ddc67' : st?.over ? '#ff3b30' : '#3b9bff'} />
      <text x={440} y={282} fontSize={9.5} fill="#2a2d31" fontFamily={SANS}>Target {st ? `${fix(st.target, dec(st.increment))} ${st.unitLabel}  ${st.tolMode === 'percent' ? `-${st.tolMinus}% / +${st.tolPlus}%` : `-${fix(st.tolMinus, dec(st.increment))} / +${fix(st.tolPlus, dec(st.increment))}`}` : '—'}</text>
      <Led x={452} y={304} r={6} color="green" mode={on && st?.latched ? 'on' : 'off'} />
      <text x={464} y={308} fontSize={10} fill="#2a2d31" fontFamily={SANS} fontWeight={700}>PRODUCE</text>
      <Led x={548} y={304} r={6} color="amber" mode={on && st?.under && st?.stable ? 'on' : 'off'} />
      <text x={560} y={308} fontSize={10} fill="#2a2d31" fontFamily={SANS}>UNDER</text>
      <Led x={620} y={304} r={6} color="red" mode={on && st?.over && st?.stable ? 'on' : 'off'} />
      <text x={632} y={308} fontSize={10} fill="#2a2d31" fontFamily={SANS}>OVER</text>
      <text x={700} y={308} fontSize={10} fill="#2a2d31" fontFamily={MONO}>fills {st?.fillCount ?? 0}</text>
      <Rj45 x={440} y={318} w={18} h={14} link={on && s.linkUp} act={on && s.comm.rate > 0} label="ETH" labelColor="#444" />
      <text x={470} y={330} fontSize={8} fill="#333" fontFamily={MONO}>{s.comm.clients} conn · SICS {st?.ports?.sics} · CONT {st?.ports?.continuous} · SD {st?.ports?.sharedData}</text>
      {!on && <rect x={420} y={150} width={380} height={190} rx={10} fill="#000" opacity={0.3} />}

      <StackLight x={850} y={150} stack={s.stack} w={26} seg={26} />
      <text x={420} y={372} fontSize={10} fill="var(--mes-text-secondary, #64748b)" fontFamily={SANS}>
        {st ? `${st.stable ? 'Stable' : 'In motion'} · gross ${fix(st.gross, dec(st.increment))} · tare ${fix(st.tare, dec(st.increment))} · net ${fix(st.net, dec(st.increment))} ${st.unitLabel} · capacity ${st.capacityKg} kg, d = ${st.incrementKg} kg · ${st.zeroCaptured ? 'zero captured' : 'zero not captured'} · phase ${st.phase}` : 'connecting…'}
      </text>
    </svg>
  );
}

export default function ScaleView({ s }) {
  const [st, reload, setSt] = useScale();
  const [msg, setMsg] = useState('');
  const [form, setForm] = useState(null);
  const [events, setEvents] = useState([]);
  const [cycles, setCycles] = useState('1');
  useEffect(() => { if (st && !form) { setForm({ target: st.target, fineFeed: st.fineFeed, spill: st.spill, tolPlus: st.tolPlus, tolMinus: st.tolMinus, tolMode: st.tolMode, motionBand: st.motionBandD, motionPeriod: st.motionPeriodS }); } }, [st, form]);
  useEffect(() => { const load = () => api('GET', '/api/scale/events?limit=30').then(r => setEvents(r.events.slice().reverse())).catch(() => {}); load(); const t = setInterval(load, 1500); return () => clearInterval(t); }, []);
  const act = async (m, p, b, ok) => {
    try { const r = await api(m, p, b); if (r && r.code !== undefined) { setMsg(`${p.split('/').pop()}: ${r.code}`); } else if (ok) { setMsg(ok(r)); } if (r && r.gross !== undefined) { setSt(r); } else { reload(); } }
    catch (e) { setMsg(e.message || String(e)); }
  };
  const load = (op, v) => act('POST', '/api/scale/load', { [op]: v, unit: 'kg' });
  const set = k => e => setForm(f => ({ ...f, [k]: e.target.value }));
  const write = () => act('PUT', '/api/scale/settings', {
    target: +form.target, fineFeed: +form.fineFeed, spill: +form.spill, tolPlus: +form.tolPlus, tolMinus: +form.tolMinus, tolMode: form.tolMode, motionBand: +form.motionBand, motionPeriod: +form.motionPeriod
  }, r => (r.confirmed ? 'Written and read back: confirmed' : 'Read back differs: ' + r.mismatches.join('; ')));
  return (
    <Box>
      <Scale s={s} st={st} />
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center', mt: 1 }}>
        {[0.1, 0.5, 1, 5, 10, 25].map(v => <Btn key={'a' + v} small onClick={() => load('add', v)}>+{v} kg</Btn>)}
        {[0.1, 1, 5].map(v => <Btn key={'r' + v} small onClick={() => load('remove', v)}>-{v} kg</Btn>)}
        <Btn small onClick={() => act('POST', '/api/scale/unload')}>Clear platform</Btn>
        <Box sx={{ width: 12 }} />
        <Btn small kind="primary" onClick={() => act('POST', '/api/scale/zero')}>Zero</Btn>
        <Btn small kind="primary" onClick={() => act('POST', '/api/scale/tare')}>Tare</Btn>
        <Btn small onClick={() => act('POST', '/api/scale/tare/clear')}>Clear tare</Btn>
        <Btn small onClick={() => act('POST', '/api/scale/print')}>Print</Btn>
        <SelectIn label="Unit" width={110} value={st?.unit || 'kg'} options={UNITS} onChange={e => act('PUT', '/api/scale/settings', { unit: e.target.value })} />
        {msg && <Pill size="sm" tone="info">{msg}</Pill>}
      </Box>

      <CardGrid min={340} sx={{ mt: 2 }}>
        <Card title="Target and tolerance" hint={`Weights in ${st?.unitLabel || 'the display unit'}. Written with PUT /api/scale/settings and read back, the way the Fuuz package writes them.`}>
          {form && (
            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1.25 }}>
              <TextIn label="Target (sp0105)" type="number" value={form.target} onChange={set('target')} />
              <TextIn label="Fine feed (sp0110)" type="number" value={form.fineFeed} onChange={set('fineFeed')} />
              <TextIn label="Spill (sp0109)" type="number" value={form.spill} onChange={set('spill')} />
              <SelectIn label="Tolerance mode (sp0113)" value={form.tolMode} options={['weight', 'percent']} onChange={set('tolMode')} />
              <TextIn label="Tolerance + (sp0111)" type="number" value={form.tolPlus} onChange={set('tolPlus')} />
              <TextIn label="Tolerance - (sp0112)" type="number" value={form.tolMinus} onChange={set('tolMinus')} />
              <TextIn label="Motion band, d (ce0126)" type="number" value={form.motionBand} onChange={set('motionBand')} />
              <TextIn label="Motion period, s (ce0127)" type="number" value={form.motionPeriod} onChange={set('motionPeriod')} />
              <Box sx={{ gridColumn: '1 / -1', display: 'flex', gap: 1 }}>
                <Btn small kind="primary" onClick={write}>Write to scale</Btn>
                <Btn small onClick={() => setForm(null)}>Reload from scale</Btn>
                <Btn small onClick={() => act('POST', '/api/scale/latch/reset')}>Reset produce latch</Btn>
              </Box>
            </Box>
          )}
        </Card>
        <Card title="Fill sequence" hint="Container on, tare, fast feed, fine feed, cut-off at target - spill, settle, produce when in tolerance, hold, unload.">
          <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
            <TextIn label="Fills (0 = until stopped)" type="number" width={170} value={cycles} onChange={e => setCycles(e.target.value)} />
            <Btn small kind="primary" onClick={() => act('POST', '/api/scale/fill', { cycles: +cycles || 0 })}>Start fill</Btn>
            <Btn small onClick={() => act('POST', '/api/scale/fill/stop')}>Stop</Btn>
          </Box>
          <Box sx={{ mt: 1.5, fontSize: 13, display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 1.5, rowGap: 0.5 }}>
            {[['Phase', st?.phase], ['Fill', st?.cycle || '—'], ['Fill count (produce events)', st?.fillCount], ['Last outcome', st?.fillOutcome || '—'],
              ['In tolerance', st?.inTolerance ? 'yes' : 'no'], ['Produce latch', st?.latched ? 'LATCHED' : 'armed']].map(([k, v]) => (
              <React.Fragment key={k}><Box sx={{ color: 'text.secondary' }}>{k}</Box><Box sx={{ fontFamily: MONO, fontSize: 12.5 }}>{String(v ?? '—')}</Box></React.Fragment>
            ))}
          </Box>
        </Card>
        <Card title="Events" hint="Newest first: produce, tare, zero, fill steps, unloads.">
          <Box sx={{ maxHeight: 280, overflowY: 'auto', fontSize: 12.5 }}>
            {!events.length && <Box sx={{ color: 'text.secondary' }}>No events yet.</Box>}
            {events.map(e => (
              <Box key={e.seq} sx={{ display: 'flex', gap: 1, py: 0.25, borderBottom: '1px solid var(--mes-border-default, #eef2f6)' }}>
                <Box sx={{ fontFamily: MONO, color: 'text.secondary', flex: 'none' }}>{new Date(e.at).toLocaleTimeString([], { hour12: false })}</Box>
                <Box sx={{ flex: 'none' }}><Pill size="sm" tone={e.type === 'produce' ? 'success' : e.type === 'out-of-tolerance' ? 'error' : 'neutral'}>{e.type}</Pill></Box>
                <Box>{e.text}</Box>
              </Box>
            ))}
          </Box>
        </Card>
      </CardGrid>
    </Box>
  );
}
