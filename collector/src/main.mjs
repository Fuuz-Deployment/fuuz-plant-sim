#!/usr/bin/env node
/*
 * plant-sim collector — entry point. Configuration is environment only (defaults below; docker/docker-compose.yml
 * points it at the engine on the host, host.docker.internal, and at its questdb service).
 *
 *   OPCUA_ENDPOINT   opc.tcp://localhost:4850/UA/PlantSim
 *   SIM_CONTROL      http://localhost:4851
 *   QDB_HTTP         http://localhost:9000      (ILP over HTTP + /exec)
 *   CONTROL_PORT     4852
 *   FLUSH_MS 1000 · BATCH_ROWS 5000 · MAX_BUFFER_ROWS 200000 (signals) · MAX_EVENT_ROWS 50000
 *   BACKOFF_MAX_MS 30000 · PLANT_POLL_MS 5000 · HEARTBEAT_MS 0 (off) · PUBLISHING_MS 1000
 */
import { Collector } from './collector.mjs';
import { startHttp } from './http.mjs';

const env = (k, d) => process.env[k] ?? d;
const int = (k, d) => parseInt(env(k, String(d)), 10);

const collector = new Collector({
  endpoint: env('OPCUA_ENDPOINT', 'opc.tcp://localhost:4850/UA/PlantSim'),
  simControl: env('SIM_CONTROL', 'http://localhost:4851'),
  qdbHttp: env('QDB_HTTP', 'http://localhost:9000'),
  plantPollMs: int('PLANT_POLL_MS', 5000),
  heartbeatMs: int('HEARTBEAT_MS', 0),
  publishingIntervalMs: int('PUBLISHING_MS', 1000),
  writer: {
    flushMs: int('FLUSH_MS', 1000),
    batchRows: int('BATCH_ROWS', 5000),
    maxSignalRows: int('MAX_BUFFER_ROWS', 200000),
    maxEventRows: int('MAX_EVENT_ROWS', 50000),
    backoffMaxMs: int('BACKOFF_MAX_MS', 30000)
  }
});

const port = int('CONTROL_PORT', 4852);
await startHttp(collector, port);
console.log('[collector] control/metrics on :' + port + ' (/health, /stats)');

const shutdown = async sig => {
  console.log(`[collector] ${sig}: draining ${collector.writer.depth} buffered rows…`);
  const t = setTimeout(() => process.exit(0), 8000);
  await collector.stop().catch(() => {});
  clearTimeout(t);
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

collector.start().catch(e => { console.error('[collector] FATAL ' + e.message); process.exit(1); });
