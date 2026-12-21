/*
 * snapshot-original.mjs — runs the ORIGINAL plant-sim server (the repository's sim/, contracts/,
 * profiles/, hierarchy/) and writes its OPC UA address space to test/fixtures/original-address-space.<size>.json,
 * the reference test/parity.test.mjs compares this app against.
 *
 *   node scripts/snapshot-original.mjs [size=S] [repoRoot=../../..]     (from apps/coil-line)
 *
 * The original has no node_modules of its own: the tree is copied to a temp folder with a link to
 * sims/node_modules (node-opcua 2.186.15, the version plant-sim pinned).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { snapshotAddressSpace } from '../test/lib/ua-snapshot.mjs';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const size = process.argv[2] || 'S';
const repo = path.resolve(process.argv[3] || path.join(APP, '..', '..', '..'));
if (!fs.existsSync(path.join(repo, 'sim', 'src', 'opcua.mjs'))) { console.error('no plant-sim sim/ under ' + repo); process.exit(1); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plant-sim-orig-'));
for (const d of ['sim/src', 'contracts', 'profiles', 'hierarchy']) { fs.cpSync(path.join(repo, d), path.join(tmp, d), { recursive: true, filter: s => !s.includes('node_modules') }); }
fs.copyFileSync(path.join(repo, 'sim', 'package.json'), path.join(tmp, 'sim', 'package.json'));
fs.symlinkSync(path.join(APP, '..', '..', 'node_modules'), path.join(tmp, 'sim', 'node_modules'), 'junction');

const port = 46000 + Math.floor(Math.random() * 1000);
const { startServer } = await import(pathToFileURL(path.join(tmp, 'sim', 'src', 'main.mjs')).href);
const srv = await startServer({
  plantRoot: tmp, stateFile: path.join(tmp, 'plant.json'), opcuaPort: port, controlPort: 0,
  altHosts: ['localhost'], qdbHttp: null, defaults: { type: 'steel-processing', size, seed: 20261004, timeFactor: 1 }, logger: () => {}
});
try {
  const snap = await snapshotAddressSpace(`opc.tcp://localhost:${port}/UA/PlantSim`);
  const out = path.join(APP, 'test', 'fixtures', `original-address-space.${size}.json`);
  /* one node per line: small enough to commit, still diffable */
  const { nodes, order, ...head } = snap;
  const lines = [
    JSON.stringify({ source: 'plant-sim sim/src/opcua.mjs, steel-processing ' + size, ...head }).slice(0, -1) + ',',
    '"order":[', order.map(id => JSON.stringify(id)).join(',\n'), '],',
    '"nodes":{', order.map(id => JSON.stringify(id) + ':' + JSON.stringify(nodes[id])).join(',\n'), '}}'
  ];
  fs.writeFileSync(out, lines.join('\n') + '\n');
  console.log(`${path.relative(APP, out)}: ${snap.order.length} nodes, namespace ${snap.namespaceUri}`);
} finally {
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(0);
