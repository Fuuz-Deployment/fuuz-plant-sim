/* Bootcamp 301: the landing page (courses + prerequisites) and the course viewer. The same files ship in both screens;
 * config.ts (generated per screen by build.mjs) says which view a screen opens on. Data: the bootcampApi flow only. */
import React, { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material@5.18.0/Alert';
import Box from '@mui/material@5.18.0/Box';
import Button from '@mui/material@5.18.0/Button';
import LinearProgress from '@mui/material@5.18.0/LinearProgress';
import Typography from '@mui/material@5.18.0/Typography';
import { CONFIG } from './config';
import { home as loadHome, prereqs, requested, seed, type CheckResult, type Home } from './api';
import Landing from './Landing';
import Course from './Course';
import { STEP_CSS } from './ui';

export default function App() {
  const [home, setHome] = useState<Home | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('Loading the courses…');
  const [checks, setChecks] = useState<CheckResult[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const ask = requested();
  const [view, setView] = useState<{ course?: string; step?: string }>(
    CONFIG.startView === 'course' ? { course: ask.course || CONFIG.defaultCourse, step: ask.step } : (ask.course ? { course: ask.course, step: ask.step } : {}));

  const runPrereqs = useCallback(async () => {
    setChecking(true); setCheckError(null);
    try {
      const r = await prereqs();
      if (!r.ok) setCheckError(r.error || 'The checks did not run.');
      setChecks(r.results || []);
      if (r.probeError) setCheckError(`Some live probes failed: ${r.probeError}`);
    } catch (e: any) { setCheckError(e.message || String(e)); } finally { setChecking(false); }
  }, []);

  const start = useCallback(async () => {
    setError(null);
    try {
      let h = await loadHome();
      if (h.needsSeed) {
        setStatus('First visit: loading the course content into this tenant…');
        const s = await seed();
        if (!s.ok) throw new Error('Could not load the course content (bootcampSeed).');
        h = await loadHome();
      }
      if (!h.ok) throw new Error(h.error || 'bootcampApi home failed');
      setHome(h);
      runPrereqs();
    } catch (e: any) { setError(e.message || String(e)); }
  }, [runPrereqs]);
  useEffect(() => { start(); }, [start]);

  const back = () => { setView({}); start(); };

  return (
    <Box sx={{ minHeight: '100%', bgcolor: 'background.default' }}>
      <style>{STEP_CSS}</style>
      {error ? (
        <Box sx={{ p: 2 }}>
          <Alert severity="error">{error}</Alert>
          <Typography variant="body2" sx={{ mt: 1 }}>
            Make sure you have the role {CONFIG.roleName} (Roles page: add yourself, refresh, then pick the role from the role menu) and that the Bootcamp 301 package is installed.
          </Typography>
          <Button sx={{ mt: 1 }} variant="outlined" onClick={start}>Try again</Button>
        </Box>
      ) : !home ? (
        <Box sx={{ p: 2 }}><Typography variant="body2" sx={{ mb: 1 }}>{status}</Typography><LinearProgress /></Box>
      ) : view.course ? (
        <Course courseId={view.course} startStep={view.step} onBack={back} />
      ) : (
        <Landing home={home} checks={checks} checking={checking} checkError={checkError} onRecheck={runPrereqs} onOpen={c => setView({ course: c })} />
      )}
    </Box>
  );
}
