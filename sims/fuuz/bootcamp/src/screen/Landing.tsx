/* Landing.tsx: the nine courses as cards with progress, and the prerequisite panel (gateway, packages, devices, drivers,
 * reachability) with what is missing and how to fix it. */
import React, { useMemo } from 'react';
import Alert from '@mui/material@5.18.0/Alert';
import Box from '@mui/material@5.18.0/Box';
import Button from '@mui/material@5.18.0/Button';
import Card from '@mui/material@5.18.0/Card';
import CardActions from '@mui/material@5.18.0/CardActions';
import CardContent from '@mui/material@5.18.0/CardContent';
import LinearProgress from '@mui/material@5.18.0/LinearProgress';
import Paper from '@mui/material@5.18.0/Paper';
import Stack from '@mui/material@5.18.0/Stack';
import Tooltip from '@mui/material@5.18.0/Tooltip';
import Typography from '@mui/material@5.18.0/Typography';
import type { CheckResult, Home } from './api';
import { ResultBox, StatusChip } from './ui';

type Props = {
  home: Home; checks: CheckResult[] | null; checking: boolean; checkError: string | null;
  onRecheck: () => void; onOpen: (courseId: string) => void;
};

export default function Landing({ home, checks, checking, checkError, onRecheck, onOpen }: Props) {
  const byId = useMemo(() => Object.fromEntries((checks || []).map(c => [c.id, c])), [checks]);
  const shared = (home.prereqs.landing || []).map(id => byId[id]).filter(Boolean) as CheckResult[];
  const failing = shared.filter(c => c.status !== 'pass');
  return (
    <Stack spacing={2} sx={{ p: 2, maxWidth: 1400, mx: 'auto' }}>
      <Box>
        <Typography variant="h4" sx={{ fontWeight: 700 }}>Bootcamp 301</Typography>
        <Typography variant="body1" sx={{ color: 'text.secondary' }}>
          Nine integrations on the plant simulators. Each course walks you through the build step by step, tells you exactly what to name things, and checks your work.
        </Typography>
      </Box>

      <Paper variant="outlined" sx={{ p: 2 }}>
        <Stack direction="row" spacing={2} alignItems="center" sx={{ mb: 1 }}>
          <Typography variant="h6" sx={{ flex: 1 }}>Prerequisites</Typography>
          {checks ? <Typography variant="body2" sx={{ color: 'text.secondary' }}>{shared.length - failing.length} of {shared.length} ready</Typography> : null}
          <Button variant="outlined" size="small" onClick={onRecheck} disabled={checking}>{checking ? 'Checking…' : 'Check again'}</Button>
        </Stack>
        {checking && !checks ? <LinearProgress /> : null}
        {checkError ? <Alert severity="error">{checkError}</Alert> : null}
        {checks ? (
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr', xl: '1fr 1fr 1fr' }, gap: 1 }}>
            {[...failing, ...shared.filter(c => c.status === 'pass')].map(c => <ResultBox key={c.id} r={c} />)}
          </Box>
        ) : null}
      </Paper>

      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr', xl: '1fr 1fr 1fr' }, gap: 2 }}>
        {home.courses.map(c => {
          const pre = byId[home.prereqs.courses[c.id]];
          const pct = c.stepCount ? Math.round(100 * (c.done || 0) / c.stepCount) : 0;
          return (
            <Card key={c.id} variant="outlined" sx={{ display: 'flex', flexDirection: 'column' }}>
              <CardContent sx={{ flex: 1 }}>
                <Typography variant="overline">Course {c.number} · about {c.minutes} min</Typography>
                <Typography variant="h6" sx={{ lineHeight: 1.25, mb: 1 }}>{c.title}</Typography>
                <Typography variant="body2" sx={{ color: 'text.secondary', mb: 1.5 }}>{c.summary}</Typography>
                <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }}>
                  <Box sx={{ flex: 1 }}><LinearProgress variant="determinate" value={pct} /></Box>
                  <Typography variant="caption">{c.done || 0} / {c.stepCount} steps</Typography>
                </Stack>
                <Stack direction="row" spacing={1} alignItems="center">
                  <Typography variant="caption">Prerequisites:</Typography>
                  {pre ? (
                    <Tooltip title={pre.detail || ''}><span><StatusChip status={pre.status} label={pre.status === 'pass' ? 'Ready' : pre.status === 'attest' ? 'Confirm' : 'Missing'} /></span></Tooltip>
                  ) : <StatusChip status="open" label={checking ? 'Checking' : 'Unknown'} />}
                </Stack>
                {pre && pre.status !== 'pass' && pre.members ? (
                  <Typography variant="caption" component="div" sx={{ color: 'text.secondary', mt: 0.5 }}>
                    {pre.members.filter(m => m.status !== 'pass' && !m.optional).map(m => m.title).join(' · ')}
                  </Typography>
                ) : null}
              </CardContent>
              <CardActions><Button variant="contained" onClick={() => onOpen(c.id)}>{c.done ? 'Continue' : 'Start'}</Button></CardActions>
            </Card>
          );
        })}
      </Box>
    </Stack>
  );
}
