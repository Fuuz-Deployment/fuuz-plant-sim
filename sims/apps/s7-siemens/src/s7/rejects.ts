/*
 * rejects.ts — rate-limited log of refused client writes (S7comm and OPC UA).
 *
 * The first refusal for an address is written to the console at once. After that, refusals are only
 * counted, and one summary line per interval (10 s) lists what was refused since the last one, so a
 * client retrying a bad write every scan cannot flood the log. Counts since start are in status(),
 * served at GET /api/s7/status.
 */

const MAX_KEYS = 500;   /* distinct addresses kept; the rest are counted under "(other)" */

interface Entry { protocol: string; address: string; count: number; pending: number; reason: string; lastAt: string | null }
export interface RejectStatus {
  total: number;
  addresses: Array<{ protocol: string; address: string; count: number; lastReason: string; lastAt: string | null }>;
}
export interface RejectLogOptions { intervalMs?: number; warn?: (...a: unknown[]) => void; prefix?: string }

export class RejectLog {
  intervalMs: number;
  warn: (...a: unknown[]) => void;
  prefix: string;
  byKey = new Map<string, Entry>();
  total = 0;
  timer: NodeJS.Timeout | null = null;

  constructor({ intervalMs = 10000, warn = (...a: unknown[]) => console.warn(...a), prefix = '[s7-siemens]' }: RejectLogOptions = {}) {
    this.intervalMs = intervalMs;
    this.warn = warn;
    this.prefix = prefix;
  }

  add(protocol: string, address: string, reason: string): void {
    let key = `${protocol} ${address}`;
    if (!this.byKey.has(key) && this.byKey.size >= MAX_KEYS) { key = `${protocol} (other)`; address = '(other)'; }
    let e = this.byKey.get(key);
    const first = !e;
    if (!e) { e = { protocol, address, count: 0, pending: 0, reason: '', lastAt: null }; this.byKey.set(key, e); }
    e.count++; this.total++; e.reason = reason; e.lastAt = new Date().toISOString();
    if (first) { this.warn(`${this.prefix} ${protocol} write refused: ${address}: ${reason}`); return; }
    e.pending++;
    if (!this.timer) { this.timer = setInterval(() => this.flush(), this.intervalMs); this.timer.unref?.(); }
  }

  /* one summary line for everything refused since the last one; stops the timer when idle */
  flush(): void {
    const due = [...this.byKey.values()].filter(e => e.pending);
    if (!due.length) { clearInterval(this.timer ?? undefined); this.timer = null; return; }
    const n = due.reduce((s, e) => s + e.pending, 0);
    const list = due.sort((a, b) => b.pending - a.pending).slice(0, 10).map(e => `${e.protocol} ${e.address} x${e.pending} (${e.reason})`);
    this.warn(`${this.prefix} ${n} more write${n > 1 ? 's' : ''} refused in the last ${Math.round(this.intervalMs / 1000)} s: ${list.join('; ')}${due.length > 10 ? `; … ${due.length - 10} more addresses` : ''}`);
    for (const e of due) { e.pending = 0; }
  }

  status(): RejectStatus {
    return {
      total: this.total,
      addresses: [...this.byKey.values()].sort((a, b) => b.count - a.count).map(({ protocol, address, count, reason, lastAt }) => ({ protocol, address, count, lastReason: reason, lastAt }))
    };
  }

  close(): void { clearInterval(this.timer ?? undefined); this.timer = null; }
}
