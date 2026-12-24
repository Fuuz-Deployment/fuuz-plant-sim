/*
 * Basis function modules: connection test, system info, generic table read, function interface,
 * and the LUW end (BAPI_TRANSACTION_COMMIT / ROLLBACK).
 */
import os from 'node:os';
import { STRUCTS, outLen, tableDef } from '../ddic.ts';
import type { Field, Row, TableName, Value } from '../ddic.ts';
import { abapException, msg, ret2, toRfc } from '../abap.ts';
import { compileWhere } from '../where.ts';
import type { Predicate } from '../where.ts';
import { fm } from './define.ts';
import type { FunctionSpec } from './define.ts';

const fmtCell = (f: Field, v: Value | undefined): string => {
  const L = outLen(f);
  if (f.type === 'P') { const n = +(v as number) || 0; const s = Math.abs(n).toFixed(f.dec) + (n < 0 ? '-' : ' '); return s.padStart(L).slice(-L); }
  if (f.type === 'I') { return String(Math.trunc(+(v as number) || 0)).padStart(L).slice(-L); }
  return String(toRfc(f, v)).padEnd(L).slice(0, L);
};

const FUNCTIONS: FunctionSpec[] = [
  fm({
    name: 'RFC_PING', text: 'Connection test (no parameters)',
    params: [],
    fn: () => ({})
  }),
  fm({
    name: 'STFC_CONNECTION', text: 'Connection test: echoes the request text',
    params: [
      { name: 'REQUTEXT', dir: 'I', type: 'C 255', text: 'Request text' },
      { name: 'ECHOTEXT', dir: 'E', type: 'C 255', text: 'Echo of REQUTEXT' },
      { name: 'RESPTEXT', dir: 'E', type: 'C 255', text: 'System, client, user, time' }
    ],
    fn: ({ p, conn, settings, now }) => ({
      ECHOTEXT: p.REQUTEXT,
      RESPTEXT: `SAP R/3 Rel. 701   Sysid: ${settings.sid}      Date: ${now.toISOString().slice(0, 10).replace(/-/g, '')}   Time: ${now.toTimeString().slice(0, 8).replace(/:/g, '')}   Logon_Data: ${conn.client}/${conn.user}/${conn.lang}`
    })
  }),
  fm({
    name: 'RFC_SYSTEM_INFO', text: 'System information (RFCSI)',
    params: [
      { name: 'RFCSI_EXPORT', dir: 'E', struct: 'RFCSI' },
      { name: 'CURRENT_RESOURCES', dir: 'E', type: 'I 10' },
      { name: 'MAXIMAL_RESOURCES', dir: 'E', type: 'I 10' },
      { name: 'RECOMMENDED_DELAY', dir: 'E', type: 'I 10' }
    ],
    fn: ({ settings, sys }) => {
      const host = String(settings['host'] || os.hostname()).slice(0, 8);
      const tz = -new Date().getTimezoneOffset() * 60;
      return {
        RFCSI_EXPORT: {
          RFCPROTO: '011', RFCCHARTYP: '4103', RFCINTTYP: 'LIT', RFCFLOTYP: 'IE3', RFCDEST: `${host}_${settings.sid}_${settings.sysnr}`,
          RFCHOST: host, RFCSYSID: settings.sid, RFCDATABS: settings.sid, RFCDBHOST: settings.dbHost || host, RFCDBSYS: 'ORACLE',
          RFCSAPRL: '701', RFCMACH: '  390', RFCOPSYS: 'Linux', RFCTZONE: String(tz).padStart(6), RFCDAYST: '',
          RFCIPADDR: settings.ip || '', RFCKERNRL: '753', RFCHOST2: settings.host || os.hostname(), RFCSI_RESV: '', RFCIPV6ADDR: ''
        },
        CURRENT_RESOURCES: Math.max(0, 20 - sys.connections.size), MAXIMAL_RESOURCES: 20, RECOMMENDED_DELAY: 0
      };
    }
  }),
  fm({
    name: 'RFC_GET_FUNCTION_INTERFACE', text: 'Parameters of a function module',
    params: [
      { name: 'FUNCNAME', dir: 'I', type: 'C 30' },
      { name: 'LANGUAGE', dir: 'I', type: 'C 1', optional: true },
      { name: 'NONE_UNICODE_LENGTH', dir: 'I', type: 'C 1', optional: true },
      { name: 'REMOTE_CALL', dir: 'E', type: 'C 1' },
      { name: 'UPDATE_TASK', dir: 'E', type: 'C 1' },
      { name: 'REMOTE_BASXML_SUPPORTED', dir: 'E', type: 'C 1' },
      { name: 'PARAMS', dir: 'T', struct: 'RFC_FUNINT' }
    ],
    exceptions: ['FU_NOT_FOUND', 'NAMETAB_FAULT'],
    fn: ({ p, sys }) => {
      const d = sys.functions[String(p.FUNCNAME).toUpperCase()];
      if (!d) { throw abapException('FU_NOT_FOUND', msg('E', 'FL', '046', 'Function module &1 not found', p.FUNCNAME)); }
      const cls: Readonly<Record<string, string>> = { I: 'I', E: 'E', C: 'C', T: 'T' };
      const rows: Record<string, Value>[] = d.params.map((x, i) => ({
        PARAMCLASS: cls[x.dir]!, PARAMETER: x.name, TABNAME: x.struct || '', FIELDNAME: '', EXID: x.struct ? (x.dir === 'T' ? 'h' : 'u') : x.field.type,
        POSITION: i + 1, OFFSET: 0, INTLENGTH: x.struct ? STRUCTS[x.struct].reduce((a, f) => a + outLen(f), 0) : x.field.len, DECIMALS: x.field?.dec || 0,
        DEFAULT: x.default !== undefined ? `'${x.default}'` : '', PARAMTEXT: x.text || '', OPTIONAL: x.optional ? 'X' : ''
      }));
      for (const e of d.exceptions || []) { rows.push({ PARAMCLASS: 'X', PARAMETER: e }); }
      return { REMOTE_CALL: 'R', UPDATE_TASK: '', REMOTE_BASXML_SUPPORTED: '', PARAMS: rows };
    }
  }),
  fm({
    name: 'RFC_READ_TABLE', text: 'Read rows of a database table',
    params: [
      { name: 'QUERY_TABLE', dir: 'I', type: 'C 30', text: 'Table name' },
      { name: 'DELIMITER', dir: 'I', type: 'C 1', default: '', text: 'Field separator in DATA-WA' },
      { name: 'NO_DATA', dir: 'I', type: 'C 1', default: '', text: 'X = only the field list' },
      { name: 'ROWSKIPS', dir: 'I', type: 'I 10', default: 0 },
      { name: 'ROWCOUNT', dir: 'I', type: 'I 10', default: 0 },
      { name: 'OPTIONS', dir: 'T', struct: 'RFC_DB_OPT', text: 'WHERE clause, 72 characters per line' },
      { name: 'FIELDS', dir: 'T', struct: 'RFC_DB_FLD', text: 'Fields to read (empty = all); offsets and lengths come back' },
      { name: 'DATA', dir: 'T', struct: 'TAB512', text: 'Rows, fixed width' }
    ],
    exceptions: ['TABLE_NOT_AVAILABLE', 'TABLE_WITHOUT_DATA', 'OPTION_NOT_VALID', 'FIELD_NOT_VALID', 'NOT_AUTHORIZED', 'DATA_BUFFER_EXCEEDED'],
    fn: ({ p, luw }) => {
      const tab = String(p.QUERY_TABLE).toUpperCase();
      const def = tableDef(tab);
      if (!def) { throw abapException('TABLE_NOT_AVAILABLE'); }
      const byName: Readonly<Record<string, Field>> = Object.fromEntries(def.fields.map(f => [f.name, f]));
      const want = p.FIELDS.length ? p.FIELDS.map(r => String(r.FIELDNAME).toUpperCase()) : def.fields.map(f => f.name);
      for (const n of want) { if (!byName[n]) { throw abapException('FIELD_NOT_VALID'); } }
      const delim = p.DELIMITER || '';
      let off = 0;
      const fields = want.map(n => { const f = byName[n]!; const L = outLen(f); const r = { FIELDNAME: n, OFFSET: String(off).padStart(6, '0'), LENGTH: String(L).padStart(6, '0'), TYPE: f.type, FIELDTEXT: f.text }; off += L + delim.length; return r; });
      const width = off - delim.length;
      if (width > 512) { throw abapException('DATA_BUFFER_EXCEEDED'); }
      if (p.NO_DATA === 'X') { return { FIELDS: fields, OPTIONS: p.OPTIONS, DATA: [] }; }
      let pred: Predicate;
      try { pred = compileWhere(p.OPTIONS.map(o => o.TEXT).join(' '), def.fields); } catch { throw abapException('OPTION_NOT_VALID'); }
      let rows: readonly Row[] = luw.select(tab as TableName, pred);
      rows = rows.slice(Math.max(0, p.ROWSKIPS));
      if (p.ROWCOUNT > 0) { rows = rows.slice(0, p.ROWCOUNT); }
      const data = rows.map(r => ({ WA: want.map(n => fmtCell(byName[n]!, r[n])).join(delim) }));
      return { FIELDS: fields, OPTIONS: p.OPTIONS, DATA: data };
    }
  }),
  fm({
    name: 'BAPI_TRANSACTION_COMMIT', text: 'Commit the LUW: post every BAPI change made on this connection',
    params: [
      { name: 'WAIT', dir: 'I', type: 'C 1', optional: true, text: 'X = wait for the update task and report its result' },
      { name: 'RETURN', dir: 'E', struct: 'BAPIRET2' }
    ],
    fn: ({ p, sys, conn }) => {
      const m = sys.commit(conn, p.WAIT === 'X');
      return { RETURN: m ? ret2(m) : {} };
    }
  }),
  fm({
    name: 'BAPI_TRANSACTION_ROLLBACK', text: 'Discard every BAPI change made on this connection since the last commit',
    params: [
      { name: 'RETURN', dir: 'E', struct: 'BAPIRET2' }
    ],
    fn: ({ sys, conn }) => { sys.rollback(conn); return { RETURN: {} }; }
  })
];
export default FUNCTIONS;
