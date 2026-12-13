#!/usr/bin/env node
/* One Fuuz Marketplace listing per simulator Fuuz package: Part 2 of each simulator (Scott, 2026-12-12).
 *
 * Every simulator has two listings:
 *   Part 1, the simulator:    Fuuz-Deployment/factory-sim-<slug>   its own repo, source, image and release (the suite's
 *                                                                  launch panel and installers install it from there)
 *   Part 2, its Fuuz package: Fuuz-Deployment/factory-pkg-<slug>   written by this script, published by the suite's
 *                                                                  release workflow ("Publish each package's marketplace repo")
 *
 * marketplace.fuuz.com builds one listing per GitHub repo, from fuuz.marketplace.json at the repo's root, the .fuuz
 * committed there (its checks find only committed packages) and a plain vX.Y.Z tag per version (auto-approve takes only
 * plain tags). The packages are listed in packages.json (simulator, slug, package name); each one whose
 * install/packages/<package>@<version>.fuuz exists is published at its highest version. This script never writes to a
 * factory-sim-* repo.
 *
 *   install/listings/<id>/README.md                     the repo's front page (the listing's Documentation tab)
 *   install/listings/<id>/fuuz.marketplace.json         the manifest: type app, cloud + on-premise, the committed .fuuz
 *   install/listings/<id>/marketplace/listing.json      every listing tab (checked by POST /api/template/validate)
 *   install/listings/<id>/marketplace/images/main.png   the cover, from install/marketplace/banners/<sim>.png
 *   install/listings/<id>/<Package Name>@<version>.fuuz the package, committed at the root
 *   install/listings/<id>/<asset>                       the same file under a URL-safe name, for the GitHub release
 *   install/listings/<id>/release.json                  { repo, tag, asset, file, title, notes }: what the workflow publishes
 *
 *   node install/marketplace/packages.mjs [--list]      --list prints "<id> <repo> <tag> <asset>" per package
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));           // sims/install/marketplace
const install = path.dirname(here);
const out = path.join(install, 'listings');
const ORG = 'Fuuz-Deployment';
const SUITE = 'https://github.com/Fuuz-Deployment/factory-simulation-suite';
const MARKET = 'https://marketplace.fuuz.com/apps/';
/* the Fuuz release the packages were built and tested on (their own manifest says platformVersion 4.0.0, which the
   marketplace doesn't read as a Fuuz version) */
const MIN_FUUZ = '2026.12.0';

const { packages } = JSON.parse(fs.readFileSync(path.join(here, 'packages.json'), 'utf8'));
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
      return { sel, version: def.packageDefinitionVersion?.version };
    }
    o += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${file}: no definition.json`);
}

const semver = v => v.split('.').map(Number);
const newer = (a, b) => { const x = semver(a), y = semver(b); for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] > y[i]; } return false; };
/* the highest <package>@<version>.fuuz in install/packages, or null */
function latestFile(name) {
  let best = null;
  for (const f of fs.readdirSync(path.join(install, 'packages'))) {
    const m = f.match(/^(.+)@(\d+\.\d+\.\d+)\.fuuz$/);
    if (m && m[1] === name && (!best || newer(m[2], best.version))) best = { file: path.join(install, 'packages', f), version: m[2] };
  }
  return best;
}

const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const cut = (s, n) => (s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…');
const listList = a => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);

const list = process.argv.includes('--list');
if (!list) { fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true }); }
const made = [];
for (const p of packages) {
  const found = latestFile(p.package);
  if (!found) continue;                                                  // not built yet: no listing
  const { file, version } = found;
  const id = `factory-pkg-${p.slug}`;
  const simListing = `factory-sim-${p.slug}`;
  const repo = `${ORG}/${id}`;
  const tag = `v${version}`;
  const asset = `${p.package}-${version}`.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '') + '.fuuz';
  if (list) { console.log(`${id} ${repo} ${tag} ${asset}`); continue; }

  const row = rows[p.sim];
  if (!row) throw new Error(`${p.sim}: not in the simulator table of install/marketplace/README.md`);
  const pkgFile = `${p.package}@${version}.fuuz`;              // committed at the repo root, as the marketplace finds it
  const { sel, version: pv } = selections(file);
  if (pv !== version) throw new Error(`${pkgFile}: its definition says version ${pv}`);
  const simName = p.simName || p.package.replace(/^Plant Sim /, 'Factory Sim ');   // Part 1's listing name
  const name = `${p.package.replace(/^Plant Sim /, 'Factory Sim ')} Package`;
  const screens = sel.Screen || [], routes = sel.Route || [], roles = sel.Role || [];
  const devices = (sel.Device || []).length, subs = (sel.DeviceSubscription || []).length, flows = (sel.DataFlow || []).length;
  const role = roles[0] || 'Plant Simulators';
  const dash = routes[0] || screens[0] || 'its dashboard';
  const hasDash = screens.length > 0;
  /* the last install step: open the dashboard, or (a package of flows only) run them */
  const suite = (sel.DataFlow || []).some(f => /SampleSuite$/.test(f)) ? ' (its sample suite checks every call)' : '';
  const lastStep = p.lastStep || (hasDash ? `Give yourself the **${role}** role, then open **${dash}**.` : `Run its flows from **Data Flows**${suite}, or call them from your own flows, screens or the API.`);
  const offer = p.offer || (hasDash ? 'devices, flows and a live dashboard' : 'devices and ready-to-call flows');
  const inside = [devices && plural(devices, 'device'), subs && plural(subs, 'device subscription'), flows && plural(flows, 'data flow'),
    screens.length && plural(screens.length, 'screen')].filter(Boolean);

  const dir = path.join(out, id);
  fs.mkdirSync(path.join(dir, 'marketplace', 'images'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}

**Part 2 of 2: the Fuuz package.** It installs into your Fuuz tenant and connects it to the **${p.title}**
simulator (\`${p.sim}\`), which is [Part 1, ${simName}](${MARKET}${simListing}) and runs in Docker on your own computer.

${row.what}. ${row.why}.

The package adds ${listList(inside)} to your tenant, bound to the device gateway the
[Factory Simulation Suite](${MARKET}factory-simulation-suite) installs and pairs as \`sims-gateway\`.

## Install

1. Install the Factory Simulation Suite once ([how](${SUITE}#install)): its installer for Windows, macOS or Linux sets up
   Docker, the launch panel and the shared Fuuz device gateway.
2. Install the simulator, [${simName}](${MARKET}${simListing}): in the launch panel at http://localhost:7990 click
   **Install** on it, or pick it in the installer's list.
3. Pair the gateway once: open http://localhost:5990, sign in with your Fuuz email, password and domain, pick your
   tenant, keep the suggested gateway user email and click **Create/Log in user**. It pairs as \`sims-gateway\`.
4. Install this package into the same tenant from the Fuuz Marketplace, or import
   [${pkgFile}](${encodeURI(pkgFile)}) from this repo.
${p.note ? `5. ${p.note}
6` : '5'}. ${lastStep} The simulator's own page (from the launch panel) walks
   through the same steps under **Connect to Fuuz**.

## What's inside

${[['Devices', sel.Device], ['Screens', screens], ['Routes', routes], ['Data flows', sel.DataFlow], ['Roles', roles]]
  .filter(([, v]) => v && v.length).map(([k, v]) => `- ${k}: ${v.join(', ')}`).join('\n')}
${subs ? `- Device subscriptions: ${subs}\n` : ''}
Version ${version}. Built in [fuuz-plant-sim](https://github.com/Fuuz-Deployment/fuuz-plant-sim). For development, demos
and training, not for production use.
`);

  fs.writeFileSync(path.join(dir, 'fuuz.marketplace.json'), JSON.stringify({
    schemaVersion: 1, id, name, type: 'app',
    tagline: cut(`Part 2: ${offer} in Fuuz for the ${p.title} simulator (Part 1) of the Factory Simulation Suite.`, 160),
    categories: ['Manufacturing'],
    hosting: {
      cloud: { supported: true, minVersion: MIN_FUUZ, notes: `Needs Part 1, the ${simName} simulator, and the suite's gateway paired as sims-gateway` },
      onprem: { supported: true, minVersion: MIN_FUUZ, notes: `Needs Part 1, the ${simName} simulator, and the suite's gateway paired as sims-gateway` },
      edge: { supported: false, minVersion: '', notes: '' },
    },
    package: { path: pkgFile },
    dependsOn: [],
  }, null, 2) + '\n');

  const listing = {
    schemaVersion: 1,
    visibility: 'public',
    overview: {
      tagline: cut(`Part 2 of 2: ${offer} in your Fuuz tenant for the ${simName} simulator.`, 160),
      categories: ['Manufacturing'],
      mainImage: { file: 'images/main.png', alt: `${name}: the Fuuz package for the ${p.title} simulator` },
      description: [
        cut(`Part 2 of 2. This Fuuz package connects your tenant to the ${p.title} simulator, which is Part 1 (the ${simName} listing) and runs in Docker on your own computer. It adds ${listList(inside)}, bound to the device gateway the Factory Simulation Suite installs and pairs as sims-gateway.`, 700),
        cut(`The simulator: ${row.what.charAt(0).toLowerCase() + row.what.slice(1)}. Use it for ${row.why.charAt(0).toLowerCase() + row.why.slice(1)}.`, 700),
        'Order of install: the Factory Simulation Suite once (installer, launch panel, gateway), then the simulator from the launch panel, pair the gateway with your tenant once, then this package into the same tenant.',
      ],
      highlights: [
        { title: 'Ready-made devices on sims-gateway', body: cut(`${listList(inside)}, already pointed at the simulator's ports on the suite's device gateway.`, 200) },
        p.highlight ? p.highlight : hasDash ? { title: 'A live dashboard', body: cut(`${dash}: the simulator's values, states and alarms streaming into Fuuz as soon as the package is installed.`, 200) }
          : { title: 'Flows to call', body: cut(`${plural(flows, 'System flow')} you call from your own flows, screens or the API, the same calls a real system answers.`, 200) },
        { title: 'Part 2 of 2', body: cut(`Needs Part 1, the ${simName} simulator, running on a computer with the Factory Simulation Suite.`, 200) },
      ],
      screenshots: [],
    },
    pricing: { model: 'free', detail: 'No cost.' },
    support: { email: 'sales@fuuz.com', url: '', sla: 'No service level agreement. Questions and issues through the Fuuz Community.', phone: '' },
    security: {
      residency: 'Only in your Fuuz environment. The simulator runs on your computer and sends its data through your own device gateway.',
      external: false, externalDetail: '', certs: '',
      notes: p.credentials ? `The package adds devices and flows. ${p.credentials} The simulator ports listen only on your computer (localhost) by default.`
        : 'The package adds devices, flows, screens and a role. It holds no credentials; the simulator ports listen only on your computer (localhost) by default.',
    },
    install: {
      prerequisites: [
        cut(`Part 1, the ${simName} simulator, installed from the Factory Simulation Suite's launch panel or installer`, 160),
        'The suite\'s Fuuz device gateway paired with this tenant as sims-gateway (http://localhost:5990, one tenant per gateway)',
        'A Fuuz role that allows installing packages',
      ],
      steps: [
        { text: `Install the Factory Simulation Suite once (${SUITE}#install), then install the ${simName} simulator from its launch panel at http://localhost:7990.`, image: '' },
        { text: 'Open the gateway at http://localhost:5990, sign in with your Fuuz email, password and domain, pick this tenant and click Create/Log in user. It pairs as sims-gateway.', image: '' },
        { text: `Install this package (${pkgFile}) into the same tenant.`, image: '' },
        ...(p.note ? [{ text: cut(p.note.replace(/\*\*/g, '').replace(/`/g, ''), 300), image: '' }] : []),
        { text: cut(lastStep.replace(/\*\*/g, ''), 300), image: '' },
      ],
      after: cut(`In Fuuz, Development > Edge Gateway > Gateways shows sims-gateway with Status Ok, and the package's devices start streaming. ${dash} shows live values. The simulator's own page (launch panel, http://localhost:7990) lists the same steps under Connect to Fuuz.`, 600),
    },
  };
  fs.writeFileSync(path.join(dir, 'marketplace', 'listing.json'), JSON.stringify(listing, null, 2) + '\n');

  const banner = path.join(here, 'banners', `${p.sim}.png`);
  if (!fs.existsSync(banner)) throw new Error(`${banner}: missing (each package listing needs a 16:9 cover, at most 1 MB)`);
  fs.copyFileSync(banner, path.join(dir, 'marketplace', 'images', 'main.png'));
  fs.copyFileSync(file, path.join(dir, pkgFile));
  fs.copyFileSync(file, path.join(dir, asset));

  fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({
    repo, tag, asset, file: pkgFile, title: `${name} ${version}`,
    notes: `${name} ${version}: Part 2 of 2, the Fuuz package for the ${p.title} simulator. Install the Factory Simulation Suite and the simulator (Part 1, ${MARKET}${simListing}), pair the gateway as sims-gateway, then install this package into the same tenant.`,
  }, null, 2) + '\n');
  made.push(id);
}
if (!list) console.log(`${made.length} package listings in ${path.relative(process.cwd(), out) || out}`);
