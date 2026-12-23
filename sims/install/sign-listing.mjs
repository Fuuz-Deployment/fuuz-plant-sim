#!/usr/bin/env node
/*
 * sign-listing.mjs: signs the release's list of simulators, which the fuuz-sim app checks before it installs anything
 * from Fuuz's release (binary/src/release.mjs). The release workflow runs it.
 *
 *   SIMS_SIGNING_KEY=<PEM> node install/sign-listing.mjs <sims.json>    writes <sims.json>.sig (base64)
 *   SIMS_SIGNING_KEY=<PEM> node install/sign-listing.mjs --check        the key is there and is one the app trusts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { signedBy } from '../../binary/src/release.mjs';
import { RELEASE_KEYS } from '../../binary/src/release-keys.mjs';

export function sign(bytes, pem, keys = RELEASE_KEYS) {
  if (!pem) { throw new Error('SIMS_SIGNING_KEY is not set (sims/install/release-key.mjs makes it)'); }
  let key;
  try { key = crypto.createPrivateKey(pem); } catch { throw new Error('SIMS_SIGNING_KEY is not a private key in PEM'); }
  if (key.asymmetricKeyType !== 'ed25519') { throw new Error('SIMS_SIGNING_KEY is not an Ed25519 key'); }
  const sig = crypto.sign(null, bytes, key).toString('base64');
  if (!signedBy(bytes, sig, keys)) { throw new Error('SIMS_SIGNING_KEY does not belong to a key in binary/src/release-keys.mjs: the app would refuse this release'); }
  return sig;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = process.argv[2];
  try {
    if (!arg) { throw new Error('usage: sign-listing.mjs <sims.json> | --check'); }
    if (arg === '--check') { sign(Buffer.from('check'), process.env.SIMS_SIGNING_KEY); console.log('the signing key is one the app trusts'); }
    else { fs.writeFileSync(arg + '.sig', sign(fs.readFileSync(arg), process.env.SIMS_SIGNING_KEY) + '\n'); console.log('signed ' + arg); }
  } catch (e) { console.error((process.env.GITHUB_ACTIONS ? '::error::' : '') + e.message); process.exit(1); }
}
