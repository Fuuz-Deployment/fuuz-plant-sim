/* The Node agent's sample buffer: reading backwards costs what reading forwards costs. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './lib.mjs';

test('sample with a negative count: the last observations, oldest first, in linear time', async () => {
  const app = await startApp('fanuc-robodrill-31i', {});
  try {
    const node = app.ctx.server.node;
    node.close();   /* nothing else is added while the buffer is filled and read */
    const last = node.ring[node.ring.length - 1];
    for (let n = node.ring.length; n < node.capacity; n++) { node.ring.push({ ...last, seq: last.seq + 1 + n }); }
    node.seq = node.ring[node.ring.length - 1].seq + 1;
    const ms = q => { const t = performance.now(); const r = node.sampleDoc(q); return [performance.now() - t, r]; };
    assert.equal(ms({ count: '-3' })[1].count, 3);
    const unshift = Array.prototype.unshift;
    let calls = 0;
    Array.prototype.unshift = function (...a) { if (this.length > 1000) { calls++; } return unshift.apply(this, a); };
    let doc;
    try { doc = ms({ count: String(-node.ring.length) })[1]; } finally { Array.prototype.unshift = unshift; }
    assert.equal(doc.count, node.ring.length);
    assert.equal(calls, 0, 'no element is moved for each one added');
    const seqs = [...node.sampleDoc({ count: '-50' }).doc.matchAll(/sequence="(\d+)"/g)].map(m => +m[1]);
    assert.equal(seqs.length, 50);
    assert.ok(Math.max(...seqs) === node.ring[node.ring.length - 1].seq);
  } finally { await app.stop(); }
});
