/* Test helpers: start the cheese plant on free ports, wait on simulated conditions, read the README's Fuuz table. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/main.mjs';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/* opts: { timeFactor, cheese: { …settings.cheese overrides }, udp } — random equipment faults are off unless asked for */
export async function start(opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enip-cheese-test-'));
  const ctx = await main({
    env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: 'ab-1756-l85e-cheese' },
    handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1', udp: opts.udp ?? false
  });
  const sim = ctx.sim;
  sim.setSettings({ cheese: { ...(sim.cfg.settings.cheese || {}), equipmentFaults: false, ...(opts.cheese || {}) } });
  if (opts.timeFactor) { sim.setDevice({ timeFactor: opts.timeFactor }); }
  const v = id => sim.get(id)?.value;
  const alarm = id => sim.alarms.list().find(a => a.id === id && a.active);
  const limit = tagId => sim.alarms.list().find(a => a.kind === 'limit' && a.tagId === tagId && a.active);
  /* poll until fn() is truthy; returns its value. timeout in real ms */
  const until = async (fn, timeout = 20000, what = 'condition') => {
    const t0 = Date.now();
    for (;;) {
      const r = fn();
      if (r) { return r; }
      if (Date.now() - t0 > timeout) { throw new Error(`timed out waiting for ${what} (sim t=${Math.round(sim.simT)} s)`); }
      await sleep(25);
    }
  };
  return { ...ctx, sim, v, alarm, limit, until, port: ctx.server.port, stop: async () => { await ctx.close(); fs.rmSync(tmp, { recursive: true, force: true }); } };
}

/* rows of the `## Fuuz subscriptions` table in README.md: { key, tag, type, scope, unit, range, meaning } */
export function fuuzRows() {
  const md = fs.readFileSync(new URL('../SIMULATOR.md', import.meta.url), 'utf8');
  const sec = md.split(/^## Fuuz subscriptions\s*$/m)[1]?.split(/^## /m)[0];   /* up to the next section */
  if (!sec) { throw new Error('README.md has no "## Fuuz subscriptions" section'); }
  const lines = sec.split(/\r?\n/).filter(l => l.startsWith('|'));
  const cells = l => l.split('|').slice(1, -1).map(c => c.trim().replace(/^`|`$/g, ''));
  return lines.slice(2).map(cells).map(([key, tag, type, scope, unit, range, meaning]) => ({ key, tag, type, scope: scope && scope !== '-' ? scope : undefined, unit, range, meaning }));
}

/* a Logix STRING as st-ethernet-ip returns it from a plain Tag read: LEN (DINT) + DATA[82] */
export function logixString(v) {
  if (typeof v === 'string') { return v; }
  const b = Buffer.isBuffer(v) ? v : Buffer.from(v?.data || []);
  const n = b.readInt32LE(0);
  return b.subarray(4, 4 + Math.max(0, Math.min(82, n))).toString('latin1');
}
