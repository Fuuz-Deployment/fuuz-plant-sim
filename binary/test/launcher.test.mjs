/* launcher.test.mjs: versions sharing a data folder do not delete each other's running files */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const LAUNCHER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'launcher.cjs');
const A = 'aaaaaaaaaaaa', B = 'bbbbbbbbbbbb', C = 'cccccccccccc';

function pack(id) {
  const body = Buffer.from('app ' + id);
  const header = Buffer.from(JSON.stringify({ id, files: [['ui/index.html', 0, body.length]] }));
  const len = Buffer.alloc(4); len.writeUInt32LE(header.length);
  return zlib.gzipSync(Buffer.concat([len, header, body])).toString('base64');
}

/* one running version: resolves once its runtime folder is ready; stop() ends it cleanly, kill() does not */
async function run(home, id) {
  const p = spawn(process.execPath, ['-e', `
    const { runtimeDir } = require(${JSON.stringify(LAUNCHER)});
    runtimeDir(${JSON.stringify(home)}, '${id}', () => Buffer.from('${pack(id)}', 'base64'));
    console.log('ready'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0));`], { stdio: ['pipe', 'pipe', 'pipe'] });
  let err = ''; p.stderr.on('data', d => { err += d; });
  const exited = once(p, 'exit');
  await Promise.race([once(p.stdout, 'data'), exited.then(() => { throw new Error('exited early: ' + err); })]);
  return { pid: p.pid, stop: () => { p.stdin.end(); return exited; }, kill: () => { p.kill('SIGKILL'); return exited; } };
}

const home = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fuuz-launcher-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const whole = (h, id) => { try { return fs.readFileSync(path.join(h, 'runtime', id, 'ui', 'index.html'), 'utf8') === 'app ' + id; } catch { return false; } };
const folders = h => fs.readdirSync(path.join(h, 'runtime')).filter(d => d !== 'in-use').sort();

test('a version that is running keeps its files when another starts; once stopped it is removed', async t => {
  const h = home(t);
  const a = await run(h, A), a2 = await run(h, A);
  const b = await run(h, B);
  assert.ok(whole(h, A) && whole(h, B));
  await a.stop();
  await (await run(h, B)).stop();
  assert.ok(whole(h, A), 'its second process still runs');
  await a2.stop();
  await (await run(h, B)).stop();
  assert.deepEqual(folders(h), [B]);
  await b.stop();
});

test('a version that was killed does not stay forever', async t => {
  const h = home(t);
  const a = await run(h, A);
  await a.kill();
  assert.ok(fs.existsSync(path.join(h, 'runtime', 'in-use', A, String(a.pid))), 'its mark is left behind');
  await (await run(h, B)).stop();
  assert.deepEqual(folders(h), [B]);
});

test('marks of killed processes do not pile up', async t => {
  const h = home(t), marks = () => fs.readdirSync(path.join(h, 'runtime', 'in-use', A));
  for (let i = 0; i < 3; i++) { await (await run(h, A)).kill(); }
  assert.equal(marks().length, 1, 'only the last one');
  const a = await run(h, A);
  assert.deepEqual(marks(), [String(a.pid)]);
  await a.stop();
});

test('a folder without marks (an older build) and unknown names are kept; an interrupted unpack is not', async t => {
  const h = home(t);
  const gone = await run(h, C); await gone.stop();
  for (const d of [A, 'notes', B + '.tmp-' + gone.pid, B + '.tmp-' + process.pid]) { fs.mkdirSync(path.join(h, 'runtime', d)); }
  await (await run(h, B)).stop();
  assert.deepEqual(folders(h), [A, B, B + '.tmp-' + process.pid, 'notes'].sort());
});

test('an incomplete folder is unpacked again', async t => {
  const h = home(t);
  await (await run(h, A)).stop();
  fs.rmSync(path.join(h, 'runtime', A, '.complete')); fs.rmSync(path.join(h, 'runtime', A, 'ui'), { recursive: true });
  await (await run(h, A)).stop();
  assert.ok(whole(h, A));
});

test('versions started at the same moment all come up whole', async t => {
  const h = home(t);
  const all = await Promise.all([A, A, A, B, B, C].map(id => run(h, id)));
  for (const id of [A, B, C]) { assert.ok(whole(h, id), id); }
  assert.deepEqual(folders(h), [A, B, C]);
  await Promise.all(all.map(r => r.stop()));
});

test('a new folder that Windows holds for a moment (antivirus) is tried again; an error that stays is reported', t => {
  const h = home(t), { runtimeDir } = createRequire(import.meta.url)(LAUNCHER), rename = fs.renameSync;
  const fail = (code, times) => { fs.renameSync = (a, b) => { if (times-- > 0) { throw Object.assign(new Error(code), { code }); } return rename(a, b); }; };
  t.after(() => { fs.renameSync = rename; });
  fail('EPERM', 3);
  runtimeDir(h, A, () => Buffer.from(pack(A), 'base64'));
  assert.ok(whole(h, A));
  fail('ENOSPC', 1);
  assert.throws(() => runtimeDir(h, B, () => Buffer.from(pack(B), 'base64')), /ENOSPC/);
});
