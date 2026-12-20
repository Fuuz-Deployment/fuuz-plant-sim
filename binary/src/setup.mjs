/*
 * setup.mjs: what the setup wizard checks on this computer. The shared sims gateway (Docker, the
 * compose file in sims/gateway/install, served from the app so it works offline), its UI, and a
 * simulator's own Fuuz status (GET /api/fuuz/status: { gateway, clients }). app.mjs passes the
 * compose file's text (bundled) to the hub API.
 */
import { execFile } from 'node:child_process';

export const GATEWAY = {
  name: 'sims-gateway',
  project: 'fuuz-sims-gateway',
  ui: 5990,
  network: 'plant-floor',
  subnet: '172.30.0.0/24',
  rawUrl: 'https://raw.githubusercontent.com/Fuuz-Deployment/fuuz-plant-sim/main/sims/gateway/install/docker-compose.yml',
  file: 'docker-compose.yml'
};
export const COMMANDS = {
  network: 'docker network create --subnet ' + GATEWAY.subnet + ' ' + GATEWAY.network,
  up: 'docker compose -p ' + GATEWAY.project + ' -f docker-compose.yml up -d',
  restart: 'docker compose -p ' + GATEWAY.project + ' restart gateway',
  logs: 'docker compose -p ' + GATEWAY.project + ' logs --tail 100 gateway',
  status: 'docker compose -p ' + GATEWAY.project + ' ps'
};

const run = (cmd, args, ms = 8000) => new Promise(resolve => {
  execFile(cmd, args, { timeout: ms, windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, out: String(stdout || '').trim(), err: String(stderr || '').trim() }));
});

/* Docker, the plant-floor network, the gateway container and its UI. Each part says what failed. */
export async function gatewayCheck({ exec = run, fetch = globalThis.fetch, uiUrl = 'http://127.0.0.1:' + GATEWAY.ui } = {}) {
  const v = await exec('docker', ['version', '--format', '{{.Server.Version}}']);
  const docker = v.ok ? { installed: true, running: true, version: v.out } : v.code === 'ENOENT' ? { installed: false, running: false } : { installed: true, running: false, error: (v.err || v.out).split('\n')[0].slice(0, 300) };
  const out = { docker, network: null, container: null, ui: null };
  if (docker.running) {
    out.network = (await exec('docker', ['network', 'inspect', GATEWAY.network, '--format', '{{.Name}}'])).ok;
    const ps = await exec('docker', ['ps', '-a', '--filter', 'label=com.docker.compose.project=' + GATEWAY.project, '--filter', 'label=com.docker.compose.service=gateway', '--format', '{{.ID}}']);
    const id = ps.ok ? ps.out.split('\n')[0] : '';
    if (id) {
      const st = await exec('docker', ['inspect', '--format', '{{json .State}}', id]);
      try {
        const s = JSON.parse(st.out);
        out.container = { id: id.slice(0, 12), status: s.Status, running: !!s.Running, startedAt: s.StartedAt, health: s.Health?.Status || null };
      } catch { out.container = { id: id.slice(0, 12), status: 'unknown', running: false }; }
    } else { out.container = { status: 'missing', running: false }; }
  }
  try {
    const r = await fetch(uiUrl, { signal: AbortSignal.timeout(2500), redirect: 'manual' });
    out.ui = { up: true, status: r.status };
  } catch (e) { out.ui = { up: false, error: e.cause?.code || e.name || 'unreachable' }; }
  return out;
}

/* the check, at most every few seconds however often the page asks */
export function cachedCheck(fn, ms = 4000) {
  let at = 0, value = null, pending = null;
  return async ({ refresh = false } = {}) => {
    if (!refresh && value && Date.now() - at < ms) { return value; }
    pending ||= fn().then(v => { value = v; at = Date.now(); return v; }).finally(() => { pending = null; });
    return pending;
  };
}

/* a running simulator's own Fuuz status; null fields when it does not answer */
export async function simFuuzStatus(sim, { fetch = globalThis.fetch } = {}) {
  try {
    const r = await fetch('http://127.0.0.1:' + sim.ui + '/api/fuuz/status', { signal: AbortSignal.timeout(4000) });
    if (!r.ok) { return { answered: false, status: r.status, error: (await r.json().catch(() => ({}))).error || 'HTTP ' + r.status }; }
    const b = await r.json();
    return { answered: true, gateway: b.gateway || null, clients: Number(b.clients) || 0, streaming: Number(b.clients) > 0 };
  } catch (e) { return { answered: false, error: e.cause?.code || e.name || 'unreachable' }; }
}
