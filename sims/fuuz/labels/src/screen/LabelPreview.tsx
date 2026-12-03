/* LabelPreview.tsx: the label drawn offline from its ZPL (zplRender.js, this app's own ZPL -> SVG renderer). */
import React, { useMemo } from 'react';
import Alert from '@mui/material@5.18.0/Alert';
import Box from '@mui/material@5.18.0/Box';
import Stack from '@mui/material@5.18.0/Stack';
import Typography from '@mui/material@5.18.0/Typography';
import { renderZpl } from './zplRender';
import type { Stock } from './api';

export default function LabelPreview({ zpl, stock, maxWidth = 520 }: { zpl: string; stock: Stock; maxWidth?: number }) {
  const out = useMemo(() => {
    try { return { ok: true as const, ...renderZpl(zpl, stock) }; }
    catch (e: any) { return { ok: false as const, error: String(e?.message || e) }; }
  }, [zpl, stock]);
  if (!out.ok) return <Alert severity="error">The preview failed: {out.error}</Alert>;
  const wIn = stock.widthDots / stock.dpi, hIn = stock.heightDots / stock.dpi;
  return (
    <Stack spacing={1}>
      <Box
        sx={{ width: '100%', maxWidth, border: 1, borderColor: 'divider', bgcolor: '#fff', boxShadow: 2, lineHeight: 0, '& svg': { width: '100%', height: 'auto' } }}
        aria-label="Label preview"
        dangerouslySetInnerHTML={{ __html: out.svg }}
      />
      <Typography variant="caption" color="text.secondary">
        {wIn.toFixed(2)} x {hIn.toFixed(2)} in, {stock.dpi} dpi ({stock.widthDots} x {stock.heightDots} dots). Preview drawn in the browser; fonts are approximate, barcodes are exact.
      </Typography>
      {out.diagnostics.slice(0, 6).map((d: any, i: number) => (
        <Alert key={i} severity="warning" sx={{ py: 0 }}>{d.message}</Alert>
      ))}
    </Stack>
  );
}
