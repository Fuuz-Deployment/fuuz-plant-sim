/*
 * Headless Chromium for the render test and the screenshots.
 *
 * Playwright is not a dependency of the console (it is ~150 MB with a browser). It is found at
 * PLAYWRIGHT_DIR, then in /opt/ui-tools, then as a normal package. The exports of the file PW_ENV_SH
 * (LD_LIBRARY_PATH, FONTCONFIG_FILE for extracted system libs) are passed to the browser process.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CANDIDATES = [process.env.PLAYWRIGHT_DIR, '/opt/ui-tools/node_modules'].filter(Boolean);

export async function loadPlaywright() {
  for (const dir of CANDIDATES) {
    for (const name of ['playwright', 'playwright-core']) {
      const entry = path.join(dir, name, 'index.mjs');
      if (fs.existsSync(entry)) { return import(pathToFileURL(entry).href); }
    }
  }
  try { return await import('playwright'); } catch { return null; }
}

export function browserEnv() {
  const env = { ...process.env };
  const f = process.env.PW_ENV_SH;
  if (!f || !fs.existsSync(f)) { return env; }
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^export\s+([A-Z_]+)=(.*)$/);
    if (!m) { continue; }
    env[m[1]] = m[2].replace(/^["']|["']$/g, '').replace(/\$([A-Z_]+)|\$\{([A-Z_]+)\}/g, (_, a, b) => process.env[a || b] || '');
  }
  return env;
}

export async function launch() {
  const pw = await loadPlaywright();
  if (!pw) { return null; }
  const chromium = pw.chromium || pw.default?.chromium;
  return chromium.launch({ env: browserEnv(), ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] } : {}) });
}
