// node course.mjs  ->  ../dist/lms/course.json, the whole LMS course as data: course fields, one chapter per deck
// section (a content lesson carrying the section's study guide PDF, then its quiz), a chapter that sends learners to
// the hands-on courses, and the appendix as reference. upload-in-browser.js creates it on lms.fuuz.com from this file.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from '../node_modules/yaml/dist/index.js';
import { readDeck, DECK_DIR } from '../lib/deck.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const quizzes = YAML.parse(readFileSync(join(here, 'quizzes.yaml'), 'utf8'));
const deck = readDeck();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plain = (s) => String(s || '').replace(/[`*]/g, '').replace(/\s*\n\s*/g, ' ').trim();
const p = (s) => `<p>${esc(s)}</p>`;

export const COURSE_TITLE = 'Bootcamp 301: Bridging OT and IT with Fuuz';
const LANDING = '/bootcamp301/bootcampLanding';
const PASS = 75; // the score to pass each quiz, as on the other Fuuz courses (75 to 80)

const course = {
  title: COURSE_TITLE,
  category: 'Fuuz Platform',
  language: 'en',
  status: 'draft',
  hasCertificate: true,
  cover: 'art/lms-cover.png',
  description: [
    p('The theory behind the twelve hands-on Bootcamp 301 courses: how and why Fuuz joins the plant floor (OT) to the business systems and people (IT) that depend on it.'),
    p('Each chapter is one section of the Bootcamp 301 deck. Read it slide by slide: under every slide is the narration a trainer would give in a live class. Then take the short quiz, which is answerable from the slides and narration alone. The practice is in the Bootcamp 301 app in Fuuz, where each course is a working integration on simulated plant equipment.'),
  ].join(''),
  learningOutcomes: [
    'Explain where Fuuz sits between OT and IT, and why a hub beats point-to-point links',
    'Choose between device functions and subscriptions, System and Integration flows, and cloud or gateway calls',
    'Write back to a PLC safely and keep data through an outage with store and forward',
    'Add context to plant data with the ISA-95 hierarchy, a unified namespace, data models and tested mappings',
    'Close the loop between the ERP and the floor, and work safely with Claude over MCP',
  ],
};

function quizLesson(id, title) {
  return {
    type: 'quiz',
    title: `Quiz: ${title}`,
    thresholdScore: PASS,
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

const chapters = [];
for (const s of deck.sections) {
  const n = s.number;
  const numbered = n >= 1 && n <= 10;
  const title = s.id === '11-appendix' ? 'Appendix: glossary and where to find things' : numbered ? `${n}. ${s.title}` : s.title;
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
  chapters.push({ id: s.id, title, lessons });
  if (s.id === '10-wrap-up') {
    chapters.push({
      id: 'hands-on',
      title: 'Next: the hands-on courses',
      lessons: [{
        type: 'content',
        title: 'Start the Bootcamp 301 courses in Fuuz',
        intro: [
          p('You have the theory. The practice is in the Bootcamp 301 app in your Fuuz tenant: twelve courses, each a working integration on simulated plant equipment, each with a Check my work button that judges what your build actually did.'),
          '<p><strong>Where to start.</strong> In your Fuuz tenant, open the <strong>Bootcamp 301</strong> menu and go to the landing page (path <code>' + LANDING + '</code>). You need the Bootcamp 301 Learner role; ask your administrator if the menu is missing.</p>',
          p('On the landing page, check that the gateway, the simulator packages and their devices read Ready before you start a course that needs them. Your progress is saved step by step, so you can stop and pick up where you left off.'),
          p('Take the courses in the order of the plan in the Welcome chapter, not by number. Before each course, reread its slide in chapter 9, The course map: it names the theory the course uses, what you will build and what Check my work proves. The matrix at the start of that chapter shows which course exercises which idea.'),
          p('Two courses affect anyone who shares your gateway: course 5 writes to the shared ControlLogix simulator, and course 9 cuts the gateway\'s internet link. Tell them before you start either one. Course 12, EDI mapping, is extra credit: take it after course 6.'),
        ].join(''),
        files: [],
      }],
    });
  }
}

const out = join(DECK_DIR, 'dist', 'lms'); mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'course.json'), JSON.stringify({ course, chapters }, null, 2));
const lessons = chapters.flatMap((c) => c.lessons);
console.log(`${COURSE_TITLE}: ${chapters.length} chapters, ${lessons.length} lessons (${lessons.filter((l) => l.type === 'quiz').length} quizzes, ${lessons.flatMap((l) => l.questions || []).length} questions) -> ${join(out, 'course.json')}`);

// The Playwright uploader, with this checkout's dist path and the section PDFs filled in.
const tpl = readFileSync(join(here, 'upload-playwright.template.js'), 'utf8');
writeFileSync(join(out, 'upload-playwright.js'), tpl
  .replaceAll('__DIST__', join(DECK_DIR, 'dist').split('\\').join('/'))
  .replace('__PDFS__', deck.sections.map((s) => `${s.id}.pdf`).join(',')));
