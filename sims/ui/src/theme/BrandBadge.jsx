import React from 'react';
import Box from '@mui/material/Box';
import { BRAND, FONTS } from './fuuzBrand.js';

/*
 * A status chip on the violet top bar, as the Kojo hub draws them (hub .chip): a translucent white pill, white text
 * and a status dot. tone: ok | warn | err | info | neutral. The bar is violet in both themes, so the chip is too.
 */
const DOTS = { ok: BRAND.dotOn, warn: BRAND.dotMid, err: BRAND.dotBad, info: BRAND.dotInfo, neutral: BRAND.dotOff };

export function BrandBadge({ tone = 'neutral', children, title }) {
  const dot = DOTS[tone] || DOTS.neutral;
  return (
    <Box component="span" title={title} sx={{
      display: 'inline-flex', alignItems: 'center', gap: '6px', flex: 'none', font: `500 12px/1 ${FONTS.body}`,
      height: 24, px: '9px', borderRadius: '12px', whiteSpace: 'nowrap', color: BRAND.barInk, bgcolor: BRAND.barFill
    }}>
      <Box component="span" aria-hidden sx={{ width: 8, height: 8, borderRadius: '50%', flex: 'none', bgcolor: dot }} />
      {children}
    </Box>
  );
}

/* a free-text device state (Running, Faulted, Starved, Held…) to a chip tone */
export function stateTone(state, d = {}) {
  const s = String(state || '');
  if (d.fault || /fault|error|e-?stop|abort|down|trip|alarm/i.test(s)) { return 'err'; }
  if (/starv|block|held|hold|pause|warn|setup|clean|cip|change/i.test(s)) { return 'warn'; }
  if (/stop|idle|off|standby|ready/i.test(s)) { return 'neutral'; }
  if (/run|produc|execut|auto|online|active|cycle|busy|fill/i.test(s)) { return 'ok'; }
  return 'info';
}
