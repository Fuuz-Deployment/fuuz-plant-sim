// Reads the Bootcamp 301 deck source: deck.yaml (order and cover), sections/*.yaml (slides), diagrams/*.svg, and the
// course overviews in ../paths (course slides take their title and summary from there, so the deck follows the course).
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

export const DECK_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const BOOTCAMP_DIR = join(DECK_DIR, '..');
export const PATHS_DIR = join(BOOTCAMP_DIR, 'paths');
export const DIAGRAM_DIR = join(DECK_DIR, 'diagrams');

export const KINDS = ['cover', 'cards', 'diagram', 'table', 'statement', 'steps', 'course', 'matrix', 'closing'];

/** Front matter of paths/<nn>-<course>/00-overview.md, by course number. */
export function readCourses() {
  const out = {};
  for (const dir of readdirSync(PATHS_DIR).sort()) {
    const file = join(PATHS_DIR, dir, '00-overview.md');
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!m) continue;
    const fm = YAML.parse(m[1]);
    out[fm.number] = { ...fm, dir, body: text.slice(m[0].length) };
  }
  return out;
}

/** The whole deck: { meta, sections: [{ id, number, title, lead, slides: [...] }] }. */
export function readDeck() {
  const meta = YAML.parse(readFileSync(join(DECK_DIR, 'deck.yaml'), 'utf8'));
  const courses = readCourses();
  const sections = meta.sections.map((id, i) => {
    const s = YAML.parse(readFileSync(join(DECK_DIR, 'sections', `${id}.yaml`), 'utf8'));
    return { id, number: i, ...s, slides: (s.slides || []).map((sl) => ({ ...sl })) };
  });
  for (const s of sections) {
    for (const sl of s.slides) {
      if (sl.kind === 'course') {
        const c = courses[sl.course];
        if (!c) throw new Error(`course ${sl.course} has no paths/*/00-overview.md`);
        sl.courseTitle = String(c.courseTitle).replace(/^Extra credit: /, '');
        sl.summary = c.summary;
        sl.sims = c.sims || [];
        sl.extra = /^Extra credit/.test(c.courseTitle);
        if (!sl.title) sl.title = `${sl.course}. ${sl.courseTitle}`;
      }
    }
  }
  return { meta, sections, courses };
}

/** Every slide in order, with its section and 1-based number (dividers included, as the builder adds them). */
export function flatSlides(deck) {
  const out = [];
  for (const s of deck.sections) {
    if (s.divider !== false) out.push({ kind: 'divider', section: s, title: s.title, lead: s.lead, notes: s.notes, trainer: s.trainer });
    for (const sl of s.slides) out.push({ ...sl, section: s });
  }
  return out.map((sl, i) => ({ ...sl, n: i + 1 }));
}

/** Inline Markdown subset used in the YAML: **bold** and `code`. Returns [{ text, bold?, code? }]. */
export function inlineRuns(text) {
  const runs = [];
  const re = /(\*\*([^*]+)\*\*|`([^`]+)`)/g;
  let last = 0; let m;
  const s = String(text ?? '');
  while ((m = re.exec(s))) {
    if (m.index > last) runs.push({ text: s.slice(last, m.index) });
    if (m[2] !== undefined) runs.push({ text: m[2], bold: true });
    else runs.push({ text: m[3], code: true });
    last = m.index + m[0].length;
  }
  if (last < s.length) runs.push({ text: s.slice(last) });
  return runs;
}

/** Every `code` identifier in a slide's visible text (for the tests). */
export function codeTerms(slide) {
  const out = new Set();
  const walk = (v) => {
    if (typeof v === 'string') { for (const r of inlineRuns(v)) if (r.code) out.add(r.text); }
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (k !== 'notes' && k !== 'section') walk(x);
  };
  walk(slide);
  return [...out];
}

/** width/height of an SVG from its viewBox. */
export function svgSize(svg) {
  const m = /viewBox="\s*[\d.-]+\s+[\d.-]+\s+([\d.]+)\s+([\d.]+)\s*"/.exec(svg);
  if (!m) throw new Error('svg without viewBox');
  return { w: Number(m[1]), h: Number(m[2]) };
}

/** A diagram's SVG with the shared brand style (diagrams/_style.svgfrag) put in place of its <!--style--> marker. */
export function loadDiagram(name) {
  const svg = readFileSync(join(DIAGRAM_DIR, `${name}.svg`), 'utf8');
  return svg.replace('<!--style-->', readFileSync(join(DIAGRAM_DIR, '_style.svgfrag'), 'utf8'));
}
