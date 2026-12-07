// Where the portal's Caddy, inside a container, reaches the launcher, which runs on the Docker host.
//
// Docker Desktop (and Docker on Linux with the host-gateway extra_host) resolves host.docker.internal to the machine the
// launcher runs on, so that is the default. Docker Engine installed inside WSL and driven from Windows
// (DOCKER_HOST=tcp://localhost:2375 or similar) is different: host.docker.internal is the WSL VM, where the sims'
// published ports are, but the launcher runs on Windows. Windows is reached from the VM at its end of the WSL switch,
// the "vEthernet (WSL ...)" adapter. wslHostAddress() returns that address in exactly that setup, else null.
import os from 'node:os';
import { execFileSync } from 'node:child_process';

export function engineOs(docker = 'docker') {
  try { return execFileSync(docker, ['info', '--format', '{{.OperatingSystem}}'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

export function wslHostAddress({ platform = process.platform, interfaces = os.networkInterfaces(), os: engine } = {}) {
  if (platform !== 'win32') { return null; }
  const name = engine === undefined ? engineOs() : engine;
  if (!name || /docker desktop/i.test(name)) { return null; }
  for (const [adapter, addrs] of Object.entries(interfaces)) {
    if (!/\bwsl\b/i.test(adapter)) { continue; }
    const a = (addrs || []).find(x => (x.family === 'IPv4' || x.family === 4) && !x.internal);
    if (a) { return a.address; }
  }
  return null;
}
