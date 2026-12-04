// node course.mjs  ->  ../dist/lms/courses.json: every course in courses.yaml and the learning path, as data.
// Each deck section becomes a chapter: a content lesson carrying the section's study guide PDF (section-pdfs.mjs),
// then its quiz (quizzes.yaml). `hands-on` is the chapter that sends learners to the Bootcamp 301 app.
// Also writes ../dist/lms/upload-playwright.js, which creates what is missing on lms.fuuz.com, as drafts.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from '../node_modules/yaml/dist/index.js';
import { readDeck, DECK_DIR } from '../lib/deck.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const quizzes = YAML.parse(readFileSync(join(here, 'quizzes.yaml'), 'utf8'));
export const plan = YAML.parse(readFileSync(join(here, 'courses.yaml'), 'utf8'));
const deck = readDeck();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plain = (s) => String(s || '').replace(/[`*]/g, '').replace(/\s*\n\s*/g, ' ').trim();
const p = (s) => `<p>${esc(s)}</p>`;
const LANDING = '/bootcamp301/bootcampLanding';
export const coverName = (c) => c.cover || `lms-${c.key}`;

function quizLesson(id, title) {
  return {
    type: 'quiz',
    title: `Quiz: ${title}`,
    thresholdScore: plan.passMark,
    attemptsLimit: null,
    quizCooldownInHours: null,
    questions: quizzes[id].map((q, i) => ({
      type: q.type === 'single' ? 'single_choice' : 'multiple_choice',
      title: q.question,
      displayOrder: i + 1,
      options: q.options.map((o, j) => ({ optionText: o.text, displayOrder: j + 1, isCorrect: !!o.correct })),
    })),
  };
}

function sectionChapter(s) {
  const numbered = s.number >= 1 && s.number <= 10;
  const title = s.id === '11-appendix' ? 'Appendix: glossary and where to find things' : numbered ? `${s.number}. ${s.title}` : s.title;
  const intro = s.id === '00-welcome'
    ? [p('Start here. This chapter explains how Bootcamp 301 works: what you will be able to do, the two ways to take it, how each hands-on course runs, and the order to take the courses in.'),
       p('Read the slides below one by one. The text under each slide is its narration: read it, because the quizzes ask about it.')]
    : s.id === '11-appendix'
      ? [p(plain(s.notes) || plain(s.lead)), p('Reference only: there is no quiz for this chapter.')]
      : [p(plain(s.lead)), p('Read the slides below one by one, with the narration under each, then take the quiz.')];
  const lessons = [{
    type: 'content',
    title: s.id === '11-appendix' ? 'Glossary and Fuuz pages' : s.title,
    intro: intro.join(''),
    files: [{ path: `lms/${s.id}.pdf`, name: `Bootcamp 301 - ${s.title}.pdf`, mode: 'preview' }],
  }];
  if (s.id === '00-welcome') {
    lessons[0].files.push({ path: 'bootcamp-301-study-guide.pdf', name: 'Bootcamp 301 study guide (all sections).pdf', mode: 'download' });
    lessons[0].intro += p('The whole deck is also attached below as one study guide PDF, if you prefer to read it offline.');
  }
  if (quizzes[s.id]) lessons.push(quizLesson(s.id, s.title));
  return { id: s.id, title, lessons };
}

function handsOnChapter(course) {
  const welcome = course.sections.includes('00-welcome') ? 'the Welcome chapter' : 'the Welcome chapter of Part 1';
  return {
    id: 'hands-on',
    title: 'Next: the hands-on courses',
    lessons: [{
      type: 'content',
      title: 'Start the Bootcamp 301 courses in Fuuz',
      intro: [
        p('You have the theory. The practice is in the Bootcamp 301 app in your Fuuz tenant: twelve courses, each a working integration on simulated plant equipment, each with a Check my work button that judges what your build actually did.'),
        `<p><strong>Where to start.</strong> In your Fuuz tenant, open the <strong>Bootcamp 301</strong> menu and go to the landing page (path <code>${LANDING}</code>). You need the Bootcamp 301 Learner role; ask your administrator if the menu is missing.</p>`,
        p('On the landing page, check that the gateway, the simulator packages and their devices read Ready before you start a course that needs them. Your progress is saved step by step, so you can stop and pick up where you left off.'),
        p(`Take the courses in the order of the plan in ${welcome}, not by number. Before each course, reread its slide in chapter 9, The course map: it names the theory the course uses, what you will build and what Check my work proves. The matrix at the start of that chapter shows which course exercises which idea.`),
        p('Two courses affect anyone who shares your gateway: course 5 writes to the shared ControlLogix simulator, and course 9 cuts the gateway\'s internet link. Tell them before you start either one. Course 12, EDI mapping, is extra credit: take it after course 6.'),
      ].join(''),
      files: [],
    }],
  };
}

const sectionsById = Object.fromEntries(deck.sections.map((s) => [s.id, s]));
const pathKeys = plan.path.courses;
const courses = plan.courses.map((c) => {
  const part = pathKeys.indexOf(c.key);
  const chapters = c.sections.map((id) => {
    if (id === 'hands-on') return handsOnChapter(c);
    if (!sectionsById[id]) throw new Error(`${c.key}: no deck section ${id}`);
    return sectionChapter(sectionsById[id]);
  });
  const description = [
    p(c.summary),
    p('Each chapter is one section of the Bootcamp 301 deck. Read it slide by slide: under every slide is the narration a trainer would give in a live class. Then take the short quiz, which is answerable from the slides and narration alone. The practice is in the Bootcamp 301 app in Fuuz, where each course is a working integration on simulated plant equipment.'),
    part >= 0 ? p(`Part ${part + 1} of ${pathKeys.length} of the ${plan.path.title}.`) : '',
  ].join('');
  return {
    key: c.key, title: c.title, category: plan.category, language: 'en', hasCertificate: true,
    cover: `art/${coverName(c)}.png`, description, learningOutcomes: c.learningOutcomes, chapters,
  };
});
for (const k of pathKeys) if (!courses.some((c) => c.key === k)) throw new Error(`path course ${k} is not in courses`);
const path = {
  title: plan.path.title, language: 'en', cover: `art/${coverName({ key: 'path' })}.png`,
  description: plan.path.description.join('\n\n'), // the LMS shows path descriptions as plain text
  sequenceEnabled: !!plan.path.sequenceEnabled, includesCertificate: !!plan.path.includesCertificate, courses: pathKeys,
};

const out = join(DECK_DIR, 'dist', 'lms'); mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'courses.json'), JSON.stringify({ courses, path }, null, 2));
for (const c of courses) {
  const lessons = c.chapters.flatMap((ch) => ch.lessons);
  console.log(`${c.title}: ${c.chapters.length} chapters, ${lessons.length} lessons, ${lessons.filter((l) => l.type === 'quiz').length} quizzes, ${lessons.flatMap((l) => l.questions || []).length} questions`);
}
console.log(`${path.title}: ${path.courses.join(' -> ')}`);

// The Playwright uploader, with this checkout's dist path and every file it may attach filled in.
const files = [...new Set(['lms/courses.json', ...courses.map((c) => c.cover), path.cover,
  ...courses.flatMap((c) => c.chapters.flatMap((ch) => ch.lessons.flatMap((l) => (l.files || []).map((f) => f.path))))])];
const tpl = readFileSync(join(here, 'upload-playwright.template.js'), 'utf8');
writeFileSync(join(out, 'upload-playwright.js'), tpl
  .replaceAll('__DIST__', join(DECK_DIR, 'dist').split('\\').join('/'))
  .replace('__FILES__', JSON.stringify(files)));
