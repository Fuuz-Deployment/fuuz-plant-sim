#!/usr/bin/env node
/*
 * Screenshots of the built console, every tab, dark and light, at 1440×900 and 390×844 (full page).
 *   npm run build && npm run screens                     → against the mock      → test/screens/<view>.<theme>.<width>.png
 *   node test/shoot.mjs --base http://127.0.0.1:4990     → against a running console (mock/real.mjs)
 *                                                          → test/screens/real/…
 *   --only floor,link   limits the views.
 * Look at them: that is the point. Fails on page errors, console errors and horizontal overflow.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMock } from '../mock/server.mjs';
import { launch } from './browser.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const external = arg('--base');
const OUT = path.join(ROOT, 'test', 'screens', external ? 'real' : '');
fs.mkdirSync(OUT, { recursive: true });
const only = arg('--only') ? new Set(arg('--only').split(',')) : null;

const browser = await launch();
if (!browser) { console.error('shoot: Playwright/Chromium not available (set PLAYWRIGHT_DIR)'); process.exit(1); }
const mock = external ? null : createMock({ staticDir: path.join(ROOT, 'dist'), prerollMin: 180, timeFactor: 10 });
const base = external || await mock.listen(0);
const state = await (await fetch(base + '/api/sim/state')).json();
const wu = (state.machines.find(m => m.mode === 'mesDriven') || state.machines.find(m => m.state === 'Running') || state.machines[0]).code;

/* a failure in progress makes the Scenarios and Analytics views say something */
async function seedScenario() {
  const sc = await (await fetch(base + '/api/sim/scenarios')).json();
  if (!sc.some(s => s.active)) {
    const pick = sc.find(s => s.machine === wu) || sc[0];
    if (pick) { await fetch(base + '/api/sim/scenarios/inject', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ machine: pick.machine, failureMode: pick.failureMode, startP: 0.55, hold: true }) }); }
  }
}
await seedScenario();

const linkDown = async page => {
  const has = (await fetch(base + '/api/netctl/wan')).ok;
  await fetch(base + (has ? '/api/netctl/wan' : '/api/harness/sink/offline'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(has ? { state: 'down', mode: 'drop' } : { offline: true }) });
  await page.waitForTimeout(6000);
};
const linkUp = async () => {
  const has = (await fetch(base + '/api/netctl/wan')).ok;
  await fetch(base + (has ? '/api/netctl/wan' : '/api/harness/sink/offline'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(has ? { state: 'up' } : { offline: false }) });
};

const VIEWS = [
  { name: 'plant-cards', hash: '#plant', ready: '.type-card' },
  { name: 'plant-preview', hash: '#plant/' + state.plant.type + '?size=' + state.plant.size, ready: '.tnode' },
  { name: 'plant-apply', hash: '#plant/' + state.plant.type + '?size=' + state.plant.size, ready: '.tnode', full: false, after: async page => {
    await page.locator('.preview-side .btn.primary').first().click();
    await page.waitForSelector('.dialog');
  } },
  { name: 'floor', hash: '#floor', ready: '.area .tile', settle: 2500 },
  { name: 'workunit', hash: '#workunit/' + encodeURIComponent(wu) + '?range=6h', ready: '.tile', settle: 5000 },
  { name: 'historian', hash: '#historian', ready: 'section[aria-label="History"]', settle: 6000 },
  { name: 'analytics', hash: '#analytics', ready: '.kpis', settle: 3000 },
  { name: 'link', hash: '#link', ready: '.link-hero', settle: 5000 },
  { name: 'link-down', hash: '#link', ready: '.link-hero', settle: 9000, widths: [1440, 390], before: linkDown, after: async page => { await page.waitForSelector('.link-hero.down'); } , cleanup: linkUp },
  { name: 'scenarios', hash: '#scenarios', ready: '.truth-banner', settle: 2500 }
].filter(v => !only || only.has(v.name));
const SIZES = { 1440: { width: 1440, height: 900 }, 390: { width: 390, height: 844 } };
const shots = [];
const errors = [];

try {
  for (const theme of ['dark', 'light']) {
    for (const w of [1440, 390]) {
      for (const v of VIEWS) {
        if (v.widths && !v.widths.includes(w)) { continue; }
        const ctx = await browser.newContext({ viewport: SIZES[w], deviceScaleFactor: 1 });
        const page = await ctx.newPage();
        page.on('pageerror', e => errors.push(v.name + ' ' + theme + ' ' + w + ': ' + e.message));
        /* netctl answers 502 when no gateway runs: the Link tab says so; that is not a page error */
        page.on('console', m => { if (m.type() === 'error' && !(v.name.startsWith('link') && /status of 502/.test(m.text()))) { errors.push(v.name + ' ' + theme + ' ' + w + ': ' + m.text()); } });
        if (v.before) { await v.before(page); }
        await page.goto(base + '/?theme=' + theme + v.hash);
        await page.waitForSelector(v.ready, { timeout: 20000 });
        await page.evaluate(() => document.fonts.ready);
        if (v.after) { await v.after(page); }
        await page.waitForTimeout(v.settle || 900);
        const file = path.join(OUT, v.name + '.' + theme + '.' + w + '.png');
        await page.screenshot({ path: file, fullPage: v.full !== false });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (overflow > 0) { errors.push(v.name + ' ' + theme + ' ' + w + ': horizontal page overflow ' + overflow + ' px'); }
        shots.push(path.relative(ROOT, file));
        if (v.cleanup) { await v.cleanup(); }
        await ctx.close();
      }
    }
  }
} finally {
  await browser.close();
  if (mock) { await mock.close(); }
}
shots.forEach(s => console.log(s));
if (errors.length) { console.error('\nproblems:\n  ' + [...new Set(errors)].join('\n  ')); process.exit(1); }
