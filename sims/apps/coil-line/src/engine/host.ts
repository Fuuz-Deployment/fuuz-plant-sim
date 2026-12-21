/*
 * host.ts: who and where this simulator is, for the console's "LIVE SIMULATOR on <hardware>" banner.
 *
 * The container cannot see the PC it runs on, so the human-facing identity comes from env that
 * compose sets from the Docker host (SIM_HOST_LABEL, SIM_HOST_DESCRIPTION, SIM_DOCKER_HOST,
 * SIM_DOCKER_VERSION). Everything else is measured from inside the container and labelled as such.
 * Docker Desktop on Windows/macOS runs containers in a VM, so `os` and `kernel` are the VM's and the
 * memory and CPU figures are what the VM gives the container.
 */
import os from 'node:os';
import fs from 'node:fs';

const readFirst = (files: string[]): string | null => { for (const f of files) { try { return fs.readFileSync(f, 'utf8').trim(); } catch { /* next */ } } return null; };

/* cgroup v2 / v1 memory limit; "max" or a huge v1 number means unlimited */
function cgroupMemoryLimit(): number | null {
  const v = readFirst(['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']);
  if (!v || v === 'max') { return null; }
  const n = Number(v);
  return Number.isFinite(n) && n < 2 ** 60 ? n : null;
}

export interface HostInfoOptions { env?: NodeJS.ProcessEnv; startedAt?: number | null; version?: string | null; plant?: unknown }
export function hostInfo({ env = process.env, startedAt, version, plant }: HostInfoOptions = {}) {
  const cpus = os.cpus();
  const dockerHost = env.SIM_DOCKER_HOST || null;
  return {
    simulator: true,
    notice: 'LIVE SIMULATOR: synthetic plant data from plant-sim. This is not a real plant and not the Fuuz platform.',
    hostLabel: env.SIM_HOST_LABEL || dockerHost || os.hostname(),
    hostDescription: env.SIM_HOST_DESCRIPTION || null,
    dockerHost,
    dockerEngine: env.SIM_DOCKER_VERSION || null,
    container: {
      hostname: os.hostname(),
      os: { type: os.type(), platform: os.platform(), arch: os.arch(), release: os.release(), distro: (readFirst(['/etc/os-release']) || '').match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] || null },
      cpu: { model: cpus[0]?.model?.trim() || null, cores: cpus.length },
      memory: { totalBytes: os.totalmem(), freeBytes: os.freemem(), limitBytes: cgroupMemoryLimit() },
      loadAvg: os.loadavg().map(x => Math.round(x * 100) / 100),
      uptimeSec: Math.round(os.uptime()),
      note: 'Measured inside the container. On Docker Desktop these are the Docker VM figures, not the PC.'
    },
    process: {
      node: process.version, pid: process.pid,
      startedAt: startedAt ? new Date(startedAt).toISOString() : null,
      uptimeSec: Math.round(process.uptime())
    },
    sim: { version: version || null, plant: plant || null }
  };
}
