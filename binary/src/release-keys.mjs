/*
 * release-keys.mjs: the public keys (Ed25519, SPKI, base64) a list of simulators from Fuuz's own release must be signed
 * with (sims.json.sig, checked in release.mjs). sims/install/release-key.mjs makes the pair: the private key goes only
 * into the repository's Actions secret, the public one here. An app only trusts the keys it was built with. While keys
 * change, releases are signed with the old and the new key (sims/install/README.md).
 */
export const RELEASE_KEYS = [
  'MCowBQYDK2VwAyEAUhMmifUyvfBVGG3Ef5/hZ4ZlMQbNnRd3edqbJzTkm1c=',
];
