// Checks the deck source: run with `npm test` in this folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readDeck, flatSlides, codeTerms, KINDS, DIAGRAM_DIR, BOOTCAMP_DIR, DECK_DIR } from '../lib/deck.mjs';
import { appSlides } from '../scripts/app-slides.mjs';

const deck = readDeck();
const slides = flatSlides(deck);
const matrix = deck.sections.flatMap((s) => s.slides).find((s) => s.kind === 'matrix');
const conceptKeys = new Set(matrix.concepts.map((c) => c.key));

test('every slide has a known kind and speaker notes', () => {
  for (const s of slides) {
    if (s.kind === 'divider') continue;
    assert.ok(KINDS.includes(s.kind), `slide ${s.n}: unknown kind ${s.kind}`);
    assert.ok(String(s.notes || '').trim(), `slide ${s.n} (${s.title}) has no notes`);
  }
});

test('every diagram exists and is UTF-8 without replacement characters', () => {
  for (const s of slides.filter((x) => x.diagram)) {
    const f = join(DIAGRAM_DIR, `${s.diagram}.svg`);
    assert.ok(existsSync(f), `slide ${s.n}: missing diagram ${s.diagram}`);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(f));
    assert.ok(!text.includes('\uFFFD'), `${s.diagram}.svg has a replacement character`);
  }
});

test('courses 1 to 12 each have one slide with valid tags and sections', () => {
  const course = slides.filter((s) => s.kind === 'course');
  assert.deepEqual(course.map((s) => s.course).sort((a, b) => a - b), [...Array(12)].map((_, i) => i + 1));
  const sectionNumbers = new Set(deck.sections.map((s) => s.number));
  for (const s of course) {
    assert.ok(s.tags?.length, `course ${s.course} has no tags`);
    for (const t of s.tags) assert.ok(conceptKeys.has(t), `course ${s.course}: unknown tag ${t}`);
    for (const n of s.sections || []) assert.ok(sectionNumbers.has(n), `course ${s.course}: no section ${n}`);
    for (const k of ['theory', 'builds', 'proves']) assert.ok(s[k]?.length, `course ${s.course} has no ${k}`);
  }
});

// Every `code` term on a slide must exist somewhere in the bootcamp's own source (not the deck),
// so a renamed flow, device or model breaks this test instead of the slide quietly going stale.
function corpus() {
  let text = '';
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (['node_modules', 'dist', 'deck', 'shots', '.git'].includes(name)) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(json|md|mjs|js|cjs|yaml|yml|ts|tsx|jsonata|txt|edi|x12)$/i.test(name)) text += readFileSync(p, 'utf8') + '\n';
    }
  };
  walk(BOOTCAMP_DIR);
  walk(join(BOOTCAMP_DIR, '..', '..')); // the sims tree, for simulator node names and topics
  return text;
}

test('code identifiers on slides exist in the bootcamp source', () => {
  const text = corpus();
  const missing = [];
  for (const s of slides) {
    for (const term of codeTerms(s)) {
      const probe = term.replace(/[/.…#]+$/, '').replace(/\/<.*$/, '');
      if (probe.length < 3) continue;
      if (!text.includes(probe)) missing.push(`slide ${s.n}: ${term}`);
    }
  }
  assert.deepEqual(missing, []);
});

// The deck serves a live class and learners on their own. `notes` is the narration both read, so it must not speak to
// a trainer; trainer cues go in `trainer` and reach only the trainer edition.
const TRAINER_VOICE = /\b(the room|students?|point (out|students)|ask the room|ask each|spend time here|walk it|the trainer runs)\b/i;

test('narration speaks to the learner; trainer cues stay in trainer', () => {
  for (const s of slides) {
    assert.ok(!TRAINER_VOICE.test(String(s.notes || '')), `slide ${s.n} (${s.title}): notes sound like a trainer cue; move it to trainer`);
  }
});

test('the student edition carries no trainer cues; the trainer edition carries them all', async () => {
  const { noteText } = await import('../build-deck.mjs');
  const withCues = slides.filter((s) => s.trainer);
  assert.ok(withCues.length >= 10, 'expected trainer cues on the live-class slides');
  for (const s of slides) {
    const student = noteText(s, 'student');
    assert.ok(!/TRAINER:/.test(student), `slide ${s.n}: trainer cue in the student edition`);
    assert.equal(student, String(s.notes || '').trim());
    if (s.trainer) assert.ok(noteText(s, 'trainer').includes(String(s.trainer).trim()), `slide ${s.n}: cue missing from trainer edition`);
  }
});

// Learners on their own have only the slide and its narration, so the narration has to explain the slide, not hint at it.
test('every slide has enough narration to study it alone', () => {
  const words = (t) => String(t || '').split(/\s+/).filter(Boolean).length;
  for (const s of slides) {
    const min = ['divider', 'cover', 'closing'].includes(s.kind) ? 25 : 45;
    assert.ok(words(s.notes) >= min, `slide ${s.n} (${s.title || s.courseTitle}): ${words(s.notes)} words of narration, want ${min}+`);
  }
});

test('the Slides screen export (../slides) matches the deck: run npm run app-slides after changing a slide', () => {
  const file = join(BOOTCAMP_DIR, 'slides', 'slides.json');
  assert.ok(existsSync(file), 'no ../slides/slides.json: npm run app-slides');
  const shipped = JSON.parse(readFileSync(file, 'utf8')).slides;
  const now = appSlides(deck);
  assert.equal(shipped.length, now.length, 'slide count changed: npm run app-slides');
  now.forEach((s, i) => {
    const o = shipped[i];
    assert.equal(o.source, s.source, `slide ${s.number} (${s.title}) looks different now: npm run app-slides`);
    assert.deepEqual(o, s, `slide ${s.number} (${s.title}): its title or notes changed: npm run app-slides`);
    assert.ok(existsSync(join(BOOTCAMP_DIR, 'slides', s.image)), `missing ../slides/${s.image}`);
  });
});
