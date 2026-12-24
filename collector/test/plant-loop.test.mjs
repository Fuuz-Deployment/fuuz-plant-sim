/* The plant watch: one poll at a time, however many times POST /resubscribe is called. No OPC UA server needed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Collector } from '../src/collector.mjs';

test('resubscribe requests do not add poll loops, and the last one is served', async t => {
  let polls = 0, open = 0, most = 0;
  const srv = http.createServer((q, r) => { polls++; most = Math.max(most, ++open); setTimeout(() => { open--; r.end('{"type":"x","size":"S","seed":1,"appliedAt":"a"}'); }, 20); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const c = new Collector({ simControl: 'http://127.0.0.1:' + srv.address().port, qdbHttp: 'http://127.0.0.1:1', plantPollMs: 100, log: { log() {}, error() {} } });
  t.after(() => { c.stopped = true; clearTimeout(c.plantTimer); srv.closeAllConnections(); srv.close(); });
  let subscribed = 0;
  c.subscribe = async (plant, key) => { subscribed++; c.plantKey = key; };
  for (let i = 0; i < 20; i++) { c.requestResubscribe(); await new Promise(r => setTimeout(r, 5)); }
  const from = polls;
  await new Promise(r => setTimeout(r, 1000));
  assert.ok(polls - from <= 11, (polls - from) + ' polls in 1 s at a 100 ms interval');
  assert.equal(most, 1, 'one at a time');
  assert.ok(subscribed >= 1);
  assert.equal(c.resubscribeRequested, false);
});
