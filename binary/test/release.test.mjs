/* the suite's release: listing, verified download, unpack and swap, update, remove (src/release.mjs) */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { releaseSource, defaultReleaseSource, checkListing, archiveLocation, releaseInstaller, updateKind, mustBeSigned, signedBy, missingLoopback, loopbackCommands, isWorkFolder } from '../src/release.mjs';
import { extractTarGz } from '../../sims/install/sims-archive.mjs';
import { SimManager, findSims } from '../src/hub.mjs';
import { installUrl, sourceRepo } from '../src/fuuz.mjs';
import { RELEASE_KEYS } from '../src/release-keys.mjs';
import { sign } from '../../sims/install/sign-listing.mjs';
import { addKey, pickName } from '../../sims/install/release-key.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fuuz-sim-rel-'));

/* a gzipped ustar of files: { 'id/install/sim.json': '...' } (folders implied) */
function tarGz(files) {
  const chunks = [];
  const head = (name, size, type) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(size.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.write('        ', 148); h.write(type, 156);
    h.write('ustar\0', 257); h.write('00', 263);
    let sum = 0; for (const b of h) { sum += b; }
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return h;
  };
  const dirs = new Set();
  for (const name of Object.keys(files)) { const parts = name.split('/'); for (let i = 1; i < parts.length; i++) { dirs.add(parts.slice(0, i).join('/') + '/'); } }
  for (const d of [...dirs].sort()) { chunks.push(head(d, 0, '5')); }
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    chunks.push(head(name, data.length, '0'), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
}

/* a release folder: sims.json and one archive per { id, version } */
function makeRelease(dir, sims) {
  fs.mkdirSync(dir, { recursive: true });
  const list = sims.map(({ id, version, ui = 7900, env = {}, needs = [], main = 'console.log("' + version + '")', extra = {} }) => {
    const buf = tarGz({
      [id + '/install/sim.json']: JSON.stringify({ id, title: id.toUpperCase(), ui, ports: [ui], env, needs }),
      [id + '/install/release.json']: JSON.stringify({ id, version, suite: '0.9.0' }),
      [id + '/package.json']: JSON.stringify({ name: '@fuuz-sims/' + id, version, repository: { type: 'git', url: 'https://github.com/Fuuz-Deployment/fuuz-plant-sim', directory: 'sims/apps/' + id }, scripts: { start: 'node dist/main.js' } }),
      [id + '/dist/main.js']: main,
      [id + '/node_modules/.keep']: ''
    });
    const archive = 'sim-' + id + '-' + version + '.tar.gz';
    fs.writeFileSync(path.join(dir, archive), buf);
    return { id, title: id.toUpperCase(), version, ui, ports: [ui], needs, env, fuuz: null, start: ['dist/main.js'], folder: id, archive, url: 'https://github.com/x/y/releases/download/v0.9.0/' + archive, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), ...extra };
  });
  fs.writeFileSync(path.join(dir, 'sims.json'), JSON.stringify({ schemaVersion: 1, suite: '0.9.0', built: new Date().toISOString(), node: '>=22', sims: list }));
  return list;
}

test('releaseSource: a repository (latest or pinned), an https URL, a folder or file', () => {
  assert.deepEqual(releaseSource('Fuuz-Deployment/factory-simulation-suite'), { kind: 'github', repo: 'Fuuz-Deployment/factory-simulation-suite', pin: null, label: 'Fuuz-Deployment/factory-simulation-suite (latest)', listing: 'https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/sims.json' });
  assert.equal(releaseSource('a/b@1.2.0').listing, 'https://github.com/a/b/releases/download/v1.2.0/sims.json');
  assert.equal(releaseSource('a/b@v1.2.0').pin, '1.2.0');
  assert.equal(releaseSource('').repo, process.env.SIMS_RELEASE_REPO || 'Fuuz-Deployment/factory-simulation-suite');
  assert.equal(releaseSource('https://example.com/r/sims.json').kind, 'url');
  const abs = path.resolve('/x/rel');
  assert.deepEqual([releaseSource(abs).kind, releaseSource(abs).listing], ['file', path.join(abs, 'sims.json')]);
  assert.throws(() => releaseSource('http://example.com/sims.json'), /release source/);
  assert.throws(() => checkListing({ schemaVersion: 2, sims: [] }), /schemaVersion 1/);
  assert.throws(() => checkListing({ schemaVersion: 1, sims: [{ id: '../x' }] }), /bad simulator id/);
  assert.throws(() => checkListing({ schemaVersion: 1, sims: [{ id: 'x', archive: '../a.tar.gz' }] }), /bad archive/);
  const e = { archive: 'sim-a-1.tar.gz', size: 1, sha256: 'a'.repeat(64), url: 'https://github.com/x/y/releases/download/v1/sim-a-1.tar.gz' };
  assert.deepEqual(archiveLocation({ kind: 'file', listing: path.join(abs, 'sims.json') }, e), { file: path.join(abs, 'sim-a-1.tar.gz') });
  assert.deepEqual(archiveLocation({ kind: 'github', listing: 'https://github.com/x/y/releases/latest/download/sims.json' }, e), { url: e.url });
  assert.deepEqual(archiveLocation({ kind: 'url', listing: 'http://localhost:9/r/sims.json' }, { ...e, url: null }), { url: 'http://localhost:9/r/sim-a-1.tar.gz' });
});

test('updateKind: a higher version, or the same version with other files in the same or a later release', () => {
  const kind = (e, suite, rel) => updateKind({ version: '2.1.0', ...e }, suite, rel && { version: '2.1.0', ...rel });
  assert.equal(kind({}, '1.0.0', null), 'version', 'no release.json');
  assert.equal(kind({ version: '2.2.0', content: 'a' }, '1.0.0', { suite: '1.0.0-rc.3', content: 'a' }), 'version');
  assert.equal(kind({ version: '2.0.0', content: 'b' }, '1.1.0', { suite: '1.0.0', content: 'a' }), null, 'never to a lower version');
  assert.equal(kind({ content: 'b' }, '1.0.0', { suite: '1.0.0-rc.3', content: 'a' }), 'build');
  assert.equal(kind({ content: 'a' }, '1.0.0', { suite: '1.0.0-rc.3', content: 'a' }), null, 'a later release with the same files');
  assert.equal(kind({ content: 'b' }, '1.0.0', { suite: '1.0.0', content: 'a' }), 'build', 'a replaced release');
  assert.equal(kind({ content: 'b' }, '1.0.0-rc.3', { suite: '1.0.0', content: 'a' }), null, 'pinned to an older release');
  assert.equal(kind({ content: 'b' }, '1.0.0-rc.10', { suite: '1.0.0-rc.9', content: 'a' }), 'build');
  assert.equal(kind({ content: 'b' }, null, { suite: null, content: 'a' }), 'build', 'local builds');
  assert.equal(kind({ content: 'b' }, '1.0.0-rc.3', { suite: '1.0.0-rc.1' }), 'build', 'installed from a release without content hashes');
  assert.equal(kind({}, '1.0.0-rc.2', { suite: '1.0.0-rc.1' }), 'build');
  assert.equal(kind({}, '1.0.0-rc.2', { suite: '1.0.0-rc.2' }), null);
});

test('defaultReleaseSource: a release candidate uses its own release, everything else the latest', { skip: !!process.env.SIMS_RELEASE_REPO }, () => {
  const repo = 'Fuuz-Deployment/factory-simulation-suite';
  assert.equal(defaultReleaseSource('1.0.0-rc.4'), repo + '@1.0.0-rc.4');
  assert.equal(releaseSource(defaultReleaseSource('1.0.0-rc.4')).listing, 'https://github.com/' + repo + '/releases/download/v1.0.0-rc.4/sims.json');
  for (const v of ['1.0.0', '0.0.0-dev', undefined]) { assert.equal(defaultReleaseSource(v), repo, String(v)); }
});

test('release keys: at least one, each an Ed25519 public key', () => {
  assert.ok(RELEASE_KEYS.length, 'node sims/install/release-key.mjs makes the first one');
  for (const k of RELEASE_KEYS) { assert.equal(crypto.createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType, 'ed25519'); }
});

test('release-key.mjs: a new key joins the list and goes into the free secret', async () => {
  const text = fs.readFileSync(new URL('../src/release-keys.mjs', import.meta.url), 'utf8');
  const more = await import('data:text/javascript,' + encodeURIComponent(addKey(text, 'NEW+/=')));
  assert.deepEqual(more.RELEASE_KEYS, ['NEW+/=', ...RELEASE_KEYS]);
  const odd = await import('data:text/javascript,' + encodeURIComponent(addKey("export const RELEASE_KEYS = [\n  'A' // the first\n];\n", 'B')));
  assert.deepEqual(odd.RELEASE_KEYS, ['B', 'A']);
  assert.throws(() => addKey('nothing', 'B'), /no RELEASE_KEYS/);
  assert.equal(pickName([]), 'SIMS_SIGNING_KEY');
  assert.equal(pickName(['SIMS_SIGNING_KEY']), 'SIMS_SIGNING_KEY_2', 'never over a key in use');
  assert.throws(() => pickName(['SIMS_SIGNING_KEY', 'SIMS_SIGNING_KEY_2']), /both keys are set/);
  assert.equal(pickName(['SIMS_SIGNING_KEY', 'SIMS_SIGNING_KEY_2'], 'SIMS_SIGNING_KEY'), 'SIMS_SIGNING_KEY');
  assert.throws(() => pickName([], 'OTHER'), /--replace/);
});

test('Fuuz\'s own release: the listing must carry its signature; other sources are read and shown as not signed', async () => {
  const pair = () => { const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519'); return { pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), pem: privateKey.export({ type: 'pkcs8', format: 'pem' }) }; };
  const ours = pair(), theirs = pair(), home = tmp();
  const own = 'Fuuz-Deployment/factory-simulation-suite', keys = [ours.pub];
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, suite: '1.0.0', sims: [{ id: 'coil-line', version: '1.0.0' }] }));
  const read = async (source, files, version) => {
    const asked = [];
    const fetch = async url => { asked.push(url.split('/').pop()); const f = files[url.split('/').pop()]; return typeof f === 'number' ? new Response('', { status: f }) : f === undefined ? new Response('', { status: 404 }) : new Response(f); };
    const l = await releaseInstaller({ home, manager: { sims: () => [] }, source: () => source, fetch, keys, version }).available();
    return { ...l, asked };
  };
  try {
    const sig = sign(bytes, ours.pem, keys);
    const url = 'https://github.com/' + own + '/releases/';
    for (const s of [own, own + '@1.0.0', own.toUpperCase(), url + 'latest/download/sims.json', url + 'download/v1.0.0/sims.json']) {
      const ok = await read(s, { 'sims.json': bytes, 'sims.json.sig': sig + '\n' });
      assert.deepEqual([ok.error, ok.signed, ok.sims.length], [null, true, 1], s);
    }
    const refused = async (files, why, source = own) => { const l = await read(source, files); assert.match(l.error, why); assert.deepEqual([l.sims, l.signed], [[], false]); };
    await refused({ 'sims.json': bytes }, /is not signed/);
    await refused({ 'sims.json': bytes, 'sims.json.sig': 500 }, /signature answered 500/);
    await refused({ 'sims.json': bytes, 'sims.json.sig': '' }, /valid Fuuz signature/);
    await refused({ 'sims.json': bytes, 'sims.json.sig': 'not a signature' }, /valid Fuuz signature/);
    await refused({ 'sims.json': bytes, 'sims.json.sig': sign(bytes, theirs.pem, [theirs.pub]) }, /valid Fuuz signature/);
    await refused({ 'sims.json': Buffer.concat([bytes, Buffer.from(' ')]), 'sims.json.sig': sig }, /valid Fuuz signature/);
    await refused({ 'sims.json': bytes, 'sims.json.sig': sig }, /is the one of 1\.0\.0/, own + '@1.1.0');
    /* its release as a URL, however it is written, is checked too */
    for (const s of [url + 'latest/download/sims.json', url + 'latest/download/sims.json?x=1', url.replace('github.com', 'www.github.com') + 'latest/download/sims.json', url.replace('Fuuz-Dep', '%46uuz-Dep') + 'latest/download/sims.json', url.replace('.com/', '.com//') + 'latest/download/sims.json', 'https://raw.githubusercontent.com/' + own + '/main/sims.json']) {
      assert.ok(mustBeSigned(releaseSource(s)), s);
      const l = await read(s, { 'sims.json': bytes, 'sims.json?x=1': bytes });
      assert.ok(l.error && !l.sims.length, s);
    }
    /* "latest" with the listing of a release older than the app */
    assert.equal((await read(own, { 'sims.json': bytes, 'sims.json.sig': sig }, '1.0.0')).error, null);
    assert.match((await read(own, { 'sims.json': bytes, 'sims.json.sig': sig }, '1.0.1')).error, /older than this app/);
    assert.equal((await read(own, { 'sims.json': bytes, 'sims.json.sig': sig }, '1.1.0-rc.1')).error, null, 'a release candidate set to the latest release');
    /* changing keys: signed with the old and the new one, for apps that know either */
    const both = sign(bytes, [ours.pem, theirs.pem], [ours.pub, theirs.pub]);
    assert.ok(signedBy(bytes, both, [ours.pub]) && signedBy(bytes, both, [theirs.pub]));
    assert.throws(() => sign(bytes, [ours.pem, theirs.pem], keys), /does not belong to a key/);
    const other = await read('someone/else', { 'sims.json': bytes });
    assert.deepEqual([other.error, other.signed, other.sims.length, other.asked], [null, false, 1, ['sims.json']]);
    assert.ok(!mustBeSigned(releaseSource(home)) && !mustBeSigned(releaseSource('https://example.com/sims.json')));
    assert.ok(!signedBy(bytes, sig, []), 'no keys: nothing is trusted');
    /* the release's signing step */
    assert.throws(() => sign(bytes, '', keys), /SIMS_SIGNING_KEY is not set/);
    assert.throws(() => sign(bytes, 'x', keys), /not a private key/);
    assert.throws(() => sign(bytes, theirs.pem, keys), /does not belong to a key/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('extractTarGz: other work goes on while it unpacks, and every file is whole', async () => {
  const d = tmp();
  try {
    const files = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ['a/d' + (i % 7) + '/f' + i + '.txt', 'file ' + i]));
    let turns = 0, on = true;
    const tick = () => { turns++; if (on) { setImmediate(tick); } };
    setImmediate(tick);
    const written = await extractTarGz(tarGz(files), d);
    on = false;
    assert.ok(turns > 5, 'the event loop ran ' + turns + ' times');
    assert.deepEqual(written.sort(), Object.keys(files).sort());
    for (const [f, text] of Object.entries(files)) { assert.equal(fs.readFileSync(path.join(d, f), 'utf8'), text); }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('extractTarGz refuses paths outside the folder', async () => {
  const d = tmp();
  try {
    assert.deepEqual(await extractTarGz(tarGz({ 'a/b.txt': 'x' }), d), ['a/b.txt']);
    await assert.rejects(extractTarGz(tarGz({ '../evil.txt': 'x' }), path.join(d, 'in')), /outside the folder/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('install: verified, unpacked into <home>/sims/<id>; an update swaps in one copy (an older factory-sim-* folder too); remove keeps the data unless asked', async () => {
  const home = tmp(), relDir = path.join(home, 'rel');
  try {
    const [a] = makeRelease(relDir, [{ id: 'coil-line', version: '1.1.0' }, { id: 'opcua-mes', version: '2.0.0' }]);
    /* an old per-repo release of coil-line in <home>/sims, and leftovers of an interrupted install */
    const sims = path.join(home, 'sims');
    fs.mkdirSync(path.join(sims, 'factory-sim-coil-line', 'install'), { recursive: true });
    fs.mkdirSync(path.join(sims, 'factory-sim-coil-line', 'node_modules'));
    fs.writeFileSync(path.join(sims, 'factory-sim-coil-line', 'install', 'sim.json'), JSON.stringify({ id: 'coil-line', title: 'Coil', ui: 7900 }));
    fs.writeFileSync(path.join(sims, 'factory-sim-coil-line', 'package.json'), JSON.stringify({ scripts: { start: 'node index.js' } }));
    fs.mkdirSync(path.join(sims, 'opcua-mes.tmp-1', 'install'), { recursive: true });
    fs.writeFileSync(path.join(sims, 'opcua-mes.tmp-1', 'install', 'sim.json'), JSON.stringify({ id: 'opcua-mes', title: 'x', ui: 1 }));
    assert.ok(isWorkFolder('opcua-mes.tmp-1'));
    assert.deepEqual(findSims([sims]).map(s => s.id), ['coil-line'], 'work folders are never simulators');

    const manager = new SimManager({ home, roots: [sims], runtime: { command: process.execPath, args: [] } });
    let source = relDir;
    const ins = releaseInstaller({ home, manager, source: () => source });
    let av = await ins.available();
    assert.equal(av.error, null);
    assert.deepEqual(av.sims.map(e => [e.id, !!e.installed, e.update]), [['coil-line', true, 'version'], ['opcua-mes', false, null]], 'no release.json: an update');

    await ins.install('opcua-mes').done;
    const mes = path.join(sims, 'opcua-mes');
    assert.equal(JSON.parse(fs.readFileSync(path.join(mes, 'install', 'release.json'), 'utf8')).version, '2.0.0');
    assert.ok(!fs.existsSync(path.join(sims, 'opcua-mes.tmp-' + process.pid)));
    assert.equal(ins.jobs()['opcua-mes'].stage, 'done');

    await ins.install('coil-line').done;
    assert.equal(ins.jobs()['coil-line'].action, 'update');
    assert.deepEqual(fs.readdirSync(sims).filter(n => !isWorkFolder(n)).sort(), ['coil-line', 'opcua-mes'], 'the old factory-sim-coil-line folder is gone');
    assert.ok(!fs.readdirSync(sims).some(n => /\.old-/.test(n)));
    const found = findSims([sims]);
    assert.deepEqual(found.map(s => [s.id, s.version, s.cmd[0]]), [['coil-line', '1.1.0', 'dist/main.js'], ['opcua-mes', '2.0.0', 'dist/main.js']]);
    assert.equal(installUrl(null, found[0].source, { package: 'Plant Sim Coil Line', packageVersion: '1.0.2' }),
      'https://raw.githubusercontent.com/Fuuz-Deployment/fuuz-plant-sim/main/sims/apps/coil-line/Plant%20Sim%20Coil%20Line%401.0.2.fuuz', 'the .fuuz file is in the simulator\'s folder of the repository');

    /* a newer release: update available, then the swap; the same version: nothing to do */
    makeRelease(relDir, [{ id: 'coil-line', version: '1.2.0' }, { id: 'opcua-mes', version: '2.0.0' }]);
    ins.invalidate();
    av = await ins.available();
    assert.deepEqual(av.sims.map(e => [e.id, e.installed?.version, e.update]), [['coil-line', '1.1.0', 'version'], ['opcua-mes', '2.0.0', null]]);
    fs.mkdirSync(manager.dataDir('coil-line'), { recursive: true });
    fs.writeFileSync(path.join(manager.dataDir('coil-line'), 'config.json'), '{}');
    await ins.install('coil-line').done;
    assert.equal(findSims([sims]).find(s => s.id === 'coil-line').version, '1.2.0');
    assert.ok(fs.existsSync(path.join(manager.dataDir('coil-line'), 'config.json')), 'an update keeps the data');

    /* the swap fails (the new folder cannot be moved in): the old version is back and runs again */
    const calls = [], rename = fs.renameSync;
    const m2 = Object.assign(Object.create(manager), { procs: new Map([['coil-line', { exit: null }]]), stop: async id => { calls.push('stop ' + id); }, start: async id => { calls.push('start ' + id + ' ' + findSims([sims]).find(s => s.id === id)?.version); } });
    const ins2 = releaseInstaller({ home, manager: m2, source: () => source });
    fs.renameSync = (a, b) => { if (/\.tmp-/.test(a)) { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } return rename(a, b); };
    try { await ins2.install('coil-line').done; } finally { fs.renameSync = rename; }
    assert.match(ins2.jobs()['coil-line'].error, /no space/);
    assert.deepEqual(calls, ['stop coil-line', 'start coil-line 1.2.0']);
    assert.ok(!fs.readdirSync(sims).some(n => isWorkFolder(n) && n.startsWith('coil-line')), 'nothing left behind');
    /* a bad archive is found before anything is stopped */
    calls.length = 0;
    const good = fs.readFileSync(path.join(relDir, 'sims.json'), 'utf8'), swapped = JSON.parse(good);
    Object.assign(swapped.sims[0], { ...swapped.sims[1], id: 'coil-line' });
    fs.writeFileSync(path.join(relDir, 'sims.json'), JSON.stringify(swapped));
    ins2.invalidate();
    await ins2.install('coil-line').done;
    assert.match(ins2.jobs()['coil-line'].error, /holds opcua-mes, not coil-line/);
    assert.deepEqual(calls, []);
    fs.writeFileSync(path.join(relDir, 'sims.json'), good);
    assert.ok(isWorkFolder('coil-line.old-12-1'));

    /* a tampered archive is refused, and nothing changes */
    fs.appendFileSync(path.join(relDir, a.archive.replace('1.1.0', '1.2.0')), 'x');
    const list = JSON.parse(fs.readFileSync(path.join(relDir, 'sims.json'), 'utf8'));
    list.sims[0].version = '1.3.0';
    fs.writeFileSync(path.join(relDir, 'sims.json'), JSON.stringify(list));
    ins.invalidate();
    await ins.install('coil-line').done;
    assert.match(ins.jobs()['coil-line'].error, /bytes, the listing says/);
    list.sims[0].size += 1;
    fs.writeFileSync(path.join(relDir, 'sims.json'), JSON.stringify(list));
    ins.invalidate();
    await ins.install('coil-line').done;
    assert.match(ins.jobs()['coil-line'].error, /sha256 .* does not match/);
    assert.equal(findSims([sims]).find(s => s.id === 'coil-line').version, '1.2.0');

    /* remove: the folder goes, the data stays; with data: both */
    assert.deepEqual((await ins.remove('coil-line')).removed, [path.join(sims, 'coil-line')]);
    assert.ok(fs.existsSync(path.join(manager.dataDir('coil-line'), 'config.json')));
    fs.mkdirSync(manager.dataDir('opcua-mes'), { recursive: true });
    await ins.remove('opcua-mes', { data: true });
    assert.ok(!fs.existsSync(manager.dataDir('opcua-mes')));
    assert.deepEqual(findSims([sims]), []);
    await assert.rejects(ins.remove('opcua-mes'), /no simulator/);

    /* a missing listing says so */
    source = path.join(home, 'nowhere');
    ins.invalidate();
    assert.match((await ins.available()).error, /no .*sims\.json/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('setup needs: loopback addresses a simulator binds that this computer lacks, and how to add them', () => {
  const ifaces = { lo: [{ address: '127.0.0.1' }, { address: '198.18.0.31' }] };
  assert.deepEqual(missingLoopback({ BIND_IP: '198.18.0.31', ENIP_BIND: '198.18.0.32', X: '198.18.0.99', OTHER_BIND: '0.0.0.0' }, ifaces), ['198.18.0.32']);
  assert.match(loopbackCommands('198.18.0.32', 'win32').add, /New-NetIPAddress .*198\.18\.0\.32/);
  assert.equal(loopbackCommands('198.18.0.32', 'darwin').add, 'sudo ifconfig lo0 alias 198.18.0.32/32');
  assert.equal(loopbackCommands('198.18.0.32', 'linux').add, 'sudo ip addr add 198.18.0.32/32 dev lo');
  assert.deepEqual(sourceRepo({ repository: { url: 'https://github.com/Fuuz-Deployment/fuuz-plant-sim', directory: '/sims/apps/x/' } }, '/a'), { owner: 'Fuuz-Deployment', repo: 'fuuz-plant-sim', ref: 'main', dir: 'sims/apps/x' });
});

test('install URL: the simulator\'s folder in the repository (repository.directory) only, with its HEAD check', async () => {
  const { fuuzFor } = await import('../src/hub.mjs');
  const src = { owner: 'Fuuz-Deployment', repo: 'fuuz-plant-sim', ref: 'main', dir: 'sims/apps/sap-ecc' }, pkg = { package: 'Plant Sim SAP ECC', packageVersion: '0.4.1' };
  const a = 'https://raw.githubusercontent.com/Fuuz-Deployment/fuuz-plant-sim/main/sims/apps/sap-ecc/Plant%20Sim%20SAP%20ECC%400.4.1.fuuz';
  assert.equal(installUrl(null, src, pkg), a);
  const seen = [];
  const f = fuuzFor({ fuuz: pkg, source: src }, null, null, null, { status: u => { seen.push(u); return 'missing'; } });
  assert.deepEqual([f.installUrl, f.installUrlState, seen], [a, 'missing', [a]], 'no other place is tried');
  assert.equal(fuuzFor({ fuuz: pkg, source: src }, null, null, null, { status: () => 'ok' }).installUrlState, 'ok');
});

test('install URL of a released simulator: the commit its release was built from, so a newer package on main cannot break it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fuuz-sim-commit-')), pkg = { package: 'Plant Sim Labels', packageVersion: '0.3.0' }, commit = 'a'.repeat(40);
  const sim = (id, release) => {
    const dir = path.join(root, id);
    fs.mkdirSync(path.join(dir, 'install'), { recursive: true }); fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'install', 'sim.json'), JSON.stringify({ id, title: id, ui: 7126, fuuz: pkg }));
    fs.writeFileSync(path.join(dir, 'install', 'release.json'), JSON.stringify({ id, version: '2.1.0', ...release }));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ repository: { url: 'https://github.com/Fuuz-Deployment/fuuz-plant-sim', directory: 'sims/apps/' + id }, scripts: { start: 'node dist/main.js' } }));
  };
  const url = (ref, id) => 'https://raw.githubusercontent.com/Fuuz-Deployment/fuuz-plant-sim/' + ref + '/sims/apps/' + id + '/Plant%20Sim%20Labels%400.3.0.fuuz';
  try {
    sim('pinned', { commit }); sim('no-commit', {}); sim('odd-commit', { commit: '../x' });
    const got = Object.fromEntries(findSims([root]).map(s => [s.id, installUrl(null, s.source, s.fuuz)]));
    assert.deepEqual(got, { pinned: url(commit, 'pinned'), 'no-commit': url('main', 'no-commit'), 'odd-commit': url('main', 'odd-commit') });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('update: a running simulator is stopped, swapped and running again; one that crashed before does not show the old crash', async t => {
  const home = tmp(), relDir = path.join(home, 'rel'), sims = path.join(home, 'sims');
  const ui = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const manager = new SimManager({ home, roots: [sims], runtime: { command: process.execPath, args: [] }, stopMs: 500 });
  t.after(async () => { await manager.stopAll(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const ins = releaseInstaller({ home, manager, source: () => relDir });
  const until = async fn => { for (let i = 0; i < 200 && !(await fn()); i++) { await new Promise(r => setTimeout(r, 50)); } assert.ok(await fn(), 'timed out'); };
  const get = async version => { makeRelease(relDir, [{ id: 'coil-line', version, ui, main: MAIN(version) }]); ins.invalidate(); await ins.install('coil-line').done; assert.equal(ins.jobs()['coil-line'].error, null); };
  /* it ignores SIGTERM, the slowest one there is to stop; 3.0.0 crashes */
  const MAIN = v => (v === '3.0.0' ? 'process.exit(3)' : "process.on('SIGTERM', () => {}); require('http').createServer((q, r) => r.end('" + v + "')).listen(process.env.UI_PORT, '127.0.0.1')");
  const says = () => fetch('http://127.0.0.1:' + ui).then(r => r.text(), () => null);
  await get('1.0.0');
  const { pid } = await manager.start('coil-line');
  await until(async () => (await says()) === '1.0.0');
  await get('2.0.0');
  assert.notEqual(manager.procs.get('coil-line').child.pid, pid);
  await until(async () => (await says()) === '2.0.0');
  await manager.stop('coil-line');
  await get('3.0.0');
  await manager.start('coil-line');
  await until(async () => (await manager.list())[0].state === 'failed');
  await get('4.0.0');
  let [s] = await manager.list();
  assert.deepEqual([s.version, s.state, s.lastExit], ['4.0.0', 'stopped', null]);
  /* removed and installed again: the same */
  await get('3.0.0');
  await manager.start('coil-line');
  await until(async () => (await manager.list())[0].state === 'failed');
  await ins.remove('coil-line');
  await get('4.0.0');
  [s] = await manager.list();
  assert.deepEqual([s.state, s.lastExit], ['stopped', null]);
});
