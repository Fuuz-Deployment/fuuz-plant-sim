#!/usr/bin/env node
/*
 * release-state.mjs: what is published in the public release repo (SIMS_RELEASE_REPO), for the two release workflows.
 *
 *   node install/release-state.mjs unpublished <version>   fails when v<version> is published: its files and images stay as they are
 *   node install/release-state.mjs latest <version>        true when it is, or will be, the highest full release
 *   node install/release-state.mjs tags <version>          the moving image tags that belong on it (x.y, latest), one a line; fails
 *                                                          while it is not published, so they never name an image nobody can use yet
 */
import { pathToFileURL } from 'node:url';

const VERSION = /^\d+\.\d+\.\d+(-rc\.\d+)?$/;
const compare = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
/* releases: as GitHub lists them. Drafts and release candidates move nothing */
const full = releases => releases.filter(r => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name)).map(r => r.tag_name.slice(1));
const highest = (version, others) => others.every(o => compare(version, o) >= 0);

export const isLatest = (version, releases) => !version.includes('-') && highest(version, full(releases));
export function movingTags(version, releases) {
  if (!releases.some(r => r.tag_name === 'v' + version && !r.draft)) { throw new Error(`v${version} is not published`); }
  if (version.includes('-')) { return []; }
  const line = version.split('.').slice(0, 2).join('.');
  return [...(highest(version, full(releases).filter(v => v.startsWith(line + '.'))) ? [line] : []), ...(isLatest(version, releases) ? ['latest'] : [])];
}

async function run([command, version]) {
  if (!['unpublished', 'latest', 'tags'].includes(command) || !VERSION.test(version || '')) { throw new Error('usage: release-state.mjs unpublished | latest | tags <x.y.z or x.y.z-rc.N>'); }
  const repo = process.env.SIMS_RELEASE_REPO || 'Fuuz-Deployment/factory-simulation-suite';
  const get = async path => {
    const r = await fetch(`https://api.github.com/repos/${repo}/releases${path}`, { headers: { accept: 'application/vnd.github+json', ...(process.env.GH_TOKEN ? { authorization: 'Bearer ' + process.env.GH_TOKEN } : {}) } });
    if (r.status === 404) { return null; }
    if (!r.ok) { throw new Error(`could not read the releases of ${repo} (HTTP ${r.status})`); }
    return r.json();
  };
  if (command === 'unpublished') {
    /* a draft has no tag yet: 404 */
    if (await get('/tags/v' + version)) { throw new Error(`v${version} is already published in ${repo}. Pick the next version.`); }
    return `v${version} is not published`;
  }
  const releases = [];
  for (let page = 1; ; page++) {
    const list = await get(`?per_page=100&page=${page}`);
    if (!list) { throw new Error(`no repository ${repo}`); }
    releases.push(...list);
    if (list.length < 100) { break; }
  }
  return command === 'latest' ? String(isLatest(version, releases)) : movingTags(version, releases).join('\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(await run(process.argv.slice(2))); } catch (e) { console.error((process.env.GITHUB_ACTIONS ? '::error::' : '') + e.message); process.exit(1); }
}
