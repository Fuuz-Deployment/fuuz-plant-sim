#!/usr/bin/env node
/*
 * plant-sim — entry point. OPC UA on OPCUA_PORT (4850), control API on CONTROL_PORT (4851).
 *
 * Env:
 *   PLANT_ROOT     root with profiles/ and hierarchy/ (default: external/plant-sim, i.e. ../.. from here)
 *   STATE_FILE     persisted selection (default /data/plant.json)
 *   DEFAULT_PLANT, DEFAULT_SIZE, SEED, TIME_FACTOR   used when STATE_FILE has no selection
 *   QDB_HTTP       QuestDB HTTP (ILP) for live sim_truth / plc_command and for /backfill
 *   OPCUA_ALT_HOSTS  comma list of alternate hostnames for the endpoint
 *   AUTO_MES=1     drive MES-driven machines with the built-in MES stand-in (off by default)
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlantOpcua } from './opcua.mjs';
import { LiveSim } from './live.mjs';
import { createApi } from './api.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const log = (...a) => console.log(new Date().toISOString(), ...a);

export async function startServer({
  plantRoot = env.PLANT_ROOT || path.resolve(HERE, '..', '..'),
  stateFile = env.STATE_FILE || '/data/plant.json',
  opcuaPort = Number(env.OPCUA_PORT || 4850),
  controlPort = Number(env.CONTROL_PORT || 4851),
  altHosts = (env.OPCUA_ALT_HOSTS || 'plant-sim,localhost,127.0.0.1,host.docker.internal').split(',').map(s => s.trim()).filter(Boolean),
  qdbHttp = env.QDB_HTTP || null,
  defaults = { type: env.DEFAULT_PLANT || null, size: env.DEFAULT_SIZE || 'S', seed: env.SEED ?? 20261004, timeFactor: env.TIME_FACTOR || 1 },
  autoMes = env.AUTO_MES === '1',
  logger = log
} = {}) {
  const opcua = new PlantOpcua({ port: opcuaPort, altHosts, log: logger });
  await opcua.start();
  const sim = new LiveSim({ plantRoot, stateFile, opcua, qdbHttp, defaults, autoMes, log: logger });
  await sim.startup();
  sim.start();
  const api = createApi(sim);
  try {
    await new Promise((resolve, reject) => { api.once('error', reject); api.listen(controlPort, resolve); });
  } catch (e) {
    await sim.shutdown();
    await opcua.stop();
    if (e.code === 'EADDRINUSE') {
      throw Object.assign(new Error('control API port ' + controlPort + ' is already in use (EADDRINUSE): another plant-sim is probably running. Stop it (Windows: netstat -ano | findstr :' + controlPort + ' then taskkill /PID <pid> /F; Linux/macOS: lsof -i :' + controlPort + ') or set CONTROL_PORT to a free port.'), { code: 'EADDRINUSE', port: controlPort });
    }
    throw e;
  }
  logger('[api] control API on :' + controlPort + ', plant root ' + plantRoot + (qdbHttp ? ', QuestDB ' + qdbHttp : ', no QuestDB (QDB_HTTP unset)'));
  /* idempotent: a second stop() (SIGINT then SIGTERM, a test's after()) waits for the first */
  let stopping = null;
  const stop = () => stopping || (stopping = (async () => {
    await sim.shutdown();
    const closed = new Promise(r => api.close(() => r()));
    api.closeAllConnections?.();   /* before waiting: an open /stream (a console) never ends by itself */
    await closed;
    await opcua.stop();
  })());
  return { sim, opcua, api, stop };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  let srv;
  try { srv = await startServer(); }
  catch (e) { log('[sim] cannot start: ' + e.message); process.exit(1); }
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => {
      if (stopping) { return; }
      stopping = true;
      log('[sim] ' + sig + ': persisting and stopping');
      try { await srv.stop(); } catch (e) { log('[sim] stop error: ' + e.message); }
      process.exit(0);
    });
  }
  process.on('uncaughtException', e => log('[sim] uncaught: ' + (e.stack || e.message)));
  process.on('unhandledRejection', e => log('[sim] unhandled rejection: ' + (e?.stack || e)));
}
