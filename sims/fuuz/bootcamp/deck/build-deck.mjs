// npm install && node build-deck.mjs  ->  dist/bootcamp-301-trainer.pptx and dist/bootcamp-301-student.pptx
// Both editions have the same slides. Speaker notes: the student edition has each slide's `notes` (narration written
// to the learner, enough to study alone); the trainer edition adds the slide's `trainer` cues for a live class.
// The deck is data: deck.yaml lists the sections, sections/*.yaml hold the slides, diagrams/*.svg the pictures, and
// course slides read their title and summary from ../paths. Edit those, not the .pptx.
// Branding follows the lms.fuuz.com course covers: the cover, section and closing slides are cover art rendered with
// headless Edge (lib/covers.mjs); content slides use the LMS violet palette.
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pptxgen from 'pptxgenjs';
import sharp from 'sharp';
import { readDeck, flatSlides, inlineRuns, svgSize, loadDiagram, DECK_DIR } from './lib/deck.mjs';
import { renderCover } from './lib/covers.mjs';

const W = 13.333; const H = 7.5; const M = 0.6;
const C = {
  ink: '0B0D2A', violet: '4E25E2', violetText: '3F1FBD', violetDeep: '1C0E5C', tint: 'F4F1FE', tint2: 'E9E3FD',
  accent: 'F5B841', text: '0B0D2A', text2: '3B3B52', muted: '6B6B80', line: 'D6CBFB', white: 'FFFFFF', onDark: 'C9C3E8',
};
const FONT = 'Arial'; const MONO = 'Courier New';

const deck = readDeck();
const slides = flatSlides(deck);
let pres;

const svgPng = async (svg, width) => `image/png;base64,${(await sharp(Buffer.from(svg), { density: 72 * (width / svgSize(svg).w) }).png().toBuffer()).toString('base64')}`;
const logoSvg = readFileSync(join(DECK_DIR, 'brand', 'logo-horizontal-on-light.svg'), 'utf8');
const LOGO_H = 0.2; const LOGO_W = LOGO_H * (1355 / 250);
const logo = await svgPng(logoSvg, 600);

/** Runs for pptxgenjs from inline Markdown. */
function runs(text, base = {}) {
  const rs = inlineRuns(text);
  if (!rs.length) rs.push({ text: ' ' });
  return rs.map((r) => ({
    text: r.text,
    options: { ...base, ...(r.bold ? { bold: true } : {}), ...(r.code ? { fontFace: MONO, color: base.codeColor || C.violetText } : {}) },
  }));
}
/** Several paragraphs (bulleted when bullet) as one run array. */
function paras(items, base = {}, { bullet = false, gap = 6 } = {}) {
  const out = [];
  items.forEach((it, i) => {
    const rs = runs(it, base);
    rs.forEach((r, j) => {
      if (j === 0) Object.assign(r.options, { paraSpaceAfter: gap, ...(bullet ? { bullet: { indent: 18 } } : {}) });
      if (j === rs.length - 1 && i < items.length - 1) r.options.breakLine = true;
    });
    out.push(...rs);
  });
  return out;
}
const txt = (slide, text, opts) => slide.addText(text, { fontFace: FONT, margin: 0, isTextBox: true, valign: 'top', ...opts });
const box = (slide, x, y, w, h, color) => slide.addShape(pres.shapes.ROUNDED_RECTANGLE, { x, y, w, h, rectRadius: 0.08, fill: { color }, line: { color } });

async function placeDiagram(slide, name, area, alt) {
  const svg = loadDiagram(name);
  const { w: sw, h: sh } = svgSize(svg);
  const r = Math.min(area.w / sw, area.h / sh); const w = sw * r; const h = sh * r;
  slide.addImage({ data: await svgPng(svg, 2400), x: area.x + (area.w - w) / 2, y: area.y + (area.h - h) / 2, w, h, altText: alt || name });
}

function header(slide, sl) {
  slide.addShape(pres.shapes.ROUNDED_RECTANGLE, { x: M, y: 0.53, w: 0.35, h: 0.05, rectRadius: 0.02, fill: { color: C.violet }, line: { color: C.violet } });
  txt(slide, (sl.section.kicker || sl.section.title).toUpperCase(), { x: M + 0.5, y: 0.4, w: W - 2 * M - 0.5, h: 0.3, fontSize: 12, bold: true, color: C.violet, charSpacing: 2, valign: 'middle' });
  txt(slide, runs(sl.title), { x: M, y: 0.8, w: W - 2 * M, h: 0.75, fontSize: 30, bold: true, color: C.text, valign: 'middle', fit: 'shrink' });
  if (sl.lead) txt(slide, runs(sl.lead), { x: M, y: 1.58, w: W - 2 * M, h: 0.65, fontSize: 16, color: C.text2 });
}
const TOP = (sl) => (sl.lead ? 2.4 : 1.8);
const BOTTOM = 6.75;

function circle(slide, x, y, d, label, { fill = C.violet, color = C.white, size = 16 } = {}) {
  slide.addShape(pres.shapes.OVAL, { x, y, w: d, h: d, fill: { color: fill }, line: { color: fill } });
  txt(slide, String(label), { x, y, w: d, h: d, fontSize: size, bold: true, color, align: 'center', valign: 'middle' });
}
/** One row of small cards from y to the bottom (statement slides). */
function rowCards(slide, cards, top) {
  const n = cards.length; const gap = 0.3;
  const cw = (W - 2 * M - gap * (n - 1)) / n; const ch = BOTTOM - top;
  cards.forEach((c, i) => {
    const x = M + i * (cw + gap);
    box(slide, x, top, cw, ch, C.tint);
    txt(slide, runs(c.head), { x: x + 0.25, y: top + 0.2, w: cw - 0.5, h: 0.45, fontSize: 17, bold: true, color: C.text, fit: 'shrink' });
    txt(slide, runs(c.text), { x: x + 0.25, y: top + 0.7, w: cw - 0.5, h: ch - 0.85, fontSize: 15, color: C.text2, fit: 'shrink' });
  });
}

const art = (slide, png, alt) => slide.addImage({ path: png, x: 0, y: 0, w: W, h: H, altText: alt });

const render = {
  cover(slide, sl) {
    art(slide, renderCover({ eyebrow: sl.eyebrow, title: sl.artTitle || sl.title, lead: sl.subtitle, seed: sl.seed || 37, big: true }, `cover-${sl.n}`), `${sl.title}. ${sl.subtitle || ''}`);
  },
  closing(slide, sl) {
    art(slide, renderCover({ eyebrow: sl.eyebrow, title: sl.artTitle || sl.title, lead: sl.subtitle, seed: sl.seed || 211 }, `closing-${sl.n}`), sl.title);
  },
  divider(slide, sl) {
    const s = sl.section;
    art(slide, renderCover({ eyebrow: `Section ${String(s.number).padStart(2, '0')}`, title: s.artTitle || s.title, lead: s.lead && s.lead.replace(/[`*]/g, ''), seed: 101 + s.number * 13 }, `section-${s.number}`), `Section ${s.number}: ${s.title}`);
  },
  cards(slide, sl) {
    header(slide, sl);
    const cards = sl.cards; const n = cards.length;
    const cols = sl.cols || (n === 4 ? 2 : Math.min(n, 3)); const rows = Math.ceil(n / cols);
    const gap = 0.3; const top = TOP(sl);
    const cw = (W - 2 * M - gap * (cols - 1)) / cols;
    const ch = Math.min((BOTTOM - top - gap * (rows - 1)) / rows, rows === 1 ? 3.6 : 9);
    cards.forEach((c, i) => {
      const x = M + (i % cols) * (cw + gap); const y = top + Math.floor(i / cols) * (ch + gap);
      box(slide, x, y, cw, ch, C.tint);
      circle(slide, x + 0.25, y + 0.25, 0.5, c.icon || i + 1, { size: 14 });
      txt(slide, runs(c.head), { x: x + 0.9, y: y + 0.25, w: cw - 1.1, h: 0.5, fontSize: 18, bold: true, color: C.text, valign: 'middle', fit: 'shrink' });
      const body = Array.isArray(c.text) ? c.text : [c.text];
      txt(slide, paras(body, { fontSize: 15, color: C.text2 }, { bullet: Array.isArray(c.text) }), { x: x + 0.25, y: y + 0.9, w: cw - 0.5, h: ch - 1.05, fit: 'shrink' });
    });
  },
  async diagram(slide, sl) {
    header(slide, sl);
    const top = TOP(sl); const capH = sl.caption ? 0.45 : 0;
    const dw = sl.points ? (sl.split || 7.9) : W - 2 * M;
    await placeDiagram(slide, sl.diagram, { x: M, y: top, w: dw, h: BOTTOM - top - capH }, sl.alt);
    if (sl.points) txt(slide, paras(sl.points, { fontSize: 15, color: C.text2 }, { bullet: true, gap: 10 }), { x: M + dw + 0.4, y: top, w: W - 2 * M - dw - 0.4, h: BOTTOM - top, fit: 'shrink' });
    if (sl.caption) txt(slide, runs(sl.caption), { x: M, y: BOTTOM - 0.35, w: dw, h: 0.35, fontSize: 12, color: C.muted, italic: true, align: sl.points ? 'left' : 'center' });
  },
  table(slide, sl) {
    header(slide, sl);
    const head = sl.columns.map((c) => ({ text: runs(c, { color: C.white, codeColor: C.accent }), options: { bold: true, fill: { color: C.violetDeep }, color: C.white } }));
    const body = sl.rows.map((r, i) => r.map((cell) => ({ text: runs(cell, { color: C.text }), options: { fill: { color: i % 2 ? C.white : C.tint } } })));
    const w = W - 2 * M;
    slide.addTable([head, ...body], { x: M, y: TOP(sl), w, colW: sl.widths ? sl.widths.map((f) => f * w) : undefined, fontFace: FONT, fontSize: sl.fontSize || 14, color: C.text, border: { type: 'solid', pt: 0.5, color: C.line }, margin: 0.08, valign: 'middle', autoPage: false });
  },
  statement(slide, sl) {
    header(slide, sl);
    const top = TOP(sl);
    box(slide, M, top, W - 2 * M, 1.5, C.ink);
    txt(slide, runs(sl.big, { codeColor: C.accent }), { x: M + 0.4, y: top, w: W - 2 * M - 0.8, h: 1.5, fontSize: sl.bigSize || 30, bold: true, color: C.white, align: 'center', valign: 'middle', fit: 'shrink' });
    if (sl.cards) rowCards(slide, sl.cards, top + 1.8);
    else if (sl.points) txt(slide, paras(sl.points, { fontSize: 16, color: C.text2 }, { bullet: true, gap: 10 }), { x: M, y: top + 1.8, w: W - 2 * M, h: BOTTOM - top - 1.8 });
  },
  steps(slide, sl) {
    header(slide, sl);
    const n = sl.steps.length; const top = TOP(sl) + 0.1; const gap = 0.25;
    const cw = (W - 2 * M - gap * (n - 1)) / n; const bh = Math.min(BOTTOM - top - 1.6, 2.7);
    slide.addShape(pres.shapes.LINE, { x: M + cw / 2, y: top + 0.35, w: (n - 1) * (cw + gap), h: 0, line: { color: C.line, width: 2 } });
    sl.steps.forEach((s, i) => {
      const x = M + i * (cw + gap);
      circle(slide, x + cw / 2 - 0.35, top, 0.7, s.icon || i + 1, { size: 18 });
      txt(slide, runs(s.head), { x, y: top + 0.9, w: cw, h: 0.6, fontSize: 17, bold: true, color: C.text, align: 'center', valign: 'middle', fit: 'shrink' });
      box(slide, x, top + 1.6, cw, bh, C.tint);
      const body = Array.isArray(s.text) ? s.text : [s.text];
      txt(slide, paras(body, { fontSize: 15, color: C.text2 }, { bullet: Array.isArray(s.text) }), { x: x + 0.2, y: top + 1.8, w: cw - 0.4, h: bh - 0.35, fit: 'shrink' });
    });
  },
  course(slide, sl) {
    header(slide, { ...sl, title: '', lead: null });
    circle(slide, M, 0.82, 0.75, sl.course, { size: 22 });
    txt(slide, sl.courseTitle + (sl.extra ? '  (extra credit)' : ''), { x: M + 1.0, y: 0.8, w: 11, h: 0.8, fontSize: 30, bold: true, color: C.text, valign: 'middle', fit: 'shrink' });
    txt(slide, runs(sl.summary), { x: M, y: 1.72, w: W - 2 * M, h: 0.75, fontSize: 16, color: C.text2 });
    const top = 2.6; const lw = 6.0; const rx = M + lw + 0.4; const rw = W - M - rx;
    box(slide, M, top, lw, BOTTOM - top, C.tint);
    txt(slide, 'The theory', { x: M + 0.25, y: top + 0.2, w: lw - 0.5, h: 0.4, fontSize: 16, bold: true, color: C.violet });
    txt(slide, paras(sl.theory, { fontSize: 15, color: C.text2 }, { bullet: true, gap: 8 }), { x: M + 0.25, y: top + 0.65, w: lw - 0.5, h: BOTTOM - top - 1.3, fit: 'shrink' });
    txt(slide, `Deck sections ${sl.sections.join(', ')}   ·   Simulators: ${sl.sims.length ? sl.sims.join(', ') : 'none'}`, { x: M + 0.25, y: BOTTOM - 0.5, w: lw - 0.5, h: 0.3, fontSize: 11, color: C.muted });
    txt(slide, 'You build', { x: rx, y: top + 0.2, w: rw, h: 0.4, fontSize: 16, bold: true, color: C.violet });
    txt(slide, paras(sl.builds, { fontSize: 14, color: C.text2 }, { bullet: true, gap: 6 }), { x: rx, y: top + 0.65, w: rw, h: 1.95, fit: 'shrink' });
    const py = top + 2.75;
    box(slide, rx, py, rw, BOTTOM - py, C.ink);
    txt(slide, 'Check my work proves', { x: rx + 0.25, y: py + 0.2, w: rw - 0.5, h: 0.4, fontSize: 16, bold: true, color: C.accent });
    txt(slide, runs(sl.proves, { codeColor: C.accent }), { x: rx + 0.25, y: py + 0.65, w: rw - 0.5, h: BOTTOM - py - 0.85, fontSize: 15, color: C.white, fit: 'shrink' });
  },
  matrix(slide, sl) {
    header(slide, sl);
    const courseSlides = deck.sections.flatMap((s) => s.slides).filter((x) => x.kind === 'course').sort((a, b) => a.course - b.course);
    const cols = sl.concepts;
    const hc = { bold: true, fill: { color: C.violetDeep }, color: C.white, align: 'center', fontSize: 11 };
    const head = [{ text: 'Course', options: { ...hc, align: 'left', fontSize: 12 } }, ...cols.map((c) => ({ text: c.label, options: hc }))];
    const body = courseSlides.map((cs, i) => {
      const fill = { color: i % 2 ? C.white : C.tint };
      return [{ text: `${cs.course}. ${cs.courseTitle}`, options: { fill } },
        ...cols.map((c) => ({ text: (cs.tags || []).includes(c.key) ? '●' : '', options: { align: 'center', color: C.violet, fontSize: 14, fill } }))];
    });
    const w = W - 2 * M; const first = 3.3;
    slide.addTable([head, ...body], { x: M, y: TOP(sl), w, colW: [first, ...cols.map(() => (w - first) / cols.length)], fontFace: FONT, fontSize: 12, color: C.text, border: { type: 'solid', pt: 0.5, color: C.line }, margin: 0.05, valign: 'middle', rowH: 0.32 });
  },
};

export const EDITIONS = {
  trainer: { file: 'bootcamp-301-trainer.pptx', label: 'Trainer edition' },
  student: { file: 'bootcamp-301-student.pptx', label: 'Student edition' },
};

/** Speaker notes for one slide in one edition. */
export function noteText(sl, edition) {
  const parts = [sl.notes];
  if (edition === 'trainer' && sl.trainer) parts.push(`TRAINER: ${String(sl.trainer).trim()}`);
  return parts.filter(Boolean).map((x) => String(x).trim()).join('\n\n');
}

async function build(edition) {
  pres = new pptxgen();
  pres.layout = 'LAYOUT_WIDE';
  pres.title = `${deck.meta.title} (${EDITIONS[edition].label.toLowerCase()})`;
  pres.subject = deck.meta.subtitle; pres.author = 'Fuuz'; pres.company = 'Fuuz';
  pres.theme = { headFontFace: FONT, bodyFontFace: FONT };
  pres.defineSlideMaster({ title: 'ART', background: { color: C.ink }, objects: [] });
  pres.defineSlideMaster({
    title: 'CONTENT', background: { color: C.white },
    objects: [
      { image: { data: logo, x: M, y: 7.02, w: LOGO_W, h: LOGO_H } },
      { text: { text: deck.meta.footer, options: { x: M + LOGO_W + 0.25, y: 7.0, w: 5, h: 0.25, fontFace: FONT, fontSize: 10, color: C.muted, margin: 0, valign: 'middle' } } },
    ],
    slideNumber: { x: W - M - 1, y: 7.0, w: 1, h: 0.25, fontFace: FONT, fontSize: 10, color: C.muted, align: 'right', margin: 0 },
  });

  let currentSection = null;
  for (const sl of slides) {
    if (sl.section.id !== currentSection) { currentSection = sl.section.id; pres.addSection({ title: sl.section.title }); }
    const isArt = ['cover', 'closing', 'divider'].includes(sl.kind);
    const slide = pres.addSlide({ masterName: isArt ? 'ART' : 'CONTENT', sectionTitle: sl.section.title });
    const fn = render[sl.kind];
    if (!fn) throw new Error(`slide ${sl.n}: unknown kind ${sl.kind}`);
    await fn(slide, sl);
    const notes = noteText(sl, edition);
    if (notes) slide.addNotes(notes);
  }
  mkdirSync(join(DECK_DIR, 'dist'), { recursive: true });
  const out = join(DECK_DIR, 'dist', EDITIONS[edition].file);
  await pres.writeFile({ fileName: out });
  console.log(`${EDITIONS[edition].label}: ${slides.length} slides -> ${out}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  for (const edition of Object.keys(EDITIONS)) await build(edition);
}
