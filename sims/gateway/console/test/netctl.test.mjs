/* netctl: pure rule generation, idempotency / no residue on a modelled filter table, packet
   semantics (what dies and what keeps working), and the HTTP contract. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { chainRules, planDown, planUp, parseChain, parseRequest, renderPlan, PLC_PORTS, CHAIN, ALLOW_V4, ALLOW_V6 } from '../src/rules.mjs';
import { createNetctl } from '../src/server.mjs';
import { createModel, inCidr } from './iptables-model.mjs';

const quiet = { log() {}, warn() {}, error() {} };
const bins = { 4: 'iptables', 6: 'ip6tables' };

test('rule set: the allow list from PLAN §9, then drop or reject', () => {
  assert.deepEqual(ALLOW_V4.map(a => a[0]), ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16', '198.18.0.0/15']);
  assert.deepEqual(ALLOW_V6.map(a => a[0]), ['::1/128', 'fc00::/7', 'fe80::/10', 'ff02::/16']);
  const d4 = chainRules(4, 'drop');
  assert.deepEqual(d4[0].slice(0, 6), ['-A', CHAIN, '-o', 'lo', '-j', 'RETURN']);
  assert.deepEqual(d4.at(-1).slice(0, 4), ['-A', CHAIN, '-j', 'DROP']);
  assert.ok(d4.every(r => r[0] === '-A' && r[1] === CHAIN), 'only our own chain is written');
  const r6 = chainRules(6, 'reject');
  assert.deepEqual(r6.at(-2).slice(0, 8), ['-A', CHAIN, '-p', 'tcp', '-j', 'REJECT', '--reject-with', 'tcp-reset']);
  assert.deepEqual(r6.at(-1).slice(0, 6), ['-A', CHAIN, '-j', 'REJECT', '--reject-with', 'icmp6-adm-prohibited']);
  assert.equal(chainRules(4, 'reject').at(-1)[5], 'icmp-admin-prohibited');
  assert.throws(() => chainRules(4, 'nuke'), /mode/);
});

test('plans: down ensures the chain + exactly one jump; up removes every jump then the chain', () => {
  const down = planDown(4, 'drop');
  assert.deepEqual(down[0], { run: ['-w', '-N', CHAIN], tolerate: true });
  assert.deepEqual(down.at(-1), { unless: ['-w', '-C', 'OUTPUT', '-j', CHAIN], run: ['-w', '-I', 'OUTPUT', '1', '-j', CHAIN] });
  const up = planUp();
  assert.ok(up[0].whileOk);
  const sh = renderPlan('iptables', down).join('\n');
  assert.match(sh, /iptables -w -C OUTPUT -j PSIM_WAN 2>\/dev\/null \|\| iptables -w -I OUTPUT 1 -j PSIM_WAN/);
  assert.match(sh, /--comment 'plant-sim netctl: loopback interface'/);
});

test('request validation', () => {
  assert.deepEqual(parseRequest({ state: 'down' }), { state: 'down', mode: 'drop', autoRestoreSec: null });
  assert.deepEqual(parseRequest({ state: 'down', mode: 'reject', autoRestoreSec: 60 }), { state: 'down', mode: 'reject', autoRestoreSec: 60 });
  assert.deepEqual(parseRequest({ state: 'up', mode: 'whatever' }), { state: 'up' });
  for (const bad of [null, {}, { state: 'sideways' }, { state: 'down', mode: 'nuke' }, { state: 'down', autoRestoreSec: 0 }]) {
    assert.throws(() => parseRequest(bad));
  }
});

test('idempotent and no residue: down, down, mode change, up, up', async () => {
  const m = createModel();
  const n = createNetctl({ exec: m.exec, bins, log: quiet });
  const clean = m.dump();
  await n.apply({ state: 'down', mode: 'drop' });
  const once = m.dump();
  await n.apply({ state: 'down', mode: 'drop' });
  assert.equal(m.dump(), once, 'a second down changes nothing');
  assert.equal(m.fam[4].chains.get('OUTPUT').filter(r => r === '-j ' + CHAIN).length, 1, 'exactly one jump (v4)');
  assert.equal(m.fam[6].chains.get('OUTPUT').filter(r => r === '-j ' + CHAIN).length, 1, 'exactly one jump (v6)');
  await n.apply({ state: 'down', mode: 'reject' });
  assert.equal(n.state.mode, 'reject');
  assert.ok(m.fam[4].chains.get(CHAIN).some(r => r.includes('tcp-reset')));
  assert.ok(!m.fam[4].chains.get(CHAIN).some(r => r.includes('-j DROP')), 'mode switch replaces, never stacks');
  await n.apply({ state: 'up' });
  assert.equal(m.dump(), clean, 'up leaves no residue');
  await n.apply({ state: 'up' });
  assert.equal(m.dump(), clean, 'a second up is harmless');
  /* a stray duplicate jump (e.g. someone ran the rules by hand) is also cleaned up */
  await n.apply({ state: 'down', mode: 'drop' });
  m.fam[4].chains.get('OUTPUT').push('-j ' + CHAIN);
  await n.apply({ state: 'up' });
  assert.equal(m.dump(), clean);
});

test('semantics while down (drop): the cloud dies, plant-sim / historian / DNS / UI keep working', async () => {
  const m = createModel();
  const n = createNetctl({ exec: m.exec, bins, log: quiet });
  await n.apply({ state: 'down', mode: 'drop' });
  const v4 = (dst, extra = {}) => m.evaluate({ family: 4, dst, proto: 'tcp', oif: 'eth0', ...extra });
  const v6 = (dst, extra = {}) => m.evaluate({ family: 6, dst, proto: 'tcp', oif: 'eth0', ...extra });
  assert.equal(v4('52.20.1.9'), 'DROP', 'Fuuz cloud (public IP) — new connection');
  assert.equal(v4('52.20.1.9', { ctstate: 'ESTABLISHED', ctdir: 'ORIGINAL' }), 'DROP', 'an already-open cloud WebSocket dies too');
  assert.equal(v4('8.8.8.8', { proto: 'udp' }), 'DROP', 'public DNS');
  assert.equal(v4('172.18.0.4'), 'ACCEPT', 'plant-sim:4850 / the historian on the compose network');
  assert.equal(v4('127.0.0.11', { oif: 'lo', proto: 'udp' }), 'ACCEPT', 'Docker embedded DNS');
  assert.equal(v4('192.168.1.20'), 'ACCEPT');
  assert.equal(v4('10.1.2.3'), 'ACCEPT');
  assert.equal(v4('100.101.102.103'), 'ACCEPT', 'CGNAT / tailnet');
  assert.equal(v4('169.254.169.254'), 'ACCEPT');
  for (const plc of ['198.18.0.31', '198.18.0.32', '198.18.0.92']) { assert.equal(v4(plc), 'ACCEPT', plc); } // EtherNet/IP PLCs
  assert.equal(v4('198.20.0.1'), 'DROP');
  assert.equal(v4('203.0.113.50', { ctstate: 'ESTABLISHED', ctdir: 'REPLY' }), 'ACCEPT', 'reply to a browser that opened the UI');
  assert.equal(v6('2606:4700::6810:84e5'), 'DROP');
  assert.equal(v6('fd00:abcd::5'), 'ACCEPT');
  assert.equal(v6('fe80::1'), 'ACCEPT');
  assert.equal(v6('ff02::1:ff00:5', { proto: 'ipv6-icmp' }), 'ACCEPT', 'neighbour discovery');
  assert.equal(v6('::1', { oif: 'lo' }), 'ACCEPT');
  await n.apply({ state: 'down', mode: 'reject' });
  assert.equal(v4('52.20.1.9'), 'REJECT:tcp-reset');
  assert.equal(v4('8.8.8.8', { proto: 'udp' }), 'REJECT:icmp-admin-prohibited');
  assert.equal(v6('2606:4700::1', { proto: 'udp' }), 'REJECT:icmp6-adm-prohibited');
  await n.apply({ state: 'up' });
  assert.equal(v4('52.20.1.9'), 'ACCEPT', 'restored');
  assert.equal(v6('2606:4700::1'), 'ACCEPT');
  assert.ok(inCidr(4, '172.31.255.255', '172.16.0.0/12') && !inCidr(4, '172.32.0.1', '172.16.0.0/12'), 'cidr helper sanity');
});

test('CLOUD_HOSTS: a Fuuz instance on the tailnet is cut even though 100.64/10 is otherwise allowed', async () => {
  const m = createModel();
  /* self-hosted reactinfuuz: api-<fuuz-host>.<tailnet>.ts.net resolves to a 100.x tailnet address */
  const resolve = async h => (h === 'api-<fuuz-host>.example.ts.net' ? [{ address: '100.88.1.2', family: 4 }] : Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })));
  const n = createNetctl({ exec: m.exec, bins, log: quiet, cloudHosts: 'api-<fuuz-host>.example.ts.net, 100.99.0.0/16, nope.invalid', resolve });
  const s = await n.apply({ state: 'down', mode: 'drop' });
  const v4 = (dst, extra = {}) => m.evaluate({ family: 4, dst, proto: 'tcp', oif: 'eth0', ...extra });
  assert.equal(v4('100.88.1.2'), 'DROP', 'the Fuuz API on the tailnet is cut');
  assert.equal(v4('100.88.1.2', { ctstate: 'ESTABLISHED', ctdir: 'ORIGINAL' }), 'DROP', 'its open WebSocket dies too');
  assert.equal(v4('100.99.4.5'), 'DROP', 'a literal CIDR in CLOUD_HOSTS');
  assert.equal(v4('100.101.102.103'), 'ACCEPT', 'other tailnet peers stay reachable');
  assert.equal(v4('172.18.0.4'), 'ACCEPT', 'plant-sim / historian still reachable');
  assert.deepEqual(s.cloudUnresolved.map(u => u.host), ['nope.invalid'], 'an unresolved host is reported, not fatal');
  assert.equal(s.cloud.length, 2);
  await n.apply({ state: 'up' });
});

test('CLOUD_HOSTS: the fuuz-proxy alias (a private compose IP) is cut; the rest of the compose network is not', async () => {
  const m = createModel();
  /* inside the gateway netns Docker DNS maps the proxy aliases to fuuz-proxy's private address */
  const resolve = async h => (h.startsWith('api.') ? [{ address: '172.18.0.9', family: 4 }] : [{ address: '100.88.1.2', family: 4 }]);
  const n = createNetctl({ exec: m.exec, bins, log: quiet, resolve,
    cloudHosts: 'api.<fuuz-host>.example.ts.net,api.api-<fuuz-host>.example.ts.net,api-<fuuz-host>.example.ts.net' });
  await n.apply({ state: 'down', mode: 'drop' });
  const v4 = (dst, extra = {}) => m.evaluate({ family: 4, dst, proto: 'tcp', oif: 'eth0', ...extra });
  assert.equal(v4('172.18.0.9'), 'DROP', 'gateway -> fuuz-proxy is cut, so Fuuz is unreachable');
  assert.equal(v4('172.18.0.9', { ctstate: 'ESTABLISHED', ctdir: 'ORIGINAL' }), 'DROP', 'the open socket.io connection through the proxy dies');
  assert.equal(v4('172.18.0.4'), 'ACCEPT', 'plant-sim / historian on the same network still reachable');
  assert.equal(v4('100.88.1.2'), 'DROP', 'the real API host is cut too');
  await n.apply({ state: 'up' });
  assert.equal(v4('172.18.0.9'), 'ACCEPT', 'restored');
});

test('CLOUD_HOSTS: restore after a tailnet cut', async () => {
  const m = createModel();
  const resolve = async () => [{ address: '100.88.1.2', family: 4 }];
  const n = createNetctl({ exec: m.exec, bins, log: quiet, cloudHosts: 'api-<fuuz-host>.example.ts.net', resolve });
  await n.apply({ state: 'down', mode: 'drop' });
  const v4 = (dst, extra = {}) => m.evaluate({ family: 4, dst, proto: 'tcp', oif: 'eth0', ...extra });
  await n.apply({ state: 'down', mode: 'reject' });
  assert.equal(v4('100.88.1.2'), 'REJECT:tcp-reset', 'reject mode applies to cloud hosts too');
  await n.apply({ state: 'up' });
  assert.equal(v4('100.88.1.2'), 'ACCEPT', 'restored');
});

test('sync() reads the real state after a netctl restart; IPv6 disabled is tolerated', async () => {
  const m = createModel();
  const a = createNetctl({ exec: m.exec, bins, log: quiet });
  await a.apply({ state: 'down', mode: 'reject' });
  const b = createNetctl({ exec: m.exec, bins, log: quiet });
  await b.sync();
  assert.equal(b.state.state, 'down');
  assert.equal(b.state.mode, 'reject');

  const m6 = createModel();
  m6.disableV6();
  const c = createNetctl({ exec: m6.exec, bins, log: quiet });
  const s = await c.apply({ state: 'down', mode: 'drop' });
  assert.equal(s.ipv6, 'unavailable');
  assert.equal(s.state, 'down');
  assert.ok(s.rules.every(r => r.startsWith('ip4: ')));
  assert.ok(!m6.calls.some(([bin, ...a]) => bin === 'ip6tables' && a.includes('-N')), 'no v6 writes when v6 is unusable');
});

test('a failing iptables call is reported, not swallowed', async () => {
  const m = createModel();
  const exec = (bin, args) => (args.includes('REJECT') ? Promise.resolve({ code: 1, stdout: '', stderr: "Couldn't load target `REJECT'" }) : m.exec(bin, args));
  const n = createNetctl({ exec, bins, log: quiet });
  await assert.rejects(n.apply({ state: 'down', mode: 'reject' }), /REJECT/);
  assert.match(n.state.lastError.message, /REJECT/);
});

test('HTTP: GET /wan, POST down/up, 400 on bad input, auto-restore', async () => {
  const m = createModel();
  const n = createNetctl({ exec: m.exec, bins, log: quiet });
  const server = http.createServer(n.handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  let r = await call('GET', '/wan');
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'up');
  assert.deepEqual(r.body.rules, []);
  assert.ok(r.body.since);

  r = await call('POST', '/wan', { state: 'down', mode: 'drop' });
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'down');
  assert.equal(r.body.mode, 'drop');
  assert.ok(r.body.rules.includes('ip4: -A PSIM_WAN -d 10.0.0.0/8 -j RETURN -m comment --comment plant-sim netctl: RFC1918'));
  assert.ok(r.body.rules.some(x => x.startsWith('ip6: ') && x.includes('fc00::/7')));
  const since = r.body.since;

  r = await call('GET', '/wan');
  assert.equal(r.body.state, 'down');
  assert.equal(r.body.since, since);

  assert.equal((await call('POST', '/wan', { state: 'down', mode: 'nuke' })).status, 400);
  assert.equal((await call('POST', '/wan', { nope: 1 })).status, 400);
  assert.equal((await call('GET', '/nowhere')).status, 404);

  r = await call('POST', '/wan', { state: 'up' });
  assert.equal(r.body.state, 'up');
  assert.deepEqual(r.body.rules, []);

  r = await call('POST', '/wan', { state: 'down', mode: 'reject', autoRestoreSec: 1 });
  assert.ok(r.body.autoRestoreAt);
  await new Promise(res => setTimeout(res, 1400));
  r = await call('GET', '/wan');
  assert.equal(r.body.state, 'up', 'auto-restored');
  assert.equal((await call('GET', '/health')).body.service, 'plant-sim-netctl');
  await new Promise(res => server.close(res));
});

test('parseChain reads mode from a live listing', () => {
  const l = `-N ${CHAIN}\n-A ${CHAIN} -o lo -j RETURN\n-A ${CHAIN} -p tcp -j REJECT --reject-with tcp-reset\n`;
  assert.deepEqual(parseChain(l), { rules: [`-A ${CHAIN} -o lo -j RETURN`, `-A ${CHAIN} -p tcp -j REJECT --reject-with tcp-reset`], mode: 'reject' });
  assert.equal(parseChain('').mode, null);
});

test('the console exits when the gateway restart leaves it with loopback only', async () => {
  const { hasNetwork, watchNamespace } = await import('../src/server.mjs');
  const lo = { lo: [{ address: '127.0.0.1', internal: true }] };
  const up = { ...lo, eth0: [{ address: '172.30.0.240', internal: false }] };
  assert.equal(hasNetwork(up), true);
  assert.equal(hasNetwork(lo), false);
  assert.equal(watchNamespace({ ifaces: () => lo }), null, 'no network at start (tests, a laptop): no watch');
  let now = up, exited = 0;
  const t = watchNamespace({ ifaces: () => now, everyMs: 5, exit: () => { exited++; }, log: () => {} });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(exited, 0, 'still on the network');
  now = lo;
  await new Promise(r => setTimeout(r, 40));
  assert.equal(exited, 1, 'exits once, after two missed checks');
  clearInterval(t);
});

test('while the gateway is stopped the console waits: Docker gives up on a start it cannot join', async () => {
  const { watchNamespace } = await import('../src/server.mjs');
  const lo = { lo: [{ address: '127.0.0.1', internal: true }] };
  let now = { ...lo, eth0: [{ address: '172.30.0.240', internal: false }] }, exited = 0, beat = Date.now() - 20000;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const t = watchNamespace({ ifaces: () => now, everyMs: 5, exit: () => { exited++; }, log: () => {}, beat: () => beat });
  now = lo;
  await wait(60);
  assert.equal(exited, 0, 'the gateway is stopped: its last beat is from before');
  beat = Date.now();
  await wait(40);
  assert.equal(exited, 1, 'a gateway runs again: exit, to start in its namespace');
  clearInterval(t);
});

test('writes from another site are refused; the console page and Origin-less clients are not', async () => {
  const { sameOrigin } = await import('../src/server.mjs');
  assert.equal(sameOrigin({ headers: { host: 'localhost:4860' } }), true, 'curl, scripts: no Origin');
  assert.equal(sameOrigin({ headers: { host: 'localhost:4860', origin: 'http://localhost:4860' } }), true, 'the console page');
  assert.equal(sameOrigin({ headers: { host: 'localhost:4860', origin: 'https://evil.example' } }), false);
  assert.equal(sameOrigin({ headers: { host: 'localhost:4860', origin: 'null' } }), false, 'a sandboxed or file: page');
});

test('a console restart during a timed cut keeps the auto-restore; a failed IPv6 step reports the real state', async () => {
  const m = createModel();
  const files = new Map();
  const fsx = { writeFileSync: (f, d) => files.set(f, String(d)), readFileSync: f => { if (!files.has(f)) { throw new Error('ENOENT'); } return files.get(f); }, rmSync: f => files.delete(f) };
  const a = createNetctl({ exec: m.exec, bins, log: quiet, restoreFile: 'wan-restore.json', fsx });
  await a.apply({ state: 'down', mode: 'drop', autoRestoreSec: 1 });
  assert.ok(files.has('wan-restore.json'), 'the restore time is kept');
  /* the console restarts: a new process finds the rules and the time, and restores on schedule */
  const b = createNetctl({ exec: m.exec, bins, log: quiet, restoreFile: 'wan-restore.json', fsx });
  await b.sync();
  assert.equal(b.state.state, 'down');
  assert.ok(b.state.autoRestoreAt, 'auto-restore armed again');
  await new Promise(r => setTimeout(r, 1300));
  assert.equal(b.state.state, 'up', 'restored by the new console');
  assert.ok(!files.has('wan-restore.json'), 'nothing pending once restored');

  /* ip6tables refuses: IPv4 is cut, so the state must say down, not up */
  const m2 = createModel();
  const exec = (bin, args) => (bin === 'ip6tables' && args.includes('-A') ? Promise.resolve({ code: 1, stdout: '', stderr: 'no REJECT target' }) : m2.exec(bin, args));
  const c = createNetctl({ exec, bins, log: quiet });
  await assert.rejects(c.apply({ state: 'down', mode: 'drop' }), /no REJECT target/);
  assert.equal(c.state.state, 'down', 'IPv4 is cut: reported as down');
});

test('HTTP: answers only to private host names, and changes need the token when one is set', async () => {
  const m = createModel();
  const n = createNetctl({ exec: m.exec, bins, log: quiet, access: { token: 'c0nsole-tok', hosts: ['plant.example.com'] } });
  const server = http.createServer(n.handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  /* fetch cannot set Host, so raw requests */
  const raw = (method, p, headers = {}, body = '') => new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'content-type': 'application/json', ...headers } }, x => { let d = ''; x.on('data', c => { d += c; }); x.on('end', () => res({ status: x.statusCode, body: d })); });
    r.on('error', rej); r.end(body);
  });
  try {
    assert.equal((await raw('GET', '/wan', { host: 'evil.example.net' })).status, 403, 'a public name pointed here (DNS rebinding)');
    assert.equal((await raw('GET', '/health', { host: 'evil.example.net' })).status, 200, 'the health probe stays open');
    for (const host of ['localhost:4860', '192.168.1.20:4860', 'fuuz-sims', 'pc.tail1234.ts.net', 'plant.example.com']) { assert.equal((await raw('GET', '/wan', { host })).status, 200, host); }
    const down = JSON.stringify({ state: 'down', mode: 'drop' });
    assert.equal((await raw('POST', '/wan', {}, down)).status, 401);
    assert.equal((await raw('POST', '/wan', { 'x-console-token': 'c0nsole-toé' }, down)).status, 401, 'same length, other bytes: refused, no crash');
    assert.equal(n.state.state, 'up');
    assert.equal((await raw('POST', '/wan', { 'x-console-token': 'c0nsole-tok' }, down)).status, 200);
    const ui = await fetch(`http://127.0.0.1:${port}/ui`);
    assert.deepEqual([ui.headers.get('x-frame-options'), ui.headers.get('content-security-policy')], ['DENY', "frame-ancestors 'none'"], 'no page shows the console in a frame');
    assert.equal((await raw('GET', '//')).status, 400, 'a malformed request line');
  } finally { await n.apply({ state: 'up' }).catch(() => {}); server.close(); }
});

test('HTTP: published to the network without a token, it changes nothing; the page still shows', async () => {
  const { consoleAccess } = await import('../src/server.mjs');
  for (const bind of [undefined, '', '127.0.0.1', '127.0.0.2', '::1', '[::1]', 'localhost']) { assert.equal(consoleAccess({ CONSOLE_BIND: bind }).open, false, String(bind)); }
  for (const bind of ['0.0.0.0', '::', '192.168.1.20', '100.64.0.7']) { assert.equal(consoleAccess({ CONSOLE_BIND: bind }).open, true, bind); }
  const down = JSON.stringify({ state: 'down', mode: 'drop' });
  const ask = async (env, headers = {}) => {
    const n = createNetctl({ exec: createModel().exec, bins, log: quiet, access: consoleAccess(env) });
    const server = http.createServer(n.handler);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const url = 'http://127.0.0.1:' + server.address().port;
    try {
      const post = await fetch(url + '/wan', { method: 'POST', headers, body: down });
      return { get: (await fetch(url + '/wan')).status, put: (await fetch(url + '/proxy', { method: 'PUT', headers, body: '{"mode":"direct"}' })).status, post: post.status, error: (await post.json()).error, state: n.state.state };
    } finally { await n.apply({ state: 'up' }).catch(() => {}); server.close(); }
  };
  /* through Docker's published port every caller can look like this computer (address and Host), so none is let in */
  const open = await ask({ CONSOLE_BIND: '0.0.0.0' });
  assert.deepEqual([open.get, open.post, open.put, open.state], [200, 403, 403, 'up']);
  assert.match(open.error, /CONSOLE_TOKEN/);
  assert.equal((await ask({ CONSOLE_BIND: '0.0.0.0', CONSOLE_TOKEN: 'tok' })).post, 401);
  assert.equal((await ask({ CONSOLE_BIND: '0.0.0.0', CONSOLE_TOKEN: 'tok' }, { 'x-console-token': 'tok' })).post, 200);
  assert.equal((await ask({ CONSOLE_BIND: '127.0.0.1' })).post, 200, 'on this computer only: as before');
});

test('SIMS_HOST: the PLCs\' addresses go to their network ports there, once, and a WAN cut leaves that alone', async () => {
  const m = createModel(), errors = [];
  const n = createNetctl({ exec: m.exec, bins, log: { ...quiet, error: e => errors.push(e) } });
  for (const none of [undefined, '', 'host-gateway']) { await n.forwardPlcs(none); }
  assert.deepEqual(m.calls, [], 'simulators on this computer: nothing to forward');
  await n.forwardPlcs('192.168.1.50');
  const once = m.dump();
  await n.forwardPlcs('192.168.1.50');
  assert.equal(m.dump(), once, 'a console restart changes nothing');
  assert.deepEqual(m.fam[4].chains.get('nat:OUTPUT'), ['-j PSIM_PLC']);
  assert.equal(m.fam[4].chains.get('nat:PSIM_PLC')[0], '-d 198.18.0.31/32 -p tcp --dport 44818 -j DNAT --to-destination 192.168.1.50:44831');
  await n.apply({ state: 'down', mode: 'drop' });
  await n.apply({ state: 'up' });
  assert.equal(m.dump(), once);
  await n.forwardPlcs('plant-pc');
  assert.match(errors.join(), /SIMS_HOST must be an IPv4 address, got plant-pc/);
});

test('PLC_PORTS are the addresses and network ports the PLC simulators use', () => {
  const env = id => JSON.parse(fs.readFileSync(new URL(`../../../apps/${id}/install/sim.json`, import.meta.url), 'utf8')).env;
  const l = env('enip-logix'), c = env('enip-cheese');
  assert.deepEqual(PLC_PORTS, { [l.L83E_BIND_HOST]: +l.L83E_NETWORK_PORT, [l.L330ER_BIND_HOST]: +l.L330ER_NETWORK_PORT, [c.BIND_HOST]: +c.NETWORK_PORT });
});
