/*
 * The edge aggregation package (test/edge.mjs) against a real InfluxDB 3 Core, the historian simulator's own
 * (sims/apps/historian: the pinned release, started the way the historian starts it, on a free port with an empty data
 * folder, and stopped afterwards), with ten minutes of 10 Hz data written into historian_raw.tag_raw by the simulator's
 * own feeder code. Opt-in, as the simulator's e2e (sims/apps/historian/test/lib.mjs):
 *
 *   npm run test:historian:e2e                         (in sims/: HISTORIAN_E2E=1, downloads InfluxDB 3 Core once)
 *   HISTORIAN_TEST_URL=http://127.0.0.1:<port> node --test fuuz/historian/test/influxdb.e2e.test.mjs
 *                                                      (a running InfluxDB 3 without a token: its historian_raw is dropped and refilled!)
 */
import { edgeSuite, edgeModel, RAW_FROM, RAW_TO } from './edge.mjs';
import { influxServer, influxWanted } from '../../../apps/historian/test/lib.mjs';
import { ensureHfSchema, fillRaw } from '../../../apps/historian/src/hf-feeder.ts';

const skip = influxWanted() ? false : 'set HISTORIAN_E2E=1 (starts InfluxDB 3 Core) or HISTORIAN_TEST_URL';

edgeSuite('InfluxDB', async () => {
  const s = await influxServer();
  /* no retention: the test data lies in the past (2026-12-01) */
  await ensureHfSchema(s.idb, { reset: true, ttlHours: 0 });
  await fillRaw(s.idb, edgeModel, RAW_FROM, RAW_TO);
  return { url: s.url, stop: s.stop };
}, { skip });
