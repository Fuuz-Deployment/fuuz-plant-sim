/*
 * edm.ts: OData V2 values. Rows keep canonical JavaScript values; this module turns them into V2 JSON and back.
 *
 *   Edm.String, Edm.Guid      string                      as is
 *   Edm.Decimal               number                      "12.5" (a string, as SAP Gateway sends decimals)
 *   Edm.Double, Int32, Byte   number                      number
 *   Edm.Boolean               boolean                     boolean
 *   Edm.DateTime              ms since epoch (UTC) | null "/Date(1764720000000)/"
 *   Edm.DateTimeOffset        ms since epoch | null       "/Date(1764720000000+0000)/"
 *   Edm.Time                  "PT07H00M00S"               as is
 *
 * Also the error SAP Gateway answers with ({ error: { code, message, innererror: { errordetails } } }) as an
 * exception the engine and the business logic throw.
 */
import crypto from 'node:crypto';

/* a message of an error's errordetails or a write's sap-message header */
export interface Detail { code: string; message: string; target?: string; severity?: string }
export interface ODataErrorOptions { details?: Detail[]; target?: string; headers?: Record<string, string> }

export class ODataError extends Error {
  status: number;
  code: string;
  target: string;
  details: Detail[];
  headers: Record<string, string>;
  /* code: message class and number "M7/021", or a Gateway framework code "/IWBEP/…" */
  constructor(status: number, code: string, message: string, { details = [], target = '', headers = {} }: ODataErrorOptions = {}) {
    super(message);
    this.status = status; this.code = code; this.target = target; this.details = details; this.headers = headers;
  }
}
/* a business error: message class / number, & placeholders filled from args (like an ABAP MESSAGE) */
export function fail(status: number, cls: string, no: string, text: string, ...args: unknown[]): never { throw new ODataError(status, `${cls}/${no}`, fill(text, args)); }
export const fill = (text: string, args: readonly unknown[]): string => args.reduce<string>((t, a, i) => t.replace(`&${i + 1}`, String(a)), text);

export interface ErrorBody {
  error: {
    code: string;
    message: { lang: string; value: string };
    innererror: {
      application: { component_id: string; service_namespace: string; service_id: string; service_version: string };
      transactionid: string; timestamp: string;
      errordetails: Array<{ code: string; message: string; propertyref: string; severity: string; target: string; transition: boolean }>;
    };
  };
}

export function errorBody(e: ODataError, service = ''): ErrorBody {
  const tid = crypto.randomBytes(16).toString('hex').toUpperCase();
  const ts = new Date().toISOString().replace(/[-:T]/g, '').replace(/\..*$/, '') + '.' + String(Date.now() % 1000).padStart(3, '0') + '0000';
  const detail = { code: e.code, message: e.message, propertyref: e.target || '', severity: 'error', target: e.target || '', transition: e.status < 500 };
  return {
    error: {
      code: e.code,
      message: { lang: 'en', value: e.message },
      innererror: {
        application: { component_id: componentOf(service), service_namespace: '/SAP/', service_id: service, service_version: '0001' },
        transactionid: tid, timestamp: ts,
        errordetails: [detail, ...e.details.map(d => ({ code: d.code, message: d.message, propertyref: d.target || '', severity: d.severity || 'error', target: d.target || '', transition: false }))]
      }
    }
  };
}
const componentOf = (s: string) => (/WAREHOUSE|WHSE/.test(s) ? 'SCM-EWM' : /DELIVERY/.test(s) ? 'LE-SHP' : /PRODUCTION|PROD_ORDER|WORK_CENTER/.test(s) ? 'PP' : /MATERIAL|PRODUCT/.test(s) ? 'MM-IM' : '');

/* the message of an answer's Gateway error body (error.message.value), if it has one */
export function errorMessageOf(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') { return undefined; }
  const e = (body as { error?: unknown }).error;
  if (!e || typeof e !== 'object') { return undefined; }
  const m = (e as { message?: unknown }).message;
  if (!m || typeof m !== 'object') { return undefined; }
  const v = (m as { value?: unknown }).value;
  return v === undefined ? undefined : (v as string);
}

export const defaultOf = (type: string): string | number | boolean | null => {
  switch (type) {
    case 'Edm.String': case 'Edm.Guid': return '';
    case 'Edm.Decimal': case 'Edm.Double': case 'Edm.Int32': case 'Edm.Byte': case 'Edm.Int16': case 'Edm.Int64': return 0;
    case 'Edm.Boolean': return false;
    case 'Edm.Time': return 'PT00H00M00S';
    default: return null;
  }
};

const num = (n: unknown) => String(Number(Math.round(Number(n) * 1e6) / 1e6));
/* a canonical value -> V2 JSON */
export function toJson(type: string, v: unknown): unknown {
  if (v === undefined) { v = defaultOf(type); }
  if (v === null) { return type === 'Edm.Guid' ? '00000000-0000-0000-0000-000000000000' : null; }
  switch (type) {
    case 'Edm.Decimal': case 'Edm.Int64': return num(v);
    case 'Edm.DateTime': return `/Date(${String(v)})/`;
    case 'Edm.DateTimeOffset': return `/Date(${String(v)}+0000)/`;
    case 'Edm.Int32': case 'Edm.Byte': case 'Edm.Int16': case 'Edm.Double': return Number(v);
    default: return v;
  }
}

/* what fromJson needs of a property (a $metadata property or a function import parameter) */
export interface PropLike { name: string; type: string; maxLength?: number | undefined }

const bad = (prop: string, v: unknown, type: string) => new ODataError(400, '/IWBEP/CM_MGW_RT/022', `Invalid value '${String(v).slice(0, 60)}' for property '${prop}' of type ${type}`, { target: prop });

/* a JSON request value -> canonical; checks type and MaxLength */
export function fromJson(p: PropLike, v: unknown): unknown {
  if (v === null || v === undefined) { return p.type === 'Edm.String' ? '' : null; }
  switch (p.type) {
    case 'Edm.String': {
      if (typeof v !== 'string') { if (typeof v === 'number') { v = String(v); } else { throw bad(p.name, v, p.type); } }
      const s = v as string;
      if (p.maxLength && s.length > p.maxLength) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/023', `Value '${s.slice(0, 60)}' is longer than the maximum length ${p.maxLength} of property '${p.name}'`, { target: p.name }); }
      return s;
    }
    case 'Edm.Guid': if (typeof v !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) { throw bad(p.name, v, p.type); } return v.toLowerCase();
    case 'Edm.Decimal': case 'Edm.Double': case 'Edm.Int32': case 'Edm.Byte': case 'Edm.Int16': case 'Edm.Int64': {
      const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN);
      if (!Number.isFinite(n)) { throw bad(p.name, v, p.type); }
      if (/Int|Byte/.test(p.type) && !Number.isInteger(n)) { throw bad(p.name, v, p.type); }
      return n;
    }
    case 'Edm.Boolean': if (typeof v !== 'boolean') { throw bad(p.name, v, p.type); } return v;
    case 'Edm.DateTime': case 'Edm.DateTimeOffset': {
      const ms = parseDate(v);
      if (ms === undefined) { throw bad(p.name, v, p.type); }
      return ms;
    }
    case 'Edm.Time': if (typeof v !== 'string' || !/^PT(\d+H)?(\d+M)?(\d+(\.\d+)?S)?$/.test(v)) { throw bad(p.name, v, p.type); } return normTime(v);
    default: return v;
  }
}

/* "/Date(ms)/", "/Date(ms+0000)/", "2026-12-03", "2026-12-03T10:00:00" */
export function parseDate(v: unknown): number | undefined {
  if (typeof v === 'number') { return v; }
  if (typeof v !== 'string') { return undefined; }
  let m = /^\/Date\((-?\d+)([+-]\d{4})?\)\/$/.exec(v);
  if (m) { return +(m[1] as string); }
  m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(v);
  if (m) { return Date.UTC(+(m[1] as string), +(m[2] as string) - 1, +(m[3] as string), +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)); }
  return undefined;
}
/* "PT7H" -> "PT07H00M00S"; t is a valid Edm.Time (fromJson and the $filter tokenizer check it first) */
export const normTime = (t: string): string => {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.\d+)?S)?$/.exec(t) as RegExpExecArray;
  const p = (x: string | undefined) => String(+(x || 0)).padStart(2, '0');
  return `PT${p(m[1])}H${p(m[2])}M${p(m[3])}S`;
};

/* ABAP-ish helpers for the seed and the logic */
export const dayMs = (yyyymmdd: unknown): number | null => {
  if (!yyyymmdd || /^0+$/.test(String(yyyymmdd))) { return null; }
  const s = String(yyyymmdd);
  return Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
};
export const ptTime = (hhmmss: unknown): string => {
  const s = typeof hhmmss === 'string' ? hhmmss : '';
  return s && s.length >= 6 ? `PT${s.slice(0, 2)}H${s.slice(2, 4)}M${s.slice(4, 6)}S` : 'PT00H00M00S';
};
export const todayMs = (now = Date.now()): number => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
export const nowTime = (now = Date.now()): string => { const d = new Date(now); const p = (n: number) => String(n).padStart(2, '0'); return `PT${p(d.getUTCHours())}H${p(d.getUTCMinutes())}M${p(d.getUTCSeconds())}S`; };
export const stamp14 = (now = Date.now()): string => new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
/* ALPHA conversion out: numeric keys lose their leading zeros, as Gateway shows them */
export const alpha = (v: unknown): string => { const s = String(v ?? ''); return /^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, '') : s; };
export const r3 = (n: number): number => Math.round(n * 1000) / 1000;
export const pad = (n: unknown, len: number): string => String(n).padStart(len, '0');
export const uuid = (): string => crypto.randomUUID();
