/*
 * ABAP value handling: the simulator keeps rows in an internal form and converts at the RFC
 * boundary the way node-rfc (the gateway's sapRfc driver) does:
 *   C  string, trailing blanks removed            N  digits, zero-padded to the field length
 *   D  'YYYYMMDD' ('00000000' when initial)       T  'HHMMSS' ('000000' when initial)
 *   P  a decimal string with the field's decimals ('0.000')   I  a number
 * and the RFC errors node-rfc raises (name / group / code / key / message).
 */

/* ── errors (node-rfc shapes) ─────────────────────────────────────────────────────────────── */
export const RFC_RC = {
  RFC_OK: 0, RFC_COMMUNICATION_FAILURE: 1, RFC_LOGON_FAILURE: 2, RFC_ABAP_RUNTIME_FAILURE: 3,
  RFC_ABAP_MESSAGE: 4, RFC_ABAP_EXCEPTION: 5, RFC_CLOSED: 6, RFC_CANCELED: 7, RFC_TIMEOUT: 8,
  RFC_NOT_FOUND: 17, RFC_INVALID_PARAMETER: 20, RFC_CONVERSION_FAILURE: 22
};
export const RFC_GROUP = {
  ABAP_APPLICATION_FAILURE: 1, ABAP_RUNTIME_FAILURE: 2, LOGON_FAILURE: 3, COMMUNICATION_FAILURE: 4,
  EXTERNAL_RUNTIME_FAILURE: 5, EXTERNAL_APPLICATION_FAILURE: 6, EXTERNAL_AUTHORIZATION_FAILURE: 7
};

export class RfcError extends Error {
  constructor({ name = 'RfcLibError', group, code, key, message, http = 500, ...rest }) {
    super(message);
    this.rfc = { name, group, code, codeString: Object.keys(RFC_RC).find(k => RFC_RC[k] === code) || String(code), key, message, ...rest };
    this.http = http;
  }
}

/* an ABAP exception raised by the function module (RAISE / MESSAGE ... RAISING) */
export const abapException = (key, msg = null) => new RfcError({
  name: 'ABAPError', group: RFC_GROUP.ABAP_APPLICATION_FAILURE, code: RFC_RC.RFC_ABAP_EXCEPTION, key,
  message: msg ? msg.text : key,
  abapMsgClass: msg?.id || '', abapMsgType: msg?.type || '', abapMsgNumber: msg?.number || '000',
  abapMsgV1: msg?.v?.[0] ?? '', abapMsgV2: msg?.v?.[1] ?? '', abapMsgV3: msg?.v?.[2] ?? '', abapMsgV4: msg?.v?.[3] ?? ''
});
/* MESSAGE type E, A or X without RAISING inside a remote-enabled function: the session ends (LUW rolled back,
   locks released, connection closed) and the caller gets the T100 message, RFC_ABAP_MESSAGE */
export const abapMessage = m => new RfcError({
  name: 'ABAPError', group: RFC_GROUP.ABAP_RUNTIME_FAILURE, code: RFC_RC.RFC_ABAP_MESSAGE, key: m.text, message: m.text,
  abapMsgClass: m.id || '', abapMsgType: m.type || 'E', abapMsgNumber: String(m.number ?? '000').padStart(3, '0'),
  abapMsgV1: m.v?.[0] ?? '', abapMsgV2: m.v?.[1] ?? '', abapMsgV3: m.v?.[2] ?? '', abapMsgV4: m.v?.[3] ?? ''
});
/* a short dump in the called function (the caller sees SYSTEM_FAILURE) */
export const abapRuntime = (key, message) => new RfcError({ name: 'ABAPError', group: RFC_GROUP.ABAP_RUNTIME_FAILURE, code: RFC_RC.RFC_ABAP_RUNTIME_FAILURE, key, message });
export const logonFailure = message => new RfcError({ group: RFC_GROUP.LOGON_FAILURE, code: RFC_RC.RFC_LOGON_FAILURE, key: 'RFC_LOGON_FAILURE', message, http: 401 });
export const commFailure = (message, key = 'RFC_COMMUNICATION_FAILURE') => new RfcError({ group: RFC_GROUP.COMMUNICATION_FAILURE, code: RFC_RC.RFC_COMMUNICATION_FAILURE, key, message, http: 503 });
export const invalidParameter = message => new RfcError({ group: RFC_GROUP.EXTERNAL_RUNTIME_FAILURE, code: RFC_RC.RFC_INVALID_PARAMETER, key: 'RFC_INVALID_PARAMETER', message, http: 400 });
export const conversionFailure = message => new RfcError({ group: RFC_GROUP.EXTERNAL_RUNTIME_FAILURE, code: RFC_RC.RFC_CONVERSION_FAILURE, key: 'RFC_CONVERSION_FAILURE', message, http: 400 });

/* ── values ───────────────────────────────────────────────────────────────────────────────── */
export const initial = f => {
  switch (f.type) {
    case 'N': return '0'.repeat(f.len);
    case 'D': return '00000000';
    case 'T': return '000000';
    case 'P': case 'I': return 0;
    default: return '';
  }
};
export const isInitial = (f, v) => v === undefined || v === null || v === initial(f) || (f.type === 'C' && String(v).trim() === '') || (f.type === 'P' && +v === 0);

const round = (n, dec) => Math.round(n * 10 ** dec) / 10 ** dec;

/* internal value -> what node-rfc hands back */
export function toRfc(f, v) {
  if (v === undefined || v === null) { v = initial(f); }
  switch (f.type) {
    case 'C': return String(v).replace(/\s+$/, '');
    case 'P': return round(+v || 0, f.dec).toFixed(f.dec);
    case 'I': return Math.trunc(+v || 0);
    default: return String(v);
  }
}

/* what a caller passed -> internal value; throws the conversion errors node-rfc / the RFC library raise */
export function fromRfc(f, v, where) {
  const fail = why => { throw conversionFailure(`${where}: ${why}`); };
  if (v === undefined || v === null) { return initial(f); }
  switch (f.type) {
    case 'C': case 'X': {
      if (typeof v !== 'string') { fail(`Char expected (RFCTYPE_CHAR ${f.len}), got ${typeof v}`); }
      if (v.length > f.len) { fail(`value '${v.slice(0, 40)}' exceeds the field length ${f.len}`); }
      return v.replace(/\s+$/, '');
    }
    case 'N': {
      if (typeof v !== 'string') { fail(`Char expected (RFCTYPE_NUM ${f.len}), got ${typeof v}`); }
      if (v === '') { return initial(f); }
      if (!/^\d+$/.test(v)) { fail(`NUMC value '${v}' contains non-digits`); }
      if (v.length > f.len) { fail(`NUMC value '${v}' exceeds the field length ${f.len}`); }
      return v.padStart(f.len, '0');
    }
    case 'D': {
      if (typeof v !== 'string') { fail('Date string YYYYMMDD expected'); }
      if (v === '' || v === '00000000') { return '00000000'; }
      if (!/^\d{8}$/.test(v)) { fail(`Date '${v}' is not YYYYMMDD`); }
      return v;
    }
    case 'T': {
      if (typeof v !== 'string') { fail('Time string HHMMSS expected'); }
      if (v === '' || v === '000000') { return '000000'; }
      if (!/^\d{6}$/.test(v)) { fail(`Time '${v}' is not HHMMSS`); }
      return v;
    }
    case 'P': {
      if (typeof v !== 'number' && typeof v !== 'string') { fail('Number or numeric string expected (RFCTYPE_BCD)'); }
      const s = String(v).trim();
      if (s === '') { return 0; }
      if (!/^-?\d*(\.\d*)?$/.test(s) || s === '-' || s === '.') { fail(`'${s}' is not a number (RFCTYPE_BCD ${f.len},${f.dec})`); }
      const n = +s;
      if (Math.abs(n) >= 10 ** (f.len - f.dec)) { fail(`${s} overflows RFCTYPE_BCD ${f.len},${f.dec}`); }
      return round(n, f.dec);
    }
    case 'I': {
      if (typeof v !== 'number' || !Number.isInteger(v)) { fail('Integer expected (RFCTYPE_INT)'); }
      return v;
    }
    default: return v;
  }
}

/* ── ALPHA conversion, dates ─────────────────────────────────────────────────────────────── */
/* numeric keys are stored with leading zeros (material 18, order 12, customer/sales doc 10) */
export const alpha = (v, len) => { const s = String(v ?? '').trim(); return /^\d+$/.test(s) && s.length <= len ? s.padStart(len, '0') : s.toUpperCase(); };
export const alphaOut = v => String(v ?? '').replace(/^0+(?=\d)/, '');
export const matnr = v => alpha(v, 18);
export const aufnr = v => alpha(v, 12);

export const pad = (v, n) => String(v).padStart(n, '0');
export const today = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}`;
export const nowTime = (d = new Date()) => `${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}`;
export const dateToJs = s => new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
export const addDays = (s, n) => { const d = dateToJs(s); d.setDate(d.getDate() + n); return today(d); };
export const extDate = s => (s && s !== '00000000' ? `${s.slice(4, 6)}/${s.slice(6, 8)}/${s.slice(0, 4)}` : '');   /* user format MM/DD/YYYY */
export const extQty = (n, dec = 3) => (+n || 0).toFixed(dec);

/* ── messages (BAPIRET2 family) ──────────────────────────────────────────────────────────── */
/*
 * msg(type, id, number, text, v1..v4): '&1'..'&4' and '&' in the text take the variables.
 * Message classes and numbers follow ECC conventions as best known; integrations should key on TYPE
 * (E / A = failed) and treat the class / number as informative.
 */
export function msg(type, id, number, text, ...v) {
  let i = 0;
  const vars = v.map(x => (x === undefined || x === null ? '' : String(x)));
  const out = text.replace(/&(\d)?/g, (_, n) => (n ? vars[+n - 1] ?? '' : vars[i++] ?? ''));
  return { type, id, number: pad(number, 3), text: out, v: vars };
}
export const ret2 = (m, extra = {}) => m ? ({ TYPE: m.type, ID: m.id, NUMBER: m.number, MESSAGE: m.text, MESSAGE_V1: m.v[0] || '', MESSAGE_V2: m.v[1] || '', MESSAGE_V3: m.v[2] || '', MESSAGE_V4: m.v[3] || '', ...extra }) : {};
export const ret1 = m => (m ? { TYPE: m.type, ID: m.id, NUMBER: m.number, MESSAGE: m.text, MESSAGE_V1: m.v[0] || '', MESSAGE_V2: m.v[1] || '', MESSAGE_V3: m.v[2] || '', MESSAGE_V4: m.v[3] || '' } : {});
/* the old BAPIRETURN: CODE is class + number run together */
export const retOld = m => (m ? { TYPE: m.type, CODE: `${m.id}${m.number}`.slice(0, 5), MESSAGE: m.text, MESSAGE_V1: m.v[0] || '', MESSAGE_V2: m.v[1] || '', MESSAGE_V3: m.v[2] || '', MESSAGE_V4: m.v[3] || '' } : {});
export const isError = r => r && (r.TYPE === 'E' || r.TYPE === 'A');

/* an error a BAPI collects into RETURN instead of raising */
export class BapiError extends Error {
  constructor(m, extra = {}) { super(m.text); this.m = m; this.extra = extra; }
}
export const fail = (...a) => { throw new BapiError(msg('E', ...a)); };

/* SELECT-OPTIONS style range tables: [{ SIGN, OPTION, LOW, HIGH }] */
export function inRanges(value, ranges, lowKey = 'LOW', highKey = 'HIGH') {
  if (!ranges || !ranges.length) { return true; }
  const test = r => {
    const lo = r[lowKey] ?? '', hi = r[highKey] ?? '';
    switch ((r.OPTION || 'EQ').toUpperCase()) {
      case 'EQ': return value === lo;
      case 'NE': return value !== lo;
      case 'BT': return value >= lo && value <= hi;
      case 'NB': return !(value >= lo && value <= hi);
      case 'GT': return value > lo;
      case 'GE': return value >= lo;
      case 'LT': return value < lo;
      case 'LE': return value <= lo;
      case 'CP': return new RegExp('^' + lo.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\+/g, '.') + '$').test(value);
      case 'NP': return !new RegExp('^' + lo.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$').test(value);
      default: return false;
    }
  };
  const inc = ranges.filter(r => (r.SIGN || 'I') === 'I'), exc = ranges.filter(r => r.SIGN === 'E');
  return (!inc.length || inc.some(test)) && !exc.some(test);
}
