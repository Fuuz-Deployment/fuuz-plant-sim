const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export const int = v => (v === null || v === undefined || Number.isNaN(v) ? '–' : nf0.format(v));
export const one = v => (v === null || v === undefined || Number.isNaN(v) ? '–' : nf1.format(v));
export const pct = (v, digits = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '–' : (v * 100).toFixed(digits) + '%');

/* engineering units as people write them */
export const unit = u => ({ degC: '°C', m3: 'm³', 'm3/min': 'm³/min', 'm3/min/min': 'm³/min' }[u] ?? (u || '').replace(/m3/g, 'm³').replace('degC', '°C'));

export function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) { return '–'; }
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60); const sec = s % 60;
  if (d) { return d + 'd ' + h + 'h'; }
  if (h) { return h + 'h ' + String(m).padStart(2, '0') + 'm'; }
  return m + 'm ' + String(sec).padStart(2, '0') + 's';
}

const pad = n => String(n).padStart(2, '0');
export const clock = ms => { const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
export const day = ms => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
export const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
export const timeFactor = f => (f === null || f === undefined ? '–' : '×' + (f >= 10 ? nf0.format(f) : String(Math.round(f * 10) / 10)));
