#!/usr/bin/env node
/*
 * retarget-gateway.mjs: copy exported simulator packages (.fuuz) for a tenant whose device gateway has another id.
 *
 *   node retarget-gateway.mjs --gateway <id> --out <dir> [--from <id,id>] [--drop-models <Model,Model>] <file.fuuz> [...]
 *
 * The packages bind their devices to `sims-gateway` (exports from before 2026-12-05: `plant-sim-gateway`; ControlLogix 1.3.0: `sims-logix-gateway`): the DeviceGatewayDevice ids and links, the
 * subscriptions' deviceGatewayDeviceId, and the dashboards' topic bindings and texts. A gateway's id is set when
 * it is paired, and a tenant can't rename it, so a tenant with another gateway id needs these copies. Every
 * occurrence of those ids (`--from`, default both) in definition.json and package-data.json becomes the new id; the package
 * name and version stay, so the copy installs, and later upgrades, as the same package.
 *
 * --drop-models leaves those models' records (and their selections) out of the copy. Use it for records another
 * package has already installed identically, when the installer cannot update them: in bootcamp301Sandbox
 * (2026-12-03) the update of the shared Plant Simulators AccessControlPolicy failed with "Cannot query field
 * \"newDate\" on type \"AccessControlPolicy_CustomFieldsNode\"" (a custom field the schema lists but the installer's
 * query rejects), so the packages after the first were installed with
 * --drop-models AccessControlPolicy,AccessControlPolicyGroup,AccessControlPolicyGroupAccessControlPolicy,Role,RoleAccessControlPolicyGroup
 *
 * Writes <out>/<same file name>. A .fuuz file is a gzipped tar of three JSON files; this reads and writes it itself
 * (GNU tar takes the `@` in `<name>@<version>.fuuz` for a remote host).
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';

/* the regular files of a tar archive: [{ name, data }] */
function untar(buf) {
  const files = [];
  for (let off = 0; off + 512 <= buf.length;) {
    const h = buf.subarray(off, off + 512);
    if (h.every(b => b === 0)) { break; }
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const name = [str(345, 500), str(0, 100)].filter(Boolean).join('/').replace(/^\.\//, '');
    if (type === '0' || type === '\0') { files.push({ name, data: buf.subarray(off + 512, off + 512 + size) }); }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/* a ustar archive of [{ name, data }] */
function tar(files) {
  const parts = [];
  for (const { name, data } of files) {
    const h = Buffer.alloc(512);
    const put = (s, a, len) => h.write(s, a, len, 'utf8');
    const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
    put(name, 0, 100); put(oct(0o600, 8), 100, 8); put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8);
    put(oct(data.length, 12), 124, 12); put(oct(Math.floor(Date.now() / 1000), 12), 136, 12);
    h.fill(0x20, 148, 156); h[156] = 0x30; put('ustar\0', 257, 6); put('00', 263, 2);
    let sum = 0; for (const b of h) { sum += b; }
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const argv = process.argv.slice(2);
const opt = f => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
const gateway = opt('--gateway');
const out = opt('--out');
const DROP = (opt('--drop-models') || '').split(',').filter(Boolean);
const FROM = (opt('--from') || 'sims-gateway,plant-sim-gateway,sims-logix-gateway').split(',').filter(Boolean);
const files = argv.filter((a, i) => !a.startsWith('--') && !['--gateway', '--out', '--from', '--drop-models'].includes(argv[i - 1]));
if (!gateway || !out || files.length === 0) {
  console.error('usage: node retarget-gateway.mjs --gateway <id> --out <dir> <file.fuuz> [...]');
  process.exit(2);
}
if (!/^[A-Za-z0-9_-]+$/.test(gateway) || FROM.some(f => !/^[A-Za-z0-9_-]+$/.test(f))) { console.error(`gateway id ${gateway}: letters, digits, - and _ only`); process.exit(2); }
fs.mkdirSync(out, { recursive: true });

for (const file of files) {
  const entries = untar(zlib.gunzipSync(fs.readFileSync(file)));
  let n = 0;
  for (const name of ['definition.json', 'package-data.json']) {
    const f = entries.find(x => x.name === name);
    if (!f) { throw new Error(`${file}: no ${name}, not a .fuuz package`); }
    const text = f.data.toString('utf8');
    let next = text;
    /* whole ids only, in one pass: a new id that contains an old one (sims-gateway-2) is never retargeted again, and an
       id that merely contains one (my-sims-gateway) is left alone. Ids are letters, digits, - and _; a topic or record
       id puts a dot or a quote around them. */
    const re = new RegExp(`(?<![A-Za-z0-9_-])(?:${[...FROM].sort((a, b) => b.length - a.length).join('|')})(?![A-Za-z0-9_-])`, 'g');
    next = next.replace(re, m => (m === gateway ? m : (n++, gateway)));
    const doc = JSON.parse(next);
    if (DROP.length && name === 'definition.json') {
      doc.packageDefinitionSelections = doc.packageDefinitionSelections.filter(x => !DROP.includes(x.modelName));
    }
    if (DROP.length && name === 'package-data.json') { doc.data = doc.data.filter(x => !DROP.includes(x.modelName)); }
    f.data = Buffer.from(DROP.length ? JSON.stringify(doc) : next, 'utf8');
  }
  fs.writeFileSync(path.resolve(out, path.basename(file)), zlib.gzipSync(tar(entries)));
  console.log(`${path.basename(file)}: ${n} references to ${FROM.join(' or ')} -> ${gateway}`);
}
