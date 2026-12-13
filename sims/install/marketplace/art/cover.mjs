// cover.mjs: Fuuz Marketplace covers (1600x900 PNG) in the template the Fuuz listings use:
// violet ground, an isometric cube cluster on the right, an eyebrow with a coloured rule, a gradient bar at the bottom.
//   node cover.mjs covers.json      covers.json: [{ out, eyebrow, title, accent, seed }]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const logo = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'logo.svg'), 'utf8');
const ACCENTS = { amber: [249, 191, 51], green: [64, 228, 162], cyan: [92, 200, 240], coral: [246, 124, 131], lavender: [200, 180, 255], pink: [250, 190, 204] };

function rng(seed) { let s = 0; for (const c of String(seed)) { s = (s * 31 + c.charCodeAt(0)) >>> 0; } return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
const rgb = (c, k) => `rgb(${c.map(v => Math.round(v * k)).join(',')})`;

function cubes(seed, accent) {
  const r = rng(seed), acc = ACCENTS[accent] || ACCENTS.amber;
  const out = [], w = 92, half = w / 2, h = 106, pitch = 122;
  const accents = new Set(); while (accents.size < 5) { accents.add(`${2 + Math.floor(r() * 4)}:${1 + Math.floor(r() * 4)}`); }
  for (let row = 0; row < 9; row++) {
    for (let col = 0; col < 7; col++) {
      const x = 884 + col * pitch + (row % 2 ? 61 : 0) - 61, y = -10 + row * h;
      const cx = x + half, cy = y + 52;
      // fade towards the edges of the cluster (its centre sits near x 1230, y 420)
      const d = Math.hypot((cx - 1240) / 430, (cy - 420) / 470);
      if (d > 1.12 || r() < 0.10 + Math.max(0, d - 0.7) * 0.9) { continue; }
      const isAcc = accents.has(`${row}:${col}`) && d < 0.75;
      const vio = r() < 0.18 ? [84, 40, 245] : r() < 0.5 ? [102, 71, 223] : [86, 62, 200];
      const base = isAcc ? acc : vio;
      const op = isAcc ? 1 : Math.max(0.16, Math.min(0.92, 1.05 - d * 0.95 + (r() - 0.5) * 0.18));
      const top = `${cx},${cy - 52} ${x + w},${cy - 26} ${cx},${cy} ${x},${cy - 26}`;
      const left = `${x},${cy - 26} ${cx},${cy} ${cx},${cy + 52} ${x},${cy + 26}`;
      const right = `${cx},${cy} ${x + w},${cy - 26} ${x + w},${cy + 26} ${cx},${cy + 52}`;
      out.push(`<g opacity="${op.toFixed(2)}"><polygon points="${top}" fill="${rgb(base, 1)}"/><polygon points="${left}" fill="${rgb(base, 0.76)}"/><polygon points="${right}" fill="${rgb(base, 0.58)}"/></g>`);
    }
  }
  return out.join('');
}

function html({ eyebrow, title, accent, seed, sub }) {
  const acc = ACCENTS[accent] || ACCENTS.amber;
  const size = title.length > 34 ? 68 : title.length > 22 ? 76 : 84;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  *{margin:0;box-sizing:border-box}
  body{width:1600px;height:900px;overflow:hidden;background:#07061a;font-family:Inter,sans-serif;position:relative}
  .glow{position:absolute;inset:0;background:radial-gradient(ellipse 900px 700px at 1250px 430px,#2a1a7a 0%,#1a1150 38%,#0b0926 72%,#07061a 100%)}
  svg.c{position:absolute;inset:0}
  .logo{position:absolute;left:96px;top:96px;height:38px}
  .logo svg{height:38px;width:auto;display:block}
  .eb{position:absolute;left:96px;top:336px;display:flex;align-items:center;gap:18px;font:700 26px/1 Inter,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:${rgb(acc, 1)}}
  .eb:before{content:"";width:56px;height:4px;border-radius:2px;background:${rgb(acc, 1)}}
  h1{position:absolute;left:96px;top:390px;width:${title.length > 22 ? 760 : 740}px;font:700 ${size}px/1.08 Inter,sans-serif;letter-spacing:-.025em;color:#fff}
  .sub{position:absolute;left:98px;bottom:118px;width:700px;font:400 24px/1.4 Inter,sans-serif;color:#B3B2C1}
  .bar{position:absolute;left:0;right:0;bottom:0;height:12px;background:linear-gradient(90deg,#4E25E2,#5779D2 50%,#4BF486)}
  </style></head><body><div class="glow"></div>
  <svg class="c" width="1600" height="900" viewBox="0 0 1600 900">${cubes(seed || title, accent)}</svg>
  <div class="logo">${logo}</div><div class="eb">${eyebrow}</div><h1>${title}</h1>${sub ? `<div class="sub">${sub}</div>` : ''}<div class="bar"></div></body></html>`;
}

const list = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
for (const c of list) {
  await page.setContent(html(c), { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  fs.mkdirSync(path.dirname(c.out), { recursive: true });
  await page.screenshot({ path: c.out, type: 'png' });
  console.log(c.out, fs.statSync(c.out).size);
}
await browser.close();
