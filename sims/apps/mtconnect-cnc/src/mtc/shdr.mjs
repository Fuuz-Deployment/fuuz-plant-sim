/*
 * shdr.mjs — the SHDR adapter (TCP server; the agent connects to it), fed by feed.mjs.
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

/* Escape a value: wrap in quotes and backslash the pipe if it contains one (SHDR 2). */
export const shdrValue = v => {
  const s = String(v ?? '').replace(/[\r\n]+/g, ' ');
  return s.includes('|') ? '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\|/g, '\\|') + '"' : s;
};
const clean = s => String(s ?? '').replace(/[|\r\n]/g, ' ');

export function shdrLine(o) {
  const ts = new Date(o.ts || Date.now()).toISOString();
  if (o.kind === 'condition') { return `${ts}|${o.id}|${o.level}|${clean(o.nativeCode)}|${clean(o.nativeSeverity)}|${clean(o.qualifier)}|${clean(o.text)}`; }
  return `${ts}|${o.id}|${shdrValue(o.value)}`;
}

export class ShdrAdapter {
  /* opts: { host, port, heartbeatMs, header: () => [lines without '* '] , log } */
  constructor(feed, opts = {}) {
    this.feed = feed;
    this.host = opts.host || '127.0.0.1';
    this.port = opts.port ?? 7878;
    this.heartbeatMs = opts.heartbeatMs || 10000;
    this.header = opts.header || (() => []);
    this.log = opts.log || (() => {});
    this.sockets = new Set();
    this.server = null;
    this.onObs = o => { if (!this.feed.linkUp) { return; } const l = shdrLine(o) + '\n'; for (const s of this.sockets) { s.write(l); } };
    this.onLink = up => { if (!up) { this.dropAll('adapter link down'); } };
    feed.on('obs', this.onObs);
    feed.on('link', this.onLink);
  }

  start() {
    return new Promise((res, rej) => {
      this.server = net.createServer(sock => this._accept(sock));
      this.server.once('error', rej);
      this.server.listen(this.port, this.host, () => { this.port = this.server.address().port; res(this); });
    });
  }

  _accept(sock) {
    if (!this.feed.linkUp) { sock.destroy(); return; }
    this.sockets.add(sock);
    sock.setNoDelay(true);
    sock.setEncoding('utf8');
    this.log('info', `agent connected to SHDR adapter from ${sock.remoteAddress}:${sock.remotePort}`);
    let buf = '';
    sock.on('data', d => {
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
    for (const o of this.feed.snapshot()) { sock.write(shdrLine(o) + '\n'); }
  }

  dropAll(why) {
    if (this.sockets.size) { this.log('info', `SHDR adapter dropped ${this.sockets.size} agent connection(s): ${why}`); }
    for (const s of this.sockets) { s.destroy(); }
    this.sockets.clear();
  }

  /* Re-send the snapshot to every connected agent (after a model change the agent was restarted anyway). */
  resend() { for (const s of this.sockets) { for (const o of this.feed.snapshot()) { s.write(shdrLine(o) + '\n'); } } }

  close() {
    this.feed.off('obs', this.onObs);
    this.feed.off('link', this.onLink);
    this.dropAll('closing');
    return new Promise(r => (this.server ? this.server.close(() => r()) : r()));
  }
}
