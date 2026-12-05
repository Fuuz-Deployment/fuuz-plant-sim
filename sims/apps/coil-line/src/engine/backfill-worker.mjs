/* Worker-thread entry for /backfill: runs runBackfill() off the live engine's thread. */
import { parentPort, workerData } from 'node:worker_threads';
import { runBackfill } from './backfill.mjs';

let last = 0;
const st = await runBackfill({
  ...workerData,
  onProgress: s => { const now = Date.now(); if (now - last >= 250) { last = now; parentPort.postMessage({ type: 'progress', status: s }); } }
});
parentPort.postMessage({ type: 'done', status: st });
