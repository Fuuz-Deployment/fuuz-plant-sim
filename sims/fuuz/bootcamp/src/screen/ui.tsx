/* ui.tsx: small pieces both views use: status chips, a check result, the Name it exactly box. */
import React, { useState } from 'react';
import Box from '@mui/material@5.18.0/Box';
import Chip from '@mui/material@5.18.0/Chip';
import IconButton from '@mui/material@5.18.0/IconButton';
import Paper from '@mui/material@5.18.0/Paper';
import Stack from '@mui/material@5.18.0/Stack';
import Tooltip from '@mui/material@5.18.0/Tooltip';
import Typography from '@mui/material@5.18.0/Typography';
import type { CheckResult, NameIt, Status } from './api';

export const STATUS_LABEL: Record<string, string> = { pass: 'Passed', attested: 'Done', fail: 'Not yet', warn: 'Check', attest: 'Mark as done', open: 'Open' };
const COLOR: Record<string, 'success' | 'error' | 'warning' | 'info' | 'default'> = { pass: 'success', attested: 'success', fail: 'error', warn: 'warning', attest: 'info', open: 'default' };

export function StatusChip({ status, label }: { status?: Status | string; label?: string }) {
  const s = status || 'open';
  return <Chip size="small" color={COLOR[s] || 'default'} variant={s === 'open' ? 'outlined' : 'filled'} label={label || STATUS_LABEL[s] || s} />;
}

export function ResultBox({ r }: { r: CheckResult }) {
  return (
    <Paper variant="outlined" sx={{ p: 1.5 }}>
      <Stack direction="row" spacing={1} alignItems="center"><StatusChip status={r.status} /><Typography variant="subtitle2">{r.title}</Typography></Stack>
      {r.detail ? <Typography variant="body2" sx={{ mt: 0.5 }}>{r.detail}</Typography> : null}
      {r.status !== 'pass' && r.fix ? <Typography variant="body2" sx={{ mt: 0.5, color: 'text.secondary' }}><b>How to fix:</b> {r.fix}</Typography> : null}
      {r.members && r.members.length ? (
        <Box component="ul" sx={{ m: 0, mt: 1, pl: 2 }}>
          {r.members.map(m => (
            <li key={m.id}><Stack direction="row" spacing={1} alignItems="center"><StatusChip status={m.status} /><Typography variant="body2">{m.title}{m.optional ? ' (optional)' : ''}</Typography></Stack>
              {m.status !== 'pass' && m.detail ? <Typography variant="caption" sx={{ color: 'text.secondary' }}>{m.detail}</Typography> : null}</li>
          ))}
        </Box>
      ) : null}
    </Paper>
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1200); } catch (e) { /* clipboard blocked in the frame */ }
  };
  return <Tooltip title={done ? 'Copied' : 'Copy'}><IconButton size="small" onClick={copy} aria-label={`Copy ${text}`}>{done ? '✓' : '⧉'}</IconButton></Tooltip>;
}

export function NameItBox({ rows }: { rows: NameIt[] }) {
  if (!rows || !rows.length) return null;
  return (
    <Paper variant="outlined" sx={{ p: 1.5, borderColor: 'warning.main', borderWidth: 2 }}>
      <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>Name it exactly</Typography>
      <Typography variant="caption" sx={{ color: 'text.secondary' }}>The checks look for these names. Copy them; do not retype.</Typography>
      <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse', mt: 1, '& td': { borderTop: '1px solid', borderColor: 'divider', py: 0.5, pr: 1, verticalAlign: 'top' } }}>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td><Typography variant="body2">{r.record}</Typography></td>
              <td><Typography variant="body2" sx={{ color: 'text.secondary' }}>{r.field}</Typography></td>
              <td><Typography variant="body2" component="code" sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>{r.value}</Typography></td>
              <td style={{ width: 36 }}><CopyButton text={r.value} /></td>
            </tr>
          ))}
        </tbody>
      </Box>
    </Paper>
  );
}

/* the rendered Markdown of a step (built at build time from paths/; see lib/markdown.mjs) */
export const STEP_CSS = `
.bc-md { font-size: 14px; line-height: 1.55; }
.bc-md h2 { font-size: 18px; margin: 18px 0 6px; } .bc-md h3 { font-size: 16px; margin: 14px 0 4px; } .bc-md h4 { font-size: 14px; margin: 12px 0 4px; }
.bc-md code { font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; background: rgba(127,127,127,.12); padding: 1px 4px; border-radius: 3px; }
.bc-md pre { background: rgba(127,127,127,.10); padding: 10px 12px; border-radius: 6px; overflow-x: auto; }
.bc-md pre code { background: none; padding: 0; }
.bc-md table { border-collapse: collapse; margin: 8px 0; } .bc-md th, .bc-md td { border: 1px solid rgba(127,127,127,.35); padding: 4px 8px; text-align: left; vertical-align: top; }
.bc-md blockquote { margin: 10px 0; padding: 6px 12px; border-left: 4px solid #1976d2; background: rgba(25,118,210,.06); }
.bc-md blockquote.warning { border-color: #ed6c02; background: rgba(237,108,2,.07); } .bc-md blockquote.tip { border-color: #2e7d32; background: rgba(46,125,50,.06); }
.bc-md li { margin: 2px 0; }
`;
