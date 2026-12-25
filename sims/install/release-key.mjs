#!/usr/bin/env node
/*
 * release-key.mjs: makes a key pair the release's list of simulators is signed with. Run by a repository admin (gh signed
 * in). The private key goes straight into a secret of the repository's environment `release`, which must exist: it is never
 * shown or written to disk, and GitHub does not give it back. The public key is added to binary/src/release-keys.mjs:
 * commit it. When it takes the first key's place, put it in install/marketplace/README.md too (Check a download).
 *
 *   node install/release-key.mjs                    the first key: SIMS_SIGNING_KEY; when that is set, a second one next
 *                                                   to it: SIMS_SIGNING_KEY_2 (releases are then signed with both)
 *   node install/release-key.mjs --replace <name>   a new key in that secret. Apps that know only the old one refuse
 *                                                   later releases, so do it once the other key has been in the app long enough
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ENVIRONMENT = 'release';
const NAMES = ['SIMS_SIGNING_KEY', 'SIMS_SIGNING_KEY_2'];
const REPO = 'Fuuz-Deployment/fuuz-plant-sim';

/* release-keys.mjs with one more key, first in the list */
export function addKey(text, pub) {
  const start = 'export const RELEASE_KEYS = [';
  if (text.split(start).length !== 2) { throw new Error('release-keys.mjs has no RELEASE_KEYS list'); }
  return text.replace(start, () => start + "\n  '" + pub + "',");
}
/* the secret to set, given the ones there: throws when neither is free and none is named */
export function pickName(there, replace) {
  if (replace !== undefined) { if (!NAMES.includes(replace)) { throw new Error('--replace ' + NAMES.join(' or ')); } return replace; }
  const free = NAMES.find(n => !there.includes(n));
  if (!free) { throw new Error('both keys are set: --replace ' + NAMES.join(' or ')); }
  return free;
}

function run() {
  const file = fileURLToPath(new URL('../../binary/src/release-keys.mjs', import.meta.url));
  const gh = (args, input) => {
    const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, ...(input ? { input } : {}) });
    if (r.status !== 0) { throw new Error('gh ' + args.slice(0, 2).join(' ') + ': ' + (r.stderr || r.error?.message || 'failed').trim()); }
    return r.stdout;
  };
  const at = process.argv.indexOf('--replace');
  /* a name set in the repository counts too: an environment secret of that name would take its place */
  const names = where => JSON.parse(gh(['secret', 'list', '--repo', REPO, ...where, '--json', 'name'])).map(s => s.name);
  const inRepo = names([]), there = [...inRepo, ...names(['--env', ENVIRONMENT])];
  const name = pickName(there, at < 0 ? undefined : process.argv[at + 1] || '');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  /* the file first: a public key without its secret does no harm, a secret without its public key stops the releases */
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, addKey(before, pub));
  try { gh(['secret', 'set', name, '--repo', REPO, '--env', ENVIRONMENT], privateKey.export({ type: 'pkcs8', format: 'pem' })); } catch (e) { fs.writeFileSync(file, before); throw e; }
  console.log(name + ' is set in ' + REPO + ', environment ' + ENVIRONMENT + '. Public key, now in binary/src/release-keys.mjs: ' + pub);
  if (inRepo.includes(name)) { console.log('The repository still has a secret ' + name + ' of its own that every workflow can read: gh secret delete ' + name + ' --repo ' + REPO); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) { try { run(); } catch (e) { console.error(e.message); process.exit(1); } }
