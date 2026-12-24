/*
 * Classic RFC wire layers, server side: NI framing, the gateway's GW_NORMAL_CLIENT record, APPC
 * (CPI-C) records and the chained CPIC/RFCPRO field format. Enough of each to answer a direct
 * application-server connection from open-rfc (and clients that speak the same subset).
 *
 * Record layouts, field tags and the logon password obfuscation follow the open-source client
 * open-rfc (https://github.com/marianfoo/open-rfc, tag v0.2.6, Apache-2.0, Copyright Marian Zeis),
 * in particular src/protocol/{ni,gateway,appc,cpic,rfcpro,password-scramble}.ts and the scripted
 * peers in its test/support folder. This is an independent server-side implementation of those
 * client layouts; the password table below is reproduced from password-scramble.ts. See NOTICE.
 * No SAP SDK, documentation or captured SAP traffic was used.
 */

/* ── NI: 4-byte big-endian length prefix ────────────────────────────────────────────────────── */
export const MAX_NI_PAYLOAD = 64 * 1024 * 1024;

export function niFrame(payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(4 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  payload.copy(out, 4);
  return out;
}

export class NiDecoder {
  max: number;
  private chunks: Buffer[] = [];
  private size = 0;
  private need = 4;   /* bytes to wait for: the length prefix, then the frame. Joining only then keeps a large frame linear */
  constructor(max = MAX_NI_PAYLOAD) { this.max = max; }
  push(chunk: Buffer): Buffer[] {
    this.chunks.push(chunk);
    this.size += chunk.length;
    const out: Buffer[] = [];
    while (this.size >= this.need) {
      const buf = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
      const n = buf.readUInt32BE(0);
      if (n > this.max) { throw new RangeError(`NI frame of ${n} bytes exceeds ${this.max}`); }
      const whole = buf.length >= 4 + n;
      const rest = whole ? buf.subarray(4 + n) : buf;
      if (whole) { out.push(buf.subarray(4, 4 + n)); }
      this.chunks = [rest];
      this.size = rest.length;
      this.need = whole ? 4 : 4 + n;
    }
    return out;
  }
}

/* ── gateway: the 64-byte version-2 GW_NORMAL_CLIENT record ─────────────────────────────────── */
export const GW_ACCEPT = { ERROR_INFO: 0x01, PING: 0x02, SNC: 0x04, CONN_EXT_INFO: 0x08, CODEPAGE: 0x10, NI_PING: 0x20, EXT_INIT_OPTIONS: 0x40, DIST_TRACE: 0x80 };

const asciiField = (buf: Buffer, off: number, len: number): string => buf.subarray(off, off + len).toString('latin1').replace(/[\x00 ]+$/, '');
const putAscii = (buf: Buffer, off: number, len: number, s: unknown, pad: number): void => { buf.fill(pad, off, off + len); buf.write(String(s).slice(0, len), off, 'latin1'); };

export interface GatewayRecord {
  address: string; service: string; codePage: string; optionLevel: number; logicalUnit: string; transactionProgram: string;
  conversationId: string; appcVersion: number; acceptInfo: number; index: number; returnCode: number; echoData: number;
}
export function decodeGateway(b: Buffer): GatewayRecord {
  if (b.length < 2) { throw new Error('gateway record too short'); }
  if (b[0] !== 2) { throw new Error(`gateway protocol version ${b[0]} is not supported`); }
  if (b[1] !== 3 || b.length !== 64) { throw new Error('not a GW_NORMAL_CLIENT request'); }
  return {
    address: [...b.subarray(2, 6)].join('.'),
    service: asciiField(b, 10, 10),
    codePage: asciiField(b, 20, 4),
    optionLevel: b[29]!,
    logicalUnit: asciiField(b, 30, 8),
    transactionProgram: asciiField(b, 38, 8),
    conversationId: asciiField(b, 46, 8),
    appcVersion: b[54]!,
    acceptInfo: b[55]!,
    index: b.readInt16BE(56),
    returnCode: b.readUInt32BE(58),
    echoData: b[62]!
  };
}

export function encodeGateway(r: GatewayRecord): Buffer {
  const b = Buffer.alloc(64);
  b[0] = 2; b[1] = 3;
  r.address.split('.').forEach((x, i) => { b[2 + i] = +x & 0xff; });
  putAscii(b, 10, 10, r.service, 0);
  putAscii(b, 20, 4, r.codePage, 0x30);
  b[29] = r.optionLevel;
  putAscii(b, 30, 8, r.logicalUnit, 0x20);
  putAscii(b, 38, 8, r.transactionProgram, 0x20);
  putAscii(b, 46, 8, r.conversationId, 0x20);
  b[54] = r.appcVersion; b[55] = r.acceptInfo;
  b.writeInt16BE(r.index, 56);
  b.writeUInt32BE(r.returnCode >>> 0, 58);
  b[62] = r.echoData;
  return b;
}

/* ── APPC: 48-byte common header + 32-byte operation info + data ────────────────────────────── */
export const APPC = {
  INITIALIZE: 0x01, ALLOCATE: 0x05, SEND_DATA: 0x07, ASEND_DATA: 0x08, RECEIVE: 0x09, ARECEIVE: 0x0a,
  DEALLOCATE: 0x0b, SET_TP_NAME: 0x0d, SET_PARTNER_LU_NAME: 0x0f, FLUSH: 0x1b, SAP_SEND: 0xcb
};
export const APPC_HEADER = 80;
export const APPC_FRAGMENT = 28000;            /* application bytes per data record */
export const CM_DEALLOCATED_NORMAL = 18;

export interface AppcRecord { fn: number; protocol: number; mode: number; sapParamLen: number; info: number; vector: number; appcRc: number; sapRc: number; conversationId: Buffer; op: Buffer; data: Buffer }
export function decodeAppc(p: Buffer): AppcRecord {
  if (p.length < 48) { throw new Error(`APPC record of ${p.length} bytes is too short`); }
  if (p[0] !== 6) { throw new Error(`APPC protocol version ${p[0]} is not supported`); }
  return {
    fn: p[1]!, protocol: p[2]!, mode: p[3]!,
    sapParamLen: p.readUInt16BE(26), info: p[30]!, vector: p[31]!,
    appcRc: p.readUInt32BE(32), sapRc: p.readUInt32BE(36),
    conversationId: Buffer.from(p.subarray(40, 48)),
    op: p.length >= 80 ? p.subarray(48, 80) : Buffer.alloc(32),
    data: p.length > 80 ? p.subarray(80) : Buffer.alloc(0)
  };
}

/* the 32-byte connection info: short destination, LU, TP (8 ASCII each), type, client info, indices */
export function extInfo({ dest = '', lu = '', tp = '', type = 0, clientInfo = 0, commIdx = 0, connIdx = 0 }: { dest?: string; lu?: string; tp?: string; type?: number; clientInfo?: number; commIdx?: number; connIdx?: number } = {}): Buffer {
  const b = Buffer.alloc(32);
  const name = (off: number, s: string): void => { b.fill(s ? 0x20 : 0, off, off + 8); b.write(s, off, 'latin1'); };
  name(0, dest); name(8, lu); name(16, tp);
  b[24] = type; b[25] = clientInfo;
  b.writeUInt16BE(commIdx, 28); b.writeUInt16BE(connIdx, 30);
  return b;
}

export interface AppcSpec { fn: number; conversationId: Buffer; info2?: number; info3?: number; info4?: number; info?: number; vector?: number; appcRc?: number; sapRc?: number; sapParamLen?: number; op?: Buffer; data?: Buffer }
export function appcRecord({ fn, conversationId, info2 = 0, info3 = 0, info4 = 0, info = 0, vector = 0, appcRc = 0, sapRc = 0, sapParamLen = 0, op = Buffer.alloc(32), data = Buffer.alloc(0) }: AppcSpec): Buffer {
  const b = Buffer.alloc(APPC_HEADER + data.length);
  b[0] = 6; b[1] = fn; b[2] = 2; b[3] = 0;
  b.writeUInt16BE(0xffff, 4);                    /* uid */
  b[10] = info2;
  b[16] = info3;
  b[21] = info4;
  b.writeUInt16BE(sapParamLen, 26);
  b[30] = info; b[31] = vector;
  b.writeUInt32BE(appcRc >>> 0, 32); b.writeUInt32BE(sapRc >>> 0, 36);
  conversationId.copy(b, 40, 0, 8);
  op.copy(b, 48, 0, 32);
  data.copy(b, 80);
  return b;
}

/*
 * One RFC reply as APPC data records: a single final F_SAP_SEND when it fits, else a non-final
 * F_SAP_SEND followed by F_RECEIVE continuations, the last one final. A terminal reply (an ABAP
 * runtime error or MESSAGE ends the conversation) carries CM_DEALLOCATED_NORMAL.
 */
export function appcReply(data: Buffer, { conversationId, connIdx, terminal = false }: { conversationId: Buffer; connIdx: number; terminal?: boolean }): Buffer[] {
  const records: Buffer[] = [];
  const chunks: Buffer[] = [];
  for (let o = 0; o < data.length || !chunks.length; o += APPC_FRAGMENT) { chunks.push(data.subarray(o, o + APPC_FRAGMENT)); }
  chunks.forEach((chunk, i) => {
    const final = i === chunks.length - 1 && !terminal;
    const op = extInfo({ commIdx: 0, connIdx });
    op.writeUInt16BE(34048, 2);                   /* receive buffer capacity */
    op.writeUInt16BE(chunk.length, 10);           /* this record's byte count */
    records.push(appcRecord({
      fn: i === 0 ? APPC.SAP_SEND : APPC.RECEIVE, conversationId,
      info: final ? 5 : 1, vector: final ? 0x0c : (i === 0 ? 0x08 : 0), sapParamLen: final ? 8 : 0,
      appcRc: terminal && i === chunks.length - 1 ? CM_DEALLOCATED_NORMAL : 0,
      op, data: chunk
    }));
  });
  return records;
}

/* ── CPIC: chained fields [previous tag u16][tag u16][length u16 | ffff + i32][value] ──────── */
export const TAG = {
  DEST: 0x0006, CLIENT_ADDR: 0x0007, PARTNER_HOST: 0x0008, KERNEL: 0x000b, CONN_TYPE: 0x0011,
  KERNEL_REL: 0x0012, KERNEL_PATCH: 0x0013, SYS_CODEPAGE: 0x0016, PARTNER_SYS: 0x0018,
  START: 0x0101, FUNCTION: 0x0102, PROTOCOL: 0x0103, CAPABILITIES: 0x0106,
  USER: 0x0111, CLIENT: 0x0114, LANGUAGE: 0x0115, PASSWORD: 0x0117, PROGRAM: 0x0130, LOGON_STATUS: 0x0161,
  PARAM_NAME: 0x0201, PARAM_VALUE: 0x0203, REQUESTED: 0x0205,
  TABLE_NAME: 0x0301, TABLE_HEADER: 0x0302, TABLE_CONTENT: 0x0303, TABLE_COMPR: 0x0304, LOGON_MARKER: 0x0337,
  EXC_KEY: 0x0401, ERR_MESSAGE: 0x0402, RUNTIME_ID: 0x0403, T100_TEXT: 0x0404,
  MSG_V1: 0x0411, MSG_V2: 0x0412, MSG_V3: 0x0413, MSG_V4: 0x0414, MSG_CLASS: 0x0415, MSG_TYPE: 0x0416, MSG_NUMBER: 0x0417,
  CALL_STATUS: 0x0420,
  RESPONSE_START: 0x0500, UNICODE: 0x0501, CONTEXT_END: 0x0502, RESPONSE_CTX: 0x0503, CALL_CTX: 0x0512, SESSION: 0x0514,
  RESET_DONE: 0x0523, TICKET: 0x0670, XRFC_PARAM: 0x3c02, XRFC_DATA: 0x3c05, END: 0xffff
} as const;
/* one CPIC field: its tag and its value (none for a marker) */
export interface ChainField { tag: number; value?: Buffer }

export function encodeChain(prev: number, fields: readonly ChainField[]): Buffer {
  const parts: Buffer[] = [];
  for (const f of fields) {
    const v = f.value || Buffer.alloc(0);
    const h = Buffer.alloc(v.length < 0xffff ? 6 : 10);
    h.writeUInt16BE(prev, 0); h.writeUInt16BE(f.tag, 2);
    if (v.length < 0xffff) { h.writeUInt16BE(v.length, 4); } else { h.writeUInt16BE(0xffff, 4); h.writeInt32BE(v.length, 6); }
    parts.push(h, v);
    prev = f.tag;
  }
  return Buffer.concat(parts);
}

/* decode a chain through its End field; returns { fields, end } (end = offset after the End field) */
export function decodeChain(buf: Buffer, prev: number, offset = 0): { fields: Required<ChainField>[]; end: number } {
  const fields: Required<ChainField>[] = [];
  let o = offset;
  while (o < buf.length) {
    if (o + 6 > buf.length) { throw new Error('CPIC field header is truncated'); }
    const p = buf.readUInt16BE(o), tag = buf.readUInt16BE(o + 2);
    if (p !== prev) { throw new Error(`CPIC chain broken at offset ${o}: previous tag ${p.toString(16)}, expected ${prev.toString(16)}`); }
    let len = buf.readUInt16BE(o + 4), vo = o + 6;
    if (len === 0xffff) { if (o + 10 > buf.length) { throw new Error('CPIC extended length is truncated'); } len = buf.readInt32BE(o + 6); vo = o + 10; }
    if (len < 0 || vo + len > buf.length) { throw new Error('CPIC field value is truncated'); }
    fields.push({ tag, value: buf.subarray(vo, vo + len) });
    o = vo + len;
    prev = tag;
    if (tag === TAG.END) { return { fields, end: o }; }
  }
  throw new Error('CPIC chain has no End field');
}

/* ── the logon password field: 4-byte LE seed, then the password XOR a table and the seed ─── */
const SCRAMBLE = Buffer.from([
  0xf0, 0xed, 0x53, 0xb8, 0x32, 0x44, 0xf1, 0xf8, 0x76, 0xc6, 0x79, 0x59, 0xfd,
  0x4f, 0x13, 0xa2, 0xc1, 0x51, 0x95, 0xec, 0x54, 0x83, 0xc2, 0x34, 0x77, 0x49,
  0x43, 0xa2, 0x7d, 0xe2, 0x65, 0x96, 0x5e, 0x53, 0x98, 0x78, 0x9a, 0x17, 0xa3,
  0x3c, 0xd3, 0x83, 0xa8, 0xb8, 0x29, 0xfb, 0xdc, 0xa5, 0x55, 0xd7, 0x02, 0x77,
  0x84, 0x13, 0xac, 0xdd, 0xf9, 0xb8, 0x31, 0x16, 0x61, 0x0e, 0x6d, 0xfa
]);

export function unscramblePassword(field: Buffer): string {
  if (field.length < 4 || field.length > 44) { throw new Error('password field has an invalid length'); }
  const seed = field.readUInt32LE(0);
  const start = (((seed ^ (seed >>> 5)) >>> 0) ^ ((seed << 1) >>> 0)) >>> 0;
  const out = Buffer.alloc(field.length - 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = field[4 + i]! ^ SCRAMBLE[(start + i) & 0x3f]! ^ ((seed * i * i - i) & 0xff);
  }
  return out.toString('latin1');
}
