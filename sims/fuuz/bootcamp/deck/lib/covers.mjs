// Cover art for the deck's dark slides (cover, section dividers, closing) in the lms.fuuz.com course-cover style:
// 1600x900, midnight-to-violet ground, an isometric cube cluster on the right with a few cubes in the accent color,
// the Fuuz logo, an accent eyebrow with a rule, a bold white Inter title, and a violet-to-accent bar along the bottom.
// Rendered with headless Edge so the title uses Inter (brand/fonts), exactly like the LMS covers.
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DECK_DIR } from './deck.mjs';

export const BRAND = {
  midnight: '07061A', violet: '4E25E2', violetDeep: '34199A', violetSoft: 'E9E3FD', violetMid: '7A4FEA',
  ink: '0B0D2A', accent: 'F5B841',
};
export const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const b64 = (f) => readFileSync(f).toString('base64');

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function cube(x, y, a, fill, alpha) {
  const h = (a * Math.sqrt(3)) / 2;
  const top = `${x},${y - a} ${x + h},${y - a / 2} ${x},${y} ${x - h},${y - a / 2}`;
  const left = `${x - h},${y - a / 2} ${x},${y} ${x},${y + a} ${x - h},${y + a / 2}`;
  const right = `${x + h},${y - a / 2} ${x},${y} ${x},${y + a} ${x + h},${y + a / 2}`;
  return `<g opacity="${alpha.toFixed(2)}"><polygon points="${left}" fill="${fill[1]}"/><polygon points="${right}" fill="${fill[2]}"/><polygon points="${top}" fill="${fill[0]}"/></g>`;
}
const shade = (hex, k) => {
  const n = parseInt(hex.replace('#', ''), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(Math.min(255, Math.max(0, v * k))));
  return `rgb(${c.join(',')})`;
};
function cubes(seed, accent) {
  const r = rng(seed); const a = 58; const h = (a * Math.sqrt(3)) / 2; const g = 1.22; const out = [];
  const VIO = ['#6C4CF1', '#5A43C9', '#4E25E2', '#45309F', '#3A2A85'];
  for (let row = -1; row < 10; row++) {
    for (let col = 0; col < 8; col++) {
      const x = 930 + col * h * 2 * g + (row % 2 ? h * g : 0); const y = row * a * 1.5 * g + 30;
      const d = Math.hypot((x - 1280) / 400, (y - 440) / 420);
      if (r() > 1.08 - d * 0.5 || d > 1.3) continue;
      const isAcc = d < 0.85 && r() < 0.15; const base = isAcc ? accent : VIO[Math.floor(r() * VIO.length)];
      const fill = [shade(base, 1.12), shade(base, 0.82), shade(base, 0.62)];
      out.push(cube(x, y, a * 0.92, fill, isAcc ? 0.92 : Math.max(0.22, Math.min(0.95, 1.08 - d * 0.7 + (r() - 0.5) * 0.3))));
    }
  }
  return out.join('');
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** HTML for one cover: { eyebrow, title (| breaks lines), lead?, seed, big? }. */
export function coverHtml({ eyebrow, title, lead, seed, big }) {
  const A = `#${BRAND.accent}`;
  const logo = `data:image/svg+xml;base64,${b64(join(DECK_DIR, 'brand', 'logo-horizontal-on-midnight.svg'))}`;
  const font = (f, w) => `@font-face{font-family:"Inter";font-weight:${w};src:url(data:font/woff2;base64,${b64(join(DECK_DIR, 'brand', 'fonts', f))}) format("woff2")}`;
  const len = title.replace(/\|/g, '').length;
  const size = big ? (len > 22 ? 84 : 96) : (len > 26 ? 72 : 84);
  return `<!doctype html><meta charset="utf-8"><style>${font('inter-latin-700-normal.woff2', 700)}${font('inter-latin-500-normal.woff2', 500)}
*{margin:0;box-sizing:border-box}html,body{width:1600px;height:900px;overflow:hidden;background:#07061a}
.bg{position:absolute;inset:0;background:radial-gradient(ellipse 70% 85% at 78% 45%,#2a1a7a 0%,#160f45 38%,#0a0820 72%,#06051a 100%)}
svg{position:absolute;inset:0}.c{position:absolute;left:96px;top:96px;right:660px;color:#fff;font-family:Inter,sans-serif}
.logo{height:38px;display:block;margin-bottom:${lead ? 150 : 200}px}
.k{display:flex;align-items:center;gap:16px;font:700 26px Inter;letter-spacing:.14em;text-transform:uppercase;color:${A};margin-bottom:26px}
.k i{display:block;width:56px;height:5px;border-radius:3px;background:${A}}
h1{font:700 ${size}px/1.06 Inter;letter-spacing:-.02em}
p{margin-top:34px;font:500 28px/1.4 Inter;color:#C9C3E8;max-width:820px}
.bar{position:absolute;left:0;right:0;bottom:0;height:12px;background:linear-gradient(90deg,#5B3BE8,${A})}</style>
<div class="bg"></div><svg width="1600" height="900" viewBox="0 0 1600 900">${cubes(seed, A)}</svg>
<div class="c"><img class="logo" src="${logo}"><div class="k"><i></i>${esc(eyebrow)}</div><h1>${title.split('|').map(esc).join('<br>')}</h1>${lead ? `<p>${esc(lead)}</p>` : ''}</div><div class="bar"></div>`;
}

/** Renders a cover to PNG with headless Edge; returns the PNG path. */
export function renderCover(spec, name) {
  const dir = join(DECK_DIR, 'dist', 'art'); mkdirSync(dir, { recursive: true });
  const html = join(dir, `${name}.html`); writeFileSync(html, coverHtml(spec));
  const png = join(dir, `${name}.png`); if (existsSync(png)) unlinkSync(png);
  for (let i = 0; i < 4 && !existsSync(png); i++) {
    const profile = join(dir, `edge-${i}`);
    try {
      execFileSync(EDGE, ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--hide-scrollbars',
        '--force-device-scale-factor=1', '--window-size=1600,900', `--screenshot=${png}`, `file:///${html.replace(/\\/g, '/')}`], { stdio: 'ignore' });
    } catch { /* Edge sometimes exits non-zero after writing the file; the loop checks for the PNG */ }
    rmSync(profile, { recursive: true, force: true });
  }
  if (!existsSync(png)) throw new Error(`cover ${name}: Edge wrote no PNG (set EDGE_PATH)`);
  return png;
}
