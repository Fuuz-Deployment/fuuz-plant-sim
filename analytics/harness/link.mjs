/*
 * link.mjs — the cloud link state (contracts/harness-api.md § Edge store monitoring, v1.3).
 *
 * The link is DOWN while the sink is offline OR netctl reports `state: down` on GET <NETCTL_URL>/wan
 * (default http://gateway:4860). netctl unreachable = up (no sidecar: nothing is cutting the WAN).
 * netctl is polled at most every `pollMs` (5 s); between polls the last answer is used.
 * A down link stops all forwarding: the 5-minute streams and the facts stream.
 */
export class Link {
  constructor({ sink, netctlUrl = process.env.NETCTL_URL ?? 'http://gateway:4860', pollMs = 5000, timeoutMs = 1500 } = {}) {
    this.sink = sink;
    this.netctlUrl = netctlUrl ? netctlUrl.replace(/\/$/, '') : null;
    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
    this.netctlDown = false;
    this.netctlAt = 0;
    this.netctlReachable = null;
    this.up = true;
    this.since = new Date().toISOString();
  }

  async pollNetctl() {
    if (!this.netctlUrl) { this.netctlDown = false; return; }
    if (Date.now() - this.netctlAt < this.pollMs) { return; }
    this.netctlAt = Date.now();
    try {
      const r = await fetch(this.netctlUrl + '/wan', { signal: AbortSignal.timeout(this.timeoutMs) });
      const j = await r.json();
      this.netctlReachable = true;
      this.netctlDown = String(j.state || '').toLowerCase() === 'down';
    } catch {
      this.netctlReachable = false;
      this.netctlDown = false;    /* unreachable means up */
    }
  }

  /* → { up, source: 'netctl' | 'sink' | 'none', since } */
  async state() {
    await this.pollNetctl();
    const source = this.sink.offline ? 'sink' : (this.netctlDown ? 'netctl' : 'none');
    const up = source === 'none';
    if (up !== this.up) { this.up = up; this.since = new Date().toISOString(); }
    return { up, source, since: this.since };
  }

  /* throws when the link is down (the same failure a push into a dead WAN produces) */
  async assertUp() {
    const s = await this.state();
    if (!s.up) { throw new Error(s.source === 'netctl' ? 'WAN down (netctl)' : 'sink offline (cloud link down)'); }
  }
}
