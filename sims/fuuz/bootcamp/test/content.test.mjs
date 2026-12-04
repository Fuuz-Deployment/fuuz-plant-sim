/* content.test.mjs: the courses in paths/ (eleven, plus the extra-credit EDI course as number 12) against the checks, the pages, config.json and the packages they rely on. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCourses, nameItOf, withoutNameIt, splitFrontMatter } from '../lib/content.mjs';
import { markdownToHtml } from '../lib/markdown.mjs';
import { CHECKS, cfg } from '../src/checks.mjs';
import { build as buildHistorian } from '../../../apps/historian/fuuz/build.mjs';
import { build as buildS4 } from '../../../apps/sap-s4hana/fuuz/build.mjs';
import { PAGES, DEEP_LINK } from '../src/pages.mjs';
import { content } from '../build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const SIMS = path.join(ROOT, '..', '..');
const courses = loadCourses(path.join(ROOT, 'paths'));
const byId = Object.fromEntries(courses.map(c => [c.id, c]));
const json = p => JSON.parse(fs.readFileSync(path.join(SIMS, p), 'utf8'));

test('twelve courses, numbered 1 to 12 (12 is the extra-credit EDI course), each with its own check prefix', () => {
  assert.equal(courses.length, 12);
  assert.deepEqual(courses.map(c => c.number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(courses.map(c => c.id), ['labels', 'oee', 'erp', 'historian', 'controller', 'mapping', 'webApi', 'notify', 'cord', 'claude', 'floor', 'edi']);
  for (const c of courses) {
    assert.ok(c.title && c.summary, c.folder);
    assert.ok(CHECKS[`${c.id}.prereqs`] && CHECKS[`${c.id}.all`], c.id);
    assert.deepEqual(c.prereqs, CHECKS[`${c.id}.prereqs`].members, `${c.folder}: prereqs in 00-overview.md must equal ${c.id}.prereqs`);
  }
});

test('every course: overview, prerequisites, 4 to 10 working steps, check my work, wrap-up', () => {
  for (const c of courses) {
    const keys = c.steps.map(s => s.key);
    assert.equal(keys[0], 'overview', c.folder);
    assert.equal(keys.at(-1), 'wrap-up', c.folder);
    assert.equal(keys.at(-2), 'check-my-work', c.folder);
    assert.ok(keys.includes('prerequisites'), c.folder);
    const work = keys.length - 4;
    assert.ok(work >= 4 && work <= 10, `${c.folder}: ${work} working steps`);
    assert.deepEqual(c.steps.map(s => s.number), c.steps.map((_, i) => i), `${c.folder}: steps numbered 00, 01, ... without gaps`);
    assert.equal(c.steps.find(s => s.key === 'check-my-work').check, `${c.id}.all`);
    assert.equal(c.steps.find(s => s.key === 'prerequisites').check, `${c.id}.prereqs`);
  }
});

test('front matter: title, minutes, a known check, pages and deep links that match src/pages.mjs', () => {
  for (const c of courses) {
    for (const s of c.steps) {
      assert.ok(s.title, s.file);
      assert.equal(typeof s.minutes, 'number', s.file);
      assert.ok(CHECKS[s.check], `${s.file}: unknown check ${s.check}`);
      assert.ok(s.check === 'self.read' || s.check.split('.')[0] === c.id || CHECKS[s.check].kind === 'all', `${s.file}: check ${s.check} belongs to another course`);
      if (s.page) {
        assert.ok(PAGES[s.page], `${s.file}: page ${s.page}`);
        assert.match(s.deepLink, DEEP_LINK, s.file);
        assert.equal(s.deepLink.split('?')[0], PAGES[s.page].path, s.file);
        assert.equal(s.routeConfirmed, PAGES[s.page].confirmed, s.file);
      } else {
        assert.equal(s.deepLink, undefined, `${s.file}: deepLink without page`);
      }
      if (s.screenshot) {
        assert.equal(s.screenshot, `shots/${c.folder}/${path.basename(s.file, '.md')}.png`, s.file);
        assert.ok(s.shot && s.shot.show && s.shot.highlight, `${s.file}: shot.show and shot.highlight`);
      }
    }
  }
});

test('every check a course needs is reachable from a step', () => {
  for (const c of courses) {
    const stepChecks = new Set(c.steps.map(s => s.check));
    for (const m of CHECKS[`${c.id}.all`].members) { assert.ok(stepChecks.has(m), `${c.id}.all member ${m} has no step`); }
    /* attest checks pass only once a step marks them done */
    for (const m of CHECKS[`${c.id}.prereqs`].members) {
      if (CHECKS[m].kind === 'attest') { assert.ok(stepChecks.has(m), `${c.id}.prereqs member ${m} is attest-only and has no step`); }
    }
    const own = Object.keys(CHECKS).filter(id => id.startsWith(c.id + '.'));
    for (const id of own) {
      const used = stepChecks.has(id) || CHECKS[`${c.id}.all`].members.includes(id) || CHECKS[`${c.id}.prereqs`].members.includes(id);
      assert.ok(used, `check ${id} is never used`);
    }
  }
});

test('Name it exactly: every row is in config.json learner[], and every learner[] row is in a course', () => {
  const key = (course, r) => `${course} | ${r.record} | ${r.field} | ${r.value}`;
  const fromSteps = new Set(courses.flatMap(c => c.steps.flatMap(s => s.nameIt.map(r => key(c.id, r)))));
  const fromCfg = new Set(cfg.learner.map(l => key(l.course, { record: l.kind, field: l.field, value: l.value })));
  for (const k of fromSteps) { assert.ok(fromCfg.has(k), `not in config.json learner[]: ${k}`); }
  for (const k of fromCfg) { assert.ok(fromSteps.has(k), `no step tells the learner: ${k}`); }
});

test('Name it exactly agrees with the checks and the other packages', () => {
  const v = (course, kind, field) => cfg.learner.filter(l => l.course === course && l.kind === kind && l.field === field).map(l => l.value);
  const labels = json('fuuz/labels/config.json');
  assert.equal(cfg.printer.id, labels.printer.id);
  assert.equal(cfg.printer.name, labels.printer.name);
  assert.equal(cfg.printer.driver, labels.printer.deviceDriverId);
  assert.deepEqual(v('labels', 'Device', 'Id'), []); // the Add Device form has no Id: Fuuz generates it, the checks match by name
  assert.deepEqual(v('labels', 'Device', 'Name'), [cfg.printer.name]);
  assert.deepEqual(JSON.parse(v('labels', 'Device', 'Configuration')[0]), { host: cfg.printer.host, port: cfg.printer.port });
  /* every data flow name the learner types is one the checks look for (flowExpr) */
  const checkFlows = new Set(Object.values(CHECKS).flatMap(c => [...(c.expr || '').matchAll(/f\.flows\[id = "([A-Za-z0-9]+)"/g)].map(m => m[1])));
  for (const l of cfg.learner.filter(x => x.kind === 'Data flow' && x.field === 'Name')) {
    /* the reset flow is judged by what it recorded (controller.reset), not by its existence */
    if (l.value === 'bootcampPlcResetAlarms') { continue; }
    assert.ok(checkFlows.has(l.value), `no check looks for flow ${l.value}`);
  }
  assert.ok(CHECKS['cord.subscription'].expr.includes(v('cord', 'Device subscription', 'Id')[0]));
  assert.ok(CHECKS['cord.subscription'].expr.includes(v('cord', 'Device subscription', 'Name')[0]));
  const sub = JSON.parse(v('cord', 'Device subscription', 'Configuration')[0]);
  assert.equal(sub.storeAndForward, true);
  assert.ok(CHECKS['cord.subscription'].expr.includes(sub.nodes[0]));
  assert.ok(CHECKS['notify.channel'].expr.includes(v('notify', 'Notification channel', 'Id')[0]));
  assert.ok(CHECKS['notify.channel'].expr.includes(v('notify', 'Notification channel', 'Name')[0]));
  assert.ok(CHECKS['webApi.connection'].expr.includes(v('webApi', 'Connection', 'Name')[0]));
  assert.ok(CHECKS['webApi.device'].expr.includes(v('webApi', 'Device', 'Name')[0]) || v('webApi', 'Device', 'Name')[0] === cfg.probes.find(p => p.id === 'mesRest').deviceName);
  assert.ok(CHECKS['mapping.created'].expr.includes(v('mapping', 'Data mapping', 'Name')[0]));
  assert.ok(CHECKS['oee.schedule'].expr.includes(v('oee', 'Data flow schedule', 'Name')[0]));
  assert.ok(cfg.probes.find(p => p.id === 'historianWritten').request.path.includes(encodeURIComponent(v('historian', 'Historian tag', 'Tag')[0]).replace(/\./g, '.')));
});

test('the simulator packages, devices, subscriptions and flows the courses name exist in their packages', () => {
  const pk = json('fuuz/packages.json');
  /* a package has device + subscriptions, or devices: [{ id, subscriptions }] */
  const devs = p => (p.devices || [{ id: p.device, subscriptions: p.subscriptions }]).filter(d => d.id);
  const byDevice = Object.fromEntries(pk.packages.flatMap(p => devs(p).map(d => [d.id, { pkg: p, subscriptions: d.subscriptions || [] }])));
  for (const sp of cfg.simPackages) {
    for (const d of sp.devices || []) {
      if (sp.source === 'sims/fuuz/packages.json') {
        const p = pk.packages.find(x => x.id === sp.id);
        assert.ok(p, `packages.json has no ${sp.id}`);
        assert.equal(p.name, sp.name, sp.id);
        assert.ok(devs(p).some(x => x.id === d), `${sp.id} has no device ${d}`);
      }
    }
  }
  for (const [k, id] of Object.entries(cfg.subscriptions)) {
    if (k === '$comment') { continue; }
    const [, device, key] = id.split('.');
    assert.ok(byDevice[device], `${id}: no package for ${device}`);
    assert.ok(byDevice[device].subscriptions.includes(key), `${id}: ${byDevice[device].pkg.id} has no subscription ${key}`);
  }
  /* built in memory: dist/ is not committed, so a fresh checkout has no fuuz-historian.json or fuuz-sap-s4hana.json */
  const historian = buildHistorian();
  const s4 = buildS4();
  const flowIds = new Set([...historian.flows, ...s4.flows].map(f => f.id));
  for (const sp of cfg.simPackages.filter(x => x.key === 'historian' || x.key === 'sapS4')) {
    for (const f of sp.flows) { assert.ok(flowIds.has(f), `${sp.id}: no flow ${f}`); }
  }
  const md = courses.flatMap(c => c.steps.map(s => s.markdown)).join('\n');
  for (const f of ['simsHistorianTags', 'simsHistorianLatest', 'simsHistorianHistory', 'simsHistorianWrite', 'simsSapS4OrderList', 'simsSapS4Confirm', 'simsSapS4SampleSuite']) {
    assert.ok(flowIds.has(f), f);
    assert.ok(md.includes(f), `${f} is not used by a course`);
  }
  assert.ok(historian.devices.some(d => d.id === 'simsHistorian'));
  assert.ok(s4.devices.some(d => d.id === 'simsSapS4'));
});

test('learner names: no digit followed by a lowercase letter (Fuuz capitalizes it in flow ids)', () => {
  for (const l of cfg.learner.filter(x => /Name|Id/.test(x.field) && !/^Bootcamp[: ]|^Labels:/.test(x.value))) {
    assert.doesNotMatch(l.value, /\d[a-z]/, l.value);
  }
});

test('Name it exactly parsing and the HTML without it', () => {
  const body = '# T\n\nIntro\n\n## Name it exactly\n\n| Record | Field | Value |\n|---|---|---|\n| Device | Id | `a` |\n| Device | Config | `{ "x": 1 }` |\n\n## You should see\n\nDone.\n';
  assert.deepEqual(nameItOf(body), [{ record: 'Device', field: 'Id', value: 'a' }, { record: 'Device', field: 'Config', value: '{ "x": 1 }' }]);
  const html = markdownToHtml(withoutNameIt(body));
  assert.doesNotMatch(html, /Name it exactly/);
  assert.ok(html.includes('You should see'));
  assert.throws(() => splitFrontMatter('no front matter', 'x.md'), /no front matter/);
});

test('every step renders to HTML, every fenced block is closed, and no step leaks the Name it exactly table', () => {
  for (const c of courses) {
    for (const s of c.steps) {
      assert.ok(s.html.length > 50, s.file);
      assert.equal((s.markdown.match(/^\s*```/gm) || []).length % 2, 0, `${s.file}: unclosed code fence`);
      assert.doesNotMatch(s.html, /<hd>Name it exactly</, s.file);
      if (/## Name it exactly/.test(s.markdown)) { assert.ok(s.nameIt.length > 0, `${s.file}: empty Name it exactly table`); }
    }
  }
});

test('content(): rows for the seed flow, one contentVersion, step ids unique', () => {
  const c = content();
  assert.equal(c.courseRows.length, 12);
  assert.equal(new Set(c.stepRows.map(s => s.id)).size, c.stepRows.length);
  assert.ok(c.courseRows.every(r => r.contentVersion === c.version));
  for (const s of c.stepRows) {
    assert.ok(s.checkKind, s.id);
    assert.ok(!('file' in s));
  }
  assert.equal(content().version, c.version, 'contentVersion is deterministic');
});

test('markdown: a list keeps going across a blank line, an indented fence is a code block in the item, numbering holds', () => {
  const html = markdownToHtml([
    '1. One', '2. Two:', '', '   ```', '   ( $a := 1 )', '   ```', '', '3. Three', '', '- a list item', '  wrapped on the next line', ''
  ].join('\n'));
  assert.equal(html, '<ol><li>One</li><li>Two:<pre><code>( $a := 1 )</code></pre></li><li>Three</li></ol>\n<ul><li>a list item wrapped on the next line</li></ul>');
  /* no step renders a fence as text */
  for (const c of content().courses) { for (const s of c.steps) { assert.doesNotMatch(s.html, /<p>[^<]*```/, s.id); } }
});
