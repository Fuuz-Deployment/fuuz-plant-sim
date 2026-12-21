/*
 * Deterministic randomness: every value is a pure function of (seed, key, integer), so any minute of history comes
 * out the same whichever order or chunk size it is generated in. No Math.random anywhere.
 */

/* 32-bit FNV-1a of a string */
export function hashStr(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/* a 32-bit integer hash of (key, n) (n may be negative), mixed like murmur3's finalizer */
export function hashInt(key: number, n: number): number {
  let h = (key ^ Math.imul(n | 0, 0x9e3779b1)) >>> 0;
  h ^= (Math.floor(n / 4294967296) | 0);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/* uniform in [0, 1) */
export const u01 = (key: number, n: number): number => hashInt(key, n) / 4294967296;
/* uniform in [-1, 1) */
export const u11 = (key: number, n: number): number => u01(key, n) * 2 - 1;
/* roughly normal (sum of four uniforms, unit variance) */
export const gauss = (key: number, n: number): number => (u01(key, n) + u01(key ^ 0x5bd1e995, n) + u01(key ^ 0x1b873593, n) + u01(key ^ 0xcc9e2d51, n) - 2) * Math.sqrt(3);

/* smooth value noise in [-1, 1]: lattice values every `scale` minutes, cosine-interpolated */
export function smooth(key: number, minute: number, scale: number): number {
  const x = minute / scale;
  const i = Math.floor(x);
  const f = x - i;
  const w = (1 - Math.cos(f * Math.PI)) / 2;
  return u11(key, i) * (1 - w) + u11(key, i + 1) * w;
}

/* a slow wander (4 h, 1 h, 15 min octaves) plus minute-to-minute jitter, about unit amplitude */
export function wander(key: number, minute: number): number {
  return 0.55 * smooth(key, minute, 240) + 0.3 * smooth(key ^ 0x2545f491, minute, 60) + 0.15 * smooth(key ^ 0x68e31da4, minute, 15);
}
