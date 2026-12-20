/*
 * A line-protocol reader for the tests: what the feeders and the Fuuz package's Write flow send, split into table,
 * tags, typed fields and the timestamp (epoch ms).
 */
function splitUnescaped(s, ch) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length) { cur += c + s[++i]; continue; }
    if (c === '"') { q = !q; }
    if (c === ch && !q) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}
const unesc = s => s.replace(/\\(.)/g, '$1');

export function parseIlp(text) {
  return text.split('\n').map(l => l.replace(/\r$/, '')).filter(l => l.trim()).map((l, n) => {
    const parts = splitUnescaped(l, ' ');
    if (parts.length < 2) { throw Object.assign(new Error(`error in line ${n + 1}: no fields`), { line: n + 1 }); }
    const [head, ...sym] = splitUnescaped(parts[0], ',');
    const tags = Object.fromEntries(sym.map(x => { const [k, ...v] = splitUnescaped(x, '='); return [unesc(k), unesc(v.join('='))]; }));
    const fields = Object.fromEntries(splitUnescaped(parts[1], ',').map(x => {
      const i = x.indexOf('=');
      const k = x.slice(0, i), v = x.slice(i + 1);
      if (v.startsWith('"')) { return [k, { type: 'STRING', v: v.slice(1, -1).replace(/\\(.)/g, '$1') }]; }
      if (/^-?\d+i$/.test(v)) { return [k, { type: 'LONG', v: Number(v.slice(0, -1)) }]; }
      if (v === 't' || v === 'f' || v === 'true' || v === 'false') { return [k, { type: 'BOOLEAN', v: v[0] === 't' }]; }
      const f = Number(v);
      if (Number.isNaN(f) && v !== 'NaN') { throw Object.assign(new Error(`error in line ${n + 1}: invalid field value ${v}`), { line: n + 1 }); }
      return [k, { type: 'DOUBLE', v: f }];
    }));
    const ts = parts[2] ? Number(BigInt(parts[2]) / 1000000n) : Date.now();
    return { table: unesc(head), tags, fields, ts, n: n + 1 };
  });
}
