/*
 * InfluxDB line protocol (ILP), the way QuestDB ingests it:
 *   table,symbol=value,symbol=value field=1.5,field2="text",count=3i 1764547200000000000
 * Symbols (the tag set) escape comma, space and equals with a backslash; strings are double-quoted; the timestamp is
 * nanoseconds since the epoch (written here as epoch ms followed by six zeros).
 */

const esc = s => String(s).replace(/[\\, =]/g, c => '\\' + c).replace(/\n/g, ' ');
const str = s => '"' + String(s).replace(/[\\"]/g, c => '\\' + c).replace(/\n/g, ' ') + '"';
const num = v => (Number.isInteger(v) ? String(v) : String(v));

/* one ILP line; symbols and fields with null / undefined / '' values are left out */
export function line(table, symbols, fields, tsMs) {
  const sym = Object.entries(symbols).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => `${k}=${esc(v)}`);
  const fl = Object.entries(fields).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => {
    if (typeof v === 'string') { return `${k}=${str(v)}`; }
    if (typeof v === 'boolean') { return `${k}=${v ? 't' : 'f'}`; }
    if (typeof v === 'object' && v.int !== undefined) { return `${k}=${Math.trunc(v.int)}i`; }
    return `${k}=${num(v)}`;
  });
  return `${esc(table)}${sym.length ? ',' + sym.join(',') : ''} ${fl.join(',')}${tsMs === undefined ? '' : ' ' + Math.round(tsMs) + '000000'}`;
}

export const historyLine = (r, source) =>
  line('tag_history', { site: r.site, asset: r.asset, tag: r.tag, unit: r.unit, quality: r.quality, source }, { value: r.value }, r.ts);

export const eventLine = (e, source) =>
  line('events', { site: e.site, asset: e.asset, tag: e.tag, kind: e.kind, state: e.state, code: e.code, source },
    { severity: { int: e.severity }, message: e.message, value: e.value }, e.ts);
