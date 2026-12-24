/* format.js: values to text and back; no React, so the tests run it in Node */
export const fmtValue = (v, t) => {
  if (v === null || v === undefined) { return '—'; }
  if (Array.isArray(v)) { return '[' + v.slice(0, 8).map(x => fmtValue(x, t)).join(', ') + (v.length > 8 ? ', …' : '') + ']'; }
  if (typeof v === 'number') {
    if (t?.decimals !== undefined) { return v.toFixed(t.decimals); }
    /* six digits, but never a rounded whole part */
    return String(Math.abs(v) >= 1e5 ? Math.round(v) : +v.toPrecision(6));
  }
  if (typeof v === 'boolean') { return v ? 'true' : 'false'; }
  if (typeof v === 'object') { return JSON.stringify(v); }
  return String(v);
};

/* Parse a text input into a number / bool / JSON where it looks like one. */
export function parseLoose(s) {
  if (typeof s !== 'string') { return s; }
  const t = s.trim();
  if (t === '') { return undefined; }
  if (/^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) { return +t; }
  if (t === 'true' || t === 'false') { return t === 'true'; }
  if (/^[[{"]/.test(t)) { try { return JSON.parse(t); } catch { return s; } }
  return s;
}

/* The body that saves an edited tag: a field left out keeps its old value, so a cleared one is sent as null. */
export function tagPatch(before, after) {
  return { ...Object.fromEntries(Object.keys(before).filter(k => after[k] === undefined).map(k => [k, null])), ...JSON.parse(JSON.stringify(after)) };
}
