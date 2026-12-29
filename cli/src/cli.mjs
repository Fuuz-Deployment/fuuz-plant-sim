/*
 * cli.mjs — the plant-sim command line (README.md in this folder).
 *
 * Two halves:
 *   - authoring (author.mjs): reads profiles/ and hierarchy/ from the repo, no sim needed.
 *   - live (live.mjs): drives a running sim through its control API (contracts/control-api.md).
 *
 * The contract for agents: with --json, stdout carries exactly one JSON document,
 *   { ok: true,  command, data }                       on success
 *   { ok: false, command, error: { code, message, details? } }  on failure
 * and the exit code says what kind of failure it was (EXIT below). Without --json the same data
 * is printed for people.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as author from './author.mjs';
import { SENSOR_FAULTS } from './author.mjs';
import * as live from './live.mjs';

import { EXIT, CliError, usageError } from './errors.mjs';
export { EXIT, CliError, usageError };

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const OPTIONS = {
  json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  root: { type: 'string' }, api: { type: 'string' },
  profile: { type: 'string' }, size: { type: 'string' }, seed: { type: 'string' },
  strict: { type: 'boolean' }, tags: { type: 'boolean' },
  from: { type: 'string' }, name: { type: 'string' }, force: { type: 'boolean' }, shipped: { type: 'boolean' },
  kind: { type: 'string' }, industry: { type: 'string' },
  'time-factor': { type: 'string' }, 'no-wait': { type: 'boolean' },
  'start-p': { type: 'string' }, 'pf-hours': { type: 'string' }, hold: { type: 'boolean' },
  path: { type: 'string' }, machine: { type: 'string' }, fault: { type: 'string' }, 'hold-sec': { type: 'string' },
  limit: { type: 'string' }, 'since-seq': { type: 'string' }, subscription: { type: 'string' }, format: { type: 'string' }
};

/* name → { run(ctx), help, group } */
export const COMMANDS = {
  ref: { group: 'author', run: author.ref, help: 'ref                        authoring reference: levels, behaviours, process types, expression names and functions, enums (from the schemas)' },
  schema: { group: 'author', run: author.schema, help: 'schema <archetype|profile|binding>   print a JSON schema' },
  archetypes: { group: 'author', run: author.archetypes, help: 'archetypes [--kind machine|module] [--industry x]   list reusable machine and module types' },
  archetype: { group: 'author', run: author.archetype, help: 'archetype <id>             one archetype: params, signals, failure modes' },
  types: { group: 'author', run: author.types, help: 'types                      plant types, with tag counts per size (custom = your own)' },
  profile: { group: 'author', run: author.profile, help: 'profile <plantType>        one plant type\'s profile document' },
  preview: { group: 'author', run: author.preview, help: 'preview <plantType> [--size S|M|L] [--tags]   resolve a plant offline: nodes, machines, failure modes, counts' },
  validate: { group: 'author', run: author.validate, help: 'validate [--profile id]    schema + semantic checks (contracts/validate.mjs); exit 1 on errors' },
  lint: { group: 'author', run: author.lint, help: 'lint [--profile id] [--strict]   validate plus authoring advice; --strict fails on warnings too' },
  new: { group: 'author', run: author.scaffold, help: 'new plant <id> [--from <plantType>] [--name "..."]  |  new archetype <id> --from <archetype>   scaffold files (never overwrites without --force)' },
  save: { group: 'author', run: author.save, help: 'save <plant|archetype> <file.json|->   write a whole document under its id, then validate it (saved even when invalid)' },
  delete: { group: 'author', run: author.remove, help: 'delete <plant|archetype> <id>   remove one of your own (new, save and delete refuse a shipped one; in a checkout --shipped allows it)' },
  status: { group: 'live', run: live.status, help: 'status                     health, active plant, sim time and each machine\'s state' },
  start: { group: 'live', run: live.start, help: 'start <plantType> [--size M] [--seed n] [--time-factor x] [--no-wait]   apply a plant to the running sim' },
  speed: { group: 'live', run: live.speed, help: 'speed <factor>             sim time factor, 0.1-600' },
  pause: { group: 'live', run: live.pause, help: 'pause' },
  resume: { group: 'live', run: live.resume, help: 'resume' },
  machine: { group: 'live', run: live.machine, help: 'machine <code>             one machine: state, signals with quality, recent events' },
  inject: { group: 'live', run: live.inject, help: 'inject <machine> <failureMode> [--start-p 0..1] [--pf-hours h] [--hold]   start a failure mode episode' },
  clear: { group: 'live', run: live.clear, help: 'clear <machine> [failureMode]   clear failure modes on a machine' },
  'sensor-fault': { group: 'live', run: live.sensorFault, help: 'sensor-fault (--path p | --machine m) --fault ' + SENSOR_FAULTS.join('|') + '|NONE [--hold-sec n]   hold is in SIM seconds (at x600, 600 s is one real second)' },
  events: { group: 'live', run: live.events, help: 'events [--machine m] [--since-seq n] [--limit n]' },
  tags: { group: 'live', run: live.tags, help: 'tags [--subscription A|B|none] [--format csv]   the active plant\'s tag list' }
};

export function helpText(prog = 'plant-sim') {
  const lines = [prog + ' <command> [args] [--json]' + (prog === 'plant-sim' ? ' [--root <repo>]' : '') + ' [--api <url>]', '', 'Authoring (offline, no sim needed):'];
  for (const c of Object.values(COMMANDS)) { if (c.group === 'author') { lines.push('  ' + c.help); } }
  lines.push('', 'Live (control API, default http://localhost:4851, or PLANT_SIM_API):');
  for (const c of Object.values(COMMANDS)) { if (c.group === 'live') { lines.push('  ' + c.help); } }
  lines.push('', 'For an AI assistant: ' + prog + ' mcp serves these commands as MCP tools over stdio' + (prog === 'plant-sim' ? ' [--root <repo>] [--api <url>]' : '') + '.');
  lines.push('', 'Exit codes: 0 ok, 1 invalid plant, 2 usage, 3 sim unreachable, 4 sim API error, 5 file error.');
  return lines.join('\n');
}

/**
 * Run one command. Returns the exit code; never calls process.exit (tests call this in-process).
 * io = { stdout(text), stderr(text), env, fetch }
 */
export async function run(argv, io = {}) {
  const out = io.stdout || (s => process.stdout.write(s + '\n'));
  const env = io.env || process.env;
  const prog = io.prog || 'plant-sim';
  const wantJson = argv.includes('--json');
  let name = null;
  try {
    let parsed;
    try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }); }
    catch (e) { throw usageError(e.message); }
    const { values: opts, positionals } = parsed;
    name = positionals[0] || null;
    const cmd = name && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
    if (!name || opts.help && !cmd) { out(helpText(prog)); return name || opts.help ? EXIT.OK : EXIT.USAGE; }
    if (!cmd) { throw usageError('unknown command ' + name + ' (' + prog + ' --help)'); }
    if (opts.help) { out(cmd.help); return EXIT.OK; }
    /* io.roots / io.writeRoot: the binary's built-in plants plus the user's folder; else one repo */
    const repo = path.resolve(opts.root || env.PLANT_SIM_ROOT || REPO_ROOT);
    const roots = io.roots || [repo];
    const ctx = {
      args: positionals.slice(1), opts, prog, roots, writeRoot: io.writeRoot || roots[roots.length - 1], input: io.input, hint: io.hint,
      api: (opts.api || env.PLANT_SIM_API || 'http://localhost:4851').replace(/\/+$/, ''),
      fetch: io.fetch || globalThis.fetch
    };
    const res = await cmd.run(ctx);
    if (opts.json) { out(JSON.stringify({ ok: res.exit === undefined || res.exit === EXIT.OK, command: name, data: res.data, ...(res.error ? { error: res.error } : {}), ...(res.problems ? { problems: res.problems } : {}) }, null, 2)); }
    else { out(res.text ?? JSON.stringify(res.data, null, 2)); }
    return res.exit ?? EXIT.OK;
  } catch (e) {
    const err = e instanceof CliError ? e : new CliError('INTERNAL', EXIT.IO, e.message);
    if (wantJson) { out(JSON.stringify({ ok: false, command: name, error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } }, null, 2)); }
    else { (io.stderr || (s => process.stderr.write(s + '\n')))(prog + ': ' + err.message); }
    return err.exit;
  }
}
