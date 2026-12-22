/* pycomm3 as a second independent client (sims/.venv-test or SIMS_PYTHON); skipped cleanly without it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { start, fuuzRows } from './lib.mjs';

function findPython() {
  if (process.env.SIMS_PYTHON && fs.existsSync(process.env.SIMS_PYTHON)) { return process.env.SIMS_PYTHON; }
  const sims = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  for (const p of [path.join(sims, '.venv-test', 'Scripts', 'python.exe'), path.join(sims, '.venv-test', 'bin', 'python')]) { if (fs.existsSync(p)) { return p; } }
  return null;
}
const PY = findPython();
const has = PY && spawnSync(PY, ['-c', 'import pycomm3'], { stdio: 'ignore' }).status === 0;
const script = fileURLToPath(new URL('./py/cheese_check.py', import.meta.url));

test('pycomm3: controller info and every Fuuz point (program tags as Program:<scope>.<tag>), a write', { skip: !has && 'pycomm3 not available (set SIMS_PYTHON)' }, async () => {
  const ctx = await start();
  try {
    const rows = fuuzRows();
    const names = rows.map(r => (r.scope ? `Program:${r.scope}.${r.tag}` : r.tag));
    /* async: the server runs in this process (spawnSync would block it) */
    const p = await new Promise(res => { const c = spawn(PY, [script, '127.0.0.1', String(ctx.port), '0', ...names]); let stdout = '', stderr = ''; c.stdout.on('data', d => { stdout += d; }); c.stderr.on('data', d => { stderr += d; }); c.on('close', () => res({ stdout, stderr })); });
    let r = null; try { r = JSON.parse(p.stdout); } catch { /* */ }
    assert.ok(r, p.stderr);
    assert.equal(r.info.product_name, '1756-L85E/B');
    assert.equal(r.info.product_code, 168);
    assert.equal(r.info.name, 'CHEESE_PLANT');
    for (const [i, row] of rows.entries()) {
      const x = r[names[i]];
      assert.ok(x && !x.error, `${row.key}: ${x?.error}`);
      assert.equal(x.type, row.type, `${row.key}: type`);
      const core = ctx.sim.tags().find(t => t.address?.tagPath === names[i]);
      if (row.type === 'STRING') { assert.equal(typeof x.value, 'string'); assert.ok(x.value.length > 0 || core, row.key); }
    }
    assert.equal(r.write.error, null);
    await ctx.until(() => ctx.v('Vat4_Held'), 3000, 'vat 4 held by the pycomm3 write');
  } finally { await ctx.stop(); }
});
