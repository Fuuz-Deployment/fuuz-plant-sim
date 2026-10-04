#!/usr/bin/env node
/*
 * Screenshots of the built console against the mock: Plant cards, Plant preview (binding tree),
 * the apply confirm, and Floor, in dark and light, at 1440×900 and 390×844 (full page).
 *   npm run build && npm run screens        → test/screens/<view>.<theme>.<width>.png
 * Look at them: that is the point.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMock } from '../mock/server.mjs';
import { launch } from './browser.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test', 'screens');
fs.mkdirSync(OUT, { recursive: true });

const browser = await launch();
if (!browser) { console.error('shoot: Playwright/Chromium not available (set PLAYWRIGHT_DIR)'); process.exit(1); }
const mock = createMock({ staticDir: path.join(ROOT, 'dist'), prerollMin: 180, timeFactor: 10 });
const base = await mock.listen(0);

const VIEWS = [
  { name: 'plant-cards', hash: '#plant', ready: '.type-card' },
  { name: 'plant-preview', hash: '#plant/steel-processing?size=M', ready: '.tnode', after: async page => {
    await page.locator('.tnode', { hasText: 'RF02' }).filter({ hasText: 'WorkUnit' }).locator('.chev').click();
  } },
  { name: 'plant-apply', hash: '#plant/steel-processing?size=M', ready: '.tnode', widths: [1440, 390], full: false, after: async page => {
    await page.getByRole('button', { name: /^Apply Steel processing/ }).click();
    await page.waitForSelector('.dialog');
  } },
  { name: 'floor', hash: '#floor', ready: '.area .tile', settle: 2500 }
];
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
        page.on('pageerror', e => errors.push(v.name + ': ' + e.message));
        page.on('console', m => { if (m.type() === 'error') { errors.push(v.name + ': ' + m.text()); } });
        await page.goto(base + '/?theme=' + theme + v.hash);
        await page.waitForSelector(v.ready, { timeout: 15000 });
        await page.evaluate(() => document.fonts.ready);
        if (v.after) { await v.after(page); }
        await page.waitForTimeout(v.settle || 900);
        const file = path.join(OUT, v.name + '.' + theme + '.' + w + '.png');
        await page.screenshot({ path: file, fullPage: v.full !== false });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (overflow > 0) { errors.push(v.name + ' ' + theme + ' ' + w + ': horizontal page overflow ' + overflow + ' px'); }
        shots.push(path.relative(ROOT, file));
        await ctx.close();
      }
    }
  }
} finally {
  await browser.close();
  await mock.close();
}
shots.forEach(s => console.log(s));
if (errors.length) { console.error('\nproblems:\n  ' + errors.join('\n  ')); process.exit(1); }
