#!/usr/bin/env node
// Capture JSON fixtures for the Sim LLM eval from running plant simulators.
//
//   node sims/llm/eval/capture.mjs            # all sources below
//   node sims/llm/eval/capture.mjs food logix # only these fixture ids
//   SIM_HOST=192.168.1.20 node sims/llm/eval/capture.mjs
//
// Read-only: one GET /api/snapshot per simulator. The simulators are never written to.
// Each snapshot is trimmed to a compact shape that fits an 8K context (<= MAX_TAGS tags,
// short descriptions, rounded values). Some fixtures get a documented "scenario" overlay
// applied to the saved copy only (never to the simulator), so the root-cause and
// out-of-limit questions have something to find. The overlay is listed in fixture.meta.scenario.

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, 'fixtures');
const host = process.env.SIM_HOST || 'localhost';
const MAX_TAGS = 120;
const MAX_DESC = 70;

// Scenario overlay helpers: set a tag value, or raise a catalog alarm (in the fixture only).
const setTag = (id, value) => ({ op: 'set', id, value });
const raise = (id, minutesAgo = 4) => ({ op: 'raise', id, minutesAgo });

export const SOURCES = [
  { id: 'food', port: 7011, scenario: [setTag('Filler_BowlLevel', 12.4), raise('FILLER_LOW_BOWL', 6)],
    note: 'Filler bowl level dropped below its low limit; low-bowl alarm active' },
  { id: 'logix', port: 7031, scenario: [setTag('M3_Temp', 91.4), raise('MOTOR_OVERLOAD', 3), raise('LABEL_LOW', 20)],
    note: 'Capper motor M3 hot and overloaded; label supply low' },
  { id: 'robot', port: 7061 },
  { id: 'distillery', port: 7093 },
  { id: 'packaging', port: 7071 },
  { id: 'datacenter', port: 7081, exclude: /Energy|RunHours|AlarmWord|^SP_|Feed[AB]Kw|Heartbeat|^CRAH2_|^UPSB_|^CDUB_/ },
  { id: 'bms', port: 7111 },
  { id: 'auto', port: 7094, scenario: [setTag('PT_BathTemp', 57.3), setTag('BOOTH_CC_Humidity', 49.1)],
    note: 'Pretreatment bath above its high limit; clearcoat booth humidity below its low limit' },
];

const round = (v, decimals) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return v;
  if (Number.isInteger(v)) return v;
  const d = Number.isInteger(decimals) ? Math.min(decimals, 3) : Math.abs(v) >= 100 ? 1 : 2;
  return Number(v.toFixed(d));
};

function limitsOf(tag) {
  const out = {};
  for (const a of tag.alarms || []) {
    if (typeof a.limit !== 'number') continue;
    if (a.type === 'hi' || a.type === 'hihi') out.hi = out.hi === undefined ? a.limit : Math.min(out.hi, a.limit);
    if (a.type === 'lo' || a.type === 'lolo') out.lo = out.lo === undefined ? a.limit : Math.max(out.lo, a.limit);
  }
  return Object.keys(out).length ? out : null;
}

function compactTag(t) {
  const o = { id: t.id };
  if (t.name && t.name !== t.id) o.name = t.name;
  if (t.description) o.desc = t.description.length > MAX_DESC ? t.description.slice(0, MAX_DESC - 1) + '…' : t.description;
  let v = t.value;
  if (typeof v === 'string' && v.length > 40) v = v.slice(0, 39) + '…';
  o.value = round(v, t.decimals);
  if (t.unit) o.unit = t.unit;
  const lim = limitsOf(t);
  if (lim) o.limits = lim;
  if (t.range && typeof t.range.min === 'number') o.range = [t.range.min, t.range.max];
  return o;
}

export function compact(snap, src) {
  let tags = snap.tags.filter((t) => !Array.isArray(t.value) && t.value !== null && t.value !== undefined);
  if (src.exclude) tags = tags.filter((t) => !src.exclude.test(t.id));
  // Keep tags with limits first, then numeric, then the rest; preserve the original order inside the cap.
  const rank = (t) => (limitsOf(t) ? 0 : typeof t.value === 'number' ? 1 : 2);
  const keep = new Set([...tags].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_TAGS));
  tags = tags.filter((t) => keep.has(t)).map(compactTag);

  const now = snap.device.simTimeS !== undefined ? Date.now() : Date.now();
  let alarms = snap.alarms.active.filter((a) => a.active).map((a) => ({
    code: a.code, text: a.text, severity: a.severity, category: a.category,
    since: new Date(a.activeAt).toISOString(), acked: !!a.acked,
  }));

  const applied = [];
  for (const step of src.scenario || []) {
    if (step.op === 'set') {
      const t = tags.find((x) => x.id === step.id);
      if (!t) throw new Error(`${src.id}: scenario tag ${step.id} not in fixture`);
      applied.push(`${step.id}: ${t.value} -> ${step.value}`);
      t.value = step.value;
    } else if (step.op === 'raise') {
      const c = snap.alarms.catalog.find((x) => x.id === step.id);
      if (!c) throw new Error(`${src.id}: scenario alarm ${step.id} not in catalog`);
      alarms.push({ code: c.code, text: c.text, severity: c.severity, category: c.category,
        since: new Date(now - step.minutesAgo * 60000).toISOString(), acked: false });
      applied.push(`raised ${c.code} (${c.text})`);
    }
  }
  alarms.sort((a, b) => b.severity - a.severity);

  return {
    meta: {
      fixture: src.id, capturedAt: new Date(now).toISOString(), source: `http://${host}:${src.port}/api/snapshot`,
      scenario: applied.length ? { note: src.note, changes: applied, appliedTo: 'fixture copy only' } : null,
    },
    data: {
      simulator: snap.app.title,
      protocol: snap.app.protocol,
      device: {
        name: snap.device.name, description: snap.device.description, state: snap.device.state,
        possibleStates: snap.device.states, running: snap.device.running,
      },
      activeAlarms: alarms,
      tags,
    },
  };
}

async function main() {
  const only = process.argv.slice(2);
  await mkdir(outDir, { recursive: true });
  for (const src of SOURCES) {
    if (only.length && !only.includes(src.id)) continue;
    const url = `http://${host}:${src.port}/api/snapshot`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const fx = compact(await res.json(), src);
      const text = JSON.stringify(fx.data);
      fx.meta.chars = text.length;
      fx.meta.approxTokens = Math.round(text.length / 3.2);
      await writeFile(join(outDir, `${src.id}.json`), JSON.stringify(fx, null, 1) + '\n');
      console.log(`${src.id.padEnd(11)} ${fx.data.tags.length} tags, ${fx.data.activeAlarms.length} active alarms, ~${fx.meta.approxTokens} tokens  (${url})`);
    } catch (e) {
      console.log(`${src.id.padEnd(11)} FAILED ${url}: ${e.message}`);
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
