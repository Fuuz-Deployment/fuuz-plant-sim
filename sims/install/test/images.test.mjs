/* the images and versions the release is made from: the Kōjō image's health check, and everything pinned */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';

const read = f => fs.readFileSync(new URL('../../../' + f, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const WORKFLOWS = fs.readdirSync(new URL('../../../.github/workflows/', import.meta.url)).filter(f => f.endsWith('.yml')).map(f => '.github/workflows/' + f);

test('Kōjō image: healthy only when the dashboard answers 200 to a localhost request from the container itself', { skip: process.platform === 'win32' && 'needs bash' }, async () => {
  const cmd = JSON.parse(/^HEALTHCHECK [\s\S]*?CMD (\[.*\])$/m.exec(read('sims/kojo/Dockerfile'))[1]);
  let status = 503, seen = null;
  const server = http.createServer((q, r) => { seen = { url: q.url, headers: q.headers }; r.writeHead(status); r.end('{}'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const check = port => new Promise(r => spawn(cmd[0], cmd.slice(1).map(a => a.replaceAll('/4880', '/' + port)), { stdio: 'ignore' }).on('exit', r));
  try {
    const { port } = server.address();
    assert.notEqual(await check(port), 0, 'still starting: 503');
    status = 200;
    assert.equal(await check(port), 0);
    assert.deepEqual(seen, { url: '/api/hub/info', headers: { host: 'localhost' } }, 'no header a proxy would add: local.mjs refuses those');
  } finally { server.close(); }
  assert.notEqual(await check(server.address()?.port ?? 1), 0, 'nothing listens');
});

test('a rebuild of a release gets the same Node and base images', () => {
  const node = new Set(WORKFLOWS.flatMap(f => [...read(f).matchAll(/node-version: *(\S+)/g)].map(m => m[1])));
  assert.equal(node.size, 1, 'one Node for the tests and the release: ' + [...node]);
  assert.match([...node][0], /^22\.\d+\.\d+$/);
  for (const f of ['sims/kojo/Dockerfile', 'sims/gateway/console/Dockerfile']) {
    const from = [...read(f).matchAll(/^FROM (\S+)/gm)].map(m => m[1]).filter(x => x !== 'base');
    for (const x of from) { assert.match(x, /@sha256:[0-9a-f]{64}$/, f); }
    if (f.includes('console')) { assert.match(from[0], new RegExp('^node:' + [...node][0].replaceAll('.', '\\.') + '-'), 'the console runs the same Node'); }
  }
  for (const f of ['sims/gateway/install/docker-compose.yml', 'sims/broker/install/docker-compose.yml']) {
    for (const [, x] of read(f).matchAll(/^ +image: (\S+)/gm)) {
      /* the Fuuz gateway stays :latest (build.mjs checks it); the console's tag is the release's own */
      if (!x.startsWith('${')) { assert.match(x, /@sha256:[0-9a-f]{64}$/, f); }
    }
  }
  for (const f of WORKFLOWS) { for (const [, x] of read(f).matchAll(/uses: ([^.\s]\S*)/g)) { assert.match(x, /@[0-9a-f]{40}$/, f); } }
});
