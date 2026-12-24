/*
 * AmrTransactions.jsx: how long Fuuz takes to answer each step of a requested mission. The simulator sends every step
 * to Fuuz over MQTT, the package's flow simsAmrMissionAck answers the same way, and the simulator times it
 * (mqtt-amr-fleet, src/server/transactions.ts).
 */
import React, { useEffect, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { api } from '../lib/live.js';
import { DenseTable } from '../kit/tables/DenseTable';
import { Card, EmptyState, KpiTile, MetricGrid, Pill, SelectIn, fmtDuration } from '../components.jsx';
import AmrMissionAsk from './AmrMissionAsk.jsx';
import { fmtMs } from './amrFormat.js';

/* no answer by then: the flow is not installed, not active or not reached */
const LATE_MS = 30000;
const words = p => p.charAt(0) + p.slice(1).toLowerCase().replace(/_/g, ' ');
const at = s => Date.parse(s.sentAt);

/* the table rows and the totals of one mission */
export function summary(t, now) {
  const rows = t.steps.map((s, i) => ({
    ...s,
    sinceMs: i ? at(s) - at(t.steps[i - 1]) : at(s) - Date.parse(t.requestedAt),
    status: s.roundTripMs !== null ? (s.ok ? 'acknowledged' : 'error') : now - at(s) > LATE_MS ? 'none' : 'waiting'
  }));
  const avg = k => { const v = rows.map(r => r[k]).filter(x => x !== null); return v.length ? v.reduce((a, x) => a + x, 0) / v.length : null; };
  const acked = rows.filter(r => r.roundTripMs !== null), last = rows[rows.length - 1];
  const ended = ['DONE', 'FAILED', 'CANCELLED'].includes(last?.phase);
  return {
    rows, acked: acked.length, ended,
    avgMs: avg('roundTripMs'), toFuuzMs: avg('toFuuzMs'), toEdgeMs: avg('toEdgeMs'),
    /* the flow's time is known but not the way there and back */
    clocksDiffer: rows.some(r => r.fuuzMs !== null && r.toFuuzMs === null),
    maxMs: acked.length ? Math.max(...acked.map(r => r.roundTripMs)) : null,
    totalMs: ended && last.roundTripMs !== null ? at(last) + last.roundTripMs - Date.parse(t.requestedAt) : null
  };
}

const STATUS = { acknowledged: ['ok', 'Acknowledged'], error: ['error', 'Flow error'], none: ['error', 'No answer'], waiting: ['neutral', 'Waiting'] };

export default function AmrTransactions() {
  const [list, setList] = useState([]);
  const [pick, setPick] = useState('');
  useEffect(() => {
    let off = false;
    const load = () => api('GET', '/api/amr/transactions').then(r => { if (!off) { setList(r); } }).catch(() => { /* offline: the page shows it */ });
    load();
    const id = setInterval(load, 1000);
    return () => { off = true; clearInterval(id); };
  }, []);
  /* the newest until one is picked */
  const t = list.find(x => x.missionId === pick) || list[0];
  const s = t && summary(t, Date.now());
  return (
    <Box sx={{ mt: 2, display: 'grid', gap: 2 }}>
      <AmrMissionAsk />
      <Card title="Fuuz response time" hint="Each step of a requested mission: sent to Fuuz, handled by the flow, acknowledged"
        right={list.length > 1 && <SelectIn label="Mission" value={t.missionId} width={260} onChange={e => setPick(e.target.value)} options={list.map(x => ({ value: x.missionId, label: `${x.missionId} · ${x.name}` }))} />}>
        {!t ? <EmptyState title="No requested missions yet" description="Request a mission above, or send one from the AMR dashboard in Fuuz, to see how long each step takes." /> : (
          <>
            <MetricGrid min={150}>
              <KpiTile size="sm" label="Request to edge" value={fmtMs(t.requestMs)} />
              <KpiTile size="sm" label="Request answered in" value={fmtMs(t.answerMs)} />
              <KpiTile size="sm" label="Steps acknowledged" value={`${s.acked} / ${s.rows.length}`} status={s.rows.some(r => r.status === 'none' || r.status === 'error') ? 'error' : 'ok'} />
              <KpiTile size="sm" label="Average edge to Fuuz" value={fmtMs(s.toFuuzMs)} />
              <KpiTile size="sm" label="Average Fuuz to edge" value={fmtMs(s.toEdgeMs)} />
              <KpiTile size="sm" label="Average round trip" value={fmtMs(s.avgMs)} />
              <KpiTile size="sm" label="Slowest round trip" value={fmtMs(s.maxMs)} />
              <KpiTile size="sm" label="Total time" value={s.totalMs === null ? '—' : fmtDuration(s.totalMs / 1000)} />
            </MetricGrid>
            <Box sx={{ mt: 1.5 }}>
              <DenseTable label="Mission steps" rows={s.rows} rowKey={r => r.seq}
                columns={[
                  { id: 'step', header: 'Step', minWidth: 140, value: r => words(r.phase) },
                  { id: 'robot', header: 'Robot', width: 90, mono: true, value: r => r.robot || '—' },
                  { id: 'since', header: 'After previous step', width: 150, numeric: true, value: r => r.sinceMs, render: r => fmtDuration(r.sinceMs / 1000) },
                  { id: 'broker', header: 'To broker', width: 100, numeric: true, value: r => r.brokerMs, render: r => fmtMs(r.brokerMs) },
                  { id: 'up', header: 'Edge to Fuuz', width: 120, numeric: true, value: r => r.toFuuzMs, render: r => fmtMs(r.toFuuzMs) },
                  { id: 'fuuz', header: 'In the flow', width: 110, numeric: true, value: r => r.fuuzMs, render: r => fmtMs(r.fuuzMs) },
                  { id: 'down', header: 'Fuuz to edge', width: 120, numeric: true, value: r => r.toEdgeMs, render: r => fmtMs(r.toEdgeMs) },
                  { id: 'trip', header: 'Round trip', width: 110, numeric: true, value: r => r.roundTripMs, render: r => fmtMs(r.roundTripMs) },
                  { id: 'status', header: 'Fuuz', width: 140, value: r => r.status, render: r => <span title={r.error || ''}><Pill tone={STATUS[r.status][0]} size="sm">{STATUS[r.status][1]}</Pill></span> }
                ]} />
            </Box>
            <Typography variant="caption" color="text.secondary" component="p" sx={{ mt: 1, mb: 0 }}>
              Round trip runs from the moment the step is due until the flow's acknowledgment arrives, on this computer's clock. Edge to Fuuz includes the broker, the gateway and the start of the flow; Fuuz to edge includes the gateway. Total time runs from the request to the last acknowledgment, driving included.
              {' '}{s.clocksDiffer ? 'Some one-way times are missing because this computer\'s clock and Fuuz\'s differ by more than the trip took: set this computer to internet time.' : 'One-way times compare this computer\'s clock with Fuuz\'s, so they are only as exact as the two clocks agree.'}
            </Typography>
          </>
        )}
      </Card>
    </Box>
  );
}
