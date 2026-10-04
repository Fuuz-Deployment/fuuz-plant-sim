/*
 * points.mjs — the ONE place that turns OPC UA samples and ring records into QuestDB rows.
 *
 * Rows are built as questdb-driver `write` points first:
 *     { measurement, tags: {k: string}, fields: {k: number|string|boolean}, timestamp: <epoch ms> }
 * and only then serialised to ILP text (toIlp). Phase F's edge flow (agent G) lifts this module and
 * sends the same points through the gateway's questdb driver (`write` with precision 'ms'), or the
 * ILP text through `writeRaw` — see the TYPE NOTE below for why the second is the safe default.
 *
 * Pure: no I/O, no globals, no node-opcua. Everything here is unit-tested in test/points.test.mjs.
 *
 * CONVENTIONS (contracts/questdb.sql, namespace.md, data-classes.md, plc-interface.md)
 *   - tags  = SYMBOL columns (hierarchy codes, path, src, enum-like columns). Always strings.
 *   - fields = every other column. Omitted when null/undefined (QuestDB stores null).
 *   - timestamp = source time (OPC UA sourceTimestamp, or the record's occurredAt), epoch ms.
 *   - TIMESTAMP-typed FIELDS (rt, window_start …) are carried as integer EPOCH MICROSECONDS.
 *   - q = OPC UA StatusCode as a SIGNED 32-bit integer (contract): good 0..0x3FFFFFFF,
 *     uncertain >= 0x40000000, bad < 0.
 *
 * TYPE NOTE (verified on QuestDB 10.0.1, see collector/README.md § ILP typing):
 *   ILP refuses a FLOAT into an INT, LONG, TIMESTAMP, BOOLEAN or VARCHAR column ("cast error from
 *   protocol type: FLOAT to column type: INT"), and a STRING into a TIMESTAMP column. A plain JS
 *   number carries no int/float distinction, so the driver's `write` is only safe for these tables if
 *   it sends integer-valued numbers as ILP integers (`5i`). That is unverified (Phase F). toIlp()
 *   below does not guess: it types every field from COLUMN_TYPES, which mirrors the DDL.
 */

/* ── column types of every contract table (mirror of contracts/questdb.sql) ───────────────────
   Only non-designated, non-SYMBOL columns matter for ILP typing. 'double' | 'int' | 'long' |
   'timestamp' | 'boolean' | 'varchar'. test/points.test.mjs checks this table against the DDL. */
export const COLUMN_TYPES = {
  signal_raw: { v: 'double', vs: 'varchar', q: 'int', rt: 'timestamp' },
  machine_state: { uow: 'varchar', job: 'varchar', rt: 'timestamp' },
  production_event: {
    event_id: 'varchar', uow: 'varchar', job: 'varchar', seq: 'int', qty: 'double', length_m: 'double',
    weight_kg: 'double', good: 'boolean', detail: 'varchar', rt: 'timestamp'
  },
  alarm_event: { severity: 'int', active: 'boolean', text: 'varchar', event_id: 'varchar', rt: 'timestamp' },
  quality_measure: {
    value: 'double', target: 'double', lsl: 'double', usl: 'double', in_spec: 'boolean',
    uow: 'varchar', job: 'varchar', rt: 'timestamp'
  },
  plc_fact: { seq: 'long', fact_id: 'varchar', payload: 'varchar', rt: 'timestamp' },
  plc_command: { seq: 'long', code: 'varchar', payload: 'varchar', message: 'varchar', rt: 'timestamp' },
  asset_health: {
    value: 'double', score: 'double', rul_h: 'double', confidence: 'double', detail: 'varchar', run_id: 'varchar'
  },
  sync_state: {
    window_start: 'timestamp', window_end: 'timestamp', rows: 'long', ok: 'boolean', message: 'varchar', run_id: 'varchar'
  },
  sim_truth: {
    truth_id: 'varchar', p_ts: 'timestamp', f_ts: 'timestamp', cleared_ts: 'timestamp', affected: 'varchar'
  }
};

/* SYMBOL columns per table (sent as ILP tags). Also checked against the DDL by the tests. */
export const SYMBOL_COLUMNS = {
  signal_raw: ['site', 'area', 'line', 'workunit', 'module', 'signal', 'path', 'src'],
  machine_state: ['site', 'area', 'line', 'workunit', 'state', 'prev_state', 'reason', 'src'],
  production_event: ['site', 'area', 'line', 'workunit', 'kind', 'scrap_reason', 'src'],
  alarm_event: ['site', 'area', 'line', 'workunit', 'module', 'code', 'src'],
  quality_measure: ['site', 'area', 'line', 'workunit', 'characteristic', 'src'],
  plc_fact: ['workunit', 'type', 'src'],
  plc_command: ['workunit', 'type', 'result'],
  asset_health: ['site', 'area', 'line', 'workunit', 'module', 'indicator', 'status', 'failure_mode'],
  sync_state: ['stream'],
  sim_truth: ['site', 'area', 'line', 'workunit', 'module', 'failure_mode', 'injected_by', 'src']
};

/* Status-code classes on the SIGNED int the contract stores. */
export const toSignedStatus = code => (Number(code) | 0);
export const qualityClass = q => (q < 0 ? 'bad' : q >= 0x40000000 ? 'uncertain' : 'good');

const toMs = t => {
  if (t === null || t === undefined) { return null; }
  if (t instanceof Date) { return t.getTime(); }
  if (typeof t === 'number') { return t; }
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? null : ms;
};
/* Integer epoch microseconds for TIMESTAMP-typed fields. */
export const toMicros = t => { const ms = toMs(t); return ms === null ? null : Math.round(ms * 1000); };

const str = v => (v === null || v === undefined ? undefined : String(v));
const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
const bool = v => (v === null || v === undefined ? undefined : !!v);
const json = v => (v === null || v === undefined ? undefined : typeof v === 'string' ? v : JSON.stringify(v));

/* Drop undefined/null so the driver and the ILP writer both see "absent", never "null". */
const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
const point = (measurement, tags, fields, timestamp) => ({ measurement, tags: clean(tags), fields: clean(fields), timestamp });

/* Hierarchy tags of a resolver tag (contracts/lib/resolve.mjs tag list entry). */
const hier = tag => ({ site: tag.site, area: tag.area, line: tag.line, workunit: tag.workunit });

/*
 * signal_raw — one OPC UA sample.
 *   tag     resolver tag-list entry {path, site, area, line, workunit, module, signal, dataType}
 *   sample  {value, statusCode (raw OPC UA, unsigned or signed), sourceTimestamp, serverTimestamp}
 *   opts    {src = 'live', rt = Date.now()}
 */
export function signalPoint(tag, sample, { src = 'live', rt = Date.now() } = {}) {
  const q = toSignedStatus(sample.statusCode ?? 0);
  const ts = toMs(sample.sourceTimestamp) ?? toMs(sample.serverTimestamp) ?? rt;
  const fields = { q, rt: toMicros(rt) };
  const val = sample.value;
  if (tag.dataType === 'String' || typeof val === 'string') {
    fields.vs = val === null || val === undefined ? undefined : String(val);
  } else if (typeof val === 'boolean') {
    fields.v = val ? 1 : 0;
  } else if (typeof val === 'bigint') {
    fields.v = Number(val);
  } else if (val !== null && val !== undefined && Number.isFinite(Number(val))) {
    fields.v = Number(val);
  }
  return point('signal_raw', {
    ...hier(tag), module: tag.module ?? '', signal: tag.signal, path: tag.path, src
  }, fields, ts);
}

/*
 * Event ring record (data-classes.md § Event ring) → one of machine_state / production_event /
 * alarm_event / quality_measure. Returns null for an unknown kind (counted by the caller).
 *   tag = the Events/Ring tag of the WorkUnit (its hierarchy columns are used).
 */
export function eventPoint(tag, ev, { src = 'live', rt = Date.now() } = {}) {
  const d = ev.data || {};
  const ts = toMs(ev.occurredAt);
  const h = hier(tag);
  const rtUs = toMicros(rt);
  switch (ev.kind) {
    case 'state':
      return point('machine_state',
        { ...h, state: str(d.state), prev_state: str(d.prevState), reason: str(d.reason), src },
        { uow: str(d.uow), job: str(d.job), rt: rtUs }, ts);
    case 'production':
      return point('production_event',
        { ...h, kind: str(d.kind), scrap_reason: str(d.scrapReason), src },
        {
          event_id: ev.id, uow: str(d.uow), job: str(d.job), seq: num(d.seq), qty: num(d.qty),
          length_m: num(d.lengthM), weight_kg: num(d.weightKg), good: bool(d.good), detail: json(d.detail), rt: rtUs
        }, ts);
    case 'alarm':
      return point('alarm_event',
        { ...h, module: d.module ?? '', code: str(d.code), src },
        { severity: num(d.severity), active: bool(d.active), text: str(d.text), event_id: ev.id, rt: rtUs }, ts);
    case 'quality':
      return point('quality_measure',
        { ...h, characteristic: str(d.characteristic), src },
        {
          value: num(d.value), target: num(d.target), lsl: num(d.lsl), usl: num(d.usl), in_spec: bool(d.inSpec),
          uow: str(d.uow), job: str(d.job), rt: rtUs
        }, ts);
    default:
      return null;
  }
}

/* Fact ring record (plc-interface.md) → plc_fact. workunit comes from the tag list, not the record. */
export function factPoint(tag, fact, { src = 'live', rt = Date.now() } = {}) {
  return point('plc_fact',
    { workunit: tag.workunit, type: str(fact.type), src },
    { seq: num(fact.seq), fact_id: str(fact.id), payload: json(fact.payload ?? {}), rt: toMicros(rt) },
    toMs(fact.occurredAt));
}

/* ── ILP serialisation ──────────────────────────────────────────────────────────────────────── */
/* Measurement, tag keys/values, field keys: escape \ , space and =. A line break is never legal
   there, so it becomes an escaped space. */
const escName = s => String(s).replace(/[\\, =\n\r]/g, c => (c === '\n' || c === '\r' ? '\\ ' : '\\' + c));
const escTag = escName;
/* String field: escape \ and ", and keep a raw newline as an escaped newline (QuestDB ILP). */
const escStr = s => '"' + String(s).replace(/[\\"]/g, c => '\\' + c).replace(/\r?\n/g, '\\\n') + '"';

function fieldText(type, v) {
  switch (type) {
    case 'int': case 'long': return Math.trunc(Number(v)) + 'i';
    case 'timestamp': return Math.trunc(Number(v)) + 't';            /* micros */
    case 'boolean': return v ? 't' : 'f';
    case 'varchar': return escStr(v);
    case 'double': return String(Number(v));                         /* a bare number is an ILP float */
    default:
      /* unknown table/column: infer like a sane driver would */
      if (typeof v === 'boolean') { return v ? 't' : 'f'; }
      if (typeof v === 'string') { return escStr(v); }
      return String(Number(v));
  }
}

/*
 * One point → one ILP line (no trailing newline). precision of the line timestamp: ms, so POST it
 * to /write?precision=ms. A point without a valid timestamp is refused (returns null): QuestDB
 * would stamp server time and silently misplace the row.
 */
export function pointToIlp(p, columnTypes = COLUMN_TYPES) {
  const ts = toMs(p.timestamp);
  if (ts === null || !Number.isFinite(ts)) { return null; }
  const types = columnTypes[p.measurement] || {};
  let line = escName(p.measurement);
  for (const [k, v] of Object.entries(p.tags || {})) {
    if (v === undefined || v === null) { continue; }
    line += ',' + escName(k) + '=' + escTag(v);
  }
  const f = [];
  for (const [k, v] of Object.entries(p.fields || {})) {
    if (v === undefined || v === null || (typeof v === 'number' && !Number.isFinite(v))) { continue; }
    f.push(escName(k) + '=' + fieldText(types[k], v));
  }
  if (!f.length) { return null; }            /* ILP needs at least one field */
  return line + ' ' + f.join(',') + ' ' + Math.trunc(ts);
}

/* Many points → ILP text (newline-terminated) plus the count of refused points. */
export function toIlp(points, columnTypes = COLUMN_TYPES) {
  const lines = [];
  let refused = 0;
  for (const p of points) {
    const l = pointToIlp(p, columnTypes);
    if (l === null) { refused++; } else { lines.push(l); }
  }
  return { text: lines.length ? lines.join('\n') + '\n' : '', lines: lines.length, refused };
}

/* The questdb driver's `write` payload for the same points (Phase F edge flow). */
export const driverWritePayload = (points, flush = true) => ({ points, precision: 'ms', flush });
