/*
 * rejects.ts — rate-limited logging of rejected Modbus writes.
 *
 * The first rejection of a register (unit, table, address and exception code) is logged at once (protocol log
 * and console); further ones are counted and folded into one summary line every 10 s. A register that stayed
 * quiet for a whole period is logged at once again. counts() gives the totals per register.
 */
import type { Sim } from '@fuuz-sims/sdk';

export type RejectOut = (level: 'warn' | 'info', line: string) => void;
export interface RejectLogOptions { intervalMs?: number | undefined; log?: RejectOut | null | undefined }

export class RejectLog {
  sim: Sim;
  intervalMs: number;
  out: RejectOut;
  totals: Map<string, number>;
  warned: Set<string>;
  suppressed: Map<string, number>;
  timer: NodeJS.Timeout | null;

  constructor(sim: Sim, { intervalMs = 10000, log = null }: RejectLogOptions = {}) {
    this.sim = sim;
    this.intervalMs = intervalMs;
    this.out = log || ((level, line) => {
      sim.log.add({ dir: level === 'warn' ? 'error' : 'info', summary: line });
      console.warn(`[${sim.app.id}] ${line}`);
    });
    this.totals = new Map();
    this.warned = new Set();
    this.suppressed = new Map();
    this.timer = null;
  }

  record(key: string, why: string): void {
    this.totals.set(key, (this.totals.get(key) || 0) + 1);
    if (!this.warned.has(key)) { this.warned.add(key); this.out('warn', `write rejected: ${key}: ${why}`); return; }
    this.suppressed.set(key, (this.suppressed.get(key) || 0) + 1);
    if (!this.timer) { this.timer = setTimeout(() => this.flush(), this.intervalMs); this.timer.unref?.(); }
  }

  flush(): string | null {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.suppressed.size) { this.warned.clear(); return null; }
    const n = [...this.suppressed.values()].reduce((a, b) => a + b, 0);
    const line = `${n} more rejected write${n === 1 ? '' : 's'} in the last ${Math.round(this.intervalMs / 1000)} s: ` + [...this.suppressed].map(([k, c]) => `${k} ×${c}`).join(', ');
    this.warned = new Set(this.suppressed.keys());
    this.suppressed.clear();
    this.out('info', line);
    return line;
  }

  counts(): Record<string, number> { return Object.fromEntries(this.totals); }
  stop(): void { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }
}
