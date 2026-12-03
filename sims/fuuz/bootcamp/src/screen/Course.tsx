/* Course.tsx: one course. Steps on the left with their status; the step on the right: title, the page to open, the
 * screenshot, the walkthrough, Name it exactly, and Check my work (or Mark as done when the platform cannot see it). */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Alert from '@mui/material@5.18.0/Alert';
import Box from '@mui/material@5.18.0/Box';
import Button from '@mui/material@5.18.0/Button';
import Checkbox from '@mui/material@5.18.0/Checkbox';
import FormControlLabel from '@mui/material@5.18.0/FormControlLabel';
import LinearProgress from '@mui/material@5.18.0/LinearProgress';
import List from '@mui/material@5.18.0/List';
import ListItemButton from '@mui/material@5.18.0/ListItemButton';
import ListItemText from '@mui/material@5.18.0/ListItemText';
import Paper from '@mui/material@5.18.0/Paper';
import Stack from '@mui/material@5.18.0/Stack';
import Typography from '@mui/material@5.18.0/Typography';
import { attest, evidence, loadCourse, mark, openPage, runCheck, tenantBase, type CheckResult, type Course as CourseT, type Progress, type Step } from './api';
import { NameItBox, ResultBox, StatusChip } from './ui';

const MARK_LABEL: Record<string, string> = { cutStart: 'I cut the uplink now', cutEnd: 'I restored the uplink now' };
const done = (p?: Progress) => !!p && (p.status === 'pass' || p.status === 'attested');

export default function Course({ courseId, startStep, onBack }: { courseId: string; startStep?: string; onBack: () => void }) {
  const [course, setCourse] = useState<CourseT | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const [sel, setSel] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CheckResult | null>(null);
  const [rows, setRows] = useState<any[] | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const r = await loadCourse(courseId);
      if (!r.ok) { setError(r.error || 'Could not load the course.'); return; }
      setCourse(r.course); setSteps(r.steps);
      setProgress(Object.fromEntries(r.progress.map(p => [p.stepId, p])));
      const want = startStep ? r.steps.findIndex(s => s.key === startStep) : r.steps.findIndex(s => !r.progress.some(p => p.stepId === s.id && done(p)));
      setSel(want >= 0 ? want : 0);
    } catch (e: any) { setError(e.message || String(e)); }
  }, [courseId, startStep]);
  useEffect(() => { load(); }, [load]);

  const step = steps[sel];
  const prog = step ? progress[step.id] : undefined;
  useEffect(() => { setResult(prog && prog.detail && prog.detail.status ? prog.detail : null); setNote(null); setRows(null); }, [step && step.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const check = async () => {
    if (!step) return;
    setBusy(true); setError(null);
    try {
      const r = await runCheck(step.id);
      if (!r.ok) { setError(r.error || 'The check did not run.'); return; }
      setResult(r.result); setProgress(p => ({ ...p, [step.id]: r.progress }));
    } catch (e: any) { setError(e.message || String(e)); } finally { setBusy(false); }
  };
  const markDone = async (v: boolean) => {
    if (!step) return;
    setBusy(true);
    try { const r = await attest(step.id, v); if (r.ok) { setProgress(p => ({ ...p, [step.id]: r.progress })); setResult(r.result); } else { setError(r.error || 'Not saved.'); } }
    catch (e: any) { setError(e.message || String(e)); } finally { setBusy(false); }
  };
  const doMark = async (kind: string) => {
    setBusy(true);
    try { const r = await mark(courseId, kind); setNote(r.ok ? `${MARK_LABEL[kind] || kind}: recorded at ${new Date().toLocaleTimeString()}.` : (r.error || 'Not recorded.')); }
    catch (e: any) { setError(e.message || String(e)); } finally { setBusy(false); }
  };
  const showEvidence = async () => { try { const r = await evidence(courseId); setRows(r.rows || []); } catch (e: any) { setError(e.message || String(e)); } };

  const isAttest = useMemo(() => !!step && (step.checkKind === 'attest' || (prog && (prog.status === 'attested' || prog.status === 'attest')) || (result && result.kind === 'attest')), [step, prog, result]);
  const doneCount = steps.filter(s => done(progress[s.id])).length;

  if (error && !course) return <Box sx={{ p: 2 }}><Alert severity="error">{error}</Alert><Button sx={{ mt: 1 }} onClick={onBack}>Back to the courses</Button></Box>;
  if (!course || !step) return <Box sx={{ p: 2 }}><LinearProgress /></Box>;

  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '300px 1fr' }, gap: 2, p: 2, maxWidth: 1500, mx: 'auto' }}>
      <Paper variant="outlined" sx={{ alignSelf: 'start' }}>
        <Box sx={{ p: 1.5 }}>
          <Button size="small" onClick={onBack}>← All courses</Button>
          <Typography variant="overline" component="div">Course {course.number}</Typography>
          <Typography variant="subtitle1" sx={{ fontWeight: 700, lineHeight: 1.25 }}>{course.title}</Typography>
          <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1 }}>
            <Box sx={{ flex: 1 }}><LinearProgress variant="determinate" value={steps.length ? 100 * doneCount / steps.length : 0} /></Box>
            <Typography variant="caption">{doneCount} / {steps.length}</Typography>
          </Stack>
        </Box>
        <List dense disablePadding>
          {steps.map((s, i) => (
            <ListItemButton key={s.id} selected={i === sel} onClick={() => setSel(i)}>
              <ListItemText primary={`${s.number}. ${s.title}`} secondary={s.minutes ? `${s.minutes} min` : undefined} />
              <StatusChip status={progress[s.id] ? progress[s.id].status : 'open'} />
            </ListItemButton>
          ))}
        </List>
      </Paper>

      <Stack spacing={2} sx={{ minWidth: 0 }}>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'center' }}>
          <Box sx={{ flex: 1 }}>
            <Typography variant="overline">Step {step.number} of {steps.length - 1}{step.minutes ? ` · ${step.minutes} min` : ''}</Typography>
            <Typography variant="h5" sx={{ fontWeight: 700 }}>{step.title}</Typography>
          </Box>
          {step.deepLink ? (
            <Stack alignItems={{ sm: 'flex-end' }}>
              <Button variant="contained" onClick={() => openPage(step.deepLink as string)}>Open {step.page ? pageTitle(step) : 'the page'}</Button>
              <Typography variant="caption" sx={{ color: 'text.secondary' }} title={tenantBase() + step.deepLink}>{step.deepLink}{step.routeConfirmed === false ? ' (path not yet confirmed)' : ''}</Typography>
            </Stack>
          ) : null}
        </Stack>

        {step.image ? (
          <Box component="img" src={step.image} alt={step.shot && step.shot.show ? step.shot.show : step.title} sx={{ width: '100%', border: '1px solid', borderColor: 'divider', borderRadius: 1 }} />
        ) : step.screenshot ? (
          <Paper variant="outlined" sx={{ p: 2, borderStyle: 'dashed', color: 'text.secondary' }}>
            <Typography variant="caption" component="div">Screenshot coming: {step.screenshot}</Typography>
            {step.shot && step.shot.show ? <Typography variant="body2">What you should see: {step.shot.show}</Typography> : null}
          </Paper>
        ) : null}

        <Box className="bc-md" dangerouslySetInnerHTML={{ __html: step.html || '' }} />
        <NameItBox rows={step.nameIt || []} />

        {step.actions && step.actions.length ? (
          <Paper variant="outlined" sx={{ p: 1.5 }}>
            <Stack direction="row" spacing={1}>{step.actions.map(k => <Button key={k} variant="outlined" color="warning" disabled={busy} onClick={() => doMark(k)}>{MARK_LABEL[k] || k}</Button>)}</Stack>
            {note ? <Typography variant="body2" sx={{ mt: 1 }}>{note}</Typography> : null}
          </Paper>
        ) : null}

        <Paper variant="outlined" sx={{ p: 1.5 }}>
          <Stack direction="row" spacing={1} alignItems="center" sx={{ flexWrap: 'wrap' }}>
            <Button variant="contained" color="success" onClick={check} disabled={busy}>{busy ? 'Checking…' : 'Check my work'}</Button>
            {isAttest ? <FormControlLabel control={<Checkbox checked={prog ? prog.status === 'attested' : false} onChange={e => markDone(e.target.checked)} disabled={busy} />} label="Mark as done" /> : null}
            <Box sx={{ flex: 1 }} />
            <Button size="small" onClick={showEvidence}>What my flows recorded</Button>
            <Button size="small" disabled={sel === 0} onClick={() => setSel(sel - 1)}>Previous</Button>
            <Button size="small" variant="outlined" disabled={sel >= steps.length - 1} onClick={() => setSel(sel + 1)}>Next step</Button>
          </Stack>
          {error ? <Alert severity="error" sx={{ mt: 1 }}>{error}</Alert> : null}
          {result ? <Box sx={{ mt: 1 }}><ResultBox r={result} /></Box> : null}
          {rows ? (
            <Box component="pre" sx={{ mt: 1, maxHeight: 240, overflow: 'auto', fontSize: 12 }}>
              {rows.length ? rows.map(r => `${r.receivedAt}  ${r.kind}${r.ok === false ? ' (ok false)' : ''}  ${JSON.stringify(r.data)}`).join('\n') : 'Nothing recorded for this course yet.'}
            </Box>
          ) : null}
        </Paper>
      </Stack>
    </Box>
  );
}

function pageTitle(s: Step): string {
  return (s.page || '').replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase());
}
