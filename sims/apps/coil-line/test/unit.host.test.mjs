import test from 'node:test';
import assert from 'node:assert/strict';
import { hostInfo } from '../src/engine/host.mjs';

test('host identity: banner fields from compose env, measurements from the container', () => {
  const h = hostInfo({
    env: { SIM_HOST_LABEL: 'Example lab PC', SIM_HOST_DESCRIPTION: '8 cores / 32 GB, Docker Desktop (WSL2)', SIM_DOCKER_HOST: 'EXAMPLEHOST', SIM_DOCKER_VERSION: '28.4.0' },
    startedAt: Date.UTC(2026, 9, 5, 12, 0, 0), version: '1.2.0', plant: { type: 'steel-processing', size: 'S', seed: 20261004 }
  });
  assert.equal(h.simulator, true);
  assert.match(h.notice, /not a real plant and not the Fuuz platform/);
  assert.equal(h.hostLabel, 'Example lab PC');
  assert.equal(h.hostDescription, '8 cores / 32 GB, Docker Desktop (WSL2)');
  assert.equal(h.dockerHost, 'EXAMPLEHOST');
  assert.equal(h.dockerEngine, '28.4.0');
  assert.ok(h.container.cpu.cores >= 1 && h.container.memory.totalBytes > 0 && h.container.uptimeSec >= 0);
  assert.equal(h.process.startedAt, '2026-10-05T12:00:00.000Z');
  assert.deepEqual(h.sim, { version: '1.2.0', plant: { type: 'steel-processing', size: 'S', seed: 20261004 } });
});

test('host identity: label falls back to the docker host name, then the container hostname', () => {
  assert.equal(hostInfo({ env: { SIM_DOCKER_HOST: 'EXAMPLEHOST' } }).hostLabel, 'EXAMPLEHOST');
  const h = hostInfo({ env: {} });
  assert.equal(h.hostLabel, h.container.hostname);
  assert.equal(h.hostDescription, null);
  assert.equal(h.dockerEngine, null);
});
