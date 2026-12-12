#!/usr/bin/env node
/* One marketplace listing per simulator Fuuz package (Scott, 2026-12-11: list the installer AND each package).
 *
 * marketplace.fuuz.com builds one listing per GitHub repo, from fuuz.marketplace.json at the repo's root and the one
 * .fuuz on each release (tags must be plain vX.Y.Z for auto-approve). So each package gets its own public repo,
 * Fuuz-Deployment/<listing id>, and this script writes what goes in it, from a built install/dist (node install/build.mjs):
 *
 *   install/listings/<id>/README.md                    the repo's front page (the listing's Documentation tab)
 *   install/listings/<id>/fuuz.marketplace.json        the manifest: type app, cloud + on-premise, the release's .fuuz
 *   install/listings/<id>/marketplace/listing.json     every listing tab (checked by POST /api/template/validate)
 *   install/listings/<id>/marketplace/images/main.png  the banner, from install/marketplace/banners/<sim>.png
 *   install/listings/<id>/<Package Name>@<version>.fuuz the package, committed at the root (the marketplace's checks find
 *                                                      only committed .fuuz files, not release assets)
 *   install/listings/<id>/release.json                 { tag, title, notes, asset }: what the release workflow publishes
 *
 *   node install/marketplace/packages.mjs [--list]     --list prints "<id> <repo> <tag> <asset>" per package
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));           // sims/install/marketplace
const install = path.dirname(here);
const dist = path.join(install, 'dist');
const out = path.join(install, 'listings');
const ORG = 'Fuuz-Deployment';
const SUITE = 'https://github.com/Fuuz-Deployment/factory-simulation-suite';
const SUITE_LISTING = 'factory-simulation-suite';
/* the Fuuz release the packages were built and tested on (their own manifest says platformVersion 4.0.0, which the
   marketplace doesn't read as a Fuuz version) */
const MIN_FUUZ = '2026.12.0';

const catalog = JSON.parse(fs.readFileSync(path.join(dist, 'catalog.json'), 'utf8'));
/* simulators that release from their own repo: that repo owns its listing files, so the suite never writes there */
const moved = new Set(JSON.parse(fs.readFileSync(path.join(here, 'moved.json'), 'utf8')).sims);
const readme = fs.readFileSync(path.join(here, 'README.md'), 'utf8');

/* "What it is" and "Why use it" for each simulator, from the README's simulator table */
const rows = {};
for (const line of readme.split('\n')) {
  const m = line.match(/^\| `([a-z0-9-]+)` \| (.+?) \| (.+?) \| (.+?) \|$/);
  if (m) rows[m[1]] = { what: m[2].replace(/`/g, ''), why: m[3].replace(/`/g, '') };
}

/* the package's selections (model name -> labels), read from definition.json inside the .fuuz (a gzipped tar) */
function selections(file) {
  const tar = zlib.gunzipSync(fs.readFileSync(file));
  for (let o = 0; o + 512 <= tar.length;) {
    const name = tar.toString('utf8', o, o + 100).replace(/\0.*$/s, '');
    const size = parseInt(tar.toString('utf8', o + 124, o + 136).replace(/\0.*$/s, '').trim() || '0', 8);
    if (!name) break;
    if (name.replace(/^\.\//, '') === 'definition.json') {
      const def = JSON.parse(tar.toString('utf8', o + 512, o + 512 + size));
      const sel = {};
      for (const s of def.packageDefinitionSelections || []) {
        const labels = (s.selected || []).map(x => x.label || x.id);
        sel[s.modelName] = [...new Set([...(sel[s.modelName] || []), ...labels])];
      }
      return { sel, manifestName: def.packageDefinition?.name, version: def.packageDefinitionVersion?.version };
    }
    o += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${file}: no definition.json`);
}

const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const cut = (s, n) => (s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…');
const listList = a => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);

const list = process.argv.includes('--list');
if (!list) { fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true }); }
const made = [];
for (const s of catalog.sims) {
  if (!s.package || moved.has(s.id)) continue;
  const asset = s.package.split('/').pop();                               // plant-sim-opc-ua-food-plant-1.3.2.fuuz
  const m = asset.match(/^plant-sim-(.+)-(\d+\.\d+\.\d+)\.fuuz$/);
  if (!m) throw new Error(`${s.id}: unexpected package asset name ${asset}`);
  const [, slug, version] = m;
  const id = `factory-sim-${slug}`;
  const repo = `${ORG}/${id}`;
  const tag = `v${version}`;
  if (list) { console.log(`${id} ${repo} ${tag} ${asset}`); continue; }

  const row = rows[s.id];
  if (!row) throw new Error(`${s.id}: not in the simulator table of install/marketplace/README.md`);
  const file = path.join(dist, asset);
  const pkgFile = `${s.packageName}@${version}.fuuz`;          // committed at the repo root, as the marketplace finds it
  const { sel, version: pv } = selections(file);
  if (pv !== version) throw new Error(`${asset}: its definition says version ${pv}`);
  const name = s.packageName.replace(/^Plant Sim /, 'Factory Sim ');
  const screens = sel.Screen || [], routes = sel.Route || [], roles = sel.Role || [];
  const devices = (sel.Device || []).length, subs = (sel.DeviceSubscription || []).length, flows = (sel.DataFlow || []).length;
  const role = roles[0] || 'Plant Simulators';
  const dash = routes[0] || screens[0] || 'its dashboard';
  const inside = [plural(devices, 'device'), subs && plural(subs, 'device subscription'), flows && plural(flows, 'data flow'),
    screens.length && plural(screens.length, 'screen')].filter(Boolean);
  const bundleCmd = `-Sim ${s.id}`;
  const shCmd = `curl -fsSL ${SUITE}/releases/latest/download/install.sh | bash -s -- ${s.id}`;

  const dir = path.join(out, id);
  fs.mkdirSync(path.join(dir, 'marketplace', 'images'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}

${row.what}. ${row.why}.

This is the Fuuz package for the **${s.title}** simulator (\`${s.id}\`) of the [Factory Simulation Suite](${SUITE}):
realistic plant machines and business systems that run in Docker on your own computer. It adds to your Fuuz tenant
${listList(inside)}, bound to the device gateway the suite installs and pairs as \`sims-gateway\`.

## Install

1. Install the simulator with the Factory Simulation Suite installer: on Windows download
   [Install-${s.short}.cmd](${SUITE}/releases/latest/download/Install-${s.short}.cmd) and double-click it, or in PowerShell
   \`& ([scriptblock]::Create((irm ${SUITE}/releases/latest/download/install.ps1))) ${bundleCmd}\`. On macOS or Linux:
   \`${shCmd}\`.
2. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as \`sims-gateway\`.
3. Install this package into the same tenant from the Fuuz Marketplace, or import
   [${pkgFile}](${encodeURI(pkgFile)}) from this repo.
4. Give yourself the **${role}** role, then open **${dash}**. The simulator's own page (from the launch panel at
   http://localhost:7990) walks through the same steps under **Connect to Fuuz**.

## What's inside

${[['Devices', sel.Device], ['Screens', screens], ['Routes', routes], ['Data flows', sel.DataFlow], ['Roles', roles]]
  .filter(([, v]) => v && v.length).map(([k, v]) => `- ${k}: ${v.join(', ')}`).join('\n')}
${subs ? `- Device subscriptions: ${subs}\n` : ''}
Version ${version}. Built from [fuuz-plant-sim](https://github.com/Fuuz-Deployment/fuuz-plant-sim) and released with
Factory Simulation Suite ${catalog.version}. For development, demos and training, not for production use.
`);

  fs.writeFileSync(path.join(dir, 'fuuz.marketplace.json'), JSON.stringify({
    schemaVersion: 1, id, name, type: 'app',
    tagline: cut(`Devices and a live dashboard in Fuuz for the ${s.title} simulator of the Factory Simulation Suite.`, 160),
    categories: ['Manufacturing'],
    hosting: {
      cloud: { supported: true, minVersion: MIN_FUUZ, notes: `Needs the ${s.id} simulator and its device gateway, paired as sims-gateway` },
      onprem: { supported: true, minVersion: MIN_FUUZ, notes: `Needs the ${s.id} simulator and its device gateway, paired as sims-gateway` },
      edge: { supported: false, minVersion: '', notes: '' },
    },
    package: { path: pkgFile },
    dependsOn: [],
  }, null, 2) + '\n');

  const listing = {
    schemaVersion: 1,
    visibility: 'public',
    overview: {
      tagline: cut(`${row.what}: devices and a live dashboard in Fuuz for this Factory Simulation Suite simulator.`, 160),
      categories: ['Manufacturing'],
      mainImage: { file: 'images/main.png', alt: `${name}: the ${s.title} simulator, a Fuuz package` },
      description: [
        cut(`${row.what}. This package connects it to Fuuz: it adds ${listList(inside)} to your tenant, bound to the device gateway the Factory Simulation Suite installs and pairs as sims-gateway.`, 700),
        cut(`Use it to ${row.why.charAt(0).toLowerCase() + row.why.slice(1)}. The simulator runs in Docker on your own computer, on its native protocol and port, with a web page to watch it run and to inject faults, so you can build, test, demo and teach without a real plant.`, 700),
        'Install the simulator with the Factory Simulation Suite installer (Windows, macOS or Linux), pair its gateway with your tenant once, then install this package into the same tenant.',
      ],
      highlights: [
        { title: 'Ready-made devices on sims-gateway', body: cut(`${listList(inside)}, already pointed at the simulator's ports on the suite's device gateway.`, 200) },
        { title: 'A live dashboard', body: cut(`${dash}: the simulator's values, states and alarms streaming into Fuuz as soon as the package is installed.`, 200) },
        { title: 'Equipment that answers like the real thing', body: cut(row.why + '.', 200) },
      ],
      screenshots: [],
    },
    pricing: { model: 'free', detail: 'No cost.' },
    support: { email: 'sales@fuuz.com', url: '', sla: 'No service level agreement. Questions and issues through the Fuuz Community.', phone: '' },
    security: {
      residency: 'Only in your Fuuz environment. The simulator runs on your computer and sends its data through your own device gateway.',
      external: false, externalDetail: '', certs: '',
      notes: 'The package adds devices, flows, screens and a role. It holds no credentials; the simulator ports listen only on your computer (localhost) by default.',
    },
    install: {
      prerequisites: [
        `The ${s.title} simulator, installed with the Factory Simulation Suite installer (${SUITE})`,
        'The suite\'s Fuuz device gateway paired with this tenant as sims-gateway (http://localhost:5990, one tenant per gateway)',
        'A Fuuz role that allows installing packages',
      ],
      steps: [
        { text: `Install the simulator: on Windows run Install-${s.short}.cmd from the Factory Simulation Suite's latest release; on macOS or Linux run: ${shCmd}`, image: '' },
        { text: 'Open the gateway at http://localhost:5990, sign in with your Fuuz email, password and domain, pick this tenant and click Create/Log in user. It pairs as sims-gateway.', image: '' },
        { text: `Install this package (${pkgFile}) into the same tenant.`, image: '' },
        { text: cut(`Give yourself the ${role} role, then open ${dash}.`, 300), image: '' },
      ],
      after: cut(`In Fuuz, Development > Edge Gateway > Gateways shows sims-gateway with Status Ok, and the package's devices start streaming. ${dash} shows live values. The simulator's own page (launch panel, http://localhost:7990) lists the same steps under Connect to Fuuz.`, 600),
    },
  };
  fs.writeFileSync(path.join(dir, 'marketplace', 'listing.json'), JSON.stringify(listing, null, 2) + '\n');

  const banner = path.join(here, 'banners', `${s.id}.png`);
  if (!fs.existsSync(banner)) throw new Error(`${banner}: missing (each package listing needs a 16:9 banner, at most 1 MB)`);
  fs.copyFileSync(banner, path.join(dir, 'marketplace', 'images', 'main.png'));
  fs.copyFileSync(file, path.join(dir, pkgFile));

  fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({
    repo, tag, asset, file: pkgFile, title: `${name} ${version}`,
    notes: `${name} ${version}, the Fuuz package for the ${s.title} simulator, released with Factory Simulation Suite ${catalog.version}. Install the simulator from ${SUITE}, pair its gateway as sims-gateway, then install this package into the same tenant.`,
  }, null, 2) + '\n');
  made.push(id);
}
if (!list) console.log(`${made.length} package listings in ${path.relative(process.cwd(), out) || out}`);
