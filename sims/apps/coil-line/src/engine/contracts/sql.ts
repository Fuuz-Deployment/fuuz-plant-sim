/*
 * Split a SQL file into statements. Strips `--` comments first (a comment may contain `;`), then
 * splits on `;` at end of statement. Good enough for our own DDL files, which never put `;` or
 * `--` inside string literals. Shared by the DDL test, the collector and the harness so every
 * component applies contracts/questdb.sql the same way.
 */
export function splitSql(text: string): string[] {
  return text
    .split('\n')
    .map(l => { const i = l.indexOf('--'); return i === -1 ? l : l.slice(0, i); })
    .join('\n')
    .split(';')
    .map(s => s.trim())
    .filter(Boolean);
}
