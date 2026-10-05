/*
 * Headless Chromium for the render test and the screenshots.
 *
 * Playwright is not a dependency of the console (it is ~150 MB with a browser). It is found at
 * PLAYWRIGHT_DIR, then at the container's shared install (/home/claude/work/deps/node_modules),
 * then as a normal package. When /home/claude/work/pw-env.sh exists its exports (LD_LIBRARY_PATH,
 * FONTCONFIG_FILE for the extracted system libs) are passed to the browser process, so the tests
 * work without sourcing it first.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CANDIDATES = [process.env.PLAYWRIGHT_DIR, '/home/claude/work/deps/node_modules', '/opt/ui-tools/node_modules'].filter(Boolean);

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
  const f = process.env.PW_ENV_SH || '/home/claude/work/pw-env.sh';
  if (!fs.existsSync(f)) { return env; }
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
