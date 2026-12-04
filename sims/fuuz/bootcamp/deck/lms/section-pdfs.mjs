// node section-pdfs.mjs  ->  ../dist/lms/<nn>-<section>.pdf, one per deck section
// Splits the study guide (../dist/bootcamp-301-study-guide.pdf, one slide and its narration per page) into a PDF per
// section, for the content lesson of each chapter of the LMS course. Build the study guide first (npm run study-guide
// in ..). Page n of the guide is slide n, so a section's pages are the numbers flatSlides() gives its slides.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { readDeck, flatSlides, DECK_DIR } from '../lib/deck.mjs';

const deck = readDeck();
const slides = flatSlides(deck);
const guide = await PDFDocument.load(readFileSync(join(DECK_DIR, 'dist', 'bootcamp-301-study-guide.pdf')));
if (guide.getPageCount() !== slides.length) {
  throw new Error(`study guide has ${guide.getPageCount()} pages for ${slides.length} slides: a slide's narration ran onto a second page, or the guide is stale`);
}
const out = join(DECK_DIR, 'dist', 'lms'); mkdirSync(out, { recursive: true });
for (const s of deck.sections) {
  const pages = slides.filter((sl) => sl.section.id === s.id).map((sl) => sl.n - 1);
  const doc = await PDFDocument.create();
  doc.setTitle(`${deck.meta.title}: ${s.title}`);
  doc.setAuthor('Fuuz');
  for (const p of await doc.copyPages(guide, pages)) doc.addPage(p);
  const file = join(out, `${s.id}.pdf`);
  writeFileSync(file, await doc.save());
  console.log(`${s.id}: slides ${pages[0] + 1}-${pages.at(-1) + 1} -> ${file}`);
}
