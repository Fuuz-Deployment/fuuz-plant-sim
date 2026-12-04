// node --test quizzes.test.mjs: the quizzes match the deck's sections and are well formed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from '../node_modules/yaml/dist/index.js';
import { readDeck } from '../lib/deck.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const quizzes = YAML.parse(readFileSync(join(here, 'quizzes.yaml'), 'utf8'));
const deck = readDeck();

test('every section but the appendix has a quiz, and no quiz is for an unknown section', () => {
  const ids = deck.sections.map((s) => s.id).filter((id) => id !== '11-appendix');
  assert.deepEqual(Object.keys(quizzes).sort(), ids.sort());
});

test('each quiz has 3 to 5 well-formed questions', () => {
  for (const [id, qs] of Object.entries(quizzes)) {
    assert.ok(qs.length >= 3 && qs.length <= 5, `${id}: ${qs.length} questions`);
    for (const q of qs) {
      const where = `${id}: ${q.question}`;
      assert.ok(['single', 'multiple'].includes(q.type), `${where}: type ${q.type}`);
      assert.ok(q.options.length >= 3, `${where}: fewer than 3 options`);
      const right = q.options.filter((o) => o.correct).length;
      if (q.type === 'single') assert.equal(right, 1, `${where}: single needs exactly one correct option`);
      else assert.ok(right >= 2 && right < q.options.length, `${where}: multiple needs 2+ correct and 1+ wrong`);
      assert.equal(new Set(q.options.map((o) => o.text)).size, q.options.length, `${where}: duplicate option`);
    }
  }
});

test('American English and no trainer talk in the questions', () => {
  const text = JSON.stringify(quizzes);
  for (const w of [/colour/i, /behaviour/i, /organis/i, /recognis/i, /centre/i, /\bprogramme\b/i, /catalogue/i]) assert.ok(!w.test(text), String(w));
  assert.ok(!/\btrainer cue/i.test(text));
});
