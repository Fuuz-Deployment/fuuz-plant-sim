#!/usr/bin/env node
/*
 * sign-listing.mjs: signs the release's list of simulators, which the fuuz-sim app checks before it installs anything
 * from Fuuz's release (binary/src/release.mjs), and SHA256SUMS, which covers every other file (the release's README has the
 * commands that check it). The release workflow runs it. While keys change there are two, SIMS_SIGNING_KEY and
 * SIMS_SIGNING_KEY_2: it signs with both, one line each, so apps that know either accept the list. The README's key is that
 * of the first line.
 *
 *   SIMS_SIGNING_KEY=<PEM> node install/sign-listing.mjs <file>         writes <file>.sig (base64)
 *   SIMS_SIGNING_KEY=<PEM> node install/sign-listing.mjs --check        the key is there and is one the app trusts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { signedBy } from '../../binary/src/release.mjs';
import { RELEASE_KEYS } from '../../binary/src/release-keys.mjs';

/* pems: one private key or a list; empty ones are left out. One base64 signature a line */
export function sign(bytes, pems, keys = RELEASE_KEYS) {
  const list = [pems].flat().filter(Boolean);
  if (!list.length) { throw new Error('SIMS_SIGNING_KEY is not set (sims/install/release-key.mjs makes it)'); }
  return list.map(pem => signOne(bytes, pem, keys)).join('\n');
}
function signOne(bytes, pem, keys) {
  let key;
  try { key = crypto.createPrivateKey(pem); } catch { throw new Error('SIMS_SIGNING_KEY is not a private key in PEM'); }
  if (key.asymmetricKeyType !== 'ed25519') { throw new Error('SIMS_SIGNING_KEY is not an Ed25519 key'); }
  const sig = crypto.sign(null, bytes, key).toString('base64');
  if (!signedBy(bytes, sig, keys)) { throw new Error('SIMS_SIGNING_KEY does not belong to a key in binary/src/release-keys.mjs: the app would refuse this release'); }
  return sig;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = process.argv[2], pems = [process.env.SIMS_SIGNING_KEY, process.env.SIMS_SIGNING_KEY_2];
  try {
    if (!arg) { throw new Error('usage: sign-listing.mjs <file> | --check'); }
    if (arg === '--check') { sign(Buffer.from('check'), pems); console.log('the signing key is one the app trusts'); }
    else { fs.writeFileSync(arg + '.sig', sign(fs.readFileSync(arg), pems) + '\n'); console.log('signed ' + arg); }
  } catch (e) { console.error((process.env.GITHUB_ACTIONS ? '::error::' : '') + e.message); process.exit(1); }
}
