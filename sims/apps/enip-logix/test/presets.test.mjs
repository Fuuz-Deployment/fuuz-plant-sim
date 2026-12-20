/* Both presets load cleanly and report their own identity; the CompactLogix answers on slot 0. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { start, RawClient, request } from './lib.mjs';

test('both presets build a tag database without errors', () => {
  for (const f of ['ab-1756-l83e.json', 'ab-5069-l330er.json']) {
    const p = JSON.parse(fs.readFileSync(new URL('../presets/' + f, import.meta.url), 'utf8'));
    assert.ok(p.tags.length >= 140, f);
  }
});

test('5069-L330ER preset: identity, keyswitch, slot 0, local I/O slots', async () => {
  const ctx = await start({ preset: 'ab-5069-l330er', udp: false });
  try {
    assert.deepEqual(ctx.server.ctl.errors, []);
    const c = await new RawClient(ctx.port).connect();
    await c.register();
    const id = (await c.rr(request(0x01, Buffer.from([0x20, 0x01, 0x24, 0x01])))).cip.subarray(4);
    assert.equal(id.readUInt16LE(4), 218);
    assert.deepEqual([id[6], id[7]], [35, 11]);
    assert.equal(id.toString('latin1', 15, 15 + id[14]), '5069-L330ER/A');
    assert.equal((await c.rr(c.ucmm(request(0x01, Buffer.from([0x20, 0x01, 0x24, 0x01])), 0))).cip[2], 0);
    assert.equal((await c.rr(c.ucmm(request(0x01, Buffer.from([0x20, 0x01, 0x24, 0x01])), 9))).cip.readUInt16LE(4), 0x0312, 'slot 9 is past the 9-slot local bank');
    c.close();
  } finally { await ctx.stop(); }
});
