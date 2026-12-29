#!/usr/bin/env node
/*
 * Headless render test: serve dist/ with the mock behind /api/sim/*, open the Plant and Floor tabs
 * in Chromium, drive the main paths (cards → preview → apply dialog → apply; Floor tiles + chart;
 * theme toggle) and fail on any console error, page error or failed request.
 *
 * Needs `npm run build` first (npm test does it). When Playwright is not installed it says so and
 * exits 0 unless REQUIRE_BROWSER=1, so `npm test` on a host without a browser still builds and
 * smoke-tests the API.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMock } from '../mock/server.mjs';
import { launch } from './browser.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
if (!fs.existsSync(path.join(DIST, 'index.html'))) { console.error('render: dist/ is missing; run npm run build'); process.exit(1); }

const browser = await launch().catch(e => { console.error('render: browser failed to launch: ' + e.message); return 'failed'; });
if (!browser || browser === 'failed') {
  const msg = 'render: SKIPPED, Playwright/Chromium not available (set PLAYWRIGHT_DIR)';
  if (process.env.REQUIRE_BROWSER === '1' || browser === 'failed') { console.error(msg); process.exit(1); }
  console.log(msg);
  process.exit(0);
}

let failures = 0;
const ok = (cond, what) => { if (cond) { console.log('  ok   ' + what); } else { failures += 1; console.log('  FAIL ' + what); } };
const mock = createMock({ staticDir: DIST, applyDelayMs: 200, prerollMin: 90, timeFactor: 10 });
const base = await mock.listen(0);
const problems = [];

try {
  for (const theme of ['dark', 'light']) {
    console.log(theme);
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') { problems.push(theme + ' console ' + m.type() + ': ' + m.text()); } });
    page.on('pageerror', e => problems.push(theme + ' pageerror: ' + e.message));
    page.on('requestfailed', r => { if (!/\/stream$/.test(r.url())) { problems.push(theme + ' requestfailed: ' + r.url() + ' ' + r.failure()?.errorText); } });
    page.on('response', r => { if (r.status() >= 400 && !/score\/latest/.test(r.url())) { problems.push(theme + ' HTTP ' + r.status() + ' ' + r.url()); } });

    await page.goto(base + '/?theme=' + theme + '#plant');
    ok(await page.evaluate(() => document.documentElement.dataset.theme) === theme, 'theme ' + theme + ' applied');
    await page.waitForSelector('.type-card', { timeout: 10000 });
    ok(await page.locator('.type-card').count() === 4, 'Plant: 4 plant-type cards');
    ok(await page.getByText('One of your own files cannot be used.').isVisible() && await page.getByText('/plants/profiles/my-bakery/profile.json').isVisible(), 'Plant: names the file that cannot be used');
    const navTabs = await page.locator('.nav [role=tab]').allTextContents();
    ok(navTabs.join(',') === 'Plant,Floor,WorkUnit,Historian,Analytics,Link & buffer,Scenarios', 'nav shows the built tabs, no Gateway (' + navTabs.join(', ') + ')');
    ok(await page.locator('.topbar .plant-chip .name').textContent() === 'Steel processing', 'top bar shows the active plant');
    ok(/Sim/.test(await page.locator('.topbar .clock').textContent()), 'top bar shows the sim clock');
    ok(await page.locator('.active-plant a[download]').count() === 4, 'active plant offers 4 tag-list exports');
    const csv = await page.evaluate(async href => (await fetch(href)).text(), await page.locator('.active-plant a[download]').first().getAttribute('href'));
    ok(csv.startsWith('nodeId,path'), 'tag export link returns CSV');

    await page.locator('.type-card', { hasText: 'Steel processing' }).click();
    await page.waitForSelector('.tnode', { timeout: 10000 });
    ok(await page.locator('.tnode .badge.existing').count() > 0 && await page.locator('.tnode .badge.proposed').count() > 0, 'preview: binding tree shows existing and proposed');
    ok(await page.getByText('would be created in the MES in Phase F, only with approval').count() === 1, 'preview: proposed legend');
    const levels = await page.locator('.tnode .lvl').allTextContents();
    ok(['Enterprise', 'Site', 'Area', 'Line', 'Cell', 'WorkUnit'].every(l => levels.includes(l)), 'tree has Enterprise › Site › Area › Line › Cell › WorkUnit');
    await page.locator('.tnode', { hasText: 'RF01' }).filter({ hasText: 'WorkUnit' }).locator('.chev').click();
    ok(await page.locator('.tnode .lvl', { hasText: 'Module' }).count() >= 2, 'expanding a WorkUnit shows its modules');
    ok(await page.locator('table.dense tbody tr').count() === 12, 'machines table lists 12 WorkUnits');
    await page.getByRole('button', { name: 'Size S' }).click();
    await page.waitForFunction(() => document.querySelectorAll('section[aria-label=Machines] tbody tr').length === 3);
    ok(true, 'size switcher reloads the preview (S = 3 machines)');
    await page.getByLabel('Proposed only').check();
    ok(await page.locator('.tnode.existing .lvl', { hasText: 'Line' }).count() > 0 || await page.locator('.tnode.proposed').count() > 0, 'proposed-only filter keeps proposed nodes and their ancestors');

    /* apply: confirm dialog wording, then a real apply (light pass only, so dark screenshots stay on steel) */
    await page.getByRole('button', { name: /^Apply Steel processing/ }).click();
    ok(await page.getByText('Gateway subscriptions must be re-pointed after a plant swap.').isVisible(), 'apply confirm states the re-point warning');
    if (theme === 'light') {
      await page.goto(base + '/?theme=light#plant/plastics-molding?size=S');
      await page.waitForSelector('.tnode');
      ok(await page.getByText('Unbound.').count() === 1, 'unbound plant explains itself');
      await page.getByRole('button', { name: /^Apply Plastics molding/ }).click();
      await page.getByRole('button', { name: 'Apply plant' }).click();
      await page.waitForSelector('.banner.ok', { timeout: 15000 });
      ok(/Plastics molding \(size S/.test(await page.locator('.banner.ok').textContent()), 'apply lands and says so');
      await page.waitForFunction(() => document.querySelector('.topbar .plant-chip .name')?.textContent === 'Plastics molding', null, { timeout: 15000 });
      ok(true, 'top bar follows the swap');
      await page.getByRole('button', { name: 'Open the Floor' }).click();
      await page.waitForSelector('.tile');
      ok(await page.locator('.area .tile').count() === 2, 'Floor shows the swapped plant (2 tiles)');
      /* back to the 12-WorkUnit plant for the rest */
      await fetch(base + '/api/sim/plant', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'steel-processing', size: 'M', seed: 20261004, timeFactor: 10 }) });
      await new Promise(r => setTimeout(r, 600));
    } else {
      await page.getByRole('button', { name: 'Cancel' }).click();
      ok(await page.locator('.dialog').count() === 0, 'cancel closes the dialog');
    }

    await page.goto(base + '/?theme=' + theme + '#floor');
    /* a swap made outside the console shows up on the next health poll (2 s when live) */
    await page.waitForFunction(() => document.querySelectorAll('.area .tile').length === 12, null, { timeout: 10000 }).catch(() => {});
    ok(await page.locator('.area .tile').count() === 12, 'Floor: 12 WorkUnit tiles');
    ok(await page.locator('.area').count() === 3, 'Floor: 3 areas');
    ok(await page.locator('.kpi').count() === 4, 'Floor: 4 KPI tiles');
    ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'Floor: no horizontal page overflow at 1440');
    ok(await page.locator('section[aria-label="Producing share"] canvas').count() > 0, 'Floor: ECharts canvas rendered');
    const attention = await page.locator('section[aria-label="Needs attention"] .tile').count();
    const empty = await page.locator('.attention-empty').count();
    ok(attention > 0 || empty === 1, 'Floor: needs-attention shows ' + attention + ' exception tiles');
    ok(await page.locator('.tile', { hasText: 'Gearbox bearing wear' }).count() === 0, 'Floor never shows ground truth');
    await page.locator('.search input').fill('RF0');
    ok(await page.locator('.area .tile').count() === 2, 'search narrows the tiles');
    await page.locator('.search input').fill('');
    const theme0 = await page.evaluate(() => document.documentElement.dataset.theme);
    await page.getByRole('button', { name: 'Toggle light or dark theme' }).click();
    ok(await page.evaluate(() => document.documentElement.dataset.theme) !== theme0, 'theme toggle flips the theme');
    await page.waitForTimeout(1500);
    await wave2(page, theme);
    await ctx.close();
  }
  await noNetctl();
} catch (e) {
  failures += 1;
  console.log('  FAIL threw: ' + (e.stack || e).toString().split('\n').slice(0, 4).join('\n'));
} finally {
  await browser.close();
  await mock.close();
}

async function wave2(page, theme) {
  /* Floor tile → WorkUnit */
  await page.goto(base + '/?theme=' + theme + '#floor');
  await page.waitForSelector('.area .tile.openable');
  const code = await page.locator('.area .tile .tile-id .code').first().textContent();
  await page.locator('.area .tile.openable').first().click();
  await page.waitForSelector('section[aria-label="Trends"] canvas', { timeout: 15000 });
  ok(new URL(page.url()).hash.startsWith('#workunit/' + code), 'WorkUnit: opened from a Floor tile (' + code + ')');
  ok(await page.locator('section[aria-label="Signals"] tbody tr').count() > 5, 'WorkUnit: signals grouped by module');
  await page.waitForSelector('section[aria-label="Health"] .hrow', { timeout: 15000 });
  ok(await page.locator('section[aria-label="Health"] .hrow').count() > 0, 'WorkUnit: health sub-scores from the harness');
  await page.getByRole('button', { name: 'Facts' }).click();
  ok(await page.locator('section[aria-label="PLC activity"] tbody tr').count() > 0, 'WorkUnit: recent facts');
  await page.getByRole('button', { name: '24 h' }).click();
  await page.waitForFunction(() => /1 min resolution/.test(document.querySelector('section[aria-label="Trends"] .hint')?.textContent || ''), null, { timeout: 15000 });
  ok(true, 'WorkUnit: 24 h range switches to the 1-minute rollup');

  /* Historian */
  await page.goto(base + '/?theme=' + theme + '#historian');
  await page.waitForSelector('section[aria-label="History"] canvas', { timeout: 15000 });
  const before = await page.locator('.chip-btn').count();
  await page.getByLabel('Search tags').fill('GearboxVibration');
  await page.locator('.hist-results button').first().click();
  ok(await page.locator('.chip-btn').count() === before + 1, 'Historian: search adds a series');
  await page.getByRole('button', { name: 'Raw', exact: true }).click();
  await page.getByRole('button', { name: '1 h', exact: true }).click();
  await page.getByLabel(/Overlay/).check();
  await page.waitForTimeout(2500);
  ok(await page.locator('section[aria-label="History"] canvas').count() > 0, 'Historian: raw with rollup overlay renders');
  await page.getByRole('button', { name: 'Table' }).click();
  ok(await page.locator('section[aria-label="History"] tbody tr').count() > 10, 'Historian: table view');

  /* Analytics */
  await page.goto(base + '/?theme=' + theme + '#analytics');
  await page.waitForSelector('section[aria-label="Health table"] tbody tr', { timeout: 15000 });
  ok(await page.locator('section[aria-label="Score"] .score-strip').count() === 1, 'Analytics: score report');
  await page.getByRole('button', { name: 'Run now' }).click();
  await page.waitForSelector('.banner', { timeout: 10000 });
  ok(/health:/.test(await page.locator('.banner').first().textContent()), 'Analytics: Run now reports per stream');

  /* Link & buffer: cut and restore through netctl */
  await page.goto(base + '/?theme=' + theme + '#link');
  await page.waitForSelector('.link-hero.up');
  await page.getByRole('button', { name: 'Cut WAN' }).click();
  await page.waitForSelector('.link-hero.down', { timeout: 10000 });
  ok(/WAN CUT/.test(await page.locator('.hero-v').textContent()), 'Link: Cut WAN shows the outage');
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: 'Restore WAN' }).click();
  await page.waitForSelector('.link-hero.up', { timeout: 10000 });
  ok(await page.waitForSelector('section[aria-label="Last outage"] dl', { timeout: 8000 }).then(() => true, () => false), 'Link: restore records the outage and catch-up');
  ok(await page.locator('section[aria-label="Drain and catch-up"] canvas').count() > 0, 'Link: drain chart renders');

  /* Scenarios: inject, then repair */
  await page.goto(base + '/?theme=' + theme + '#scenarios');
  await page.waitForSelector('.truth-banner');
  ok(/Ground truth: the analytics never see this/.test(await page.locator('.truth-banner').textContent()), 'Scenarios: labelled as ground truth');
  const n0 = await page.locator('section[aria-label="Active failures"] tbody tr').count();
  await page.getByLabel('Pin it', { exact: false }).check();
  await page.getByRole('button', { name: 'Inject failure' }).click();
  await page.waitForSelector('.banner.ok', { timeout: 10000 });
  await page.waitForFunction(n => document.querySelectorAll('section[aria-label="Active failures"] tbody tr').length > n, n0, { timeout: 10000 }).catch(() => {});
  ok(await page.locator('section[aria-label="Active failures"] tbody tr').count() > n0, 'Scenarios: inject adds an active failure');
  await page.locator('section[aria-label="Active failures"] tbody tr').first().getByRole('button', { name: 'Repair' }).click();
  await page.waitForTimeout(1500);
  ok(await page.locator('section[aria-label="Active failures"] tbody tr').count() <= n0, 'Scenarios: repair clears it');
  await page.getByRole('button', { name: 'Start backfill' }).click();
  await page.waitForSelector('.bf-job', { timeout: 10000 });
  ok(true, 'Scenarios: backfill job shows progress');
}

/* Link without a gateway: say so, offer the harness sink rehearsal, no dead Cut button */
async function noNetctl() {
  console.log('link without netctl');
  const m2 = createMock({ staticDir: DIST, prerollMin: 30, serviceOpts: { netctl: false } });
  const b2 = await m2.listen(0);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => problems.push('no-netctl pageerror: ' + e.message));
  await page.goto(b2 + '/#link');
  await page.waitForSelector('.link-hero');
  await page.waitForSelector('text=netctl is not reachable', { timeout: 10000 });
  ok(await page.getByRole('button', { name: 'Cut WAN' }).count() === 0, 'no Cut WAN button without netctl');
  await page.getByRole('button', { name: 'Take sink offline' }).click();
  await page.waitForSelector('.link-hero.down', { timeout: 10000 });
  ok(/SINK OFFLINE/.test(await page.locator('.hero-v').textContent()), 'sink-offline rehearsal shows the outage');
  await page.getByRole('button', { name: 'Bring sink back' }).click();
  await page.waitForSelector('.link-hero.up', { timeout: 10000 });
  ok(true, 'sink comes back');
  await ctx.close();
  await m2.close();
}

ok(problems.length === 0, 'no console errors, page errors or failed requests' + (problems.length ? ':\n       ' + problems.slice(0, 12).join('\n       ') : ''));
console.log(failures ? '\nrender: ' + failures + ' FAILED' : '\nrender: all passed');
process.exit(failures ? 1 : 0);
