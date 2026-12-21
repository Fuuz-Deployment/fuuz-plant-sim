/*
 * szl.ts — System Status Lists (SZL) the CPU answers to Read SZL (PROTOCOL.md §4).
 *
 * build(id, index, ctx) → Buffer `SZL-ID (2) | index (2) | LENTHDR (2) | N_DR (2) | records`
 * or { error } (userdata error word, e.g. 0xD401 "SZL ID not available").
 *
 * Layouts follow the confirmed real-CPU dumps: 0x0011 with 5 records on an S7-1500 (0001, 0006,
 * 0007, 0080, 0081) and 3 on an S7-1200 (MLFB repeated in 0007); MLFB 20 bytes, space padded
 * ("6ES7 516-3AN02-0AB0 "); firmware as 'V' major / minor / patch at the end of record 0007.
 * 0x001C records are 34 bytes in the order Snap7 / python-snap7 / nmap parse at fixed offsets
 * (0001 AS name, 0002 module name, 0003 plant id, 0004 copyright, 0005 serial, 0007 module type
 * name, then 0008 memory card serial). 0x0424 puts the mode nibble at record byte 3 (S7.Net reads
 * s7data[37], Snap7 opData[7]). Values not confirmed on a real CPU are listed in PROTOCOL.md §10.
 * ctx: { family, identity, deviceName, running, maxPdu, maxConnections, refuse: Set<number> }
 */

/* the device identity fields the SZLs carry (sim.cfg.device.identity, free-form) */
export interface S7Identity {
  orderNumber?: unknown; firmware?: unknown; hwVersion?: unknown; serial?: unknown; asName?: unknown; moduleName?: unknown;
  moduleTypeName?: unknown; plantId?: unknown; copyright?: unknown; bootLoader?: unknown; memoryCard?: unknown; memoryCardSerial?: unknown;
  [k: string]: unknown;
}
export interface SzlContext {
  family: string | number;
  identity?: S7Identity;
  deviceName?: string;
  running?: boolean;
  stateSince?: number;
  maxPdu: number;
  maxConnections: number;
  refuse?: Set<number>;
}

const pad = (s: unknown, n: number, fill = 0x20): Buffer => { const b = Buffer.alloc(n, fill); Buffer.from(String(s ?? ''), 'latin1').subarray(0, n).copy(b); return b; };

/* 'V2.9.2' → [2, 9, 2] */
export function parseVersion(v: unknown, dflt: [number, number, number] = [1, 0, 0]): [number, number, number] {
  const m = String(v ?? '').match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : dflt;
}

export function mlfb(order: unknown): Buffer {
  /* real format: "6ES7 516-3AN02-0AB0 " — a space after 6ES7, padded to 20 */
  const s = String(order || '').trim().replace(/^6ES7(?=\d)/, '6ES7 ');
  return pad(s, 20, 0x20);
}

function list(id: number, index: number, recLen: number, records: Buffer[]): Buffer {
  const b = Buffer.alloc(8 + recLen * records.length);
  b.writeUInt16BE(id, 0); b.writeUInt16BE(index, 2); b.writeUInt16BE(recLen, 4); b.writeUInt16BE(records.length, 6);
  records.forEach((r, i) => r.copy(b, 8 + i * recLen, 0, recLen));
  return b;
}

/* 0x0011 record: index (2) MLFB (20) BGTyp (2) Ausbg (2) Ausbe (2) = 28 bytes */
function rec11(index: number, text: Buffer | string, ausbg: number, ausbe: number, bgtyp = 0): Buffer {
  const r = Buffer.alloc(28);
  r.writeUInt16BE(index, 0); (Buffer.isBuffer(text) ? text : pad(text, 20)).copy(r, 2);
  r.writeUInt16BE(bgtyp, 22); r.writeUInt16BE(ausbg, 24); r.writeUInt16BE(ausbe, 26);
  return r;
}
const verWords = (v: unknown): [number, number] => { const [a, b, c] = parseVersion(v); return [0x5600 | (a & 0xFF), ((b & 0xFF) << 8) | (c & 0xFF)]; };

export function records0011(ctx: SzlContext): Buffer[] {
  const id = ctx.identity || {};
  const order = mlfb(id.orderNumber);
  const hw = Number(id.hwVersion ?? 1);
  const [fw1, fw2] = verWords(id.firmware);
  if (ctx.family === '1200') {
    /* 1214C dump: 00 00 | 00 10 | 20 20 on 0001/0006; MLFB repeated in 0007 */
    return [rec11(0x0001, order, hw, 0x2020), rec11(0x0006, order, hw, 0x2020), rec11(0x0007, order, fw1, fw2)];
  }
  if (ctx.family === '300') {
    const [b1, b2] = verWords(id.bootLoader || 'V3.3.0');
    return [rec11(0x0001, order, hw, 0), rec11(0x0006, order, hw, 0), rec11(0x0007, pad('', 20), fw1, fw2), rec11(0x0081, pad('Boot Loader', 20), b1, b2)];
  }
  const [b1, b2] = verWords(id.bootLoader || 'V3.3.0');
  return [
    rec11(0x0001, order, hw, 0), rec11(0x0006, order, hw, 0), rec11(0x0007, pad('', 20), fw1, fw2),
    rec11(0x0080, mlfb(id.memoryCard || '6ES7 954-8LE03-0AA0'), 0x0100, 0), rec11(0x0081, pad('Boot Loader', 20), b1, b2)
  ];
}

/* 0x001C record: index (2) + 32 bytes text, NUL padded (padding unconfirmed) */
function rec1C(index: number, text: unknown): Buffer { const r = Buffer.alloc(34); r.writeUInt16BE(index, 0); pad(text, 32, 0).copy(r, 2); return r; }

export function records001C(ctx: SzlContext): Buffer[] {
  const id = ctx.identity || {};
  const r = [
    rec1C(0x0001, id.asName || ''),
    rec1C(0x0002, ctx.deviceName || id.moduleName || 'PLC_1'),
    rec1C(0x0003, id.plantId || ''),
    rec1C(0x0004, id.copyright || 'Original Siemens Equipment'),
    rec1C(0x0005, id.serial || ''),
    rec1C(0x0007, id.moduleTypeName || '')
  ];
  if (ctx.family !== '1200') { r.push(rec1C(0x0008, id.memoryCardSerial || '')); }
  return r;
}

function dtBytes(ms: number): Buffer {
  const d = new Date(ms); const bcd = (n: number): number => ((Math.floor(n / 10) % 10) << 4) | (n % 10); const y = d.getUTCFullYear() % 100; const mss = d.getUTCMilliseconds();
  return Buffer.from([bcd(y), bcd(d.getUTCMonth() + 1), bcd(d.getUTCDate()), bcd(d.getUTCHours()), bcd(d.getUTCMinutes()), bcd(d.getUTCSeconds()), bcd(Math.floor(mss / 10)), ((mss % 10) << 4) | (d.getUTCDay() + 1)]);
}

/* 0x0424: ereig (2) ae (1) bzu-id (1) res (4) anlinfo (4) time (8) = 20 bytes */
function rec0424(ctx: SzlContext): Buffer {
  const r = Buffer.alloc(20);
  const run = ctx.running;
  r.writeUInt16BE(run ? 0x4302 : 0x4304, 0); r[2] = 0xFF;
  r[3] = run ? 0x08 : 0x04;                 /* requested mode (low nibble): RUN 8, STOP (internal) 4 */
  dtBytes(ctx.stateSince || Date.now()).copy(r, 12);
  return r;
}

/* 0x0131 index 1: index (2) max PDU (2) max connections (2) MPI rate (4) bus rate (4) … = 40 bytes */
function rec0131(ctx: SzlContext): Buffer {
  const r = Buffer.alloc(40);
  r.writeUInt16BE(0x0001, 0); r.writeUInt16BE(ctx.maxPdu, 2); r.writeUInt16BE(ctx.maxConnections, 4);
  r.writeUInt32BE(187500, 6); r.writeUInt32BE(12000000, 10);
  return r;
}

/* 0x0232 index 4 (protection): index, sch_schal, sch_par, sch_rel, bart_sch, anl_sch … = 40 bytes */
function rec0232(ctx: SzlContext): Buffer {
  const r = Buffer.alloc(40);
  r.writeUInt16BE(0x0004, 0); r.writeUInt16BE(1, 2); r.writeUInt16BE(0, 4); r.writeUInt16BE(1, 6);
  r.writeUInt16BE(ctx.running ? 1 : 3, 8);   /* mode switch: 1 RUN, 3 STOP */
  r.writeUInt16BE(0, 10);
  return r;
}

export const SUPPORTED = [0x0000, 0x0011, 0x0111, 0x001C, 0x011C, 0x0131, 0x0232, 0x0424];

export function build(id: number, index: number, ctx: SzlContext): Buffer | { error: number } {
  if (ctx.refuse?.has(id) || ctx.refuse?.has(id & 0x00FF)) { return { error: 0xD401 }; }
  switch (id) {
    case 0x0000: {
      const ids = SUPPORTED.filter(x => !ctx.refuse?.has(x) && !ctx.refuse?.has(x & 0xFF));
      return list(0x0000, 0, 2, ids.map(x => { const b = Buffer.alloc(2); b.writeUInt16BE(x); return b; }));
    }
    /* 0x0011 is "all identification records": the index is ignored (nmap asks for index 1 and parses three) */
    case 0x0011: return list(0x0011, index, 28, records0011(ctx));
    case 0x0111: { const r = records0011(ctx).filter(x => x.readUInt16BE(0) === index); return r.length ? list(0x0111, index, 28, r) : { error: 0xD402 }; }
    case 0x001C: return list(0x001C, index, 34, records001C(ctx));
    case 0x011C: { const r = records001C(ctx).filter(x => x.readUInt16BE(0) === index); return r.length ? list(0x011C, index, 34, r) : { error: 0xD402 }; }
    case 0x0131: return index === 1 || index === 0 ? list(0x0131, 1, 40, [rec0131(ctx)]) : { error: 0xD402 };
    case 0x0232: return list(0x0232, 4, 40, [rec0232(ctx)]);
    case 0x0424: return list(0x0424, 0, 20, [rec0424(ctx)]);
    default: return { error: 0xD401 };
  }
}

export { dtBytes };
