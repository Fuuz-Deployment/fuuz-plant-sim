#!/usr/bin/env node
/*
 * Scaffold a new simulator app from apps/_template.
 *
 *   npm run new-app -- <protocol>-<subject> [--title "Siemens S7 simulator"] [--protocol S7comm] [--ip 172.30.0.41] [--ui-port 7041]
 *
 * Copies the template (src, presets, test, Dockerfile, compose), renames the package, service,
 * image, volume and env prefix, adds the app to the workspaces and to the root compose include list.
 * Files that already exist in the target (e.g. PROTOCOL.md from the research) are kept.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const name = args.find(a => !a.startsWith('--'));
const opt = k => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : undefined; };

if (!name || !/^[a-z0-9]+(-[a-z0-9]+)+$/.test(name)) {
  console.error('usage: npm run new-app -- <protocol>-<subject>   (lower-case, dash-separated, e.g. s7-siemens)');
  process.exit(1);
}
const title = opt('title') || name.split('-').map(w => w[0].toUpperCase() + w.slice(1)).join(' ') + ' simulator';
const protocol = opt('protocol') || name.split('-')[0].toUpperCase();
const ip = opt('ip') || '172.30.0.' + (100 + Math.floor(Math.random() * 100));
const uiPort = opt('ui-port') || '7' + String(Math.floor(Math.random() * 900) + 100);
const ENV = name.toUpperCase().replace(/-/g, '_');

const src = path.join(root, 'apps', '_template');
const dst = path.join(root, 'apps', name);

const replace = text => text
  .replaceAll('@plant-sim/template', '@plant-sim/' + name)
  .replaceAll('apps/_template', 'apps/' + name)
  .replaceAll('plant-sim/template:', 'plant-sim/' + name + ':')
  .replaceAll('template-data', name + '-data')
  .replaceAll('TEMPLATE_', ENV + '_')
  .replaceAll("id: 'template'", `id: '${name}'`)
  .replaceAll("'Template simulator'", `'${title}'`)
  .replaceAll("'Template TCP'", `'${protocol}'`)
  .replaceAll('172.30.0.250', ip)
  .replaceAll('7090}:8080', uiPort + '}:8080')
  .replace(/^ {2}template:$/m, '  ' + name + ':')
  .replace(/^ {4}hostname: template$/m, '    hostname: ' + name)
  .replace(/^ {4}profiles: \["template"\]\n/m, '');

let created = 0, kept = 0;
const copy = (from, to) => {
  for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
    if (['node_modules', '.data'].includes(ent.name)) { continue; }
    const a = path.join(from, ent.name), b = path.join(to, ent.name);
    if (ent.isDirectory()) { fs.mkdirSync(b, { recursive: true }); copy(a, b); continue; }
    if (fs.existsSync(b)) { kept++; continue; }
    fs.writeFileSync(b, /\.(mjs|json|yml|md)$|Dockerfile$/.test(ent.name) ? replace(fs.readFileSync(a, 'utf8')) : fs.readFileSync(a));
    created++;
  }
};
fs.mkdirSync(dst, { recursive: true });
copy(src, dst);

/* workspaces */
const pkgFile = path.join(root, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
if (!pkg.workspaces.includes('apps/' + name)) { pkg.workspaces.push('apps/' + name); fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n'); }

/* root compose include */
const composeFile = path.join(root, 'docker-compose.yml');
let compose = fs.readFileSync(composeFile, 'utf8');
const line = `  - apps/${name}/docker-compose.yml`;
if (compose.includes(`# ${line.trim()}`)) { compose = compose.replace(`  # - apps/${name}/docker-compose.yml`, line); }
else if (!compose.includes(line)) { compose = compose.replace(/^include:\n/m, `include:\n${line}\n`); }
fs.writeFileSync(composeFile, compose);

console.log(`apps/${name}: ${created} files created, ${kept} kept. Service ${name} at ${ip}, UI on host port ${uiPort}.`);
console.log('Next: npm install (from sims/), then replace src/server, presets/, and meta/validateAddress in src/main.mjs.');
