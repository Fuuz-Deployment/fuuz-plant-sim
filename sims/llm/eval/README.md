# Sim LLM eval

Picks the small local models we recommend for the "Sim LLM" feature: a Fuuz dashboard sends a
question plus a JSON snapshot of a plant simulator to LM Studio (OpenAI-compatible API) and
shows the answer. This folder measures, per model, on GPU and CPU-only: load time, time to
first token, tokens per second, seconds per answer, valid-JSON rate, accuracy, and peak memory.

Plain Node.js 22 (built-in `fetch`), no npm dependencies.

| File | What it does |
|---|---|
| `capture.mjs` | Reads `GET /api/snapshot` from 8 running simulators and saves trimmed fixtures to `fixtures/` |
| `questions.mjs` | The 20 questions; expected answers are computed by code from the fixtures, plus the scorer |
| `run.mjs` | Loads each model with the `lms` CLI, asks every question, writes `results/<date>.json` |
| `fixtures/*.json` | `meta` (source, capture time, scenario) and `data` (what the model sees) |
| `results/*.json` | Raw results: every reply, timings, token counts, pass/fail reason, a summary per run |

## Rerun

1. Start LM Studio and its server (Developer tab, or `lms server start`), default port 1234.
2. Download the models: `lms get qwen/qwen3.5-4b -y` (and the others listed in `run.mjs`,
   `DEFAULT_MODELS`).
3. Optional, only to refresh the fixtures: start the simulators (in the fuuz-sim app, or each from
   its source: `node tools/fetch-sims.mjs all`, then its README) and run `node sims/llm/eval/capture.mjs`. It only issues GETs. The committed fixtures
   are what the numbers in `results/` were measured on; recapturing changes the inputs, and the
   expected answers follow automatically.
4. Run:

   ```sh
   node sims/llm/eval/run.mjs                                 # all models, GPU then CPU-only
   node sims/llm/eval/run.mjs --models qwen/qwen3.5-4b --modes cpu
   node sims/llm/eval/run.mjs --only q01,q18 --modes gpu       # smoke test
   node sims/llm/eval/run.mjs --report sims/llm/eval/results/2026-12-03.json
   node sims/llm/eval/run.mjs --rescore sims/llm/eval/results/2026-12-03.json  # after editing the scorer
   ```

   Each model is loaded with `lms load <model> --gpu max|off -c 8192 --parallel 1 --identifier sim-llm-eval`
   after `lms unload --all`, gets one unscored warm-up request, then the 20 questions. All
   models are unloaded at the end. `LMSTUDIO_URL` and `LMS` override the server URL and the CLI
   path. `--no-load --models <id>` uses a model you already loaded in LM Studio.

   CPU mode switches LM Studio to its CPU engine for the load (install it once with
   `lms runtime get llama.cpp-win-x86_64-avx2 -y`) and switches back to the engine that was
   selected before when the run ends. Reason: with a CUDA engine selected, `--gpu off` still runs
   prompt processing on the GPU (we saw 80 % GPU use), which hides most of the CPU cost of a 4K
   token snapshot. `--cpu-runtime none` skips the switch; `--cpu-runtime <alias>` picks one.
   If you stop a run with Ctrl+C it restores the engine; if it is killed, run
   `lms runtime select <your engine>` (see `lms runtime ls`).

A full run of 7 models on GPU and CPU takes several hours; the CPU half dominates (about a
minute per answer on CPU).

## What the model gets

- System prompt (fixed): *You are a plant floor assistant. Answer only from the simulator data
  supplied. Say 'not in the data' when the data does not answer the question. Never suggest
  writing to the equipment. Reply as JSON with answer, findings and confidence.*
- User message: `Request time: <ISO time>\nSimulator data (JSON):\n<fixture.data>\n\nQuestion: <question>`.
  The time comes first so LM Studio's prompt cache cannot reuse an earlier copy of the same
  fixture (the dashboard always sends a fresh snapshot), and questions on the same fixture are
  never asked back to back.
- `response_format: json_schema` `{answer: string, findings: string[], confidence: number 0-1}`,
  `temperature 0.2`, `max_tokens 400`, streamed.

## Fixtures

Each fixture holds the device (name, state, possible states, running), the active alarms
(code, text, severity, category, since) and at most 120 tags (id, short description, value,
unit, alarm `limits` {lo, hi}, display `range`). Tags with limits are kept first. Prompts are
about 2.5K to 5K tokens, inside an 8K context with room for the answer.

Three fixtures carry a small scenario so the out-of-limit and root-cause questions have
something to find. It is applied to the saved copy only, never to the simulator, and is listed
in `meta.scenario`: `food` (filler bowl level low + low-bowl alarm), `logix` (capper motor M3
hot + overload alarm, label stock low), `auto` (pretreatment bath and clearcoat booth humidity
outside limits). The `auto` press double-blank alarm and the `distillery` labeler jam were live.

## Scoring

Simple code checks in `questions.mjs`, on the `answer` plus `findings` text:

- number: some number in the `answer` field is within 1 % of the expected value (and the unit, if asked);
- keyword: required words or tag ids present (and contradicting words absent);
- unanswerable (3 questions): the answer says "not in the data" (or "not available in the data").

A reply counts as valid JSON when it parses and matches the schema (`jsonValidPct`); `jsonParsePct` only requires that it parses. Accuracy is scored on any reply that parses (or the raw text if it does not), so a schema slip such as `confidence: 95` does not also cost accuracy. `finish: "length"` in the
results means the model hit `max_tokens` (common for models that think before answering).

Memory: `peakRamMiB - ramBaselineMiB` is the extra peak working set (resident RAM, including the memory-mapped weights) of the LM Studio processes, mainly `llama-server` (Windows only);
`peakGpuMiB - gpuBaselineMiB` the extra VRAM from `nvidia-smi`, sampled every 2 s.

## Results, 2026-12-03

RTX GPU and CPU-only, 20 questions each, `max_tokens 400` unless marked `1500tok`. Raw numbers:
`node run.mjs --report results/2026-12-03.json`.

| Model | Mode | s/answer | Valid JSON | Accuracy | Not-in-data 3/3 | Cut off | Extra VRAM MiB |
|---|---|---|---|---|---|---|---|
| google/gemma-4-e2b | gpu, 1500tok | 3.5 | 100 % | **95 %** | 3/3 | 0 | 2,875 |
| google/gemma-4-e4b | gpu, 1500tok | 5.0 | 95 % | 90 % | 3/3 | 0 | 4,473 |
| qwen/qwen3.5-4b | gpu, 1500tok | 11.3 | 75 % | 80 % | 2/3 | 5 | 4,035 |
| qwen/qwen3.5-2b | gpu | 1.4 | 100 % | 75 % | 2/3 | 0 | 2,443 |
| qwen/qwen3.5-2b | cpu | 20.6 | 100 % | 75 % | 2/3 | 0 | |
| mistralai/ministral-3-3b | gpu | 1.9 | 35 % | 70 % | 3/3 | 1 | 4,025 |
| google/gemma-4-e2b | gpu / cpu | 2.8 / 29.6 | 60 / 50 % | 70 / 65 % | 3/3 | 8 / 10 | 2,875 |
| google/gemma-4-e4b | gpu / cpu | 3.8 / 55.4 | 60 / 65 % | 70 / 85 % | 3/3 | 8 / 7 | 4,473 |
| ibm/granite-4-micro | gpu / cpu | 1.3 / 54.4 | 25 % | 65 % | 3/3 | 0 | 2,917 |
| microsoft/phi-4-mini-reasoning | gpu / cpu | 1.4 / 44.3 | 65 / 45 % | 40 % | 3/3 | 0 | 3,677 |
| qwen/qwen3.5-4b | gpu / cpu | 4.4 / 71.8 | 0 % | 0 % | 0/3 | 20 | 4,035 |

- **With a GPU: Gemma 4 E2B with `max_tokens 1500`.** Best accuracy (95 %), always valid JSON, every
  "not in the data" right, 3.5 s an answer, and the smallest memory footprint. At 400 tokens its thinking
  is cut off, which is the whole difference.
- **CPU only: Qwen 3.5 2B.** The fastest on CPU (about 20 s) and always valid JSON, but 75 % accurate and
  it missed one unanswerable question. Gemma 4 E2B at 1500 tokens was not measured on CPU; expect it to be
  slower than its 30 s at 400 tokens.
- Qwen 3.5 4B thinks past 400 tokens on every question (0 %); at 1500 it reaches 80 % but takes 11 s on GPU.
- Granite 4 Micro reports confidence as 0 to 100 (schema fails); Ministral 3 3B often breaks the schema;
  Phi 4 Mini Reasoning is fast but only 40 % accurate.
- Whatever the model: clamp `confidence`, and do sums and limit checks in code rather than asking the model.
