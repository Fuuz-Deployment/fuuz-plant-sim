#!/usr/bin/env node
/*
 * build.mjs: the Fuuz records of Bootcamp 301, from config.json, paths/ (the courses) and src/.
 *
 *   node build.mjs      writes dist/fuuz-bootcamp.json and shots/MANIFEST.md (deterministic: same sources, same bytes)
 *
 *   moduleGroups / modules    fuuzBootcamp / bootcamp301
 *   dataModels                BootcampCourse, BootcampStep, BootcampProgress, BootcampEvidence (src/models.mjs)
 *   flows                     bootcampCheck, bootcampRecord, bootcampSeed (carries the course content), bootcampSlideSeed
 *                             (carries the theory deck from slides/), bootcampApi (src/flows.mjs)
 *   screens + routes          Bootcamp 301 (landing), Bootcamp 301 Course (viewer) and Bootcamp 301 Slides: canvas screens showing one HTML page,
 *                             src/page/*, through the screen bridge of ../lib/canvas-page.mjs (build.mfgx runs no
 *                             React sandbox screens); the config in the page says which view a screen opens on
 *   role, policy, group       Bootcamp 301 Learner, its menu, what it may open, run and read
 *   content                   the courses and steps (also what bootcampSeed writes), contentVersion = hash of paths/
 *   checks                    every check id with its kind and title (for the README and the tests)
 *   learner                   every record a learner creates by hand (config.json learner[])
 *
 * Screenshots: a step's `screenshot` path (shots/<course>/<nn>-<step>.png) is embedded as a data URI in the step when
 * the file exists; shots/MANIFEST.md lists every screenshot still to capture.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCourses, shotManifest } from './lib/content.mjs';
import { CHECKS, cfg } from './src/checks.mjs';
import { allFlows, MARKS } from './src/flows.mjs';
import { MODELS } from './src/models.mjs';
import { PAGES, DEEP_LINK } from './src/pages.mjs';
import { canvasPageDesign, pageHtml } from '../lib/canvas-page.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = p => fs.readFileSync(path.join(HERE, p), 'utf8').replace(/\r\n/g, '\n');
const IMAGE_BUDGET = 6 * 1024 * 1024;
const SLIDE_BUDGET = 6 * 1024 * 1024;

/* the courses from paths/, validated against the checks, the pages and the config */
export function content() {
  const courses = loadCourses(path.join(HERE, 'paths'));
  const errors = [];
  const ids = new Set();
  for (const c of courses) {
    if (!c.id || !CHECKS[`${c.id}.prereqs`]) { errors.push(`${c.folder}: course id ${c.id} has no ${c.id}.prereqs check`); }
    if (ids.has(c.id)) { errors.push(`${c.folder}: duplicate course id ${c.id}`); }
    ids.add(c.id);
    if (!c.title || !c.summary) { errors.push(`${c.folder}: courseTitle and summary are required`); }
    for (const s of c.steps) {
      const where = s.file;
      if (!s.title) { errors.push(`${where}: no title`); }
      if (typeof s.minutes !== 'number') { errors.push(`${where}: minutes must be a number`); }
      if (!s.check || !CHECKS[s.check]) { errors.push(`${where}: unknown check ${s.check}`); }
      if (s.page !== undefined) {
        const pg = PAGES[s.page];
        if (!pg) { errors.push(`${where}: unknown page ${s.page}`); }
        else {
          if (!DEEP_LINK.test(String(s.deepLink)) || String(s.deepLink).split('?')[0] !== pg.path) { errors.push(`${where}: deepLink ${s.deepLink} does not match page ${s.page} (${pg.path})`); }
          if (s.routeConfirmed !== pg.confirmed) { errors.push(`${where}: routeConfirmed must be ${pg.confirmed} (src/pages.mjs)`); }
        }
      } else if (s.deepLink !== undefined) { errors.push(`${where}: deepLink without page`); }
      if (s.screenshot && !/^shots\/\d{2}-[a-z0-9-]+\/\d{2}-[a-z0-9-]+\.png$/.test(s.screenshot)) { errors.push(`${where}: screenshot must be shots/<course folder>/<nn>-<step>.png`); }
      if (s.screenshot && s.screenshot !== `shots/${c.folder}/${path.basename(s.file, '.md')}.png`) { errors.push(`${where}: screenshot path must be shots/${c.folder}/${path.basename(s.file, '.md')}.png`); }
      if (s.screenshot && !(s.shot && s.shot.show)) { errors.push(`${where}: a screenshot needs shot.show (what is on screen)`); }
      for (const a of s.actions) { if (!MARKS.includes(a)) { errors.push(`${where}: unknown action ${a}`); } }
    }
    const last = c.steps[c.steps.length - 1];
    if (!c.steps.some(s => s.key === 'check-my-work' && s.check === `${c.id}.all`)) { errors.push(`${c.folder}: needs a check-my-work step with check ${c.id}.all`); }
    if (!c.steps.some(s => s.key === 'prerequisites' && s.check === `${c.id}.prereqs`)) { errors.push(`${c.folder}: needs a prerequisites step with check ${c.id}.prereqs`); }
    if (!last || last.key !== 'wrap-up') { errors.push(`${c.folder}: the last step must be wrap-up`); }
  }
  if (errors.length) { throw new Error('paths/ has problems:\n  ' + errors.join('\n  ')); }

  let imageBytes = 0;
  const image = file => {
    if (!file) { return null; }
    const abs = path.join(HERE, file);
    if (!fs.existsSync(abs)) { return null; }
    const b = fs.readFileSync(abs);
    imageBytes += b.length;
    return `data:image/png;base64,${b.toString('base64')}`;
  };
  const stepRows = courses.flatMap(c => c.steps.map(s => ({ id: s.id, courseId: s.courseId, key: s.key, number: s.number, title: s.title, minutes: s.minutes,
    page: s.page || null, deepLink: s.deepLink || null, routeConfirmed: s.page ? !!s.routeConfirmed : null, screenshot: s.screenshot || null,
    image: image(s.screenshot), shot: s.shot, checkId: s.check, checkKind: CHECKS[s.check].kind, actions: s.actions, nameIt: s.nameIt, markdown: s.markdown, html: s.html })));
  /* what the seed writes: the courses and the step rows as stored (rendered HTML and screenshots included), so a renderer
     fix or a new screenshot changes the version and the landing page loads the content again */
  const version = crypto.createHash('sha256').update(JSON.stringify([courses.map(c => ({ ...c, steps: undefined })), stepRows])).digest('hex').slice(0, 12);
  const courseRows = courses.map(c => ({ id: c.id, number: c.number, title: c.title, summary: c.summary, minutes: c.minutes, folder: c.folder,
    sims: c.sims, packages: c.packages, prereqs: c.prereqs, stepCount: c.steps.length, contentVersion: version }));
  if (imageBytes > IMAGE_BUDGET) { throw new Error(`shots/: ${imageBytes} bytes of PNG embedded; keep it under ${IMAGE_BUDGET} (crop or quantize the screenshots)`); }
  return { version, courses, courseRows, stepRows, imageBytes };
}

/* the theory deck for the Slides screen: slides/slides.json and its images, exported from deck/ (npm run app-slides there).
   deck version = hash of the rows as stored, so a new export makes the Slides screen load the deck again */
export function deck() {
  const dir = path.join(HERE, 'slides');
  const meta = JSON.parse(read('slides/slides.json'));
  let bytes = 0;
  const rows = meta.slides.map(s => {
    const b = fs.readFileSync(path.join(dir, s.image));
    bytes += b.length;
    return { id: `s${String(s.number).padStart(2, '0')}`, number: s.number, sectionId: s.sectionId, sectionNumber: s.sectionNumber, sectionTitle: s.sectionTitle,
      kind: s.kind, title: s.title, notes: s.notes, trainer: s.trainer || null, image: `data:image/webp;base64,${b.toString('base64')}`, source: s.source };
  });
  rows.forEach((r, i) => { if (r.number !== i + 1) { throw new Error(`slides/slides.json: slide ${i + 1} is numbered ${r.number}`); } });
  if (bytes > SLIDE_BUDGET) { throw new Error(`slides/: ${bytes} bytes of images; keep it under ${SLIDE_BUDGET}`); }
  const version = crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 12);
  return { version, rows: rows.map(r => ({ ...r, deckVersion: version })), bytes };
}

/* the page of a screen (src/page/page.js + page.css, the screen bridge of lib/canvas-page.mjs); view says which view
   it opens on (the course viewer opens the course in ?course=<id>&step=<key>, else the landing view) */
export function screenPage(view) {
  /* the Slides screen has its own script and adds its own styles to the shared ones */
  const slides = view === 'slides';
  const js = read(`src/page/${slides ? 'slides' : 'page'}.js`), css = read('src/page/page.css') + (slides ? '\n' + read('src/page/slides.css') : '');
  if (/\bquery\s+[A-Z]\w*\s*[({]|mutation\s+[A-Z]/.test(js)) { throw new Error('src/page/page.js: GraphQL in the page (go through bootcampApi)'); }
  const config = { tenantUrl: cfg.tenant.url, startView: view, roleName: cfg.role.name, landingPath: cfg.screens.landing.route.path, viewerPath: cfg.screens.viewer.route.path,
    slidesPath: cfg.screens.slides.route.path, ...(view === 'slides' ? { takeOverMinutes: cfg.slideSession.takeOverMinutes } : {}) };
  return pageHtml({ title: view === 'slides' ? 'Bootcamp 301 Slides' : 'Bootcamp 301', css, js, config, configVar: '__BC__', prefix: 'bc' });
}
export const screenDesign = (key, view) => canvasPageDesign({ prefix: 'bc', title: cfg.screens[key].name, html: screenPage(view), apiFlow: cfg.flows.api });

/* role, its menu, the policy and how they join */
export function access() {
  const L = cfg.screens.landing, V = cfg.screens.viewer, SL = cfg.screens.slides;
  const labels = cfg.simPackages.find(p => p.key === 'labels');
  const role = { id: cfg.role.id, name: cfg.role.name, description: cfg.role.description,
    menu: { items: [{ text: 'Bootcamp 301', type: 'group', icon: 'graduation-cap', children: [
      { text: 'Courses', link: L.route.path, icon: 'graduation-cap' },
      { text: 'Course viewer', link: V.route.path, icon: 'book-open' },
      { text: 'Slides', link: SL.route.path, icon: 'images' },
      { text: 'Label Designs', link: PAGES.labelDesigns.path, icon: 'tag' }
    ] }] } };
  const flowRes = Object.values(cfg.flows).map(id => `orchestration:dataFlow:${id}`);
  const policy = { id: cfg.policy.id, name: cfg.policy.name, description: cfg.policy.description, policy: { statements: [
    { effect: 'allow', actions: ['screen:*'], resources: [`screen:${L.id}`, `screen:${V.id}`, `screen:${SL.id}`, ...(labels.screens || []).map(s => `screen:${s}`)], rules: [] },
    { effect: 'allow', actions: ['orchestration:executeFlow'], resources: flowRes, rules: [] },
    /* the checks read the gateway, devices, flows, channels, connections, mappings, label designs and packages */
    { effect: 'allow', actions: ['graphql:query'], resources: ['graphql:*:*:*'], rules: [] },
    { effect: 'allow', actions: ['graphql:create', 'graphql:update'], resources: [`graphql:${cfg.moduleGroup.id}:${cfg.module}:*`], rules: [] },
    { effect: 'allow', actions: ['websocket:*'], resources: ['websocket:deviceSubscription:*'], rules: [] }
  ] } };
  const group = { id: cfg.policyGroup.id, name: cfg.policyGroup.name, description: cfg.policyGroup.description };
  return { role, policy, group,
    groupPolicy: { id: `${group.id}.${policy.id}`, accessControlPolicyGroupId: group.id, accessControlPolicyId: policy.id },
    roleGroup: { id: `${role.id}.${group.id}`, roleId: role.id, accessControlPolicyGroupId: group.id } };
}

export function build() {
  const c = content(), d = deck();
  const screen = (key, view) => {
    const S = cfg.screens[key];
    return { id: S.id, name: S.name, description: S.description, active: true, moduleId: cfg.module, edgeScreen: false, forceFullscreen: false, isWidget: false,
      version: { description: `${cfg.package.version}: ${S.description}`, design: screenDesign(key, view) },
      flowIds: [cfg.flows.api] };
  };
  const route = key => { const S = cfg.screens[key]; return { id: S.route.id, title: S.route.title, path: S.route.path, moduleId: cfg.module, screenId: S.id, isMenuAccessible: true, submenu: '', isFullscreen: false }; };
  return {
    $comment: 'Generated by sims/fuuz/bootcamp/build.mjs. Do not edit; change config.json, paths/ or src/ and rebuild.',
    package: { id: cfg.package.id, version: cfg.package.version },
    tenant: cfg.tenant,
    contentVersion: c.version,
    deckVersion: d.version,
    moduleGroups: [{ id: cfg.moduleGroup.id, name: cfg.moduleGroup.name, icon: cfg.moduleGroup.icon, description: cfg.moduleGroup.description }],
    modules: [{ id: cfg.module, name: cfg.moduleName, description: 'Bootcamp 301: integration courses on the plant simulators, their checks and the learners\' progress.', moduleGroupId: cfg.moduleGroup.id }],
    dataModels: MODELS,
    flows: allFlows(c, d),
    screens: [screen('landing', 'landing'), screen('viewer', 'course'), screen('slides', 'slides')],
    routes: [route('landing'), route('viewer'), route('slides')],
    access: access(),
    courses: c.courses.map(x => ({ id: x.id, number: x.number, title: x.title, folder: x.folder, minutes: x.minutes, sims: x.sims, packages: x.packages,
      steps: x.steps.map(s => ({ id: s.id, title: s.title, check: s.check, deepLink: s.deepLink || null, routeConfirmed: s.page ? !!s.routeConfirmed : null, screenshot: s.screenshot || null, nameIt: s.nameIt })) })),
    checks: Object.values(CHECKS).map(k => ({ id: k.id, kind: k.kind, title: k.title, ...(k.members ? { members: k.members } : {}), ...(k.optional ? { optional: k.optional } : {}), probes: k.probes })),
    learner: cfg.learner
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pkg = build();
  const c = content();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'fuuz-bootcamp.json'), JSON.stringify(pkg, null, 2) + '\n');
  const m = shotManifest(c.courses, PAGES);
  fs.mkdirSync(path.join(HERE, 'shots'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'shots', 'MANIFEST.md'), m.text);
  const steps = pkg.courses.reduce((a, x) => a + x.steps.length, 0);
  console.log(`dist/fuuz-bootcamp.json: content ${pkg.contentVersion}, ${pkg.courses.length} courses, ${steps} steps, ${pkg.checks.length} checks; flows ${pkg.flows.map(f => f.id).join(', ')}; ${pkg.dataModels.length} models; screens ${pkg.screens.map(s => s.id).join(', ')}`);
  console.log(`slides/: deck ${pkg.deckVersion}, ${deck().rows.length} slides`);
  console.log(`shots/MANIFEST.md: ${m.count} screenshots to capture (${c.stepRows.filter(s => s.image).length} present, ${c.imageBytes} bytes embedded)`);
}
