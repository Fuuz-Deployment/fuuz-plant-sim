/*
 * cloud-tunnel.mjs: tunnel providers for the Kōjō cloud tunnel. A provider carries the tunnel
 * listener (127.0.0.1:<port>) to a public hostname, or does not:
 *
 *   provider.name, .start({ port }), .stop(), .status() → { provider, state, url, public, error, needs, ... }
 *   state: unconfigured | stopped | starting | running | restarting | failed
 *
 * local: nothing leaves this computer; the listener is reachable at http://127.0.0.1:<port> (tests, or
 *   a tunnel of your own).
 * cloudflared: runs a cloudflared binary given in Settings with the connector token handed out by the
 *   Fuuz tunnel service (phase 2), as `cloudflared tunnel --no-autoupdate run` with the token in
 *   TUNNEL_TOKEN (cloudflared's own variable for --token, so the token is not on the command line
 *   where other users' process lists show it). The tunnel's ingress (the hostname, e.g.
 *   <random>.sims.fuuz.app → http://127.0.0.1:<port>) is set by the service. Kōjō supervises it:
 *   restarted with backoff when it exits, stopped with the exposure. Kōjō never downloads cloudflared
 *   and never contacts Cloudflare itself.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const WIN = process.platform === 'win32';

export class LocalProvider {
  constructor() { this.name = 'local'; this.port = null; this.on = false; }
  async start({ port }) { this.port = port; this.on = true; return this.status(); }
  async stop() { this.on = false; return this.status(); }
  status() {
    return { provider: 'local', state: this.on ? 'running' : 'stopped', public: false, url: this.port ? 'http://127.0.0.1:' + this.port : null,
      note: 'Local only: the tunnel listener answers on this computer. Use the cloudflared provider to reach it from Fuuz.' };
  }
}

const BACKOFF = [1000, 2000, 5000, 10000, 30000];

export class CloudflaredProvider {
  /*
   * binary: () => path of the cloudflared binary (Settings); token: () => the connector token or null;
   * hostname: () => the public hostname (shown; set by the service); runtime: how to run a .mjs/.js
   * "binary" (a test double) with this Node; logFile: its output.
   */
  constructor({ binary, token, hostname = () => null, runtime = { command: process.execPath, args: [] }, logFile = null, log = () => {}, backoff = BACKOFF, upAfterMs = 60000 }) {
    Object.assign(this, { name: 'cloudflared', binaryOf: binary, tokenOf: token, hostnameOf: hostname, runtime, logFile, log, backoff, upAfterMs });
    this.child = null; this.wanted = false; this.state = 'stopped'; this.error = null; this.restarts = 0; this.starts = 0; this.timer = null; this.connected = false; this.port = null;
  }

  needs() {
    const b = this.binaryOf?.();
    const out = [];
    if (!b) { out.push('the path to a cloudflared binary (Cloud › Tunnel)'); } else if (!fs.existsSync(b)) { out.push('cloudflared is not at ' + b); }
    if (!this.tokenOf?.()) { out.push('a connector token (today your Cloudflare tunnel\'s token; later from the Fuuz tunnel service)'); }
    return out;
  }

  status() {
    const needs = this.needs();
    const host = this.hostnameOf?.() || null;
    return { provider: 'cloudflared', state: needs.length && !this.child ? 'unconfigured' : this.state, public: true, url: host ? 'https://' + host.replace(/^https?:\/\//, '') : null,
      connected: this.connected, needs, error: this.error, restarts: this.restarts, starts: this.starts, pid: this.child?.pid || null, binary: this.binaryOf?.() || null,
      ...(needs.length ? { note: 'cloudflared is not set up: ' + needs.join('; ') + '.' } : {}) };
  }

  async start({ port }) {
    this.port = port;
    this.wanted = true;
    if (this.child) { return this.status(); }
    const needs = this.needs();
    if (needs.length) { this.state = 'unconfigured'; this.error = 'cloudflared is not set up: ' + needs.join('; '); return this.status(); }
    this.spawnOnce();
    return this.status();
  }

  spawnOnce() {
    const bin = this.binaryOf(), token = this.tokenOf();
    const script = /\.(mjs|cjs|js)$/i.test(bin);
    const cmd = script ? this.runtime.command : bin;
    const args = [...(script ? [...this.runtime.args, bin] : []), 'tunnel', '--no-autoupdate', 'run'];
    let out = 'ignore';
    if (this.logFile) { fs.mkdirSync(path.dirname(this.logFile), { recursive: true }); out = fs.openSync(this.logFile, 'a'); fs.writeSync(out, '\n--- ' + new Date().toISOString() + ' Kōjō starts cloudflared\n'); }
    this.state = this.starts ? 'restarting' : 'starting';
    this.connected = false; this.error = null;
    let child;
    try {
      child = spawn(cmd, args, { env: { ...process.env, TUNNEL_TOKEN: token, NO_AUTOUPDATE: 'true' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !WIN });
    } catch (e) { this.state = 'failed'; this.error = e.message; if (typeof out === 'number') { fs.closeSync(out); } return; }
    this.starts++;
    this.child = child;
    const at = Date.now();
    const onData = d => {
      const s = d.toString();
      /* cloudflared's log line when an edge connection is up */
      if (/Registered tunnel connection|Connection [0-9a-f-]+ registered/i.test(s)) { this.connected = true; this.state = 'running'; }
      if (typeof out === 'number') { try { fs.writeSync(out, s.split(token).join('<token>')); } catch { /* closed */ } }
    };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    const upTimer = setTimeout(() => { if (this.child === child && this.state !== 'running') { this.state = 'running'; } }, 2000);
    upTimer.unref?.();
    /* it is over: 'exit', or only 'error' when it could not be started (no such file, no right to run it) */
    const ended = note => {
      clearTimeout(upTimer);
      if (typeof out === 'number') { try { fs.writeSync(out, '--- cloudflared ' + note + '\n'); fs.closeSync(out); } catch { /* closed */ } }
      if (this.child !== child) { return false; }
      this.child = null; this.connected = false;
      return true;
    };
    child.on('error', e => {
      if (child.pid !== undefined) { this.error = e.message; return; }
      const why = e.code === 'ENOENT' ? 'cloudflared is not at ' + bin : 'cloudflared could not be started: ' + e.message;
      if (ended('not started: ' + e.message)) { this.state = this.wanted ? 'failed' : 'stopped'; this.error = why; this.log('[cloud] ' + why); }
    });
    child.on('exit', (code, signal) => {
      if (!ended('exited ' + (signal || code))) { return; }
      if (!this.wanted) { this.state = 'stopped'; return; }
      /* it ended on its own: again, after a pause that grows, and resets after a long run */
      if (Date.now() - at > this.upAfterMs) { this.restarts = 0; }
      const wait = this.backoff[Math.min(this.restarts, this.backoff.length - 1)];
      this.restarts++;
      this.state = 'restarting';
      this.error = 'cloudflared exited (' + (signal || code) + '); starting it again in ' + Math.round(wait / 1000) + ' s';
      this.log('[cloud] ' + this.error);
      this.timer = setTimeout(() => { this.timer = null; if (this.wanted && !this.child) { if (this.needs().length) { this.state = 'unconfigured'; return; } this.spawnOnce(); } }, wait);
      this.timer.unref?.();
    });
    if (child.pid !== undefined) { this.log('[cloud] cloudflared started (pid ' + child.pid + ')'); }
  }

  async stop() {
    this.wanted = false;
    clearTimeout(this.timer); this.timer = null;
    const child = this.child;
    if (!child) { this.state = 'stopped'; return this.status(); }
    if (child.pid === undefined) { this.child = null; this.state = 'stopped'; return this.status(); } /* it never started */
    const gone = new Promise(r => child.once('exit', r));
    if (WIN) { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } else { try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } } }
    const t = setTimeout(() => { try { WIN ? child.kill() : process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000);
    await gone; clearTimeout(t);
    this.child = null; this.state = 'stopped'; this.connected = false;
    this.log('[cloud] cloudflared stopped');
    return this.status();
  }
}
