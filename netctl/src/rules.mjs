/*
 * rules.mjs — the WAN cut rule set as PURE functions (no I/O), so it is unit-tested without root.
 *
 * netctl runs inside the gateway's network namespace (compose: network_mode: service:gateway,
 * cap_add NET_ADMIN). "WAN down" = everything leaving the namespace is dropped (or rejected) unless
 * it goes to a private / local range. OPC UA to plant-sim, ILP/PG to questdb, Docker's embedded DNS
 * (127.0.0.11) and the gateway UI keep working; the cloud link to Fuuz dies, like a cut cable.
 *
 * Everything lives in ONE chain of our own (PSIM_WAN) in the filter table, jumped to from the top
 * of OUTPUT. Down = (re)fill the chain + ensure exactly one jump. Up = remove every jump, flush and
 * delete the chain. Both are idempotent and Up leaves no residue.
 *
 * Why OUTPUT only: the gateway is an endpoint, not a router, so its cloud traffic is locally
 * generated. Blocking OUTPUT also stops replies to anything the gateway itself dialled, which is
 * what kills an already-open cloud WebSocket. Replies to connections that were opened TOWARDS the
 * gateway (its UI on :5700, netctl's own :4860) are allowed by `--ctdir REPLY`, whatever their
 * source address, so the UI stays reachable from the host browser during a cut.
 */
export const CHAIN = 'PSIM_WAN';

export const ALLOW_V4 = [
  ['127.0.0.0/8', 'loopback'],
  ['10.0.0.0/8', 'RFC1918'],
  ['172.16.0.0/12', 'RFC1918 (Docker bridge networks)'],
  ['192.168.0.0/16', 'RFC1918'],
  ['100.64.0.0/10', 'RFC6598 CGNAT / Tailscale'],
  ['169.254.0.0/16', 'link-local']
];
export const ALLOW_V6 = [
  ['::1/128', 'loopback'],
  ['fc00::/7', 'unique local'],
  ['fe80::/10', 'link-local'],
  ['ff02::/16', 'link-local multicast (neighbour discovery; without it fc00::/7 neighbours stop resolving)']
];
export const MODES = ['drop', 'reject'];

/* Rule comments make `iptables -S` self-explanatory on the host. NETCTL_COMMENTS=0 drops them for a
   kernel without the xt_comment match. */
const withComments = () => (globalThis.process?.env?.NETCTL_COMMENTS ?? '1') !== '0';
const comment = text => (withComments() ? ['-m', 'comment', '--comment', ('plant-sim netctl: ' + text).slice(0, 255)] : []);

/* The rules of the chain for one family, as iptables argv (without the binary). */
export function chainRules(family, mode) {
  if (!MODES.includes(mode)) { throw new Error('mode must be drop or reject, got ' + mode); }
  const v6 = family === 6;
  const allow = v6 ? ALLOW_V6 : ALLOW_V4;
  const rules = [
    ['-A', CHAIN, '-o', 'lo', '-j', 'RETURN', ...comment('loopback interface')]
  ];
  for (const [cidr, why] of allow) { rules.push(['-A', CHAIN, '-d', cidr, '-j', 'RETURN', ...comment(why)]); }
  rules.push(['-A', CHAIN, '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '--ctdir', 'REPLY', '-j', 'RETURN',
    ...comment('replies on connections opened towards the gateway (UI)')]);
  if (mode === 'drop') {
    rules.push(['-A', CHAIN, '-j', 'DROP', ...comment('WAN cut (drop)')]);
  } else {
    rules.push(['-A', CHAIN, '-p', 'tcp', '-j', 'REJECT', '--reject-with', 'tcp-reset', ...comment('WAN cut (reject tcp)')]);
    rules.push(['-A', CHAIN, '-j', 'REJECT', '--reject-with', v6 ? 'icmp6-adm-prohibited' : 'icmp-admin-prohibited', ...comment('WAN cut (reject)')]);
  }
  return rules;
}

const JUMP = ['OUTPUT', '-j', CHAIN];

/*
 * A plan is a list of steps the executor runs in order, per family binary (iptables / ip6tables):
 *   { run: argv }                       must succeed
 *   { run: argv, tolerate: true }       may fail (e.g. -N on an existing chain)
 *   { unless: argv, run: argv }         run only if the check fails (ensure exactly one jump)
 *   { whileOk: argv, run: argv, max }   repeat run while the check succeeds (remove every jump)
 */
export function planDown(family, mode) {
  return [
    { run: ['-w', '-N', CHAIN], tolerate: true },
    { run: ['-w', '-F', CHAIN] },
    ...chainRules(family, mode).map(r => ({ run: ['-w', ...r] })),
    { unless: ['-w', '-C', ...JUMP], run: ['-w', '-I', 'OUTPUT', '1', '-j', CHAIN] }
  ];
}

export function planUp() {
  return [
    { whileOk: ['-w', '-C', ...JUMP], run: ['-w', '-D', ...JUMP], max: 32 },
    { run: ['-w', '-F', CHAIN], tolerate: true },
    { run: ['-w', '-X', CHAIN], tolerate: true }
  ];
}

/* Interpret `iptables -S PSIM_WAN` output: is the cut in place, and which mode. */
export function parseChain(listing) {
  const lines = String(listing || '').split('\n').map(s => s.trim()).filter(l => l.startsWith('-A ' + CHAIN));
  const mode = lines.some(l => / -j REJECT/.test(l)) ? 'reject' : lines.some(l => / -j DROP/.test(l)) ? 'drop' : null;
  return { rules: lines, mode };
}

/* Validate a POST /wan body. Returns {state, mode, autoRestoreSec} or throws with a 400 message. */
export function parseRequest(body) {
  if (!body || typeof body !== 'object') { throw new Error('body must be a JSON object'); }
  const state = body.state;
  if (state !== 'up' && state !== 'down') { throw new Error("state must be 'up' or 'down'"); }
  if (state === 'up') { return { state }; }
  const mode = body.mode ?? 'drop';
  if (!MODES.includes(mode)) { throw new Error("mode must be 'drop' or 'reject'"); }
  let autoRestoreSec = null;
  if (body.autoRestoreSec !== undefined && body.autoRestoreSec !== null) {
    autoRestoreSec = Number(body.autoRestoreSec);
    if (!Number.isFinite(autoRestoreSec) || autoRestoreSec < 1 || autoRestoreSec > 86400) { throw new Error('autoRestoreSec must be 1..86400'); }
  }
  return { state, mode, autoRestoreSec };
}

/* Render a plan as shell lines (for README/debug and the GET /wan?plan=1 view). */
export function renderPlan(bin, plan) {
  const q = a => a.map(x => (/[\s,()';]/.test(x) ? `'${x}'` : x)).join(' ');
  return plan.map(s => {
    if (s.unless) { return `${bin} ${q(s.unless)} 2>/dev/null || ${bin} ${q(s.run)}`; }
    if (s.whileOk) { return `while ${bin} ${q(s.whileOk)} 2>/dev/null; do ${bin} ${q(s.run)}; done`; }
    return `${bin} ${q(s.run)}${s.tolerate ? ' 2>/dev/null || true' : ''}`;
  });
}
