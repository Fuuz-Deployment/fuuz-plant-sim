/*
 * clients.ts — who is connected, and the protocol trace.
 *
 * A protocol server registers each client:
 *   const c = sim.clients.add({ protocol: 'S7comm', remote: '172.30.0.5:50122', info: { rack: 0, slot: 1 }, kick: () => socket.destroy() });
 *   c.request();            // count one request (rate is computed from these)
 *   c.error('bad TSAP');    // last error
 *   c.update({ info });     // anything else worth showing (sessions, subscriptions)
 *   c.close();              // gone
 * and writes the decoded trace:
 *   if (sim.log.on) sim.log.add({ dir: 'in', client: c.id, summary: 'Read Var DB1.DBD4 x1', detail: hex });
 *
 * Each client's address is reverse-resolved once (Docker's DNS names containers on a user network, e.g.
 * fuuz-sim-enip-logix-gateway-1.plant-floor). A client whose name says "gateway", or matches
 * FUUZ_GATEWAY_HOSTS (comma list of name fragments), is flagged gateway: the UI shows its polling as the
 * Fuuz gateway's heartbeat, seen from the simulator's side.
 */
import dns from 'node:dns';

export type Emit = (event: string, data?: unknown) => void;

const names = new Map<string, Promise<string | null>>();     /* ip -> Promise<string|null> */
function reverse(ip: string | null): Promise<string | null> {
  if (!ip) { return Promise.resolve(null); }
  if (!names.has(ip)) {
    names.set(ip, dns.promises.reverse(ip).then(n => n[0] || null, () => null));
    setTimeout(() => names.delete(ip), 10 * 60e3).unref?.();
  }
  return names.get(ip)!;
}
const ipOf = (remote: unknown): string | null => { const m = String(remote || '').match(/^\[?([0-9a-fA-F:.]+?)\]?(?::\d+)?$/); return m ? m[1]!.replace(/^::ffff:/, '') : null; };
const gatewayHints = (): string[] => (process.env['FUUZ_GATEWAY_HOSTS'] || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean)
  .concat(process.env['FUUZ_GATEWAY_NAME'] ? [process.env['FUUZ_GATEWAY_NAME'].toLowerCase()] : []);
/* Docker Desktop on Windows calls the computer itself gateway.docker.internal, so that name says nothing */
export const isGatewayHost = (host: string | null | undefined): boolean => !!host && !/\.docker\.internal$/i.test(host) && (/gateway/i.test(host) || gatewayHints().some(h => host.toLowerCase().includes(h)));

export interface ClientInfo { [k: string]: unknown }
export interface ClientRecord {
  id: string;
  protocol: string;
  remote: string;
  ip: string | null;
  host: string | null;
  gateway: boolean;
  info: ClientInfo;
  connectedAt: number;
  requests: number;
  errors: number;
  lastError: { at: number; message: string } | null;
  lastRequestAt: number | null;
  /* requests of the last 10 s, counted per 100 ms */
  _win: Array<{ at: number; n: number }>;
}
/* a client as the API and the UI show it */
export type ClientView = Omit<ClientRecord, '_win'> & { ratePerS: number };
/* what sim.clients.add() returns to the protocol server */
export interface ClientHandle {
  id: string;
  request(n?: number): void;
  error(msg: unknown): void;
  update(patch?: { info?: ClientInfo | undefined }): void;
  close(): void;
}
export interface ClientSpec { protocol: string; remote: string; info?: ClientInfo | undefined; kick?: (() => void) | null | undefined }
export type ClientEvent = { op: 'connected' | 'updated' | 'disconnected'; client: ClientView };

export class Clients {
  map: Map<string, { rec: ClientRecord; kick: (() => void) | null }>;
  seq: number;
  emit: Emit;

  constructor(emit: Emit) {
    this.map = new Map();
    this.seq = 0;
    this.emit = emit;
  }

  add({ protocol, remote, info = {}, kick = null }: ClientSpec): ClientHandle {
    const id = 'C' + (++this.seq);
    const rec: ClientRecord = { id, protocol, remote, ip: ipOf(remote), host: null, gateway: false, info, connectedAt: Date.now(), requests: 0, errors: 0, lastError: null, lastRequestAt: null, _win: [] };
    this.map.set(id, { rec, kick });
    this.emit('client', { op: 'connected', client: this.view(rec) });
    const self = this;
    reverse(rec.ip).then(host => {
      if (!host || !this.map.has(id)) { return; }
      rec.host = host.replace(/\.$/, ''); rec.gateway = isGatewayHost(rec.host);
      this.emit('client', { op: 'updated', client: this.view(rec) });
    });
    return {
      id,
      request(n = 1) {
        const t = Date.now(), at = Math.floor(t / 100), last = rec._win.at(-1);
        rec.requests += n; rec.lastRequestAt = t;
        if (last?.at === at) { last.n += n; } else { rec._win.push({ at, n }); if (rec._win.length > 100) { rec._win.shift(); } }
      },
      error(msg) { rec.errors++; rec.lastError = { at: Date.now(), message: String(msg) }; self.emit('client', { op: 'updated', client: self.view(rec) }); },
      update(patch = {}) { if (patch.info) { rec.info = { ...rec.info, ...patch.info }; } self.emit('client', { op: 'updated', client: self.view(rec) }); },
      close() { if (self.map.delete(id)) { self.emit('client', { op: 'disconnected', client: self.view(rec) }); } }
    };
  }

  view(rec: ClientRecord): ClientView {
    const cut = Math.floor(Date.now() / 100) - 100;
    const recent = rec._win.reduce((sum, w) => (w.at > cut ? sum + w.n : sum), 0);
    const { _win, ...rest } = rec;
    return { ...rest, ratePerS: recent / 10 };
  }

  list(): ClientView[] { return [...this.map.values()].map(x => this.view(x.rec)); }

  kick(id: string): boolean {
    const e = this.map.get(id);
    if (!e) { return false; }
    try { e.kick?.(); } finally { this.map.delete(id); this.emit('client', { op: 'disconnected', client: this.view(e.rec) }); }
    return true;
  }

  kickAll(): void { for (const id of [...this.map.keys()]) { this.kick(id); } }
}

export interface LogEntry { seq: number; at: number; dir: string; client: string | null; summary: string; detail: string | null }
export interface LogInput { dir?: string | undefined; client?: string | null | undefined; summary: unknown; detail?: unknown }

export class ProtocolLog {
  entries: LogEntry[];
  size: number;
  seq: number;
  emit: Emit;
  on: boolean;
  constructor(emit: Emit, size = 1000) { this.entries = []; this.size = size; this.seq = 0; this.emit = emit; this.on = true; }
  add({ dir = 'info', client = null, summary, detail = null }: LogInput): void {
    if (!this.on) { return; }
    const e: LogEntry = { seq: ++this.seq, at: Date.now(), dir, client, summary: String(summary).slice(0, 4000), detail: detail === null ? null : String(detail).slice(0, 4000) };
    this.entries.push(e);
    if (this.entries.length > this.size) { this.entries.splice(0, this.entries.length - this.size); }
    this.emit('log', e);
  }
  since(seq = 0): LogEntry[] { return this.entries.filter(e => e.seq > seq); }
  clear(): void { this.entries = []; }
}
