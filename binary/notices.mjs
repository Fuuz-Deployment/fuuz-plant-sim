/*
 * notices.mjs: THIRD_PARTY_NOTICES.txt, the licence of every package whose code is in a bundle: the app's runtime
 * (build.mjs pack) and the simulators' config UI (sims/install/build-sims.mjs). Bundling strips licence comments,
 * so this file is what carries them. A package without a licence text stops the build.
 */
import fs from 'node:fs';
import path from 'node:path';

const LICENCE = /^(licen[cs]e|copying)([-.].*)?$/i;
const NOTICE = /^notice([-.].*)?$/i;

/* a package without a licence file: the full text in its README, else the one from its repository in licences/<name>.txt */
function fallback(dir, name, files) {
  const readme = files.find(f => /^readme([-.].*)?$/i.test(f));
  const section = readme && /^#+ *licen[cs]e *\n([\s\S]*?)(?=^#|(?![\s\S]))/im.exec(fs.readFileSync(path.join(dir, readme), 'utf8').replace(/\r\n/g, '\n'))?.[1].trim();
  if (section && /permission|redistribution/i.test(section) && /warrant/i.test(section)) { return [section]; }
  const own = path.join(import.meta.dirname, 'licences', name + '.txt');
  return fs.existsSync(own) ? [fs.readFileSync(own, 'utf8').trim()] : [];
}

/* the folder of the npm package a file belongs to, or null for our own code */
export function packageDir(file) {
  const parts = path.resolve(file).split(path.sep);
  const i = parts.lastIndexOf('node_modules');
  return i < 0 ? null : parts.slice(0, i + (parts[i + 1].startsWith('@') ? 3 : 2)).join(path.sep);
}

/* the packages an `npm ci --omit=dev` of this folder installs: what its browser build can contain */
export function productionPackages(dir) {
  const { packages } = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
  return Object.entries(packages).filter(([p, e]) => p && !e.dev && !e.link).map(([p]) => path.join(dir, p)).filter(d => fs.existsSync(d));
}

/* dirs → the notices, one entry per name@version, ordered by name; node: { version, text } when Node.js ships too */
export function thirdPartyNotices(dirs, { node } = {}) {
  const entries = new Map(), missing = [];
  for (const dir of dirs) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const id = pkg.name + '@' + pkg.version;
    if (entries.has(id)) { continue; }
    const files = fs.readdirSync(dir).filter(f => fs.statSync(path.join(dir, f)).isFile()).sort();
    const texts = re => files.filter(f => re.test(f)).map(f => fs.readFileSync(path.join(dir, f), 'utf8').trim()).filter(Boolean);
    let licence = texts(LICENCE);
    if (!licence.length) { licence = fallback(dir, pkg.name, files); }
    if (!licence.length) { missing.push(id + ' (' + (pkg.license || 'no licence named') + ')'); continue; }
    entries.set(id, [...licence, ...texts(NOTICE)].join('\n\n'));
  }
  if (missing.length) { throw new Error('no licence text in the package: ' + missing.join(', ')); }
  if (node && !node.text?.trim()) { throw new Error('no licence text for Node.js'); }
  const list = [...(node ? [['Node.js ' + node.version, node.text.trim()]] : []), ...[...entries].sort(([a], [b]) => (a < b ? -1 : 1))];
  const line = '='.repeat(80);
  return 'Third-party notices\n\nThis program contains the software below, each under its own licence.\n\n' +
    list.map(([id, text]) => line + '\n' + id + '\n' + line + '\n\n' + text.replace(/\r\n/g, '\n') + '\n').join('\n');
}
