/*
 * Helpers for the MTConnect conformance tests: start the simulator in-process on the Node agent, fetch documents,
 * validate them against the vendored XSDs with Python xmlschema, run a cppagent container per preset.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SIMS = path.resolve(HERE, '..', '..');
/* the simulator, in this repo (sims/apps/mtconnect-cnc) */
export const APP = path.join(SIMS, 'apps', 'mtconnect-cnc');
export const SPECS = path.resolve(HERE, '..', 'specs', 'mtconnect');
export const CACHE = path.resolve(HERE, '..', '.cache', 'mtconnect');
export const PRESETS = fs.readdirSync(path.join(APP, 'presets')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort();
export const preset = name => JSON.parse(fs.readFileSync(path.join(APP, 'presets', name + '.json'), 'utf8'));
export const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ── the app, in-process ───────────────────────────────────────────────────────────────────── */
export async function startApp(presetName, { backend = 'node' } = {}) {
  const { main } = await import(new URL('file:///' + path.join(APP, 'src', 'main.ts').replace(/\\/g, '/')).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mtc-conf-'));
  const ctx = await main({
    env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: presetName, AGENT_DIR: path.join(tmp, 'agent') },
    handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1', backend
  });
  return {
    ctx, tmp,
    agent: () => `http://127.0.0.1:${ctx.server.port}`,
    ui: `http://127.0.0.1:${ctx.port}`,
    stop: async () => { await ctx.server.close(); await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); }
  };
}

export const api = (base, method, p, body) => fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }).then(r => r.json());

export function get(url, { timeout = 8000 } = {}) {
  return new Promise((res, rej) => {
    const r = http.get(url, resp => {
      let b = '';
      resp.setEncoding('utf8');
      resp.on('data', d => { b += d; });
      resp.on('end', () => res({ status: resp.statusCode, text: b, headers: resp.headers }));
    });
    r.on('error', rej);
    r.setTimeout(timeout, () => r.destroy(new Error('timeout ' + url)));
  });
}

/* ── tiny XML reader (enough for MTConnect documents: elements, attributes, text) ─────────────── */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unesc = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e] ?? m));
export function parseXml(text) {
  const root = { name: '#doc', attrs: {}, children: [], text: '' };
  const stack = [root];
  const rx = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = rx.exec(text))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) { top.text += m[1]; continue; }
    if (m[6] !== undefined) { top.text += unesc(m[6]); continue; }
    if (!m[3]) { continue; }
    if (m[2] === '/') { stack.pop(); continue; }
    const attrs = {};
    for (const a of m[4].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) { attrs[a[1]] = unesc(a[2] ?? a[3]); }
    const el = { name: m[3], local: m[3].replace(/^.*:/, ''), attrs, children: [], text: '', parent: top };
    top.children.push(el);
    if (m[5] !== '/') { stack.push(el); }
  }
  return root.children[0];
}
export const kids = (el, local) => (el?.children || []).filter(c => !local || c.local === local);
export const kid = (el, local) => kids(el, local)[0];
export function* walk(el) { yield el; for (const c of el.children) { yield* walk(c); } }
export const header = doc => kid(doc, 'Header').attrs;

/* Observations of a Streams document: { el, category, dataItemId, sequence, text, attrs, component, componentId, device } */
export function observations(doc) {
  const out = [];
  for (const ds of kids(kid(doc, 'Streams'), 'DeviceStream')) {
    for (const cs of kids(ds, 'ComponentStream')) {
      for (const g of cs.children) {
        const category = { Samples: 'SAMPLE', Events: 'EVENT', Condition: 'CONDITION' }[g.local];
        for (const o of g.children) {
          out.push({ el: o.name, local: o.local, category, dataItemId: o.attrs.dataItemId, sequence: +o.attrs.sequence, text: o.text, attrs: o.attrs, component: cs.attrs.component, componentId: cs.attrs.componentId, device: ds.attrs.name });
        }
      }
    }
  }
  return out;
}

/* DataItems of a Devices document (every device, Agent included) with their owning component */
export function dataItems(doc) {
  const out = [];
  for (const el of walk(doc)) {
    if (el.local !== 'DataItem') { continue; }
    const comp = el.parent?.parent;   /* DataItems → component */
    let dev = comp; while (dev && !['Device', 'Agent'].includes(dev.local)) { dev = dev.parent; }
    out.push({ ...el.attrs, component: comp?.name, componentId: comp?.attrs.id, device: dev?.attrs.name, deviceElement: dev?.local, sources: kids(el, 'Source').map(s => s.text), constraints: kid(el, 'Constraints') });
  }
  return out;
}

/* ── Python xmlschema ─────────────────────────────────────────────────────────────────────── */
function venvPython() {
  if (process.env.MTC_PYTHON) { return process.env.MTC_PYTHON; }
  for (const p of [path.join(SIMS, '.venv-test', 'Scripts', 'python.exe'), path.join(SIMS, '.venv-test', 'bin', 'python')]) { if (fs.existsSync(p)) { return p; } }
  return process.platform === 'win32' ? 'python' : 'python3';
}
let pyState;
/* null when usable, else the reason to skip */
export function pythonSkipReason() {
  if (pyState !== undefined) { return pyState; }
  const r = spawnSync(venvPython(), ['-I', '-c', 'import xmlschema, sys; print(xmlschema.__version__)'], { encoding: 'utf8', timeout: 60000 });
  pyState = r.status === 0 ? null : `Python with the xmlschema package is not available (${venvPython()}; pip install xmlschema into sims/.venv-test or set MTC_PYTHON)`;
  return pyState;
}

/* docs: [{ name, text }] → Map(name → { schema, valid, errors }) */
export function validateDocs(docs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtc-xsd-'));
  try {
    const files = docs.map((d, i) => { const f = path.join(dir, `${i}.xml`); fs.writeFileSync(f, d.text); return f; });
    const r = spawnSync(venvPython(), ['-I', path.join(HERE, 'validate.py'), SPECS, ...files], { encoding: 'utf8', timeout: 600000, maxBuffer: 64 << 20 });
    if (r.status !== 0) { throw new Error('validate.py failed: ' + (r.stderr || r.stdout).slice(0, 2000)); }
    const out = JSON.parse(r.stdout);
    if (!out.ok) { throw new Error(out.reason); }
    return new Map(out.results.map((res, i) => [docs[i].name, res]));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/* ── Docker / cppagent ────────────────────────────────────────────────────────────────────── */
export const IMAGE = process.env.MTC_IMAGE || 'plant-sim/mtconnect-cnc:0.1.0';
export function dockerSkipReason() {
  if (process.env.MTC_DOCKER_TEST === '0') { return 'MTC_DOCKER_TEST=0'; }
  try { execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore', timeout: 20000 }); return null; } catch {
    return `docker or the image ${IMAGE} is not available (build it from the factory-sim-mtconnect-cncs repo: docker build -t ${IMAGE} .; sims/apps/mtconnect-cnc has no Dockerfile)`;
  }
}

export async function startContainer(presetName, idx) {
  const name = `mtc-conf-${presetName}-${process.pid}`;
  const uiPort = 17400 + idx * 2, agPort = 17401 + idx * 2;
  try { execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); } catch { /* none */ }
  /* the image as built; MTC_CONF_MOUNT=1 mounts this working tree's app sources and presets over the image's (only for an
     image that runs src/main.ts with this tree's dependencies: the factory-sim-mtconnect-cncs image runs its own .mjs) */
  const mounts = process.env.MTC_CONF_MOUNT !== '1' ? [] : ['src', 'presets'].flatMap(d => ['--mount', `type=bind,source=${path.join(APP, d)},target=/app/${d},readonly`]);
  execFileSync('docker', ['run', '-d', '--name', name, ...mounts, '-e', `PRESET=${presetName}`, '-e', 'PROTOCOL_PORT=5000', '-p', `127.0.0.1:${uiPort}:8080`, '-p', `127.0.0.1:${agPort}:5000`, IMAGE], { stdio: 'ignore' });
  const A = `http://127.0.0.1:${agPort}`;
  let ok = false;
  for (let i = 0; i < 90 && !ok; i++) {
    try {
      const r = await get(A + '/current', { timeout: 1500 });
      ok = r.status === 200 && /<(Availability)[^>]*>AVAILABLE</.test(r.text);
    } catch { /* starting */ }
    if (!ok) { await sleep(500); }
  }
  const logs = () => { try { return execFileSync('docker', ['logs', '--tail', '200', name], { encoding: 'utf8' }); } catch { return ''; } };
  return { name, agent: A, ui: `http://127.0.0.1:${uiPort}`, ready: ok, logs, stop: () => { try { execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); } catch { /* gone */ } } };
}
