/*
 * RFC over SOAP, the way an ECC application server's ICF service /sap/bc/soap/rfc answers it:
 *
 *   POST /sap/bc/soap/rfc?sap-client=100          Authorization: Basic …   Content-Type: text/xml
 *   <soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><soap-env:Body>
 *     <urn:BAPI_MATERIAL_GET_DETAIL xmlns:urn="urn:sap-com:document:sap:rfc:functions">
 *       <MATERIAL>100001</MATERIAL><PLANT>1000</PLANT>
 *     </urn:BAPI_MATERIAL_GET_DETAIL>
 *   </soap-env:Body></soap-env:Envelope>
 *
 *   -> <rfc:BAPI_MATERIAL_GET_DETAIL.Response xmlns:rfc="urn:sap-com:document:sap:rfc:functions"> with every
 *      EXPORT, CHANGING and TABLES parameter (structures as child elements, table rows as <item>), or a
 *      SOAP fault (HTTP 500) whose detail names the ABAP exception.
 *
 * Values in XML: CHAR as text, NUMC with leading zeros, dates YYYY-MM-DD (0000-00-00 initial), times HH:MM:SS,
 * packed numbers as decimal text (-1.500), INT as integer text. Requests may also send dates as YYYYMMDD.
 *
 * Sessions: a request without a sap-contextid cookie logs on (Basic auth) and gets a new ABAP session. If the call
 * leaves uncommitted work (a BAPI waiting for BAPI_TRANSACTION_COMMIT) the session stays open and the response sets
 * the sap-contextid cookie: send it back and the next request (the commit) runs in the same LUW. A client that does
 * not send it back starts a new, empty session each time; the abandoned one keeps its locks until it times out
 * (settings.sessionIdleS) and is rolled back, as on a real system. A session with nothing open ends with the
 * response. ?sap-sessioncmd=logoff ends a session.
 *
 * WSDL: GET /sap/bc/soap/wsdl11?services=<FM> (also /sap/bc/soap/wsdl).
 */
import type { IncomingMessage } from 'node:http';
import { XMLParser } from 'fast-xml-parser';
import { RfcError, RFC_RC, toRfc } from '../ecc/abap.ts';
import type { AbapMsgFields } from '../ecc/abap.ts';
import type { Field } from '../ecc/ddic.ts';
import type { ClientHandle } from '@fuuz-sims/sdk';
import type { Conn, EccSystem, FunctionDef, PreparedParam } from '../ecc/system.ts';
import { decodeBasicAuth, decodeSoapCall } from '../schemas.ts';

/* an open ABAP session of the RFC endpoint (JSON sessions and SOAP contexts share the map) */
export interface Session { conn: Conn; client: ClientHandle; lastAt: number; soap?: boolean }
export interface SoapResponse { status: number; headers: Record<string, string>; body: string }
type XmlRecord = Readonly<Record<string, unknown>>;

export const RFC_NS = 'urn:sap-com:document:sap:rfc:functions';
const ENV_NS = 'http://schemas.xmlsoap.org/soap/envelope/';
const parser = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false, trimValues: true, processEntities: true, isArray: name => name === 'item' });

const esc = (s: unknown): string => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const el = (name: string, inner: string): string => (inner === '' ? `<${name}/>` : `<${name}>${inner}</${name}>`);
const envelope = (body: string): string => `<?xml version="1.0" encoding="utf-8"?><soap-env:Envelope xmlns:soap-env="${ENV_NS}"><soap-env:Header/><soap-env:Body>${body}</soap-env:Body></soap-env:Envelope>`;

/* ── values: XML text <-> the node-rfc-style values the engine takes and gives ─────────────────── */
function xmlIn(f: Field, v: unknown): unknown {
  if (v === undefined || v === null || (typeof v === 'object' && !Object.keys(v as object).length)) { v = ''; }
  if (typeof v === 'object') { return v; }   /* a structure where a scalar belongs: the engine refuses it */
  const s = String(v);
  switch (f.type) {
    case 'D': return s.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$1$2$3').replace(/^0{4}-0{2}-0{2}$/, '00000000');
    case 'T': return s.replace(/^(\d{2}):(\d{2}):(\d{2})$/, '$1$2$3');
    case 'I': return s === '' ? 0 : (/^-?\d+$/.test(s) ? parseInt(s, 10) : s);
    default: return s;
  }
}
function xmlOut(f: Field, v: unknown): string {
  const r = toRfc(f, v);
  if (f.type === 'D') { const d = r as string; return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`; }
  if (f.type === 'T') { const t = r as string; return `${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`; }
  return String(r);
}

/* a parameter's XML value -> what sys.call takes (unknown field names are passed through, so the engine reports them) */
function paramIn(par: PreparedParam, v: unknown): unknown {
  if (par.dir === 'T') {
    if (v === '' || v === undefined) { return []; }
    const rows = (v as XmlRecord)['item'] ?? [];
    const fields = par.fields!;
    return (Array.isArray(rows) ? rows : [rows]).map((r: unknown) => structIn(fields, r));
  }
  if (par.fields) { return structIn(par.fields, v); }
  return xmlIn(par.field, v);
}
function structIn(fields: readonly Field[], v: unknown): unknown {
  if (v === '' || v === undefined || v === null) { return {}; }
  if (typeof v !== 'object') { return v; }
  const byName: Readonly<Record<string, Field>> = Object.fromEntries(fields.map(f => [f.name, f]));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => { const f = byName[k.toUpperCase()]; return [k, f ? xmlIn(f, x) : x]; }));
}

export function responseXml(def: FunctionDef, result: Readonly<Record<string, unknown>>): string {
  let inner = '';
  for (const par of def.params) {
    if (!(par.name in result)) { continue; }
    const v = result[par.name];
    if (par.dir === 'T') {
      const fields = par.fields!;
      inner += el(par.name, (v as readonly XmlRecord[]).map(row => el('item', fields.map(f => el(f.name, esc(xmlOut(f, row[f.name])))).join(''))).join(''));
    } else if (par.fields) {
      const st = v as XmlRecord;
      inner += el(par.name, par.fields.map(f => el(f.name, esc(xmlOut(f, st[f.name])))).join(''));
    } else {
      inner += el(par.name, esc(xmlOut(par.field, v)));
    }
  }
  return envelope(`<rfc:${def.name}.Response xmlns:rfc="${RFC_NS}">${inner}</rfc:${def.name}.Response>`);
}

export function faultXml(fname: string | null, rfc: AbapMsgFields & { key?: string; message: string }, code = 'soap-env:Client'): string {
  const msg = rfc.abapMsgClass ? `<Message><ID>${esc(rfc.abapMsgClass)}</ID><Number>${esc(rfc.abapMsgNumber)}</Number></Message>` : '';
  const detail = fname ? `<detail><rfc:${fname}.Exception xmlns:rfc="${RFC_NS}"><Name>${esc(rfc.key)}</Name><Text>${esc(rfc.message)}</Text>${msg}</rfc:${fname}.Exception></detail>` : '';
  return envelope(`<soap-env:Fault><faultcode>${code}</faultcode><faultstring>${esc(rfc.key || rfc.message)}</faultstring>${detail}</soap-env:Fault>`);
}

/* the request body -> { fname, given } */
export function parseCall(xml: string): { error: string } | { error?: undefined; fname: string; args: XmlRecord } {
  let doc: unknown;
  try { doc = parser.parse(xml); } catch (e) { return { error: 'XML is not well-formed: ' + (e as Error).message }; }
  const r = decodeSoapCall(doc);
  return r.ok ? r.value : { error: r.error };
}

/* WSDL 1.1 for one or more function modules (document/literal) */
const XSD_TYPES: Readonly<Record<string, string>> = { D: 'xsd:date', T: 'xsd:time', I: 'xsd:int', P: 'xsd:decimal' };
export function wsdl(sys: EccSystem, names: readonly string[], location: string): string {
  const defs = names.map(n => sys.functions[n.toUpperCase()]).filter((d): d is FunctionDef => !!d);
  const xsdType = (f: Field): string => XSD_TYPES[f.type] || 'xsd:string';
  const fieldsXsd = (fields: readonly Field[]): string => fields.map(f => `<xsd:element name="${f.name}" type="${xsdType(f)}" minOccurs="0"/>`).join('');
  const parXsd = (p: PreparedParam): string => (p.dir === 'T'
    ? `<xsd:element name="${p.name}" minOccurs="0"><xsd:complexType><xsd:sequence><xsd:element name="item" minOccurs="0" maxOccurs="unbounded"><xsd:complexType><xsd:sequence>${fieldsXsd(p.fields!)}</xsd:sequence></xsd:complexType></xsd:element></xsd:sequence></xsd:complexType></xsd:element>`
    : p.fields ? `<xsd:element name="${p.name}" minOccurs="0"><xsd:complexType><xsd:sequence>${fieldsXsd(p.fields)}</xsd:sequence></xsd:complexType></xsd:element>`
      : `<xsd:element name="${p.name}" type="${xsdType(p.field)}" minOccurs="${p.optional || p.default !== undefined ? 0 : 1}"/>`);
  const types = defs.map(d => `<xsd:element name="${d.name}"><xsd:complexType><xsd:all>${d.params.filter(p => p.dir !== 'E').map(parXsd).join('')}</xsd:all></xsd:complexType></xsd:element><xsd:element name="${d.name}.Response"><xsd:complexType><xsd:all>${d.params.filter(p => p.dir !== 'I').map(parXsd).join('')}</xsd:all></xsd:complexType></xsd:element>`).join('');
  const msgs = defs.map(d => `<wsdl:message name="${d.name}Input"><wsdl:part name="parameters" element="rfc:${d.name}"/></wsdl:message><wsdl:message name="${d.name}Output"><wsdl:part name="parameters" element="rfc:${d.name}.Response"/></wsdl:message>`).join('');
  const ops = defs.map(d => `<wsdl:operation name="${d.name}"><wsdl:input message="rfc:${d.name}Input"/><wsdl:output message="rfc:${d.name}Output"/></wsdl:operation>`).join('');
  const bops = defs.map(d => `<wsdl:operation name="${d.name}"><soap:operation soapAction="${RFC_NS}:${d.name}" style="document"/><wsdl:input><soap:body use="literal"/></wsdl:input><wsdl:output><soap:body use="literal"/></wsdl:output></wsdl:operation>`).join('');
  return `<?xml version="1.0" encoding="utf-8"?><wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:rfc="${RFC_NS}" targetNamespace="${RFC_NS}"><wsdl:types><xsd:schema targetNamespace="${RFC_NS}" elementFormDefault="unqualified">${types}</xsd:schema></wsdl:types>${msgs}<wsdl:portType name="RfcPortType">${ops}</wsdl:portType><wsdl:binding name="RfcBinding" type="rfc:RfcPortType"><soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>${bops}</wsdl:binding><wsdl:service name="RfcService"><wsdl:port name="RfcPort" binding="rfc:RfcBinding"><soap:address location="${esc(location)}"/></wsdl:port></wsdl:service></wsdl:definitions>`;
}

/*
 * The ICF handler. ctx: { sys, sessions (Map id -> { conn, client, lastAt }), newClient(req, user), close(id), log(dir, clientId, summary) }
 * Returns { status, headers, body }.
 */
export interface SoapContext {
  sys: EccSystem;
  sessions: Map<string, Session>;
  newClient(req: IncomingMessage, user: string): ClientHandle;
  close(id: string): void;
  log(dir: string, client: string, line: string): void;
}
export function soapRfc(ctx: SoapContext, req: IncomingMessage, url: URL, body: string): SoapResponse {
  const { sys } = ctx;
  const c = sys.cfg();
  const xmlHead = { 'content-type': 'text/xml; charset=utf-8' };
  /* other cookies of the host come along: one that does not decode is not ours */
  const decode = (v: string): string => { try { return decodeURIComponent(v); } catch { return v; } };
  const cookies: Readonly<Record<string, string>> = Object.fromEntries(String(req.headers.cookie || '').split(/;\s*/).filter(Boolean).map(kv => { const i = kv.indexOf('='); return [kv.slice(0, i).trim(), decode(kv.slice(i + 1))]; }));
  const dropCookie = { 'set-cookie': 'sap-contextid=; Max-Age=0; Path=/sap/bc/soap/rfc' };
  const cmd = url.searchParams.get('sap-sessioncmd');
  let sid = cookies['sap-contextid'];
  let s: Session | null | undefined = sid ? ctx.sessions.get(sid) : null;
  let fresh = false;
  if (cmd === 'logoff' || cmd === 'close') {
    if (s && sid) { ctx.close(sid); }
    return { status: 200, headers: { ...xmlHead, ...dropCookie }, body: envelope('') };
  }
  /* logon: an existing session needs none; otherwise Basic auth + sap-client (default: the system's client) */
  if (!s) {
    const basic = decodeBasicAuth(String(req.headers.authorization || ''));
    if (!basic) {
      return { status: 401, headers: { 'content-type': 'text/html; charset=utf-8', 'www-authenticate': `Basic realm="SAP NetWeaver Application Server [${c.sid}/${c.client}]"` }, body: '<html><body><h1>401 Unauthorized</h1>Logon failed</body></html>' };
    }
    let conn: Conn;
    try {
      conn = sys.open({ user: basic.user, passwd: basic.password, client: url.searchParams.get('sap-client') || req.headers['sap-client'] || c.client, lang: url.searchParams.get('sap-language') || 'EN', remote: `${req.socket.remoteAddress}:${req.socket.remotePort}` });
    } catch (e) {
      if (!(e instanceof RfcError)) { throw e; }
      return { status: 401, headers: { 'content-type': 'text/html; charset=utf-8', 'www-authenticate': `Basic realm="SAP NetWeaver Application Server [${c.sid}/${c.client}]"` }, body: `<html><body><h1>401 Unauthorized</h1>${esc(e.message)}</body></html>` };
    }
    sid = `SID:ANON:${c.host || 'sap-ecc'}_${c.sid}_${c.sysnr}:${Buffer.from(String(Date.now()) + Math.random()).toString('base64url').slice(0, 40)}`;
    s = { conn, client: ctx.newClient(req, conn.user), lastAt: Date.now(), soap: true };
    ctx.sessions.set(sid, s);
    fresh = true;
  }
  const session: Session = s, sessionId: string = sid!;
  session.lastAt = Date.now();
  session.client.request?.();
  const keep = (): Record<string, string> => {   /* after the call: keep the session (and say so) only while it holds work, or locks from an earlier call */
    if (!session.conn.luw.dirty && (fresh || !session.conn.locks.size)) { ctx.close(sessionId); return fresh ? {} : dropCookie; }
    return { 'set-cookie': `sap-contextid=${encodeURIComponent(sessionId)}; Path=/sap/bc/soap/rfc; HttpOnly` };
  };

  const call = parseCall(body);
  if (call.error !== undefined) { return { status: 500, headers: { ...xmlHead, ...keep() }, body: faultXml(null, { key: 'Client', message: call.error }) }; }
  const def = sys.functions[call.fname];
  ctx.log('in', session.client.id, `SOAP ${call.fname}`);
  if (!def) {
    const rfc = { key: 'FU_NOT_FOUND', message: `Function module ${call.fname} not found`, abapMsgClass: 'FL', abapMsgNumber: '046' };
    ctx.log('error', session.client.id, `SOAP ${call.fname} FU_NOT_FOUND`);
    return { status: 500, headers: { ...xmlHead, ...keep() }, body: faultXml(call.fname, rfc) };
  }
  const given: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(call.args)) {
    const par = def.byName[k.toUpperCase()];
    given[k] = par ? paramIn(par, v) : v;
  }
  try {
    const result = sys.call(session.conn, call.fname, given);
    ctx.log('out', session.client.id, `SOAP ${call.fname} ok`);
    return { status: 200, headers: { ...xmlHead, ...keep() }, body: responseXml(def, result) };
  } catch (e) {
    if (!(e instanceof RfcError)) { throw e; }
    ctx.log('error', session.client.id, `SOAP ${call.fname} ${e.rfc.key} ${e.message}`);
    /* an ABAP message ends the SAP session: drop the context so the next call starts a new one */
    if (e.rfc.code === RFC_RC.RFC_ABAP_MESSAGE) { ctx.close(sessionId); return { status: 500, headers: xmlHead, body: faultXml(call.fname, e.rfc, 'soap-env:Client') }; }
    return { status: 500, headers: { ...xmlHead, ...keep() }, body: faultXml(call.fname, e.rfc, e.rfc.group === 1 || e.rfc.group === 2 ? 'soap-env:Client' : 'soap-env:Server') };
  }
}

