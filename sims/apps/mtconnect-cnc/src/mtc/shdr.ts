/*
 * shdr.ts — the SHDR adapter (TCP server; the agent connects to it), fed by feed.ts.
 *
 *   value:      2026-11-28T10:00:00.123Z|execution|ACTIVE
 *   condition:  2026-11-28T10:00:00.123Z|Xtravel|FAULT|500||HIGH|OVER TRAVEL ( +X )    (alone on its line)
 *   clear one:  …|Xtravel|NORMAL|500|||          clear all: …|Xtravel|NORMAL||||
 *   heartbeat:  agent "* PING" → adapter "* PONG <ms>"
 * On connect the adapter sends its `*` header lines, then a full snapshot (the agent's view is
 * UNAVAILABLE until then). When the feed's link goes down, every agent socket is closed and new
 * connections are refused until it comes back: the agent then marks the device's items UNAVAILABLE,
 * exactly what a client sees when a real machine's adapter drops (PROTOCOL.md §3.3, §6.7).
 */
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { keepAlive } from '@fuuz-sims/sdk';
import type { DataItem } from './devices.ts';
import type { Feed } from './feed.ts';
import type { Obs } from './xml.ts';

export type LogFn = (dir: string, msg: string) => void;

/*
 * Escape a value (SHDR 2): wrap in quotes and backslash `\`, `"` and `|` when it contains a pipe, or when it starts
 * with a quote (cppagent's ShdrTokenizer would otherwise read a leading quote as the start of a quoted token and drop
 * the quotes of a value such as "ABC").
 */
export const shdrValue = (v: unknown): string => {
  const s = String(v ?? '').replace(/[\r\n]+/g, ' ');
  return s.includes('|') || s.trimStart().startsWith('"') ? '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\|/g, '\\|') + '"' : s;
};
/* bytes that may wait for an agent that does not read, before it is dropped (it reconnects and gets a new snapshot) */
const MAX_BEHIND = 4e6;
const clean = (s: unknown) => String(s ?? '').replace(/[|\r\n]/g, ' ');

/*
 * One observation as an SHDR line. di (the data item, optional) selects the token layout cppagent expects:
 * MESSAGE events take two tokens, `<nativeCode>|<text>` (cppagent ShdrTokenMapper s_message; SHDR "Messages"),
 * so a MESSAGE value goes out as `ts|id||text`, not `ts|id|text` (which cppagent reads as a nativeCode with no value).
 */
export function shdrLine(o: Obs, di?: DataItem): string {
  const ts = new Date(o.ts || Date.now()).toISOString();
  if (o.kind === 'condition') { return `${ts}|${o.id}|${o.level}|${clean(o.nativeCode)}|${clean(o.nativeSeverity)}|${clean(o.qualifier)}|${clean(o.text)}`; }
  if (di && di.category === 'EVENT' && di.type === 'MESSAGE') { return `${ts}|${o.id}|${shdrValue(o.nativeCode ?? '')}|${shdrValue(o.value)}`; }
  return `${ts}|${o.id}|${shdrValue(o.value)}`;
}

export interface ShdrOptions { host?: string; port?: number; heartbeatMs?: number; header?: () => string[]; log?: LogFn }

export class ShdrAdapter {
  feed: Feed;
  host: string;
  port: number;
  heartbeatMs: number;
  header: () => string[];
  log: LogFn;
  sockets: Set<net.Socket>;
  server: net.Server | null;
  onObs: (o: Obs) => void;
  onLink: (up: boolean) => void;

  /* opts: { host, port, heartbeatMs, header: () => [lines without '* '] , log } */
  constructor(feed: Feed, opts: ShdrOptions = {}) {
    this.feed = feed;
    this.host = opts.host || '127.0.0.1';
    this.port = opts.port ?? 7878;
    this.heartbeatMs = opts.heartbeatMs || 10000;
    this.header = opts.header || (() => []);
    this.log = opts.log || (() => {});
    this.sockets = new Set();
    this.server = null;
    this.onObs = o => { if (!this.feed.linkUp) { return; } const l = this.line(o) + '\n'; for (const s of this.sockets) { this._write(s, l); } };
    this.onLink = up => { if (!up) { this.dropAll('adapter link down'); } };
    feed.on('obs', this.onObs);
    feed.on('link', this.onLink);
  }

  /* the line for one observation, laid out for its data item (feed.model is current after every model change) */
  line(o: Obs): string { return shdrLine(o, this.feed.model.byId.get(o.id)); }

  start(): Promise<this> {
    return new Promise((res, rej) => {
      const server = net.createServer(sock => this._accept(sock));
      this.server = server;
      server.once('error', rej);
      server.listen(this.port, this.host, () => { this.port = (server.address() as AddressInfo).port; res(this); });
    });
  }

  _accept(sock: net.Socket): void {
    if (!this.feed.linkUp) { sock.destroy(); return; }
    this.sockets.add(sock);
    sock.setNoDelay(true);
    keepAlive(sock);
    sock.setEncoding('utf8');
    this.log('info', `agent connected to SHDR adapter from ${sock.remoteAddress}:${sock.remotePort}`);
    let buf = '';
    sock.on('data', (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (line.startsWith('* PING')) { sock.write(`* PONG ${this.heartbeatMs}\n`); }
      }
    });
    const gone = () => { if (this.sockets.delete(sock)) { this.log('info', 'agent disconnected from the SHDR adapter'); } };
    sock.on('close', gone);
    sock.on('error', gone);
    for (const h of this.header()) { sock.write(`* ${h}\n`); }
    for (const o of this.feed.snapshot()) { sock.write(this.line(o) + '\n'); }
  }

  _write(sock: net.Socket, text: string): void {
    if (sock.writableLength > MAX_BEHIND) { this.log('error', 'agent does not read: dropped'); sock.destroy(); return; }
    if (!sock.destroyed) { sock.write(text); }
  }

  dropAll(why: string): void {
    if (this.sockets.size) { this.log('info', `SHDR adapter dropped ${this.sockets.size} agent connection(s): ${why}`); }
    for (const s of this.sockets) { s.destroy(); }
    this.sockets.clear();
  }

  /* Re-send the snapshot to every connected agent (after a model change the agent was restarted anyway). */
  resend(): void { for (const s of this.sockets) { for (const o of this.feed.snapshot()) { this._write(s, this.line(o) + '\n'); } } }

  close(): Promise<void> {
    this.feed.off('obs', this.onObs);
    this.feed.off('link', this.onLink);
    this.dropAll('closing');
    return new Promise(r => (this.server ? this.server.close(() => r()) : r()));
  }
}
