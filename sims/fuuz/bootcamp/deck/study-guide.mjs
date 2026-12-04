// node study-guide.mjs  ->  dist/bootcamp-301-study-guide.pdf
// The self-paced edition: every slide with its narration (the slide's `notes`) under it, one slide per page. This is
// what a learner on their own reads, and what goes to the LMS: the LMS turns a .pptx into a PDF and drops the speaker
// notes, so the narration has to be on the page. Needs the slide images first:
//   powershell -File scripts/render-slides.ps1 -Pptx dist/bootcamp-301-student.pptx -OutDir dist/slides
// (npm run study-guide does both). Trainer cues are left out.
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readDeck, flatSlides, DECK_DIR } from './lib/deck.mjs';
import { EDGE, BRAND } from './lib/covers.mjs';

const deck = readDeck();
const slides = flatSlides(deck);
const shots = join(DECK_DIR, 'dist', 'slides');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const font = (w) => `@font-face{font-family:Inter;font-weight:${w};src:url(data:font/woff2;base64,${readFileSync(join(DECK_DIR, 'brand', 'fonts', `inter-latin-${w}-normal.woff2`)).toString('base64')}) format('woff2')}`;
const paras = (text) => String(text || '').trim().split(/\n\s*\n/).map((p) => `<p>${esc(p.replace(/\s*\n\s*/g, ' '))}</p>`).join('');

const pages = slides.map((sl) => {
  const png = join(shots, `slide-${String(sl.n).padStart(2, '0')}.png`);
  if (!existsSync(png)) throw new Error(`missing ${png}: run scripts/render-slides.ps1 first (npm run study-guide)`);
  const kicker = sl.kind === 'divider' ? `Section ${sl.section.number}` : sl.section.kicker || sl.section.title;
  return `<section class="page">
  <div class="kicker">${esc(kicker)}<span>${sl.n} / ${slides.length}</span></div>
  <img src="data:image/png;base64,${readFileSync(png).toString('base64')}" alt="${esc(sl.alt || sl.title || '')}">
  <div class="notes">${paras(sl.notes)}</div>
</section>`;
}).join('\n');

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(deck.meta.title)}: study guide</title><style>
${font(400)}${font(700)}
@page{size:letter;margin:0.55in 0.6in 0.6in}
body{margin:0;font-family:Inter,Arial,sans-serif;color:#${BRAND.ink};font-size:11.5pt;line-height:1.5}
.page{break-after:page}
.page:last-child{break-after:auto}
.kicker{display:flex;justify-content:space-between;font-size:8.5pt;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#${BRAND.violet};border-bottom:2px solid #${BRAND.violet};padding-bottom:5px;margin-bottom:12px}
.kicker span{color:#6B6B80;letter-spacing:0}
img{width:100%;border:1px solid #D6CBFB;border-radius:6px;display:block}
.notes{margin-top:16px}
.notes p{margin:0 0 9px}
</style></head><body>
${pages}
</body></html>`;

const dist = join(DECK_DIR, 'dist');
const htmlFile = join(dist, 'study-guide.html'); writeFileSync(htmlFile, html);
const pdf = join(dist, 'bootcamp-301-study-guide.pdf'); if (existsSync(pdf)) unlinkSync(pdf);
for (let i = 0; i < 3 && !existsSync(pdf); i++) {
  const profile = join(dist, `edge-pdf-${i}`);
  try {
    execFileSync(EDGE, ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--no-pdf-header-footer',
      `--print-to-pdf=${pdf}`, `file:///${htmlFile.replace(/\\/g, '/')}`], { stdio: 'ignore', timeout: 180000 });
  } catch { /* Edge may exit non-zero after writing the PDF */ }
  rmSync(profile, { recursive: true, force: true });
}
if (!existsSync(pdf)) throw new Error('Edge wrote no PDF (set EDGE_PATH)');
console.log(`study guide: ${slides.length} pages -> ${pdf}`);
