/*
 * ABAP value handling: the simulator keeps rows in an internal form and converts at the RFC
 * boundary the way node-rfc (the gateway's sapRfc driver) does:
 *   C  string, trailing blanks removed            N  digits, zero-padded to the field length
 *   D  'YYYYMMDD' ('00000000' when initial)       T  'HHMMSS' ('000000' when initial)
 *   P  a decimal string with the field's decimals ('0.000')   I  a number
 * and the RFC errors node-rfc raises (name / group / code / key / message).
 */
import type { Field, Value } from './ddic.ts';

/* ── errors (node-rfc shapes) ─────────────────────────────────────────────────────────────── */
export const RFC_RC = {
  RFC_OK: 0, RFC_COMMUNICATION_FAILURE: 1, RFC_LOGON_FAILURE: 2, RFC_ABAP_RUNTIME_FAILURE: 3,
  RFC_ABAP_MESSAGE: 4, RFC_ABAP_EXCEPTION: 5, RFC_CLOSED: 6, RFC_CANCELED: 7, RFC_TIMEOUT: 8,
  RFC_NOT_FOUND: 17, RFC_INVALID_PARAMETER: 20, RFC_CONVERSION_FAILURE: 22
} as const;
export const RFC_GROUP = {
  ABAP_APPLICATION_FAILURE: 1, ABAP_RUNTIME_FAILURE: 2, LOGON_FAILURE: 3, COMMUNICATION_FAILURE: 4,
  EXTERNAL_RUNTIME_FAILURE: 5, EXTERNAL_APPLICATION_FAILURE: 6, EXTERNAL_AUTHORIZATION_FAILURE: 7
} as const;

/* the ABAP message fields of an error (T100 class, type, number, variables) */
export interface AbapMsgFields {
  abapMsgClass?: string;
  abapMsgType?: string;
  abapMsgNumber?: string;
  abapMsgV1?: string;
  abapMsgV2?: string;
  abapMsgV3?: string;
  abapMsgV4?: string;
}
/* what callers get as { error } (node-rfc's RfcLibError / ABAPError) */
export interface RfcInfo extends AbapMsgFields {
  name: string;
  group: number | undefined;
  code: number;
  codeString: string;
  key: string;
  message: string;
  /* set by the JSON endpoint when an ABAP message ended its session */
  sessionClosed?: boolean;
}
export interface RfcErrorSpec extends AbapMsgFields {
  name?: string;
  group?: number;
  code: number;
  key: string;
  message: string;
  http?: number;
}

export class RfcError extends Error {
  rfc: RfcInfo;
  http: number;
  constructor({ name = 'RfcLibError', group, code, key, message, http = 500, ...rest }: RfcErrorSpec) {
    super(message);
    this.rfc = { name, group, code, codeString: Object.keys(RFC_RC).find(k => RFC_RC[k as keyof typeof RFC_RC] === code) || String(code), key, message, ...rest };
    this.http = http;
  }
}

/* an ABAP exception raised by the function module (RAISE / MESSAGE ... RAISING) */
export const abapException = (key: string, m: Msg | null = null): RfcError => new RfcError({
  name: 'ABAPError', group: RFC_GROUP.ABAP_APPLICATION_FAILURE, code: RFC_RC.RFC_ABAP_EXCEPTION, key,
  message: m ? m.text : key,
  abapMsgClass: m?.id || '', abapMsgType: m?.type || '', abapMsgNumber: m?.number || '000',
  abapMsgV1: m?.v[0] ?? '', abapMsgV2: m?.v[1] ?? '', abapMsgV3: m?.v[2] ?? '', abapMsgV4: m?.v[3] ?? ''
});
/* MESSAGE type E, A or X without RAISING inside a remote-enabled function: the session ends (LUW rolled back,
   locks released, connection closed) and the caller gets the T100 message, RFC_ABAP_MESSAGE */
export const abapMessage = (m: Msg): RfcError => new RfcError({
  name: 'ABAPError', group: RFC_GROUP.ABAP_RUNTIME_FAILURE, code: RFC_RC.RFC_ABAP_MESSAGE, key: m.text, message: m.text,
  abapMsgClass: m.id || '', abapMsgType: m.type || 'E', abapMsgNumber: String(m.number ?? '000').padStart(3, '0'),
  abapMsgV1: m.v[0] ?? '', abapMsgV2: m.v[1] ?? '', abapMsgV3: m.v[2] ?? '', abapMsgV4: m.v[3] ?? ''
});
/* a short dump in the called function (the caller sees SYSTEM_FAILURE) */
export const abapRuntime = (key: string, message: string): RfcError => new RfcError({ name: 'ABAPError', group: RFC_GROUP.ABAP_RUNTIME_FAILURE, code: RFC_RC.RFC_ABAP_RUNTIME_FAILURE, key, message });
export const logonFailure = (message: string): RfcError => new RfcError({ group: RFC_GROUP.LOGON_FAILURE, code: RFC_RC.RFC_LOGON_FAILURE, key: 'RFC_LOGON_FAILURE', message, http: 401 });
export const commFailure = (message: string, key = 'RFC_COMMUNICATION_FAILURE'): RfcError => new RfcError({ group: RFC_GROUP.COMMUNICATION_FAILURE, code: RFC_RC.RFC_COMMUNICATION_FAILURE, key, message, http: 503 });
export const invalidParameter = (message: string): RfcError => new RfcError({ group: RFC_GROUP.EXTERNAL_RUNTIME_FAILURE, code: RFC_RC.RFC_INVALID_PARAMETER, key: 'RFC_INVALID_PARAMETER', message, http: 400 });
export const conversionFailure = (message: string): RfcError => new RfcError({ group: RFC_GROUP.EXTERNAL_RUNTIME_FAILURE, code: RFC_RC.RFC_CONVERSION_FAILURE, key: 'RFC_CONVERSION_FAILURE', message, http: 400 });

/* ── values ───────────────────────────────────────────────────────────────────────────────── */
export const initial = (f: Field): Value => {
  switch (f.type) {
    case 'N': return '0'.repeat(f.len);
    case 'D': return '00000000';
    case 'T': return '000000';
    case 'P': case 'I': return 0;
    default: return '';
  }
};
export const isInitial = (f: Field, v: unknown): boolean => v === undefined || v === null || v === initial(f) || (f.type === 'C' && String(v).trim() === '') || (f.type === 'P' && +(v as number) === 0);

const round = (n: number, dec: number): number => Math.round(n * 10 ** dec) / 10 ** dec;

/* internal value -> what node-rfc hands back */
export function toRfc(f: Field, v: unknown): Value {
  if (v === undefined || v === null) { v = initial(f); }
  switch (f.type) {
    case 'C': return String(v).replace(/\s+$/, '');
    case 'P': return round(+(v as number) || 0, f.dec).toFixed(f.dec);
    case 'I': return Math.trunc(+(v as number) || 0);
    default: return String(v);
  }
}

/* YYYYMMDD of a day that exists; HHMMSS up to 240000 (midnight at the end of the day) */
const isDay = (s: string): boolean => {
  const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}`;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(iso);
};
const isTime = (s: string): boolean => /^([01]\d|2[0-3])[0-5]\d[0-5]\d$|^240000$/.test(s);

/* what a caller passed -> internal value; throws the conversion errors node-rfc / the RFC library raise */
export function fromRfc(f: Field, v: unknown, where: string): Value {
  function fail(why: string): never { throw conversionFailure(`${where}: ${why}`); }
  if (v === undefined || v === null) { return initial(f); }
  switch (f.type) {
    case 'C': case 'X': {
      if (typeof v !== 'string') { return fail(`Char expected (RFCTYPE_CHAR ${f.len}), got ${typeof v}`); }
      if (v.length > f.len) { fail(`value '${v.slice(0, 40)}' exceeds the field length ${f.len}`); }
      return v.replace(/\s+$/, '');
    }
    case 'N': {
      if (typeof v !== 'string') { return fail(`Char expected (RFCTYPE_NUM ${f.len}), got ${typeof v}`); }
      if (v === '') { return initial(f); }
      if (!/^\d+$/.test(v)) { fail(`NUMC value '${v}' contains non-digits`); }
      if (v.length > f.len) { fail(`NUMC value '${v}' exceeds the field length ${f.len}`); }
      return v.padStart(f.len, '0');
    }
    case 'D': {
      if (typeof v !== 'string') { return fail('Date string YYYYMMDD expected'); }
      if (v === '' || v === '00000000') { return '00000000'; }
      if (!/^\d{8}$/.test(v) || !isDay(v)) { fail(`Date '${v}' is not YYYYMMDD`); }
      return v;
    }
    case 'T': {
      if (typeof v !== 'string') { return fail('Time string HHMMSS expected'); }
      if (v === '' || v === '000000') { return '000000'; }
      if (!isTime(v)) { fail(`Time '${v}' is not HHMMSS`); }
      return v;
    }
    case 'P': {
      if (typeof v !== 'number' && typeof v !== 'string') { return fail('Number or numeric string expected (RFCTYPE_BCD)'); }
      const s = String(v).trim();
      if (s === '') { return 0; }
      if (!/^-?\d*(\.\d*)?$/.test(s) || s === '-' || s === '.') { fail(`'${s}' is not a number (RFCTYPE_BCD ${f.len},${f.dec})`); }
      const n = +s;
      if (Math.abs(n) >= 10 ** (f.len - f.dec)) { fail(`${s} overflows RFCTYPE_BCD ${f.len},${f.dec}`); }
      return round(n, f.dec);
    }
    case 'I': {
      if (typeof v !== 'number' || !Number.isInteger(v)) { return fail('Integer expected (RFCTYPE_INT)'); }
      return v;
    }
    default: return v as Value;
  }
}

/* ── ALPHA conversion, dates ─────────────────────────────────────────────────────────────── */
/* numeric keys are stored with leading zeros (material 18, order 12, customer/sales doc 10) */
export const alpha = (v: unknown, len: number): string => { const s = String(v ?? '').trim(); return /^\d+$/.test(s) && s.length <= len ? s.padStart(len, '0') : s.toUpperCase(); };
export const alphaOut = (v: unknown): string => String(v ?? '').replace(/^0+(?=\d)/, '');
export const matnr = (v: unknown): string => alpha(v, 18);
export const aufnr = (v: unknown): string => alpha(v, 12);

export const pad = (v: unknown, n: number): string => String(v).padStart(n, '0');
export const today = (d = new Date()): string => `${d.getFullYear()}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}`;
export const nowTime = (d = new Date()): string => `${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}`;
export const dateToJs = (s: string): Date => new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
export const addDays = (s: string, n: number): string => { const d = dateToJs(s); d.setDate(d.getDate() + n); return today(d); };
export const extDate = (s: string): string => (s && s !== '00000000' ? `${s.slice(4, 6)}/${s.slice(6, 8)}/${s.slice(0, 4)}` : '');   /* user format MM/DD/YYYY */
export const extQty = (n: unknown, dec = 3): string => (+(n as number) || 0).toFixed(dec);

/* ── messages (BAPIRET2 family) ──────────────────────────────────────────────────────────── */
/* a T100 message: type, class, number (3 digits), text with the variables filled in, the variables */
export interface Msg { type: string; id: string; number: string; text: string; v: string[] }
/* a BAPI RETURN row (BAPIRET2 / BAPIRET1 / BAPIRETURN), or {} for none */
export type ReturnRow = Record<string, Value>;
/*
 * msg(type, id, number, text, v1..v4): '&1'..'&4' and '&' in the text take the variables.
 * Message classes and numbers follow ECC conventions as best known; integrations should key on TYPE
 * (E / A = failed) and treat the class / number as informative.
 */
export function msg(type: string, id: string, number: string | number, text: string, ...v: unknown[]): Msg {
  let i = 0;
  const vars = v.map(x => (x === undefined || x === null ? '' : String(x)));
  const out = text.replace(/&(\d)?/g, (_, n: string | undefined) => (n ? vars[+n - 1] ?? '' : vars[i++] ?? ''));
  return { type, id, number: pad(number, 3), text: out, v: vars };
}
export const ret2 = (m: Msg | null | undefined, extra: ReturnRow = {}): ReturnRow => m ? ({ TYPE: m.type, ID: m.id, NUMBER: m.number, MESSAGE: m.text, MESSAGE_V1: m.v[0] || '', MESSAGE_V2: m.v[1] || '', MESSAGE_V3: m.v[2] || '', MESSAGE_V4: m.v[3] || '', ...extra }) : {};
export const ret1 = (m: Msg | null | undefined): ReturnRow => (m ? { TYPE: m.type, ID: m.id, NUMBER: m.number, MESSAGE: m.text, MESSAGE_V1: m.v[0] || '', MESSAGE_V2: m.v[1] || '', MESSAGE_V3: m.v[2] || '', MESSAGE_V4: m.v[3] || '' } : {});
/* the old BAPIRETURN: CODE is class + number run together */
export const retOld = (m: Msg | null | undefined): ReturnRow => (m ? { TYPE: m.type, CODE: `${m.id}${m.number}`.slice(0, 5), MESSAGE: m.text, MESSAGE_V1: m.v[0] || '', MESSAGE_V2: m.v[1] || '', MESSAGE_V3: m.v[2] || '', MESSAGE_V4: m.v[3] || '' } : {});
export const isError = (r: { TYPE?: unknown } | null | undefined): boolean => !!r && (r.TYPE === 'E' || r.TYPE === 'A');

/* an error a BAPI collects into RETURN instead of raising */
export class BapiError extends Error {
  m: Msg;
  extra: { locked?: boolean };
  constructor(m: Msg, extra: { locked?: boolean } = {}) { super(m.text); this.m = m; this.extra = extra; }
}
export function fail(id: string, number: string | number, text: string, ...v: unknown[]): never { throw new BapiError(msg('E', id, number, text, ...v)); }

/*
 * Pattern match over the whole value: `many` stands for any text, `one` for one character (LIKE: % and _; CP: * and +).
 * On a mismatch only the last `many` takes one character more, so no pattern makes it backtrack exponentially.
 */
export function matches(value: string, pattern: string, many: string, one: string): boolean {
  let v = 0, p = 0, star = -1, from = 0;
  while (v < value.length) {
    if (pattern[p] === many) { star = p++; from = v; } else if (p < pattern.length && (pattern[p] === one || pattern[p] === value[v])) { p++; v++; } else if (star >= 0) { p = star + 1; v = ++from; } else { return false; }
  }
  while (pattern[p] === many) { p++; }
  return p === pattern.length;
}

/* SELECT-OPTIONS style range tables: [{ SIGN, OPTION, LOW, HIGH }] */
export function inRanges(value: string, ranges: readonly Readonly<Record<string, Value>>[] | null | undefined, lowKey = 'LOW', highKey = 'HIGH'): boolean {
  if (!ranges || !ranges.length) { return true; }
  const test = (r: Readonly<Record<string, Value>>): boolean => {
    const lo = r[lowKey] ?? '', hi = r[highKey] ?? '';
    switch (String(r['OPTION'] || 'EQ').toUpperCase()) {
      case 'EQ': return value === lo;
      case 'NE': return value !== lo;
      case 'BT': return value >= lo && value <= hi;
      case 'NB': return !(value >= lo && value <= hi);
      case 'GT': return value > lo;
      case 'GE': return value >= lo;
      case 'LT': return value < lo;
      case 'LE': return value <= lo;
      case 'CP': return matches(value, String(lo), '*', '+');
      case 'NP': return !matches(value, String(lo), '*', '+');
      default: return false;
    }
  };
  const inc = ranges.filter(r => (r['SIGN'] || 'I') === 'I'), exc = ranges.filter(r => r['SIGN'] === 'E');
  return (!inc.length || inc.some(test)) && !exc.some(test);
}
