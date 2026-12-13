// market.mjs: the simulators the Fuuz Marketplace has approved, each released from its own repo.
//
// Every simulator lives in its own public repo, Fuuz-Deployment/factory-sim-<name>, and that repo is also its
// marketplace listing (the listing id is the repo name). The marketplace's public API lists the published listings
// with the latest version Fuuz approved (latest.tag, vX.Y.Z), and each listing's record names the commit Fuuz approved
// for that version. The simulator's release for that tag carries sim.json (made by the SDK's fuuz-sim-build): its id,
// title, ports, bundles, image (pinned by digest), upstream, the commit it was built from, and the name and SHA-256 of
// its compose file, which sits next to it in the same release. A sim.json whose commit is not the approved one is
// refused: a release changed after Fuuz approved it does not install.
//
//   marketSims({ market, owner, prefix, fetchImpl, cacheDir }) -> { sims: [sim.json ...], error, listings }
//
// A listing whose approved version has no sim.json (a Fuuz package released before its simulator moved to the repo)
// is skipped; the suite catalog still has that simulator. A release's sim.json never changes, so each one is kept in
// cacheDir and read from there afterwards, which also keeps the panel working offline.
import fs from 'node:fs';
import path from 'node:path';
import { SIM_ID } from './policy.mjs';

const TAG = /^v(\d+\.\d+\.\d+)$/;
const LISTING_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/* a sim.json from listing `listing` at version `version`, which Fuuz approved at commit `commit`: checked, so a release
   can only describe itself, as it was approved */
export function checkSim(sim, { owner, listing, version, commit }) {
  const bad = m => { throw new Error(`${listing} v${version} sim.json: ${m}`); };
  if (!sim || typeof sim !== 'object' || sim.schemaVersion !== 1) { bad('not a schemaVersion 1 descriptor'); }
  if (typeof sim.id !== 'string' || !SIM_ID.test(sim.id)) { bad('id is not a simulator id'); }
  if (sim.version !== version) { bad(`version ${sim.version}, not the approved ${version}`); }
  if (!/^[0-9a-f]{40}$/i.test(commit || '')) { bad('the marketplace names no approved commit for this version'); }
  if (String(sim.commit || '').toLowerCase() !== commit.toLowerCase()) { bad(`built from commit ${sim.commit || '(none)'}, not the approved ${commit}`); }
  const base = `https://github.com/${owner}/${listing}/releases/download/v${version}`;
  if (String(sim.base).toLowerCase() !== base.toLowerCase()) { bad(`base ${sim.base} is not this release (${base})`); }
  if (!sim.compose || sim.compose.file !== `${sim.id}.compose.yml` || !/^[0-9a-f]{64}$/i.test(sim.compose.sha256 || '')) { bad('compose must name <id>.compose.yml and its sha256'); }
  if (typeof sim.title !== 'string' || !sim.title || !Number.isInteger(sim.ui) || !Array.isArray(sim.ports)) { bad('title, ui and ports'); }
  if (sim.package && !String(sim.package).startsWith(base + '/')) { bad('the package must be a file of this release'); }
  return {
    id: sim.id, title: sim.title, ui: sim.ui, upstream: sim.upstream || null, ports: sim.ports, short: sim.short, needs: Array.isArray(sim.needs) ? sim.needs : [],
    health: sim.health || null, open: sim.open || null, image: sim.image, package: sim.package || null, packageName: sim.packageName || null,
    bundles: Array.isArray(sim.bundles) ? sim.bundles : [], version, commit: commit.toLowerCase(), base, compose: { file: sim.compose.file, sha256: sim.compose.sha256.toLowerCase() },
    listing, source: 'marketplace'
  };
}

export async function marketSims({ market, owner = 'Fuuz-Deployment', prefix = 'factory-sim-', fetchImpl = globalThis.fetch, cacheDir = null } = {}) {
  if (!market) { return { sims: [], error: null, listings: 0 }; }
  const r = await fetchImpl(`${market.replace(/\/+$/, '')}/api/listings`, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
  if (!r.ok) { throw new Error(`marketplace listings: HTTP ${r.status}`); }
  const body = await r.json();
  const listings = (Array.isArray(body) ? body : body?.listings || [])
    .filter(l => l && typeof l.id === 'string' && l.id.startsWith(prefix) && LISTING_ID.test(l.id) && TAG.test(l.latest?.tag || ''));
  const sims = [], errors = [];
  /* the commit Fuuz approved for a listing's version, from the listing's own record */
  const approvedCommit = async (id, tag) => {
    const d = await fetchImpl(`${market.replace(/\/+$/, '')}/api/listings/${id}`, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
    if (!d.ok) { throw new Error(`listing record: HTTP ${d.status}`); }
    const rec = await d.json();
    return ((rec?.listing || rec)?.versions || []).find(v => v && v.tag === tag)?.commit || null;
  };
  if (cacheDir) { fs.mkdirSync(cacheDir, { recursive: true }); }
  await Promise.all(listings.map(async l => {
    const version = l.latest.tag.match(TAG)[1];
    const cached = cacheDir && path.join(cacheDir, `${l.id}@${version}.json`);
    try {
      let sim = null, commit = null;
      /* a cached sim.json passed this check when it was cached (an approved version's commit never changes) */
      if (cached && fs.existsSync(cached)) { sim = JSON.parse(fs.readFileSync(cached, 'utf8')); commit = sim.commit; }
      if (!sim) {
        const s = await fetchImpl(`https://github.com/${owner}/${l.id}/releases/download/v${version}/sim.json`, { signal: AbortSignal.timeout(15000) });
        if (s.status === 404) { return; }   /* a package-only release: the suite catalog has this simulator */
        if (!s.ok) { throw new Error(`HTTP ${s.status}`); }
        sim = await s.json();
        commit = await approvedCommit(l.id, l.latest.tag);
      }
      const checked = checkSim(sim, { owner, listing: l.id, version, commit });
      if (cached && !fs.existsSync(cached)) { fs.writeFileSync(cached, JSON.stringify(sim)); }
      sims.push(checked);
    } catch (e) { errors.push(`${l.id}: ${e.message}`); }
  }));
  /* two listings claiming one simulator id: neither is trusted */
  const count = {};
  for (const s of sims) { count[s.id] = (count[s.id] || 0) + 1; }
  for (const [id, n] of Object.entries(count)) { if (n > 1) { errors.push(`${n} listings release simulator ${id}: ignored`); } }
  return { sims: sims.filter(s => count[s.id] === 1).sort((a, b) => a.id.localeCompare(b.id)), error: errors.length ? errors.join('; ') : null, listings: listings.length };
}

/* the suite release's catalog with the marketplace's simulators in it: an approved simulator replaces the suite's entry
   of the same id, and each bundle lists the simulators that name it */
export function mergeCatalog(suite, sims) {
  const byId = new Map((suite?.sims || []).map(s => [s.id, { ...s, source: 'suite' }]));
  for (const s of sims) { byId.set(s.id, s); }
  const merged = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  const bundles = (suite?.bundles || []).map(b => ({ ...b, sims: merged.filter(s => (s.bundles || []).includes(b.id) || (s.source === 'suite' && (b.sims || []).includes(s.id))).map(s => s.id) }));
  return { ...suite, sims: merged, bundles };
}
