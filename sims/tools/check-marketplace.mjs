#!/usr/bin/env node
/*
 * check-marketplace.mjs: compare sources.json with the Fuuz Marketplace. Every simulator's source is in this repo
 * (sims/apps/<id>); its marketplace listing is still the one released from Fuuz-Deployment/<repo>, and sources.json's
 * tag is the version of that listing the suite was last checked against. This lists, for each simulator, whether the
 * marketplace approves that tag, another one, or has no listing.
 *
 *   node tools/check-marketplace.mjs            (npm run check:marketplace)
 *
 * SIMS_MARKETPLACE overrides the marketplace URL. The listings are public: no token is needed or sent.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIMS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { sims } = JSON.parse(fs.readFileSync(path.join(SIMS, 'sources.json'), 'utf8'));
const MARKET = (process.env.SIMS_MARKETPLACE ?? 'https://marketplace.fuuz.com').replace(/\/+$/, '');

const r = await fetch(`${MARKET}/api/listings`, { headers: { accept: 'application/json' } });
if (!r.ok) { throw new Error(`${MARKET}/api/listings: HTTP ${r.status}`); }
const body = await r.json();
const listings = new Map((body.listings || body).map(l => [l.id, l.latest?.tag || null]));
let differ = 0;
for (const [id, s] of Object.entries(sims)) {
  const tag = listings.get(s.repo);
  const note = tag === undefined ? 'not listed' : tag === s.tag ? 'ok' : `marketplace approves ${tag}`;
  if (note !== 'ok') { differ++; }
  console.log(`${id.padEnd(22)} ${s.repo.padEnd(42)} ${s.tag.padEnd(8)} ${note}`);
}
if (differ) { console.log(`\n${differ} differ: update sources.json (the tag and, if it changed, title and short) after checking the new release`); }
