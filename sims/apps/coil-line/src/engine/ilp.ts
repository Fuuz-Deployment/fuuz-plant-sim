/*
 * ilp.ts — InfluxDB line protocol for QuestDB (ILP over HTTP, POST <QDB_HTTP>/write?precision=ms).
 *
 *  - row builders for every table in contracts/questdb.sql that the sim writes
 *    (signal_raw, machine_state, production_event, alarm_event, quality_measure, plc_fact,
 *     plc_command, sim_truth);
 *  - IlpQueue: the live writer for sim_truth / plc_command. Bounded, retries with backoff, never
 *    throws: a QuestDB that is down costs buffered rows (oldest dropped past the bound), not the sim.
 *  - the deadband rule the collector applies (shouldStore), used by backfill so backfilled and live
 *    history look alike.
 */

import type { TruthRow } from './failures.ts';
import type { CmdRec, EventRec, FactRec } from './machine.ts';
import type { ResolvedTag } from './types.ts';

/* the hierarchy of a machine (Machine, or a test's stand-in) */
export interface Hier { siteCode: string; areaCode: string; lineCode: string; code: string }
type Pair = [string, unknown];
type Field = [string, unknown, string?];

/* tag (symbol) value: escape \ , = space newline */
export const sym = (v: unknown): string => String(v).replace(/[\\,= \n\r]/g, c => (c === '\n' ? '\\n' : (c === '\r' ? '\\r' : '\\' + c)));
/* string field */
export const str = (v: unknown): string => '"' + String(v).replace(/[\\"\n\r]/g, c => (c === '\n' ? '\\n' : (c === '\r' ? '\\r' : '\\' + c))) + '"';
const fnum = (v: number): string | null => (Number.isFinite(v) ? String(v) : null);
const tsu = (ms: number): string => Math.round(ms * 1000) + 't';

/* build "name,tags fields ts" from ordered tag/field lists; nulls are omitted */
export function line(table: string, tags: Pair[], fields: Field[], tsMs: number): string {
  let s = table;
  for (const [k, v] of tags) { if (v !== null && v !== undefined) { s += ',' + k + '=' + sym(v); } }
  let f = '';
  for (const [k, v, type] of fields) {
    if (v === null || v === undefined) { continue; }
    let x: string | null;
    switch (type) {
      case 'd': x = fnum(Number(v)); break;
      case 'i': x = Number.isFinite(Number(v)) ? Math.round(Number(v)) + 'i' : null; break;
      case 'b': x = v ? 't' : 'f'; break;
      case 't': x = Number.isFinite(v) ? tsu(v as number) : null; break;
      default: x = str(v);
    }
    if (x === null) { continue; }
    f += (f ? ',' : '') + k + '=' + x;
  }
  return s + ' ' + f + ' ' + Math.round(tsMs) + '\n';
}

const hier = (m: Hier, extra: Pair[] = []): Pair[] => [['site', m.siteCode], ['area', m.areaCode], ['line', m.lineCode], ['workunit', m.code], ...extra];

export function eventLines(m: Hier, rec: EventRec, src: string, rtMs: number | null): string {
  const t = rec._t, d = rec.data;
  switch (rec.kind) {
    case 'state':
      return line('machine_state', hier(m, [['state', d.state], ['prev_state', d.prevState], ['reason', d.reason], ['src', src]]),
        [['uow', d.uow], ['job', d.job], ['rt', rtMs ?? t, 't']], t);
    case 'production':
      return line('production_event', hier(m, [['kind', d.kind], ['scrap_reason', d.scrapReason], ['src', src]]),
        [['event_id', rec.id], ['uow', d.uow], ['job', d.job], ['seq', d.seq, 'i'], ['qty', d.qty, 'd'], ['length_m', d.lengthM, 'd'], ['weight_kg', d.weightKg, 'd'], ['good', d.good, 'b'], ['detail', d.detail], ['rt', rtMs ?? t, 't']], t);
    case 'alarm':
      return line('alarm_event', hier(m, [['module', d.module ?? ''], ['code', d.code], ['src', src]]),
        [['severity', d.severity, 'i'], ['active', d.active, 'b'], ['text', d.text], ['event_id', rec.id], ['rt', rtMs ?? t, 't']], t);
    case 'quality':
      return line('quality_measure', hier(m, [['characteristic', d.characteristic], ['src', src]]),
        [['value', d.value, 'd'], ['target', d.target, 'd'], ['lsl', d.lsl, 'd'], ['usl', d.usl, 'd'], ['in_spec', d.inSpec, 'b'], ['uow', d.uow], ['job', d.job], ['rt', rtMs ?? t, 't']], t);
  }
  return '';
}
export const eventTable: Record<string, string> = { state: 'machine_state', production: 'production_event', alarm: 'alarm_event', quality: 'quality_measure' };

export const factLine = (m: Hier, rec: FactRec, src: string, rtMs: number | null): string => line('plc_fact', [['workunit', m.code], ['type', rec.type], ['src', src]],
  [['seq', rec.seq, 'i'], ['fact_id', rec.id], ['payload', JSON.stringify(rec.payload)], ['rt', rtMs ?? rec._t, 't']], rec._t);

export const commandLine = (m: Hier, rec: CmdRec, rtMs: number | null): string => line('plc_command', [['workunit', m.code], ['type', rec.type || 'unknown'], ['result', rec.status]],
  [['seq', rec.seq, 'i'], ['code', rec.code], ['payload', JSON.stringify(rec.payload ?? {})], ['message', rec.message], ['rt', rtMs ?? rec._t, 't']], rec._t);

export const truthLine = (row: TruthRow, src: string): string => line('sim_truth', [['site', row.site], ['area', row.area], ['line', row.line], ['workunit', row.workunit], ['module', row.module ?? ''], ['failure_mode', row.failure_mode], ['injected_by', row.injected_by], ['src', src]],
  [['truth_id', row.truth_id], ['p_ts', row.p_ts, 't'], ['f_ts', row.f_ts, 't'], ['cleared_ts', row.cleared_ts, 't'], ['affected', row.affected]], row.ts as number);

/* signal_raw: per-tag constant prefix, then the value part */
export const signalPrefix = (tag: ResolvedTag, src: string): string => 'signal_raw,' + ([['site', tag.site], ['area', tag.area], ['line', tag.line], ['workunit', tag.workunit], ['module', tag.module ?? ''], ['signal', tag.signal], ['path', tag.path], ['src', src]] as Array<[string, string]>).map(([k, v]) => k + '=' + sym(v)).join(',') + ' ';
export function signalValue(v: unknown, q: number, tsMs: number, rtMs: number | null): string | null {
  let f: string;
  if (typeof v === 'string') { f = 'vs=' + str(v); }
  else if (typeof v === 'boolean') { f = 'v=' + (v ? 1 : 0); }
  else if (Number.isFinite(v)) { f = 'v=' + String(v); }
  else { return null; }
  return f + ',q=' + q + 'i,rt=' + (rtMs ?? tsMs) * 1000 + 't ' + tsMs + '\n';
}

/*
 * The collector's exception rule (contracts/questdb.sql: bad samples are stored, never dropped):
 * store a sample when it is the first for the tag, when its quality differs from the last STORED
 * quality (quality edges are always stored), or when its value moved from the last STORED value by
 * MORE than the tag's absolute deadband (strings/booleans and deadband 0: any change).
 */
/* the collector's per-tag memory: has a sample been stored, its quality and value */
export interface DeadbandState { has: Uint8Array; q: Int32Array; v: unknown[] }
export function shouldStore(state: DeadbandState, i: number, v: unknown, q: number, deadband: number): boolean {
  if (!state.has[i]) { return true; }
  if (q !== state.q[i]) { return true; }
  const last = state.v[i];
  if (typeof v === 'number' && typeof last === 'number') { return deadband > 0 ? Math.abs(v - last) > deadband : v !== last; }
  return v !== last;
}
export const newDeadbandState = (n: number): DeadbandState => ({ has: new Uint8Array(n), q: new Int32Array(n), v: new Array<unknown>(n) });
export function markStored(state: DeadbandState, i: number, v: unknown, q: number): void { state.has[i] = 1; state.q[i] = q; state.v[i] = v; }

/* POST a body to /write; throws on non-204 */
export async function postIlp(qdbHttp: string, body: string): Promise<void> {
  const r = await fetch(qdbHttp.replace(/\/$/, '') + '/write?precision=ms', { method: 'POST', body, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (r.status !== 204) { throw new Error('ILP ' + r.status + ': ' + (await r.text()).slice(0, 500)); }
}

export async function execSql(qdbHttp: string, sql: string): Promise<{ error?: string }> {
  const r = await fetch(qdbHttp.replace(/\/$/, '') + '/exec?query=' + encodeURIComponent(sql));
  const j = await r.json() as { error?: string };
  if (j.error) { throw new Error(j.error + ' in: ' + sql.slice(0, 160)); }
  return j;
}

/* Live writer: bounded queue, periodic flush, exponential backoff. Never throws. */
/* why a fetch failed: the cause's code (ECONNREFUSED …) or the message */
const failure = (e: unknown): string => (e as { cause?: { code?: string } }).cause?.code || (e as Error).message;

export class IlpQueue {
  url: string | null;
  max: number;
  lines: string[];
  dropped: number;
  written: number;
  failures: number;
  lastError: string | null;
  backoffMs: number;
  nextTry: number;
  log: (msg: string) => void;
  busy: boolean;
  ready: boolean;
  timer: NodeJS.Timeout | null;
  constructor(qdbHttp: string | null, { maxLines = 20000, flushMs = 1000, log = () => {} }: { maxLines?: number; flushMs?: number; log?: (msg: string) => void } = {}) {
    this.url = qdbHttp;
    this.max = maxLines;
    this.lines = [];
    this.dropped = 0;
    this.written = 0;
    this.failures = 0;
    this.lastError = null;
    this.backoffMs = 0;
    this.nextTry = 0;
    this.log = log;
    this.busy = false;
    /* the owner holds writes until the DDL is in (an ILP write to a missing table would auto-create it
       with the wrong schema and no DEDUP, and CREATE IF NOT EXISTS would never repair it) */
    this.ready = true;
    this.timer = qdbHttp ? setInterval(() => this.flush(), flushMs) : null;
    if (this.timer && this.timer.unref) { this.timer.unref(); }
  }
  push(l: string): void {
    if (!this.url || !l) { return; }
    this.lines.push(l);
    if (this.lines.length > this.max) { const n = this.lines.length - this.max; this.lines.splice(0, n); this.dropped += n; }
  }
  async flush(): Promise<void> {
    if (!this.url || !this.ready || this.busy || !this.lines.length || Date.now() < this.nextTry) { return; }
    this.busy = true;
    const batch = this.lines.splice(0, 5000);
    try {
      await postIlp(this.url, batch.join(''));
      this.written += batch.length;
      this.backoffMs = 0;
      if (this.lastError) { this.log('[ilp] QuestDB reachable again, ' + batch.length + ' buffered rows written'); }
      this.lastError = null;
    } catch (e) {
      this.lines.unshift(...batch);
      if (this.lines.length > this.max) { const n = this.lines.length - this.max; this.lines.splice(0, n); this.dropped += n; }
      this.failures++;
      this.backoffMs = Math.min(30000, Math.max(1000, this.backoffMs * 2));
      this.nextTry = Date.now() + this.backoffMs;
      if (!this.lastError) { this.log('[ilp] QuestDB write failed (' + failure(e) + '); buffering, retry in ' + this.backoffMs + ' ms'); }
      this.lastError = failure(e);
    } finally { this.busy = false; }
  }
  status() { return { url: this.url || null, ddlApplied: !!this.url && this.ready, queued: this.lines.length, written: this.written, dropped: this.dropped, failures: this.failures, lastError: this.lastError }; }
  close(): void { if (this.timer) { clearInterval(this.timer); } }
}
