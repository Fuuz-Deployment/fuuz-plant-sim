#!/usr/bin/env node
/*
 * release-key.mjs: makes the key pair the release's list of simulators is signed with. Run once by a repository admin
 * (gh signed in). The private key goes straight into the Actions secret SIMS_SIGNING_KEY of the repository: it is never
 * shown or written to disk, and GitHub does not give it back. The public key is added to binary/src/release-keys.mjs:
 * commit it.
 *
 *   node install/release-key.mjs              stops when the secret is already there
 *   node install/release-key.mjs --replace    a new key (an app only trusts the keys it was built with)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const NAME = 'SIMS_SIGNING_KEY';
const REPO = 'Fuuz-Deployment/fuuz-plant-sim';
const file = fileURLToPath(new URL('../../binary/src/release-keys.mjs', import.meta.url));
const gh = (args, input) => {
  const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, ...(input ? { input } : {}) });
  if (r.status !== 0) { console.error('gh ' + args.slice(0, 2).join(' ') + ': ' + (r.stderr || r.error?.message || 'failed').trim()); process.exit(1); }
  return r.stdout;
};

const there = JSON.parse(gh(['secret', 'list', '--repo', REPO, '--json', 'name'])).some(s => s.name === NAME);
if (there && !process.argv.includes('--replace')) { console.error(NAME + ' is already set in ' + REPO + ' (--replace makes a new key)'); process.exit(1); }
const text = fs.readFileSync(file, 'utf8');
const end = text.lastIndexOf('];');
if (end < 0) { console.error('release-keys.mjs has no RELEASE_KEYS list'); process.exit(1); }
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
gh(['secret', 'set', NAME, '--repo', REPO], privateKey.export({ type: 'pkcs8', format: 'pem' }));
const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const before = text.slice(0, end).trimEnd();
fs.writeFileSync(file, before + (/'$/.test(before) ? ',' : '') + "\n  '" + pub + "'\n" + text.slice(end));
console.log(NAME + ' is set in ' + REPO + '. Public key, now in binary/src/release-keys.mjs: ' + pub);
