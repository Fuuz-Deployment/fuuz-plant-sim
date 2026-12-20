/*
 * InfluxDB line protocol:
 *   table,tag=value,tag=value field=1.5,field2="text",count=3i 1764547200000000000
 * Tags (the identity of a row) escape comma, space and equals with a backslash; string fields are double-quoted; a
 * number without "i" is a float; the timestamp is nanoseconds since the epoch (written here as epoch ms followed by
 * six zeros). Which columns are tags and which are fields: src/schema.mjs (LAYOUT).
 */

const esc = s => String(s).replace(/[\\, =]/g, c => '\\' + c).replace(/\n/g, ' ');
const str = s => '"' + String(s).replace(/[\\"]/g, c => '\\' + c).replace(/\n/g, ' ') + '"';
const num = v => String(v);

/* one line; tags with null / undefined / '' values and fields with null / undefined values are left out */
export function line(table, tags, fields, tsMs) {
  const tg = Object.entries(tags).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => `${k}=${esc(v)}`);
  const fl = Object.entries(fields).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => {
    if (typeof v === 'string') { return `${k}=${str(v)}`; }
    if (typeof v === 'boolean') { return `${k}=${v ? 't' : 'f'}`; }
    if (typeof v === 'object' && v.int !== undefined) { return `${k}=${Math.trunc(v.int)}i`; }
    return `${k}=${num(v)}`;
  });
  return `${esc(table)}${tg.length ? ',' + tg.join(',') : ''} ${fl.join(',')}${tsMs === undefined ? '' : ' ' + Math.round(tsMs) + '000000'}`;
}

export const historyLine = (r, source) =>
  line('tag_history', { site: r.site, asset: r.asset, tag: r.tag }, { value: r.value, unit: r.unit, quality: r.quality, source }, r.ts);

export const eventLine = (e, source) =>
  line('events', { site: e.site, asset: e.asset, tag: e.tag, kind: e.kind, state: e.state },
    { code: e.code, severity: { int: e.severity }, message: e.message, value: e.value, source }, e.ts);
