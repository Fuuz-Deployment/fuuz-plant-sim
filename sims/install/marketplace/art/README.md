# Marketplace art

- `cover.mjs`: draws the 1600x900 listing covers in the Fuuz Marketplace's cover template (violet ground, isometric
  cube cluster, eyebrow with a coloured rule, gradient bar). `node cover.mjs covers.json` (needs Playwright, Inter and
  Space Grotesk). Amber cubes = the suite and each simulator (Part 1), green cubes = each Fuuz package (Part 2).
  Package covers are `../banners/<sim>.png`; the suite's is `../images/main.png`; each simulator's lives in its own
  factory-sim-* repo (`marketplace/images/main.png`).
- `docs/`: the two 2-page explainers in `../docs/` (`python3 gen.py`, then `node render.cjs`). `listings.json` is a
  snapshot of the package listings' contents (devices, subscriptions, flows, screens, dashboard).
