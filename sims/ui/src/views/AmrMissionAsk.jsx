/*
 * AmrMissionAsk.jsx: ask Fuuz for a robot's next mission, and see how long the answer takes. The robots also ask by
 * themselves, as the setting "Missions come from" says (mqtt-amr-fleet, src/server/fuuz-missions.ts).
 */
import React, { useEffect, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { api } from '../lib/live.js';
import { DenseTable } from '../kit/tables/DenseTable';
import { Btn, Card, Errors, KpiTile, MetricGrid, Pill, SelectIn, useAction } from '../components.jsx';
import { fmtMs } from './amrFormat.js';

const SOURCES = [{ value: 'simulator', label: 'The simulator' }, { value: 'fuuz', label: 'Fuuz: free robots ask' }, { value: 'manual', label: 'Fuuz: only when you ask' }];
const RESULT = { asking: ['info', 'Asking'], mission: ['ok', 'Got a mission'], none: ['neutral', 'None waiting'], refused: ['warning', 'Refused'], 'no answer': ['error', 'No answer'], 'not sent': ['error', 'Not sent'] };
const EXPLAIN = {
  simulator: 'The simulator makes up its own missions. Robots also take the ones that wait in Fuuz.',
  fuuz: 'Every free robot asks Fuuz for its next mission, less often while none is waiting.',
  manual: 'Robots stay idle until you press Request mission.'
};

export default function AmrMissionAsk() {
  const [v, setV] = useState(null);
  const [robot, setRobot] = useState('any');
  const [note, setNote] = useState('');
  const [err, setErr] = useState(null);
  const [busy, run] = useAction(setErr);
  const load = () => api('GET', '/api/amr/fuuz-missions').then(setV).catch(() => { /* offline: the page shows it */ });
  useEffect(() => { load(); const id = setInterval(load, 1000); return () => clearInterval(id); }, []);
  if (!v) { return null; }
  const last = v.asks.find(a => a.roundTripMs !== null);
  const ask = () => run(async () => {
    setErr(null);
    const r = await api('POST', '/api/amr/fuuz-missions', { robot });
    setNote(r.ok ? '' : r.reason);
    await load();
  });
  const source = value => run(async () => { setErr(null); await api('PUT', '/api/settings', { missionSource: value }); await load(); });
  return (
    <Card title="Missions from Fuuz" hint={EXPLAIN[v.source]}
      right={<SelectIn label="Missions come from" value={v.source} width={240} onChange={e => source(e.target.value)} options={SOURCES} disabled={busy} />}>
      <Errors error={err} />
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.5, alignItems: 'center', mb: 1.5 }}>
        <SelectIn label="Robot" value={robot} width={260} onChange={e => setRobot(e.target.value)}
          options={[{ value: 'any', label: 'Any free robot' }, ...v.robots.map(r => ({ value: r.serial, label: `${r.serial} · ${r.why || 'free'}` }))]} />
        <Btn kind="primary" onClick={ask} disabled={busy || !v.connected}>Request mission</Btn>
        <Typography variant="body2" color="text.secondary" role="status">{v.connected ? note : 'Not connected to the MQTT broker'}</Typography>
      </Box>
      {last && (
        <MetricGrid min={150}>
          <KpiTile size="sm" label="Waiting in Fuuz" value={v.waiting ?? '—'} />
          <KpiTile size="sm" label="Robot to Fuuz" value={fmtMs(last.toFuuzMs)} />
          <KpiTile size="sm" label="Fuuz finds a mission" value={fmtMs(last.fuuzMs)} />
          <KpiTile size="sm" label="Fuuz to robot" value={fmtMs(last.toRobotMs)} />
          <KpiTile size="sm" label="Asked to answered" value={fmtMs(last.roundTripMs)} />
          <KpiTile size="sm" label="Asked to driving" value={fmtMs(last.startMs)} />
        </MetricGrid>
      )}
      {v.asks.length > 0 && (
        <Box sx={{ mt: 1.5 }}>
          <DenseTable label="Requests to Fuuz" rows={v.asks.slice(0, 10)} rowKey={r => r.needId}
            columns={[
              { id: 'at', header: 'Asked', width: 100, value: r => r.sentAt, render: r => new Date(r.sentAt).toLocaleTimeString([], { hour12: false }) },
              { id: 'robot', header: 'Robot', width: 90, mono: true, value: r => r.robot },
              { id: 'by', header: 'By', width: 80, value: r => (r.by === 'user' ? 'You' : 'Robot') },
              { id: 'result', header: 'Answer', width: 140, value: r => r.result, render: r => <span title={r.reason || ''}><Pill tone={RESULT[r.result][0]} size="sm">{RESULT[r.result][1]}</Pill></span> },
              { id: 'mission', header: 'Mission', width: 200, value: r => r.missionId || r.reason || '', render: r => (r.missionId ? `${r.missionId} · ${r.missionName}` : <span title={r.reason || ''}>{r.reason || ''}</span>) },
              { id: 'up', header: 'Robot to Fuuz', width: 120, numeric: true, value: r => r.toFuuzMs, render: r => fmtMs(r.toFuuzMs) },
              { id: 'fuuz', header: 'In Fuuz', width: 90, numeric: true, value: r => r.fuuzMs, render: r => fmtMs(r.fuuzMs) },
              { id: 'down', header: 'Fuuz to robot', width: 120, numeric: true, value: r => r.toRobotMs, render: r => fmtMs(r.toRobotMs) },
              { id: 'trip', header: 'Answered in', width: 110, numeric: true, value: r => r.roundTripMs, render: r => fmtMs(r.roundTripMs) },
              { id: 'start', header: 'Driving after', width: 110, numeric: true, value: r => r.startMs, render: r => fmtMs(r.startMs) }
            ]} />
        </Box>
      )}
    </Card>
  );
}
