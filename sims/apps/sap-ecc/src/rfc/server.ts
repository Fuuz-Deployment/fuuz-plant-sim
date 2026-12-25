/*
 * The classic synchronous RFC front end: what an ECC application server's gateway answers on
 * sapgw<sysnr> (TCP 33<sysnr>) for a direct connection (ashost + sysnr). Calls go to the same engine
 * (src/ecc/system.mjs) as RFC over SOAP and the JSON endpoint, so a BAPI and its
 * BAPI_TRANSACTION_COMMIT in one RFC connection share a LUW, enqueue locks belong to the connection,
 * and closing it rolls back whatever was not committed.
 *
 * Supported, matching open-rfc's own boundary: GW_NORMAL_CLIENT (version 2), APPC version 6,
 * Unicode partner (code page 4103), password logon, classic (CUT) serialization of the CHAR, NUMC,
 * DATS, TIMS, packed, INT4 and flat-structure parameters the simulator uses, metadata through
 * RFC_GET_FUNCTION_INTERFACE and DDIF_FIELDINFO_GET. RFC_METADATA_GET answers FU_NOT_FOUND (an
 * older ECC without it), so clients fall back to the classic lookups. Not supported: SAProuter,
 * SNC, logon tickets, load balancing (message server), registered servers, callbacks, basXML /
 * xRFC (STRING, XSTRING and deep parameters), tRFC / qRFC.
 *
 * Protocol knowledge: see wire.mjs (open-rfc v0.2.6, Apache-2.0, NOTICE).
 */
import net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { followLink, keepAlive, requestQueue } from '@fuuz-sims/sdk';
import type { Sim } from '@fuuz-sims/sdk';
import { structFields } from '../ecc/ddic.ts';
import { RfcError, RFC_RC } from '../ecc/abap.ts';
import type { RfcInfo } from '../ecc/abap.ts';
import type { Conn, EccSystem, PreparedParam } from '../ecc/system.ts';
import type { ChainField } from './wire.ts';
import {
  MAX_NI_PAYLOAD, NiDecoder, niFrame, decodeGateway, encodeGateway, GW_ACCEPT, APPC, decodeAppc, appcRecord, appcReply, extInfo,
  TAG, encodeChain, decodeChain, unscramblePassword
} from './wire.ts';
import { layout, encodeStruct, decodeStruct, encodeValue, decodeValue, wireType, charBytes, funintRow, FUNINT_ROW, RSEXC_ROW, x030l, dfiesRow, DFIES_ROW } from './values.ts';

const LOGON_SIGNATURE = Buffer.from('d9c6c3f0f0f0f0f0f0f0f0f0', 'hex');
const LOGON_PREFIX = Buffer.from('010100080301', 'hex');
/* before the logon a client may send little, and has not long to get there */
const PRE_LOGON_BYTES = 64 * 1024;
const LOGON_S = 30;
const LOGON_OK_PREFIX = Buffer.from('010100080101010504010003', 'hex');
const LOGON_ERROR_PREFIX = Buffer.from('010100080101010101010000', 'hex');
const SESSION_REQUEST_PREFIX = Buffer.from('010100080301010504010003', 'hex');
const CUT_REQUEST_PREFIX = Buffer.from('05020000', 'hex');
const RESPONSE_PREFIX = Buffer.from('05000000', 'hex');
const PROTOCOL_VERSION = Buffer.from('00000e0b', 'hex');
const CAPABILITIES = Buffer.from('0401000300030200000023', 'hex');
const FFFF = Buffer.from('ffff', 'hex');

const u16 = (s: unknown): Buffer => Buffer.from(String(s), 'utf16le');
const text = (tag: number, s: unknown): ChainField => ({ tag, value: u16(s) });
const nameOf = (v: Buffer): string => v.toString('utf16le').replace(/\s+$/, '');
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const MSG_VARS = [['abapMsgV1', TAG.MSG_V1], ['abapMsgV2', TAG.MSG_V2], ['abapMsgV3', TAG.MSG_V3], ['abapMsgV4', TAG.MSG_V4]] as const;
type RfcLike = Partial<RfcInfo>;

/* the regular response envelope: control fields, data, End */
const response = (session: Buffer, data: readonly ChainField[]): Buffer => Buffer.concat([RESPONSE_PREFIX, encodeChain(TAG.RESPONSE_START, [
  { tag: TAG.RESPONSE_CTX }, { tag: TAG.SESSION, value: session }, { tag: TAG.CALL_STATUS, value: Buffer.alloc(4) }, { tag: TAG.CALL_CTX },
  ...data, { tag: TAG.END }
]), FFFF]);
/* a declared ABAP exception (RAISE / MESSAGE … RAISING): the connection stays usable */
const exceptionResponse = (key: string, rfc: RfcLike = {}): Buffer => Buffer.concat([RESPONSE_PREFIX, encodeChain(TAG.RESPONSE_START, [
  ...(rfc.abapMsgClass ? [text(TAG.MSG_CLASS, rfc.abapMsgClass), text(TAG.MSG_TYPE, rfc.abapMsgType || 'E'), text(TAG.MSG_NUMBER, rfc.abapMsgNumber || '000')] : []),
  ...MSG_VARS.filter(([k]) => rfc[k]).map(([k, t]) => text(t, rfc[k])),
  text(TAG.EXC_KEY, key),
  ...(rfc.message ? [text(TAG.ERR_MESSAGE, rfc.message)] : []),
  { tag: TAG.END }
]), FFFF]);
/* a runtime error (short dump): the reply ends the conversation */
const runtimeResponse = (id: string, message: string): Buffer => Buffer.concat([RESPONSE_PREFIX, encodeChain(TAG.RESPONSE_START, [
  text(TAG.ERR_MESSAGE, message || id), text(TAG.RUNTIME_ID, id), { tag: TAG.END }
]), FFFF]);

/* MESSAGE type E/A/X without RAISING (RFC_ABAP_MESSAGE): the T100 message, no exception key, no runtime id;
   the work process ends the session, so the conversation is closed after the reply */
const messageResponse = (rfc: RfcLike = {}): Buffer => Buffer.concat([RESPONSE_PREFIX, encodeChain(TAG.RESPONSE_START, [
  text(TAG.MSG_CLASS, rfc.abapMsgClass || ''), text(TAG.MSG_TYPE, rfc.abapMsgType || 'E'), text(TAG.MSG_NUMBER, rfc.abapMsgNumber || '000'),
  ...MSG_VARS.filter(([k]) => rfc[k]).map(([k, t]) => text(t, rfc[k])),
  text(TAG.T100_TEXT, rfc.message || ''), text(TAG.ERR_MESSAGE, rfc.message || ''),
  { tag: TAG.END }
]), FFFF]);

export interface RfcServerOptions { port?: number | undefined; host?: string | undefined; idleS?: () => number; logonS?: number }
export interface RfcServer { readonly port: number; close(): Promise<void> }
interface Request { requested: string[]; scalars: Map<string, Buffer>; tables: Map<string, { width: number; rows: { data: Buffer; packed: boolean }[] }> }
interface Out { fields: ChainField[]; note?: string }

export async function startRfcServer(sim: Sim, sys: EccSystem, { port = 3300, host = '0.0.0.0', idleS = () => 600, logonS = LOGON_S }: RfcServerOptions = {}): Promise<RfcServer> {
  let server: net.Server | null = null;
  const sockets = new Set<Socket>();
  let convSeq = 0;
  const log = (dir: string, client: string | null, summary: string): void => { if (sim.log.on) { sim.log.add({ dir, client, summary }); } };

  const onSocket = (socket: Socket): void => {
    if (!sim.link().accept) { socket.destroy(); return; }
    sockets.add(socket);
    keepAlive(socket);
    const remote = `${socket.remoteAddress}:${socket.remotePort}`;
    const client = sim.clients.add({ protocol: 'rfc', remote, kick: () => socket.destroy() });
    const decoder = new NiDecoder(PRE_LOGON_BYTES);
    const st: { phase: string; conversationId: Buffer; connIdx: number; conn: Conn | null; session: Buffer; stream: Buffer[] | null; streamed: number; openedAt: number; lastAt: number } = { phase: 'gateway', conversationId: Buffer.from(String(++convSeq % 1e8).padStart(8, '0'), 'latin1'), connIdx: (convSeq % 9000) + 1, conn: null, session: Buffer.alloc(16), stream: null, streamed: 0, openedAt: Date.now(), lastAt: Date.now() };
    const push = requestQueue(socket, e => {
      log('error', client.id, `RFC protocol error: ${e.message}`);
      client.error(e.message);
      socket.destroy();
    });
    let closed = false;

    const write = (payload: Buffer): void => { if (!socket.destroyed) { socket.write(niFrame(payload)); } };
    const reply = (data: Buffer, terminal = false): void => { for (const r of appcReply(data, { conversationId: st.conversationId, connIdx: st.connIdx, terminal })) { write(r); } };
    const finish = (why: string): void => {
      if (closed) { return; }
      closed = true;
      sockets.delete(socket);
      if (st.conn) {
        const lost = st.conn.luw.dirty;
        sys.close(st.conn);
        if (lost) { log('info', client.id, `connection ${st.conn.id} closed (${why}): ${lost} uncommitted rows rolled back`); }
        st.conn = null;
      }
      client.close();
      clearInterval(idle);
    };
    const hangUp = (why: string): void => { finish(why); socket.end(); setTimeout(() => socket.destroy(), 2000).unref?.(); };

    const idle = setInterval(() => {
      if (!st.conn && Date.now() - st.openedAt > logonS * 1000) { log('info', client.id, `no RFC logon within ${logonS} s: closed`); hangUp('logon timeout'); return; }
      if (st.conn && Date.now() - st.lastAt > idleS() * 1000) { log('info', client.id, `RFC connection idle for ${idleS()} s: closed`); hangUp('idle timeout'); }
    }, Math.min(2000, logonS * 1000));
    idle.unref?.();

    socket.on('data', (chunk: Buffer) => {
      let frames: Buffer[];
      try { frames = decoder.push(chunk); } catch (e) { log('error', client.id, `NI: ${(e as Error).message}`); socket.destroy(); return; }
      for (const f of frames) { push(() => handle(f)); }
    });
    socket.on('error', () => {});
    socket.on('close', () => finish('connection closed'));

    /* ── the APPC state machine ─────────────────────────────────────────────────────────────── */
    const handle = async (payload: Buffer): Promise<void> => {
      if (closed) { return; }
      st.lastAt = Date.now();
      if (st.phase === 'gateway') {
        const g = decodeGateway(payload);
        if (g.appcVersion !== 6) { throw new Error(`APPC header version ${g.appcVersion} is not supported`); }
        write(encodeGateway({ ...g, codePage: '4103', optionLevel: 15, acceptInfo: g.acceptInfo | GW_ACCEPT.CODEPAGE | GW_ACCEPT.NI_PING, returnCode: 0 }));
        st.phase = 'init';
        return;
      }
      const h = decodeAppc(payload);
      if (h.fn === APPC.DEALLOCATE) { log('info', client.id, 'RFC connection closed by the client'); hangUp('closed by the client'); return; }
      switch (st.phase) {
        case 'init':
          if (h.fn !== APPC.INITIALIZE) { throw new Error(`expected APPC initialize, got 0x${h.fn.toString(16)}`); }
          write(appcRecord({
            fn: APPC.INITIALIZE, conversationId: st.conversationId, info2: 1, info3: 0xc0, info4: 6, info: 5,
            op: extInfo({ dest: 'NWRFC', lu: String(socket.localAddress || '127.0.0.1').replace(/^::ffff:/, '').slice(0, 8), tp: `sapdp${sysnr()}`, type: 0x49, clientInfo: 1, commIdx: 0, connIdx: st.connIdx })
          }));
          st.phase = 'partner';
          return;
        case 'partner':
          if (h.fn === APPC.SET_TP_NAME) { return; }
          if (h.fn !== APPC.SET_PARTNER_LU_NAME) { throw new Error(`expected APPC set partner LU, got 0x${h.fn.toString(16)}`); }
          st.phase = 'allocate';
          return;
        case 'allocate': {
          if (h.fn !== APPC.ALLOCATE) { throw new Error(`expected APPC allocate, got 0x${h.fn.toString(16)}`); }
          const l = sim.link();
          /* application server stopped: the gateway cannot start the conversation (CM_ALLOCATE_FAILURE_RETRY) */
          if (!l.running) { write(appcRecord({ fn: APPC.ALLOCATE, conversationId: st.conversationId, appcRc: 2 })); log('error', client.id, 'allocate refused: application server stopped'); hangUp('server stopped'); return; }
          write(appcRecord({ fn: APPC.ALLOCATE, conversationId: st.conversationId }));
          st.phase = 'logon';
          return;
        }
        default: break;
      }
      /* data: one RFC message in an F_SAP_SEND, or streamed F_ASEND_DATA / F_SEND_DATA … F_RECEIVE */
      let message: Buffer;
      if (h.fn === APPC.SAP_SEND) {
        message = h.data.subarray(0, h.data.length - (h.sapParamLen || 0));
      } else if (h.fn === APPC.ASEND_DATA || h.fn === APPC.SEND_DATA) {
        const n = h.op.readUInt16BE(2);
        (st.stream ||= []).push(h.data.subarray(0, n));
        st.streamed += Math.min(n, h.data.length);
        if (st.streamed > decoder.max) { throw new Error(`a streamed message exceeds ${decoder.max} bytes`); }
        if (h.fn === APPC.SEND_DATA) {
          const op = extInfo({ connIdx: st.connIdx });
          write(appcRecord({ fn: APPC.SEND_DATA, conversationId: st.conversationId, info4: 2, info: 1, op }));
        }
        return;
      } else if (h.fn === APPC.RECEIVE && st.stream) {
        message = Buffer.concat(st.stream);
        st.stream = null;
        st.streamed = 0;
      } else {
        throw new Error(`unexpected APPC function 0x${h.fn.toString(16)} in phase ${st.phase}`);
      }

      const l = sim.link();
      if (l.latencyMs) { await sleep(l.latencyMs); }
      if (!sim.link().up || closed) { socket.destroy(); return; }
      if (!l.running || l.error) {
        log('error', client.id, l.error ? 'simulated protocol error: connection dropped' : 'application server stopped: connection dropped');
        socket.destroy();
        return;
      }
      if (st.phase === 'logon') { return logon(message); }
      return call(message);
    };

    /* ── logon ──────────────────────────────────────────────────────────────────────────────── */
    const logon = (message: Buffer): void => {
      if (!message.subarray(0, 12).equals(LOGON_SIGNATURE) || !message.subarray(12, 18).equals(LOGON_PREFIX)) { throw new Error('initial logon request expected'); }
      const { fields } = decodeChain(message, TAG.START, 18);
      const get = (tag: number): Buffer | undefined => fields.find(f => f.tag === tag)?.value;
      const ascii = (tag: number): string => (get(tag) || Buffer.alloc(0)).toString('latin1');
      const user = ascii(TAG.USER), cl = ascii(TAG.CLIENT), lang = ascii(TAG.LANGUAGE) || 'E';
      st.session = Buffer.from(get(TAG.SESSION) || Buffer.alloc(16));
      try {
        if (get(TAG.TICKET)) { throw new RfcError({ key: 'RFC_LOGON_FAILURE', code: RFC_RC.RFC_LOGON_FAILURE, message: 'Logon with SAP logon tickets is not enabled on this system' }); }
        const pw = get(TAG.PASSWORD);
        st.conn = sys.open({ user, passwd: pw ? unscramblePassword(pw) : '', client: cl, lang, remote: `RFC ${remote}` });
      } catch (e) {
        if (!(e instanceof RfcError)) { throw e; }
        client.error(e.message);
        log('error', client.id, `logon ${user || '?'} client ${cl || '?'}: ${e.message}`);
        reply(logonRejection(e.message));
        setTimeout(() => hangUp('logon failed'), 1000).unref?.();
        return;
      }
      client.request();
      const conn = st.conn;
      log('info', client.id, `logon ${conn.user} client ${conn.client} (connection ${conn.id})`);
      reply(Buffer.concat([LOGON_OK_PREFIX, encodeChain(TAG.START, [
        { tag: TAG.PROTOCOL, value: PROTOCOL_VERSION }, { tag: TAG.CAPABILITIES, value: CAPABILITIES },
        { tag: TAG.LOGON_STATUS, value: Buffer.of(0) }, { tag: TAG.END }
      ]), FFFF]));
      st.phase = 'ready';
      decoder.max = MAX_NI_PAYLOAD;
    };
    const logonRejection = (message: string): Buffer => {
      const c = sys.cfg();
      return Buffer.concat([LOGON_ERROR_PREFIX, encodeChain(TAG.START, [
        { tag: TAG.PROTOCOL, value: PROTOCOL_VERSION }, { tag: TAG.CAPABILITIES, value: CAPABILITIES },
        { tag: TAG.SYS_CODEPAGE, value: u16('4103') },
        { tag: TAG.CLIENT_ADDR, value: u16(String(socket.remoteAddress || '').replace(/^::ffff:/, '')) },
        { tag: TAG.PARTNER_SYS, value: u16(c.sid) }, { tag: TAG.PARTNER_HOST, value: u16(c.host || 'sap-ecc') },
        { tag: TAG.CONN_TYPE, value: u16('E') }, { tag: TAG.KERNEL_PATCH, value: u16('0000') }, { tag: TAG.KERNEL_REL, value: u16('753 ') },
        { tag: TAG.DEST, value: u16(`${c.host || 'sap-ecc'}_${c.sid}_${c.sysnr}`) }, { tag: TAG.PROGRAM, value: u16('SAPMSSY1') },
        { tag: TAG.RESPONSE_START }, text(TAG.ERR_MESSAGE, message), { tag: TAG.END }
      ]), FFFF]);
    };

    /* ── function calls ─────────────────────────────────────────────────────────────────────── */
    const call = (message: Buffer): void => {
      let fields: Required<ChainField>[];
      if (message.subarray(0, 4).equals(CUT_REQUEST_PREFIX)) { fields = decodeChain(message, TAG.CONTEXT_END, 4).fields; } else if (message.subarray(0, 12).equals(SESSION_REQUEST_PREFIX)) { fields = decodeChain(message, TAG.START, 12).fields; } else { throw new Error('unknown RFC request format'); }
      const fnField = fields.find(f => f.tag === TAG.FUNCTION);
      if (!fnField) { throw new Error('RFC request names no function module'); }
      const fname = nameOf(fnField.value).toUpperCase();
      const req = parseRequest(fields);
      client.request();
      if (sim.log.on) { log('in', client.id, `${fname} ${summarize(req)}`); }
      let out: Out;
      try {
        out = dispatch(fname, req);
      } catch (e) {
        if (!(e instanceof RfcError)) { throw e; }
        const r = e.rfc;
        client.error(e.message);
        log('error', client.id, `${fname} ${r.key} ${r.message}`);
        if (r.code === RFC_RC.RFC_ABAP_EXCEPTION) { reply(exceptionResponse(r.key, r)); return; }
        if (r.code === RFC_RC.RFC_ABAP_MESSAGE) {
          reply(messageResponse(r), true);
          setTimeout(() => hangUp(`ABAP message ${r.abapMsgType} ${r.abapMsgClass} ${r.abapMsgNumber}`), 200).unref?.();
          return;
        }
        /* short dump or a value the ABAP side cannot take: the work process ends the conversation */
        reply(runtimeResponse(r.key || 'RFC_ERROR_SYSTEM_FAILURE', r.message), true);
        setTimeout(() => hangUp(`runtime error ${r.key}`), 200).unref?.();
        return;
      }
      if (sim.log.on) { log('out', client.id, `${fname} ok ${out.note || ''}`.trim()); }
      reply(response(st.session, out.fields));
    };

    /* the RFM's interface from the engine registry (with a pseudo entry for the bootstrap RFMs) */
    const dispatch = (fname: string, req: Request): Out => {
      switch (fname) {
        case 'RFC_GET_FUNCTION_INTERFACE': return functionInterface(req);
        case 'DDIF_FIELDINFO_GET': return fieldInfo(req);
        case 'RFC_METADATA_GET':
          /* this ECC predates the optimized metadata RFM: the client falls back to the two above */
          throw new RfcError({ name: 'ABAPError', code: RFC_RC.RFC_ABAP_EXCEPTION, key: 'FU_NOT_FOUND', message: `Function module "${fname}" not found` });
        case 'SYSTEM_RESET_RFC_SERVER':
          if (st.conn!.luw.dirty) { sys.rollback(st.conn!); } else { sys.releaseLocks(st.conn!); }
          return { fields: [] };
        default: break;
      }
      const def = sys.functions[fname];
      if (!def) { throw new RfcError({ name: 'ABAPError', code: RFC_RC.RFC_ABAP_RUNTIME_FAILURE, key: 'CALL_FUNCTION_NOT_FOUND', message: `Function module "${fname}" not found` }); }
      const params: Record<string, unknown> = {};
      for (const [name, value] of req.scalars) {
        const p = def.byName[name];
        if (!p || p.dir === 'E' || p.dir === 'T') { throw new RfcError({ name: 'ABAPError', code: RFC_RC.RFC_ABAP_RUNTIME_FAILURE, key: 'CALL_FUNCTION_PARM_UNKNOWN', message: `Function parameter "${name}" is unknown` }); }
        params[name] = p.fields ? decodeStruct(layout(p.struct, p.fields), value) : decodeValue(p.field, value);
      }
      for (const [name, t] of req.tables) {
        const p = def.byName[name];
        if (!p || p.dir !== 'T') { throw new RfcError({ name: 'ABAPError', code: RFC_RC.RFC_ABAP_RUNTIME_FAILURE, key: 'CALL_FUNCTION_PARM_UNKNOWN', message: `Function parameter "${name}" is unknown` }); }
        const L = layout(p.struct!, p.fields!);
        params[name] = t.rows.map(r => decodeStruct(L, r.packed ? unpackRow(r.data, Math.min(t.width, L.length)) : r.data));
      }
      const result = sys.call(st.conn!, fname, params);
      const fields: ChainField[] = [];
      for (const name of req.requested) {
        const p = def.byName[name];
        if (!p || p.dir === 'I') { continue; }
        const v = result[name];
        if (p.dir === 'T') {
          const L = layout(p.struct!, p.fields!);
          fields.push(...table(name, L.length, ((v || []) as readonly unknown[]).map(r => encodeStruct(L, r))));
        } else {
          fields.push({ tag: TAG.PARAM_NAME, value: u16(name) }, { tag: TAG.PARAM_VALUE, value: p.fields ? encodeStruct(layout(p.struct, p.fields), v) : encodeValue(p.field, v) });
        }
      }
      return { fields, note: returnNote(result) };
    };

    const functionInterface = (req: Request): Out => {
      const name = charOf(req, 'FUNCNAME').toUpperCase();
      const def = sys.functions[name];
      if (!def) { throw new RfcError({ name: 'ABAPError', code: RFC_RC.RFC_ABAP_EXCEPTION, key: 'FU_NOT_FOUND', message: `Function module "${name}" not found` }); }
      const rows = def.params.map((p: PreparedParam, i) => {
        const cls = p.dir === 'I' ? 'I' : p.dir;
        if (p.fields) {
          const L = layout(p.struct, p.fields);
          return funintRow({ cls, name: p.name, tab: p.struct, exid: 'u', pos: i + 1, len: L.length, text: p.text || '', optional: p.optional || p.default !== undefined });
        }
        const w = wireType(p.field);
        return funintRow({ cls, name: p.name, exid: w.exid, pos: i + 1, len: w.funLen, dec: p.field.dec || 0, dflt: abapDefault(p), text: p.text || '', optional: p.optional || p.default !== undefined });
      });
      for (const x of (def.exceptions || []) as readonly (string | { name: string; text?: string })[]) { rows.push(funintRow({ cls: 'X', name: typeof x === 'string' ? x : x.name, text: typeof x === 'string' ? '' : x.text || '' })); }
      const out: Readonly<Record<string, () => ChainField[]>> = {
        REMOTE_BASXML_SUPPORTED: () => scalar('REMOTE_BASXML_SUPPORTED', charBytes('', 1)),
        REMOTE_CALL: () => scalar('REMOTE_CALL', charBytes('R', 1)),
        UPDATE_TASK: () => scalar('UPDATE_TASK', charBytes('', 1)),
        PARAMS: () => table('PARAMS', FUNINT_ROW, rows),
        RESUMABLE_EXCEPTIONS: () => table('RESUMABLE_EXCEPTIONS', RSEXC_ROW, [])
      };
      return { fields: req.requested.filter(n => Object.hasOwn(out, n)).flatMap(n => out[n]!()), note: `${name}: ${rows.length} rows` };
    };

    const fieldInfo = (req: Request): Out => {
      const name = charOf(req, 'TABNAME').toUpperCase();
      const fields = structFields(name);
      if (!fields) { throw new RfcError({ name: 'ABAPError', code: RFC_RC.RFC_ABAP_EXCEPTION, key: 'NOT_FOUND', message: `Structure ${name} is not active in the dictionary` }); }
      const L = layout(name, fields);
      const out: Readonly<Record<string, () => ChainField[]>> = {
        DDOBJTYPE: () => scalar('DDOBJTYPE', charBytes('INTTAB', 10)),
        X030L_WA: () => scalar('X030L_WA', x030l(name, L)),
        DFIES_TAB: () => table('DFIES_TAB', DFIES_ROW, L.fields.map((x, i) => dfiesRow(name, x, i + 1)))
      };
      return { fields: req.requested.filter(n => Object.hasOwn(out, n)).flatMap(n => out[n]!()), note: `${name}: ${L.fields.length} fields, ${L.length} bytes` };
    };
  };

  const sysnr = (): string => String(sys.cfg().sysnr || '00').padStart(2, '0');

  const listen = (): Promise<void> => new Promise((resolve, reject) => {
    const srv = net.createServer(onSocket);
    const failed = (e: Error) => { server = null; reject(e); };
    server = srv;
    srv.once('error', failed);
    srv.listen(port, host, () => { port = (srv.address() as AddressInfo).port; srv.off('error', failed); srv.on('error', (e: Error) => console.error('[sap-ecc] RFC listener: ' + e.message)); resolve(); });
  });
  const close = (): Promise<void> => new Promise(resolve => {
    for (const s of sockets) { s.destroy(); }
    sockets.clear();
    if (!server) { return resolve(); }
    const s = server; server = null;
    s.close(() => resolve());
  });
  const link = followLink(sim, 'classic RFC', async () => {
    const l = sim.link();
    if (!l.powered) { await close(); return; }
    if (!server) { await listen(); }
    if (!l.up) { for (const s of sockets) { s.destroy(); } }
  });
  if (sim.link().powered) { await listen(); }
  console.log(`[${sim.app.id}] classic RFC (gateway sapgw${sysnr()}) on ${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  return {
    get port() { return port; },
    close: async () => { await link.stop(); await close(); }
  };
}

/* ── request parsing and response pieces ─────────────────────────────────────────────────────── */
function parseRequest(fields: readonly Required<ChainField>[]): Request {
  const req: Request = { requested: [], scalars: new Map(), tables: new Map() };
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    if (f.tag === TAG.REQUESTED) { req.requested.push(nameOf(f.value)); continue; }
    if (f.tag === TAG.PARAM_NAME) {
      const v = fields[i + 1];
      if (v?.tag !== TAG.PARAM_VALUE) { throw new Error('parameter name without a value'); }
      req.scalars.set(nameOf(f.value), v.value);
      i++;
      continue;
    }
    if (f.tag === TAG.TABLE_NAME) {
      const hdr = fields[i + 1];
      if (hdr?.tag !== TAG.TABLE_HEADER || hdr.value.length !== 8) { throw new Error('table without its header'); }
      const width = hdr.value.readUInt32BE(0), count = hdr.value.readUInt32BE(4);
      const rows: { data: Buffer; packed: boolean }[] = [];
      i += 2;
      while (rows.length < count && (fields[i]?.tag === TAG.TABLE_CONTENT || fields[i]?.tag === TAG.TABLE_COMPR)) {
        const fi = fields[i]!;
        rows.push({ data: fi.value, packed: fi.tag === TAG.TABLE_COMPR });
        i++;
      }
      if (rows.length !== count) { throw new Error(`table ${nameOf(f.value)} declares ${count} rows, ${rows.length} sent`); }
      req.tables.set(nameOf(f.value), { width, rows });
      i--;
      continue;
    }
    if (f.tag === TAG.XRFC_PARAM || f.tag === TAG.XRFC_DATA) { throw new Error('xRFC (deep) parameters are not supported'); }
  }
  return req;
}

/* simple compression: the last byte repeats to the row width (the sender's, capped at the structure's: it sizes a buffer) */
function unpackRow(r: Buffer, width: number): Buffer {
  if (r.length >= width) { return r; }
  const full = Buffer.alloc(width, r[r.length - 1]);
  r.copy(full);
  return full;
}

const scalar = (name: string, value: Buffer): ChainField[] => [{ tag: TAG.PARAM_NAME, value: u16(name) }, { tag: TAG.PARAM_VALUE, value }];
function table(name: string, width: number, rows: readonly Buffer[]): ChainField[] {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(width, 0); h.writeUInt32BE(rows.length, 4);
  return [{ tag: TAG.TABLE_NAME, value: u16(name) }, { tag: TAG.TABLE_HEADER, value: h }, ...rows.map(r => ({ tag: TAG.TABLE_CONTENT, value: r }))];
}
const charOf = (req: Request, name: string): string => { const v = req.scalars.get(name); return v ? v.toString('utf16le').replace(/\s+$/, '') : ''; };
const abapDefault = (p: PreparedParam): string => (p.default === undefined ? '' : p.default === '' ? 'SPACE' : typeof p.default === 'number' ? String(p.default) : `'${p.default}'`);

function summarize(req: Request): string {
  const parts = [...req.scalars.keys(), ...[...req.tables].map(([n, t]) => `${n}[${t.rows.length}]`)];
  return parts.length ? `(${parts.join(', ')})` : '';
}
type MsgRow = { TYPE?: unknown; MESSAGE?: unknown };
function returnNote(r: Readonly<Record<string, unknown>>): string {
  const ret = r['RETURN'] as MsgRow | MsgRow[] | undefined;
  const rows: MsgRow[] = Array.isArray(ret) ? ret : ret ? [ret] : [];
  const det = r['DETAIL_RETURN'];
  const m = rows.find(x => x.TYPE) || (Array.isArray(det) ? (det as MsgRow[]).find(x => x.TYPE) : null);
  return m ? `${m.TYPE} ${m.MESSAGE}` : '';
}
