/* Worker-thread entry for /backfill: runs runBackfill() off the live engine's thread. */
import { parentPort, workerData } from 'node:worker_threads';
import { runBackfill } from './backfill.ts';
import type { BackfillOptions, BackfillStatus } from './backfill.ts';

const port = parentPort!;

let last = 0;
const st = await runBackfill({
  ...(workerData as BackfillOptions),
  onProgress: (s: BackfillStatus) => { const now = Date.now(); if (now - last >= 250) { last = now; port.postMessage({ type: 'progress', status: s }); } }
});
port.postMessage({ type: 'done', status: st });
