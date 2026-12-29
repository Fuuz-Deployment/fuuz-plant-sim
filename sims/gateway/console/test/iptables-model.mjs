/*
 * iptables-model.mjs — an in-memory model of the filter table (per family) that understands the
 * subset of iptables syntax netctl uses, with the real tool's failure behaviour (-N on an existing
 * chain fails, -X of a referenced chain fails, -D of a missing rule fails …), plus a packet
 * evaluator for OUTPUT. Lets the tests prove idempotency, "no residue" and the allow/deny semantics
 * without root or iptables.
 */
const BUILTIN = ['INPUT', 'FORWARD', 'OUTPUT', 'nat:OUTPUT'];

export function createModel() {
  const fam = { 4: { chains: new Map(BUILTIN.map(c => [c, []])) }, 6: { chains: new Map(BUILTIN.map(c => [c, []])) } };
  const calls = [];
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  const fail = msg => ({ code: 1, stdout: '', stderr: msg });

  function exec(bin, argsIn) {
    const f = bin.includes('ip6') ? 6 : 4;
    calls.push([bin, ...argsIn]);
    if (fam[f].disabled) { return Promise.resolve(fail("ip6tables v1.8: can't initialize ip6tables table `filter': Table does not exist")); }
    const t = fam[f].chains;
    let args = argsIn.filter(a => a !== '-w');
    const nat = args[0] === '-t' && args[1] === 'nat';
    if (nat) { args = args.slice(2); }
    const [op, name, ...rest] = args;
    const chain = nat ? 'nat:' + name : name;                 /* the nat table's chains, apart from filter's */
    const has = c => t.has(c);
    const ruleText = r => r.join(' ');
    let res;
    switch (op) {
      case '-N': res = has(chain) ? fail('iptables: Chain already exists.') : (t.set(chain, []), ok()); break;
      case '-F': res = has(chain) ? (t.set(chain, []), ok()) : fail('iptables: No chain/target/match by that name.'); break;
      case '-X': {
        if (!has(chain) || BUILTIN.includes(chain)) { res = fail('iptables: No chain/target/match by that name.'); break; }
        const referenced = [...t.values()].some(rs => rs.some(r => r.includes('-j ' + chain)));
        if (referenced) { res = fail('iptables: Too many links.'); break; }
        if (t.get(chain).length) { res = fail('iptables: Directory not empty.'); break; }
        t.delete(chain); res = ok(); break;
      }
      case '-A': {
        if (!has(chain)) { res = fail('iptables: No chain/target/match by that name.'); break; }
        const j = rest[rest.indexOf('-j') + 1];
        if (!['RETURN', 'DROP', 'REJECT', 'ACCEPT', ...(nat ? ['DNAT'] : [])].includes(j) && !has(nat ? 'nat:' + j : j)) { res = fail("Couldn't load target `" + j + "'"); break; }
        t.get(chain).push(ruleText(rest)); res = ok(); break;
      }
      case '-I': {
        const [pos, ...r] = rest;
        const j = r[r.indexOf('-j') + 1];
        if (!has(chain)) { res = fail('no chain'); break; }
        if (!['RETURN', 'DROP', 'REJECT', 'ACCEPT', ...(nat ? ['DNAT'] : [])].includes(j) && !has(nat ? 'nat:' + j : j)) { res = fail("Couldn't load target `" + j + "'"); break; }
        t.get(chain).splice(Number(pos) - 1, 0, ruleText(r)); res = ok(); break;
      }
      case '-C': res = has(chain) && t.get(chain).includes(ruleText(rest)) ? ok() : fail('iptables: Bad rule (does a matching rule exist in that chain?).'); break;
      case '-D': {
        const i = has(chain) ? t.get(chain).indexOf(ruleText(rest)) : -1;
        res = i === -1 ? fail('iptables: Bad rule (does a matching rule exist in that chain?).') : (t.get(chain).splice(i, 1), ok());
        break;
      }
      case '-S': {
        if (!has(chain)) { res = fail('iptables: No chain/target/match by that name.'); break; }
        const head = BUILTIN.includes(chain) ? `-P ${chain} ACCEPT` : `-N ${chain}`;
        res = ok([head, ...t.get(chain).map(r => `-A ${chain} ${r}`)].join('\n') + '\n');
        break;
      }
      default: res = fail('model: unsupported ' + op);
    }
    return Promise.resolve(res);
  }

  /* Snapshot of everything, for "no residue" comparisons. */
  const dump = () => JSON.stringify([4, 6].map(f => [...fam[f].chains].sort()));

  /* Evaluate an OUTPUT packet: {family, dst, proto, oif, ctdir:'ORIGINAL'|'REPLY', ctstate} → verdict */
  function evaluate(pkt) {
    const t = fam[pkt.family].chains;
    const run = chain => {
      for (const r of t.get(chain) || []) {
        const tok = r.split(' ');
        const val = k => { const i = tok.indexOf(k); return i === -1 ? null : tok[i + 1]; };
        if (val('-o') && val('-o') !== pkt.oif) { continue; }
        if (val('-d') && !inCidr(pkt.family, pkt.dst, val('-d'))) { continue; }
        if (val('-p') && val('-p') !== pkt.proto) { continue; }
        if (val('--ctstate') && !val('--ctstate').split(',').includes(pkt.ctstate || 'NEW')) { continue; }
        if (val('--ctdir') && val('--ctdir') !== (pkt.ctdir || 'ORIGINAL')) { continue; }
        const j = val('-j');
        if (j === 'RETURN') { return null; }
        if (j === 'DROP' || j === 'ACCEPT') { return j; }
        if (j === 'REJECT') { return 'REJECT:' + val('--reject-with'); }
        const sub = run(j);
        if (sub) { return sub; }
      }
      return null;
    };
    return run('OUTPUT') || 'ACCEPT';
  }

  return { exec, dump, evaluate, calls, fam, disableV6() { fam[6].disabled = true; } };
}

/* CIDR matching for v4 and v6 (BigInt). */
function v4(ip) { return ip.split('.').reduce((a, o) => (a << 8n) + BigInt(+o), 0n); }
function v6(ip) {
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const tl = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const parts = tail !== undefined ? [...h, ...Array(8 - h.length - tl.length).fill('0'), ...tl] : h;
  return parts.reduce((a, p) => (a << 16n) + BigInt(parseInt(p || '0', 16)), 0n);
}
export function inCidr(family, ip, cidr) {
  const [net, lenS] = cidr.split('/');
  const bits = family === 6 ? 128n : 32n;
  const len = BigInt(lenS ?? bits);
  const conv = family === 6 ? v6 : v4;
  const mask = len === 0n ? 0n : ((1n << bits) - 1n) ^ ((1n << (bits - len)) - 1n);
  return (conv(ip) & mask) === (conv(net) & mask);
}
