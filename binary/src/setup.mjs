/*
 * setup.mjs: what the setup wizard checks on this computer. The shared sims gateway (Docker, the
 * compose file in sims/gateway/install, served from the app so it works offline), its UI, and a
 * simulator's own Fuuz status (GET /api/fuuz/status: { gateway, clients }). app.mjs passes the
 * compose file's text (bundled) to the hub API.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import { DEFAULT_RELEASE_REPO } from './release.mjs';
import { IN_DOCKER } from './local.mjs';

export const GATEWAY = {
  name: 'sims-gateway',
  project: IN_DOCKER ? 'fuuz-kojo' : 'fuuz-sims-gateway', /* kojo.compose.yml holds the gateway too */
  inDocker: IN_DOCKER,
  ui: 5990,
  network: 'plant-floor',
  subnet: '172.30.0.0/24',
  rawUrl: 'https://raw.githubusercontent.com/Fuuz-Deployment/fuuz-plant-sim/main/sims/gateway/install/docker-compose.yml',
  file: 'docker-compose.yml'
};
/* A release serves the same file as its own gateway.compose.yml: the console image of its version (sims/install/build.mjs
   pins it there; the release workflow checks the two are equal), and the GitHub link is that asset. The checkout's file
   names the last version someone wrote into it, so only a dev build serves it unchanged. */
export function releasedGateway(compose, version) {
  if (version === '0.0.0-dev') { return { compose, rawUrl: GATEWAY.rawUrl, rawFile: GATEWAY.file }; }
  const image = /(\/plant-sim-gateway-console:)[\w.-]+/;
  if (!image.test(compose)) { throw new Error('gateway compose: no plant-sim-gateway-console image'); }
  return { compose: compose.replace(image, (_, name) => name + version), rawUrl: 'https://github.com/' + DEFAULT_RELEASE_REPO + '/releases/download/v' + version + '/gateway.compose.yml', rawFile: 'gateway.compose.yml' };
}
export const COMMANDS = {
  network: 'docker network create --subnet ' + GATEWAY.subnet + ' ' + GATEWAY.network,
  up: 'docker compose -p ' + GATEWAY.project + ' -f docker-compose.yml up -d',
  restart: 'docker compose -p ' + GATEWAY.project + ' restart gateway',
  logs: 'docker compose -p ' + GATEWAY.project + ' logs --tail 100 gateway',
  status: 'docker compose -p ' + GATEWAY.project + ' ps',
  /* forget the pairing. In kojo.compose.yml `down -v` would delete the simulators and Kōjō's settings too */
  forget: IN_DOCKER ? 'docker compose -p fuuz-kojo rm -sf console gateway init\ndocker volume rm fuuz-kojo_gateway-data\ndocker compose -f kojo.compose.yml up -d' : 'docker compose -p ' + GATEWAY.project + ' down -v'
};

/* A Mac app started from its icon gets only the system's PATH, not the shell's, so the docker command is not found even
   with Docker running. These are where Docker Desktop, OrbStack, Homebrew and Rancher Desktop put it. */
export function dockerEnv(env = process.env, platform = process.platform, home = os.homedir()) {
  if (platform !== 'darwin') { return env; }
  const have = (env.PATH || '').split(':').filter(Boolean);
  const more = ['/usr/local/bin', home + '/.docker/bin', '/Applications/Docker.app/Contents/Resources/bin', '/opt/homebrew/bin', home + '/.orbstack/bin', home + '/.rd/bin'];
  return { ...env, PATH: [...have, ...more.filter(d => !have.includes(d))].join(':') };
}
const run = (cmd, args, ms = 8000) => new Promise(resolve => {
  execFile(cmd, args, { timeout: ms, windowsHide: true, env: dockerEnv() }, (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, out: String(stdout || '').trim(), err: String(stderr || '').trim() }));
});

/* where a browser on this computer opens it: kojo.compose.yml can publish it on another port */
export const gatewayPage = (inDocker = IN_DOCKER, env = process.env) => 'http://localhost:' + ((inDocker && Number(env.GATEWAY_PORT)) || GATEWAY.ui);
/* where this process reaches the gateway's page: in kojo.compose.yml it is the container next to this one */
export const gatewayProbe = (inDocker = IN_DOCKER) => 'http://' + (inDocker ? GATEWAY.name : '127.0.0.1') + ':' + GATEWAY.ui;

/* Docker, the plant-floor network, the gateway container and its UI. Each part says what failed. In the Kōjō container there
   is no docker command, and compose made the network: whether the gateway's page answers says the rest. */
export async function gatewayCheck({ exec = run, fetch = globalThis.fetch, inDocker = IN_DOCKER, uiUrl = gatewayProbe(inDocker) } = {}) {
  if (inDocker) {
    const ui = await pageUp(uiUrl, fetch);
    return { docker: { installed: true, running: true }, network: true, container: { status: ui.up ? 'running' : 'not answering', running: ui.up }, ui };
  }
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
  out.ui = await pageUp(uiUrl, fetch);
  return out;
}
async function pageUp(url, fetch) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: 'manual' });
    return { up: true, status: r.status };
  } catch (e) { return { up: false, error: e.cause?.code || e.name || 'unreachable' }; }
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
    return { answered: true, gateway: b.gateway || null, clients: Number(b.clients) || 0, publisher: !!b.publisher, streaming: Number(b.clients) > 0 };
  } catch (e) { return { answered: false, error: e.cause?.code || e.name || 'unreachable' }; }
}
