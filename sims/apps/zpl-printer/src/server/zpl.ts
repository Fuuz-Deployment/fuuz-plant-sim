/*
 * zpl.ts: the printer's side of a raw-TCP (port 9100) ZPL stream. No printing here, only parsing and the
 * host-status answers; src/server/printer.ts does the queue and the label store.
 *
 *   new ZplStream().push(text)  -> [{ kind: 'format', zpl } | { kind: 'tilde', cmd, arg, raw }]
 *     A format runs from ^XA to ^XZ (case-insensitive) and may arrive in any number of TCP chunks; several
 *     formats may arrive in one chunk. Tilde commands outside a format are host commands, acted on at once
 *     (the printer does that even while paused). Anything else between formats is ignored.
 *     stream.pending is true while a format has started but not ended (the ~HS "partial format" flag).
 *   quantityOf(zpl)             -> ^PQ total quantity (1 when absent)
 *   hostStatus(s) / hostIdent(s) / hostErrors(s)  -> the ~HS, ~HI and ~HQES answers
 *
 * Changed prefixes (^CC / ~CT / ^CD) and stored formats (^DF / ^XF) are not supported.
 */
import { tokenize } from '../render.ts';

export type ZplItem = { kind: 'format'; zpl: string } | { kind: 'tilde'; cmd: string; arg: string; raw: string };

/* the printer's receive buffer (~HI reports 8192KB): room for a full label graphic at 600 dpi; a longer item is dropped */
const MAX_PENDING = 8 * 1024 * 1024;
/* host commands that take a fixed-length argument right after the two letters */
const FIXED_ARG: Record<string, number> = { HQ: 2 };
const FORMAT_END = /\^XZ/i, TILDE_END = /[\^~\r\n]/;

export class ZplStream {
  dropped = 0;
  /* the unfinished item, in pieces: a long graphic is joined once, when its end has come, not again for every chunk */
  parts: string[] = [];
  size = 0;
  tail = '';                     /* its last two characters: ^XZ may be split across chunks */
  stop: RegExp | null = null;    /* what ends it, while it waits for that */

  get buf(): string { return this.parts.join(''); }
  get pending(): boolean { return /^\^XA/i.test(this.parts[0] ?? ''); }

  push(text: string): ZplItem[] {
    this.parts.push(text);
    this.size += text.length;
    const probe = this.tail + text;
    if (this.stop && this.size <= MAX_PENDING && !this.stop.test(probe)) { this.tail = probe.slice(-2); return []; }
    this.stop = null;
    const out: ZplItem[] = [];
    let b = this.buf;
    /* b starts at an unfinished item: keep it for the next chunk */
    const wait = (stop: RegExp) => { if (b.length > MAX_PENDING) { b = ''; this.dropped++; } else { this.stop = stop; } };
    for (;;) {
      const at = b.search(/\^XA|~/i);
      if (at < 0) {
        /* keep a trailing "^" or "^X" that may become ^XA with the next chunk */
        const caret = b.lastIndexOf('^');
        b = caret >= 0 && caret >= b.length - 2 ? b.slice(caret) : '';
        break;
      }
      b = b.slice(at);
      if (b[0] === '~') {
        const cmd = b.slice(1, 3).toUpperCase();
        if (cmd.length < 2) { break; }
        let end: number;
        const fixed = FIXED_ARG[cmd];
        if (fixed !== undefined) {
          end = 3 + fixed;
          if (b.length < end) { break; }
        } else {
          const n = b.slice(3).search(TILDE_END);
          end = n < 0 ? b.length : 3 + n;
          if (end === b.length && !/^(HS|HI|HM|JA|PS|PP|JR)$/.test(cmd)) { wait(TILDE_END); break; }
        }
        out.push({ kind: 'tilde', cmd, arg: b.slice(3, end).toUpperCase(), raw: b.slice(0, end) });
        b = b.slice(end);
        continue;
      }
      const xz = b.slice(3).search(FORMAT_END);
      if (xz < 0) { wait(FORMAT_END); break; }
      const end = 3 + xz + 3;
      out.push({ kind: 'format', zpl: b.slice(0, end) });
      b = b.slice(end);
    }
    this.parts = [b];
    this.size = b.length;
    this.tail = b.slice(3).slice(-2);
    return out;
  }
}

export function quantityOf(zpl: string): number {
  const pq = tokenize(zpl).filter(t => t.cmd === 'PQ').pop();
  if (!pq) { return 1; }
  const q = parseInt(pq.params.split(',')[0] ?? '', 10);
  return Number.isFinite(q) && q > 0 ? q : 1;
}

const STX = '\u0002', ETX = '\u0003', CRLF = '\r\n';
const pad = (v: unknown, n: number) => String(Math.max(0, Math.floor(+(v as number) || 0))).padStart(n, '0').slice(-n);
const b01 = (v: unknown) => (v ? '1' : '0');

/*
 * ~HS: three framed strings, each <STX>…<ETX><CR><LF>.
 *   1: aaa comm settings, b paper out, c pause, dddd label length (dots), eee formats in the receive buffer,
 *      f buffer full, g diagnostic mode, h partial format, iii unused, j corrupt RAM, k under temperature, l over temperature
 *   2: mmm function settings, n unused, o head up, p ribbon out, q thermal transfer, r print mode, s print width mode,
 *      t label waiting, uuuuuuuu labels remaining in the batch, v format while printing, www graphics stored
 *   3: xxxx password, y static RAM installed
 */
/* what the ~HS / ~HQES answers read from the printer status */
export interface HostStatusInput {
  paperOut: boolean; paused: boolean; labelLengthDots: number; formatsQueued: number; bufferFull: boolean; partialFormat?: boolean;
  headOpen: boolean; ribbonOut: boolean; thermalTransfer: boolean; labelsRemaining: number
}
export function hostStatus(s: HostStatusInput): string {
  const l1 = ['030', b01(s.paperOut), b01(s.paused), pad(s.labelLengthDots, 4), pad(s.formatsQueued, 3), b01(s.bufferFull), '0', b01(s.partialFormat), '000', '0', '0', '0'].join(',');
  const l2 = ['001', '0', b01(s.headOpen), b01(s.ribbonOut), b01(s.thermalTransfer), '2', '6', '0', pad(s.labelsRemaining, 8), '1', '000'].join(',');
  const l3 = ['1234', '0'].join(',');
  return [l1, l2, l3].map(x => STX + x + ETX + CRLF).join('');
}

/* ~HI: model, firmware, dots per mm, memory, options */
export function hostIdent(s: { model: string; firmware: string; dpmm: number }): string {
  return STX + [s.model, s.firmware, s.dpmm, '8192KB', ''].join(',') + ETX + CRLF;
}

/* ~HQES: error and warning bit fields (errors: 1 paper out, 2 ribbon out, 4 head open). */
export function hostErrors(s: Pick<HostStatusInput, 'paperOut' | 'ribbonOut' | 'headOpen'>): string {
  const bits = (s.paperOut ? 1 : 0) | (s.ribbonOut ? 2 : 0) | (s.headOpen ? 4 : 0);
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, '0');
  const line = (label: string, n: number) => `  ${label.padEnd(16)}${n ? 1 : 0} 00000000 ${hex(n)}`;
  return STX + CRLF + CRLF + '  PRINTER STATUS' + CRLF + line(' ERRORS:', bits) + CRLF + line(' WARNINGS:', 0) + CRLF + ETX + CRLF;
}
