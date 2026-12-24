/* a time in ms, for the AMR panels */
export const fmtMs = v => (v === null || v === undefined ? '—' : v >= 10000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
