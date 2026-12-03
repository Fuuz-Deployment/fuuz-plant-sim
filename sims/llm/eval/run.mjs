#!/usr/bin/env node
// Run the Sim LLM eval against LM Studio: for each model, load it (GPU, then CPU-only),
// ask the 20 questions in questions.mjs over the fixtures, and record speed, JSON validity
// and accuracy. Raw results go to results/<YYYY-MM-DD>.json (merged by model + mode).
//
//   node sims/llm/eval/run.mjs                                   # every model, gpu + cpu
//   node sims/llm/eval/run.mjs --models qwen/qwen3.5-4b --modes cpu
//   node sims/llm/eval/run.mjs --only q01,q18 --modes gpu        # a quick smoke test
//   node sims/llm/eval/run.mjs --models google/gemma-4-e2b --modes gpu --max-tokens 1500 --label 1500tok
//   node sims/llm/eval/run.mjs --no-load --models my-model       # use a model you loaded yourself
//   node sims/llm/eval/run.mjs --report results/2026-12-02.json  # print the summary table only
//   node sims/llm/eval/run.mjs --rescore results/2026-12-02.json # re-score saved replies after editing questions.mjs
//
// Env: LMSTUDIO_URL (default http://127.0.0.1:1234), LMS (path to the lms CLI).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { QUESTIONS, score } from './questions.mjs';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.LMSTUDIO_URL || 'http://127.0.0.1:1234';
const LMS = process.env.LMS || (existsSync(join(homedir(), '.lmstudio/bin/lms.exe')) ? join(homedir(), '.lmstudio/bin/lms.exe')
  : existsSync(join(homedir(), '.lmstudio/bin/lms')) ? join(homedir(), '.lmstudio/bin/lms') : 'lms');
const IDENT = 'sim-llm-eval';

export const SYSTEM_PROMPT = "You are a plant floor assistant. Answer only from the simulator data supplied. Say 'not in the data' when the data does not answer the question. Never suggest writing to the equipment. Reply as JSON with answer, findings and confidence.";

export const RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'plant_answer',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        answer: { type: 'string' },
        findings: { type: 'array', items: { type: 'string' } },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['answer', 'findings', 'confidence'],
      additionalProperties: false,
    },
  },
};

export const DEFAULT_MODELS = [
  'qwen/qwen3.5-4b', 'qwen/qwen3.5-2b', 'mistralai/ministral-3-3b', 'google/gemma-4-e4b',
  'google/gemma-4-e2b', 'ibm/granite-4-micro', 'microsoft/phi-4-mini-reasoning',
];

function args() {
  const a = process.argv.slice(2);
  const get = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
  return {
    models: get('--models', DEFAULT_MODELS.join(',')).split(',').filter(Boolean),
    modes: get('--modes', 'gpu,cpu').split(',').filter(Boolean),
    only: get('--only', '').split(',').filter(Boolean),
    ctx: Number(get('--ctx', 8192)),
    maxTokens: Number(get('--max-tokens', 400)),
    label: get('--label', ''),
    out: get('--out', join(here, 'results', `${new Date().toISOString().slice(0, 10)}.json`)),
    noLoad: a.includes('--no-load'),
    cpuRuntime: get('--cpu-runtime', 'auto'),
    report: get('--report', null),
    rescore: get('--rescore', null),
  };
}

// ---------- memory sampling (Windows: LM Studio processes; any OS: nvidia-smi if present)
async function gpuUsedMiB() {
  try { const { stdout } = await run('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits']); return Number(stdout.trim().split('\n')[0]); } catch { return null; }
}
async function lmRamMiB() {
  if (process.platform !== 'win32') return null;
  const ps = "(Get-Process | Where-Object { $_.Path -like '*LM Studio*' -or $_.Path -like '*\\.lmstudio\\*' } | Where-Object { $_.ProcessName -ne 'lms' } | Measure-Object -Property WorkingSet64 -Sum).Sum";
  try { const { stdout } = await run('powershell', ['-NoProfile', '-Command', ps]); return Math.round(Number(stdout.trim()) / 1048576); } catch { return null; }
}
function sampler() {
  let stop = false, peakRam = null, peakGpu = null;
  const loop = (async () => {
    while (!stop) {
      const [r, g] = await Promise.all([lmRamMiB(), gpuUsedMiB()]);
      if (r !== null) peakRam = Math.max(peakRam ?? 0, r);
      if (g !== null) peakGpu = Math.max(peakGpu ?? 0, g);
      await new Promise((res) => setTimeout(res, 2000));
    }
  })();
  return { async end() { stop = true; await loop; return { peakRam, peakGpu }; } };
}

// ---------- lms CLI
async function lms(...a) {
  const { stdout, stderr } = await run(LMS, a, { maxBuffer: 1 << 24, timeout: 15 * 60000 });
  return (stdout + stderr).trim();
}
// On a machine with an NVIDIA/Vulkan engine selected, "--gpu off" still runs prompt processing on
// the GPU. For a true CPU-only number, CPU mode switches LM Studio to its CPU engine
// (llama.cpp-<os>-avx2) for the load and switches back afterwards. --cpu-runtime none skips this.
async function runtimes() {
  const out = await lms('runtime', 'ls');
  return out.split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => /^llama\.cpp-/.test(p[0]))
    .map((p) => ({ alias: p[0], selected: p.includes('✓') }));
}
export async function selectedRuntime() { return (await runtimes()).find((r) => r.selected)?.alias ?? null; }
export async function cpuRuntime() {
  const cpu = (await runtimes()).map((r) => r.alias).filter((a) => /-avx2@/.test(a) && !/cuda|vulkan|rocm|metal|nvidia/i.test(a));
  const v = (a) => a.split('@')[1].split('.').map(Number);
  return cpu.sort((a, b) => { const x = v(a), y = v(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0; })[0] ?? null;
}
async function loadModel(key, mode, ctx) {
  await lms('unload', '--all').catch(() => {});
  const t0 = performance.now();
  const out = await lms('load', key, '--gpu', mode === 'cpu' ? 'off' : 'max', '-c', String(ctx), '--parallel', '1', '--identifier', IDENT, '-y');
  const loadS = (performance.now() - t0) / 1000;
  let info = null;
  try { info = JSON.parse(await lms('ps', '--json')).find((m) => m.identifier === IDENT) || null; } catch {}
  return { loadS, out, info };
}

// ---------- one streamed chat completion
export async function ask(model, fixtureData, question, { maxTokens = 400, timeoutMs = 10 * 60000 } = {}) {
  const body = {
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      // The request time goes first so LM Studio's prompt cache cannot reuse an earlier copy of the
      // same fixture: in the dashboard every request carries a fresh snapshot.
      { role: 'user', content: `Request time: ${new Date().toISOString()}\nSimulator data (JSON):\n${JSON.stringify(fixtureData)}\n\nQuestion: ${question}` },
    ],
    response_format: RESPONSE_FORMAT,
    temperature: 0.2,
    max_tokens: maxTokens,
    stream: true,
    stream_options: { include_usage: true },
  };
  const t0 = performance.now();
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  let buf = '', content = '', reasoning = '', tFirst = null, tFirstContent = null, chunks = 0, usage = null, finish = null;
  const dec = new TextDecoder();
  for await (const part of res.body) {
    buf += dec.decode(part, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let j; try { j = JSON.parse(data); } catch { continue; }
      if (j.usage) usage = j.usage;
      const ch = j.choices?.[0];
      if (!ch) continue;
      if (ch.finish_reason) finish = ch.finish_reason;
      const d = ch.delta || {};
      const r = d.reasoning_content ?? d.reasoning ?? '';
      const c = d.content ?? '';
      if (r || c) { chunks++; tFirst ??= performance.now(); }
      if (c) tFirstContent ??= performance.now();
      reasoning += r; content += c;
    }
  }
  const tEnd = performance.now();
  const completion = usage?.completion_tokens ?? chunks;
  const genS = tFirst ? (tEnd - tFirst) / 1000 : null;
  return {
    content, reasoning, finish, usage,
    ttftS: tFirst ? (tFirst - t0) / 1000 : null,
    ttfcS: tFirstContent ? (tFirstContent - t0) / 1000 : null,
    totalS: (tEnd - t0) / 1000,
    completionTokens: completion,
    tokPerS: genS && completion > 1 ? (completion - 1) / genS : null,
  };
}

export function parseReply(content) {
  let j;
  try { j = JSON.parse(content); } catch { return { parsed: false, valid: false, reply: null }; }
  const ok = j && typeof j.answer === 'string' && Array.isArray(j.findings) && j.findings.every((f) => typeof f === 'string') &&
    typeof j.confidence === 'number' && j.confidence >= 0 && j.confidence <= 1;
  return { parsed: true, valid: !!ok, reply: j && typeof j === 'object' ? j : null };
}

const median = (xs) => { const v = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)] : null; };
const mean = (xs) => { const v = xs.filter((x) => typeof x === 'number'); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

export function summarize(r) {
  const qs = r.questions || [];
  const n = qs.length || 1;
  const un = qs.filter((q) => q.kind === 'unanswerable');
  return {
    model: r.model, mode: r.mode, loadS: r.load?.loadS ?? null,
    ttftS: median(qs.map((q) => q.ttftS)), tokPerS: median(qs.map((q) => q.tokPerS)),
    secPerAnswer: mean(qs.map((q) => q.totalS)),
    jsonParsePct: Math.round((100 * qs.filter((q) => q.parsed).length) / n),
    jsonValidPct: Math.round((100 * qs.filter((q) => q.valid).length) / n),
    accuracyPct: Math.round((100 * qs.filter((q) => q.ok).length) / n),
    unanswerable: `${un.filter((q) => q.ok).length}/${un.length}`,
    truncated: qs.filter((q) => q.finish === 'length').length,
    peakRamMiB: r.memory?.peakRam ?? null, ramBaselineMiB: r.memory?.ramBaseline ?? null, peakGpuMiB: r.memory?.peakGpu ?? null, gpuBaselineMiB: r.memory?.gpuBaseline ?? null,
  };
}

function printTable(results) {
  const f = (x, d = 1) => (x === null || x === undefined ? '-' : typeof x === 'number' ? x.toFixed(d) : String(x));
  console.log('\nmodel                           mode  load_s  ttft_s  tok/s  s/answer  parse% json%  acc%  unans  trunc  +ramMiB +gpuMiB');
  for (const r of results) {
    const s = summarize(r);
    if (r.error) { console.log(`${r.model.padEnd(31)} ${r.mode.padEnd(5)} ERROR ${r.error}`); continue; }
    console.log(`${s.model.padEnd(31)} ${s.mode.padEnd(5)} ${f(s.loadS).padStart(6)}  ${f(s.ttftS, 2).padStart(6)}  ${f(s.tokPerS).padStart(5)}  ${f(s.secPerAnswer).padStart(8)}  ${String(s.jsonParsePct).padStart(5)} ${String(s.jsonValidPct).padStart(5)}  ${String(s.accuracyPct).padStart(4)}  ${s.unanswerable.padStart(5)}  ${String(s.truncated).padStart(5)}  ${f(s.peakRamMiB !== null && s.ramBaselineMiB !== null ? s.peakRamMiB - s.ramBaselineMiB : null, 0).padStart(7)}  ${f(s.peakGpuMiB !== null && s.gpuBaselineMiB !== null ? s.peakGpuMiB - s.gpuBaselineMiB : null, 0).padStart(6)}`);
  }
}

async function main() {
  const o = args();
  if (o.rescore) {
    // Re-apply the current scorer in questions.mjs to saved replies (no model calls).
    const doc = JSON.parse(await readFile(o.rescore, 'utf8'));
    const byId = Object.fromEntries(QUESTIONS.map((q) => [q.id, q]));
    for (const r of doc.runs) {
      for (const row of r.questions) {
        const q = byId[row.id]; if (!q || row.content === undefined) continue;
        const fx = JSON.parse(await readFile(join(here, 'fixtures', `${q.fixture}.json`), 'utf8'));
        const { parsed, valid, reply } = parseReply(row.content);
        const sc = score(q.expect(fx), parsed && reply && typeof reply.answer === 'string' ? reply : null, row.content);
        Object.assign(row, { parsed, valid, ok: sc.ok, why: sc.why });
      }
      r.summary = summarize(r);
    }
    doc.rescoredAt = new Date().toISOString();
    await writeFile(o.rescore, JSON.stringify(doc, null, 1) + '\n');
    printTable(doc.runs); return;
  }
  if (o.report) { const doc = JSON.parse(await readFile(o.report, 'utf8')); printTable(doc.runs); return; }

  const qs = QUESTIONS.filter((q) => !o.only.length || o.only.includes(q.id));
  // Never ask two questions on the same fixture back to back, so LM Studio's prompt cache cannot
  // reuse the previous fixture and time to first token reflects a fresh snapshot (as in the dashboard).
  for (let i = 1; i < qs.length - 1; i++) if (qs[i].fixture === qs[i - 1].fixture) [qs[i], qs[i + 1]] = [qs[i + 1], qs[i]];
  const fixtures = {};
  for (const q of qs) fixtures[q.fixture] ??= JSON.parse(await readFile(join(here, 'fixtures', `${q.fixture}.json`), 'utf8'));

  await mkdir(dirname(o.out), { recursive: true });
  const doc = existsSync(o.out) ? JSON.parse(await readFile(o.out, 'utf8')) : { createdAt: new Date().toISOString(), runs: [] };
  doc.systemPrompt = SYSTEM_PROMPT; if (!o.label) doc.params = { temperature: 0.2, max_tokens: o.maxTokens, ctx: o.ctx, response_format: RESPONSE_FORMAT };
  doc.host = { platform: process.platform, node: process.version };
  const save = async () => { doc.updatedAt = new Date().toISOString(); await writeFile(o.out, JSON.stringify(doc, null, 1) + '\n'); };

  const restoreRuntime = o.noLoad ? null : await selectedRuntime().catch(() => null);
  doc.restoredRuntime = restoreRuntime;
  const restore = async () => { if (restoreRuntime) await lms('runtime', 'select', restoreRuntime).catch(() => {}); };
  process.on('SIGINT', async () => { await lms('unload', '--all').catch(() => {}); await restore(); process.exit(130); });
  for (const model of o.models) {
    for (const mode of o.modes) {
      const runMode = o.label ? `${mode}-${o.label}` : mode;
      const rec = { model, mode: runMode, maxTokens: o.maxTokens, startedAt: new Date().toISOString(), questions: [] };
      console.log(`\n=== ${model} [${runMode}]`);
      try {
        let id = model;
        if (!o.noLoad) {
          await lms('unload', '--all').catch(() => {});
          rec.memory = { gpuBaseline: await gpuUsedMiB(), ramBaseline: await lmRamMiB() };
          if (mode === 'cpu' && o.cpuRuntime !== 'none') {
            const rt = o.cpuRuntime === 'auto' ? await cpuRuntime() : o.cpuRuntime;
            if (!rt) throw new Error('no CPU llama.cpp engine installed (lms runtime get llama.cpp-win-x86_64-avx2), or pass --cpu-runtime none');
            await lms('runtime', 'select', rt);
            rec.runtime = rt;
          } else {
            if (restoreRuntime) await lms('runtime', 'select', restoreRuntime);
            rec.runtime = await selectedRuntime().catch(() => null);
          }
          const s = sampler();
          rec.load = await loadModel(model, mode, o.ctx);
          id = IDENT;
          console.log(`loaded in ${rec.load.loadS.toFixed(1)} s`);
          // Warm-up (not scored): first request after load pays one-off setup costs.
          await ask(id, { note: 'warm-up' }, 'Reply with answer "ok".', { maxTokens: 20 }).catch((e) => console.log('warm-up failed:', e.message));
          for (const q of qs) await one(q);
          const m = await s.end();
          rec.memory = { ...rec.memory, ...m };
        } else {
          for (const q of qs) await one(q);
        }
        async function one(q) {
          const fx = fixtures[q.fixture];
          const expected = q.expect(fx);
          const row = { id: q.id, kind: q.kind, fixture: q.fixture, question: q.q };
          try {
            const r = await ask(id, fx.data, q.q, { maxTokens: o.maxTokens });
            const { parsed, valid, reply } = parseReply(r.content);
            const sc = score(expected, parsed && reply && typeof reply.answer === 'string' ? reply : null, r.content);
            Object.assign(row, { parsed, valid, ok: sc.ok, why: sc.why, ttftS: r.ttftS, ttfcS: r.ttfcS, totalS: r.totalS, tokPerS: r.tokPerS,
              promptTokens: r.usage?.prompt_tokens ?? null, completionTokens: r.completionTokens, finish: r.finish,
              content: r.content, reasoning: r.reasoning ? r.reasoning.slice(0, 4000) : undefined });
          } catch (e) {
            Object.assign(row, { valid: false, ok: false, why: `error: ${e.message}` });
          }
          rec.questions.push(row);
          console.log(`${q.id} ${row.ok ? 'PASS' : 'FAIL'} json=${row.valid ? 'y' : 'n'} ${row.totalS?.toFixed(1) ?? '-'}s ${row.tokPerS?.toFixed(1) ?? '-'} tok/s ${row.ok ? '' : row.why}`);
        }
      } catch (e) {
        rec.error = e.message.slice(0, 500);
        console.log('ERROR', rec.error);
      }
      rec.finishedAt = new Date().toISOString();
      rec.summary = summarize(rec);
      doc.runs = doc.runs.filter((r) => !(r.model === model && r.mode === runMode)).concat(rec);
      await save();
    }
  }
  if (!o.noLoad) { await lms('unload', '--all').catch(() => {}); await restore(); }
  printTable(doc.runs);
  console.log(`\nresults: ${o.out}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
