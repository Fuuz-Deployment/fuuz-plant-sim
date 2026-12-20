/*
 * openprotocol.ts: Open Protocol framing (the published torque-controller protocol), shared by the
 * simulator's server, its tests and the Fuuz flow builder (which mirrors parse0061 in JSONata).
 *
 * A message is ASCII: a 20-character header, the data field, then one NUL (0x00).
 *   Length    4  total length of header + data (not the NUL), zero-padded
 *   MID       4  message id, e.g. 0061
 *   Revision  3  "001" (spaces = 1)
 *   No ack    1  "1" = the sender does not want an acknowledge (spaces = 0)
 *   Station   2  station id (spaces = 1)
 *   Spindle   2  spindle id (spaces = 1)
 *   Sequence  2  link-level sequence number   *   Parts     1  number of message parts      } spaces: link-level acknowledging not in use (all we do)
 *   Part      1  message part number         /
 * Data fields of most MIDs are "<2-digit parameter id><fixed-width value>".
 */
export const NUL = '\u0000';

const pad0 = (v: unknown, w: number): string => String(Math.max(0, Math.round(+(v as number) || 0))).padStart(w, '0').slice(-w);
const padR = (v: unknown, w: number): string => String(v ?? '').slice(0, w).padEnd(w, ' ');

export interface FrameOptions { rev?: number; noAck?: boolean; station?: number; spindle?: number }

export function frame(mid: number, data = '', { rev = 1, noAck = false, station = 1, spindle = 1 }: FrameOptions = {}): string {
  const head = pad0(20 + data.length, 4) + pad0(mid, 4) + pad0(rev, 3) + (noAck ? '1' : '0') + pad0(station, 2) + pad0(spindle, 2) + '    ';
  return head + data + NUL;
}

/* split a receive buffer into complete messages; returns { messages, rest } */
export function split(buf: string): { messages: string[]; rest: string } {
  const messages: string[] = [];
  let i: number;
  while ((i = buf.indexOf(NUL)) >= 0) { const m = buf.slice(0, i); buf = buf.slice(i + 1); if (m.trim()) { messages.push(m.replace(/^[\r\n]+/, '')); } }
  return { messages, rest: buf };
}

export interface Header { length: number | null; mid: string; rev: number; noAck: boolean; station: number; spindle: number; data: string }

export function parseHeader(msg: string): Header {
  const n = (s: string): number | null => (s.trim() === '' ? null : +s);
  return {
    length: n(msg.slice(0, 4)), mid: msg.slice(4, 8), rev: n(msg.slice(8, 11)) || 1,
    noAck: msg.slice(11, 12) === '1', station: n(msg.slice(12, 14)) || 1, spindle: n(msg.slice(14, 16)) || 1,
    data: msg.slice(20)
  };
}

/* MID 0004 Command error: the MID that failed + a 2-digit error code (the spec's error-code table under MID 0004).
   01 Invalid data, 02 Parameter set ID not present, 09 / 10 last tightening subscription already exists / does not
   exist, 79 Command failed, 96 Client already connected, 97 MID revision unsupported, 99 Unknown MID.
   NOT_STARTED: the spec has no code for "communication not started"; 97 is kept for it (see the conformance report). */
export const ERR = { CLIENT_ALREADY_CONNECTED: 96, SUBSCRIPTION_EXISTS: 9, SUBSCRIPTION_MISSING: 10, UNKNOWN_MID: 99, PSET_UNKNOWN: 2, TOOL_DISABLED: 79, NOT_STARTED: 97, INVALID_DATA: 1, REVISION_UNSUPPORTED: 97 } as const;
/* the highest revision of each MID the controller accepts (all from revision 1); a higher one gets MID 0004 error 97 */
export const SUPPORTED_REVISIONS: Readonly<Record<number, number>> = { 1: 1, 3: 1, 18: 1, 19: 1, 42: 1, 43: 1, 60: 1, 62: 1, 63: 1, 9999: 1 };
export const error0004 = (mid: number, code: number): string => frame(4, pad0(mid, 4) + pad0(code, 2));
export const accept0005 = (mid: number): string => frame(5, pad0(mid, 4));

/* MID 0002 Communication start acknowledge, revision 1 */
export const start0002 = ({ cellId = 1, channelId = 1, controllerName = '' }: { cellId?: number; channelId?: number; controllerName?: string }): string =>
  frame(2, '01' + pad0(cellId, 4) + '02' + pad0(channelId, 2) + '03' + padR(controllerName, 25));

/* MID 0061 Last tightening result data, revision 1 (23 parameters, 211 data characters). Torques ×100, angles in degrees. */
export interface Result0061 {
  cellId: number; channelId: number; controllerName: string; vin: string; jobId: number; pset: number;
  batchSize: number; batchCounter: number; tighteningStatus: number; torqueStatus: number; angleStatus: number;
  torqueMin: number; torqueMax: number; torqueTarget: number; torque: number;
  angleMin: number; angleMax: number; angleTarget: number; angle: number;
  timestamp: string; psetChangedAt: string; batchStatus: number; tighteningId: number;
}
type FieldKind = 'a' | 't' | undefined;
export const MID0061_FIELDS: ReadonlyArray<readonly [string, keyof Result0061, number, FieldKind?]> = [
  ['01', 'cellId', 4], ['02', 'channelId', 2], ['03', 'controllerName', 25, 'a'], ['04', 'vin', 25, 'a'], ['05', 'jobId', 2],
  ['06', 'pset', 3], ['07', 'batchSize', 4], ['08', 'batchCounter', 4], ['09', 'tighteningStatus', 1], ['10', 'torqueStatus', 1],
  ['11', 'angleStatus', 1], ['12', 'torqueMin', 6, 't'], ['13', 'torqueMax', 6, 't'], ['14', 'torqueTarget', 6, 't'], ['15', 'torque', 6, 't'],
  ['16', 'angleMin', 5], ['17', 'angleMax', 5], ['18', 'angleTarget', 5], ['19', 'angle', 5],
  ['20', 'timestamp', 19, 'a'], ['21', 'psetChangedAt', 19, 'a'], ['22', 'batchStatus', 1], ['23', 'tighteningId', 10]
];

export function result0061(r: Result0061): string {
  const data = MID0061_FIELDS.map(([id, key, w, kind]) => id + (kind === 'a' ? padR(r[key], w) : pad0(kind === 't' ? (+r[key] || 0) * 100 : r[key], w))).join('');
  return frame(61, data);
}

export function parse0061(data: string): Result0061 {
  const out: Record<string, string | number> = {};
  let p = 0;
  for (const [id, key, w, kind] of MID0061_FIELDS) {
    if (data.slice(p, p + 2) !== id) { throw new Error(`MID 0061: expected parameter ${id} at ${p}, got "${data.slice(p, p + 2)}"`); }
    const raw = data.slice(p + 2, p + 2 + w);
    out[key] = kind === 'a' ? raw.trimEnd() : kind === 't' ? +raw / 100 : +raw;
    p += 2 + w;
  }
  return out as unknown as Result0061;
}

/* "YYYY-MM-DD:HH:MM:SS", the protocol's own time stamp format (controller local time) */
export function opTime(ms: number = Date.now()): string {
  const d = new Date(ms), z = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}:${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
}
