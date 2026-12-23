/*
 * release-keys.mjs: the public keys (Ed25519, SPKI, base64) a list of simulators from Fuuz's own release must be signed
 * with (sims.json.sig, checked in release.mjs). sims/install/release-key.mjs makes the pair: the private key goes only
 * into the repository's Actions secret SIMS_SIGNING_KEY, the public one here. More than one key while changing keys:
 * an app only trusts the keys it was built with, so ship the new key in a release before signing with it.
 */
export const RELEASE_KEYS = [
  'MCowBQYDK2VwAyEAUhMmifUyvfBVGG3Ef5/hZ4ZlMQbNnRd3edqbJzTkm1c='
];
