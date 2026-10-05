import os from 'node:os';
/* The UI fixture reports its own Node host. It never impersonates the simulator's demo PC. */
export function mockHost() {
  return { hostLabel: 'Local mock server', hostDescription: 'UI test fixture — not the production simulator engine', hostname: os.hostname(),
    os: `${os.type()} ${os.release()}`, cpu: os.cpus()[0]?.model || null, cores: os.cpus().length,
    memory: { totalBytes: os.totalmem() }, uptimeSec: os.uptime(), dockerVersion: null, mock: true };
}
