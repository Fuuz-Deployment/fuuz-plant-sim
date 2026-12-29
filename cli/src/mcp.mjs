/*
 * mcp.mjs — the plant-sim commands as an MCP server over stdio (newline-delimited JSON-RPC 2.0).
 *
 * Each tool runs one COMMANDS entry from cli.mjs and returns the same { ok, command, data | error }
 * document that `--json` prints, so the CLI and the MCP server cannot drift apart. Authoring tools
 * read and write files (ctx.roots, ctx.writeRoot); live tools call the running sim's control API.
 *
 * Both protocol eras of the MCP specification (https://modelcontextprotocol.io/specification):
 * - 2025-11-25 and earlier: the `initialize` handshake. InitializeResult carries `instructions`
 *   (basic/lifecycle, "Initialization") and serverInfo (Implementation: name, version, title,
 *   description, websiteUrl).
 * - 2026-07-28 (the latest revision): no handshake. Each request names its version in
 *   _meta["io.modelcontextprotocol/protocolVersion"]; `server/discover` returns supportedVersions,
 *   capabilities, `instructions` and _meta["io.modelcontextprotocol/serverInfo"] (server/discover).
 *   Results carry resultType "complete"; list and read results also ttlMs and cacheScope
 *   (server/utilities/caching). Over stdio a dual-era client probes server/discover first and
 *   falls back to initialize (basic/transports/stdio), so this server answers both.
 *
 * Skills, so a client gets the authoring guide and not just the tools:
 * - the Skills extension, io.modelcontextprotocol/skills (modelcontextprotocol.io/extensions/skills,
 *   SEP-2640, defined against 2026-07-28): declared in capabilities.extensions next to
 *   `resources`; skills/list and skills/get return { uri, frontmatter, resources: [{ uri, digest
 *   "sha256:<hex>", size }] }, and the files are read with resources/read at skill://<name>/<path>.
 *   Legacy initialize declares it too, in capabilities.extensions (extensions/overview).
 * - resources (server/resources): the same skill:// files in resources/list and resources/read,
 *   for clients without the extension;
 * - prompts (server/prompts): one prompt per skill whose message is its SKILL.md, for clients that
 *   only surface prompts.
 * The skills are the folders of ctx.skillsDir (default: the repo's .claude/skills), each with a
 * SKILL.md that starts with YAML frontmatter (name, description).
 *
 * stdout carries protocol messages only: anything else goes to stderr.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { COMMANDS, EXIT, CliError } from './cli.mjs';
import { SENSOR_FAULTS } from './author.mjs';

/* the initialize era, newest first; and the per-request era */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MODERN_VERSIONS = ['2026-07-28'];
export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
const META = 'io.modelcontextprotocol/';

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const num = (description, extra = {}) => ({ type: 'number', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const SIZE = str('Plant size: S (small, the first gateway test), M, or L', { enum: ['S', 'M', 'L'] });
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const REPLACE = { ...WRITE, destructiveHint: true }; /* overwrites or removes what was there */

/* tool name → { command, description, inputSchema, ctx(args) → { args, opts, input }, annotations } */
export const TOOLS = {
  authoring_reference: {
    command: 'ref', annotations: READ, inputSchema: obj({}),
    description: 'The plant authoring vocabulary, read from the schemas: hierarchy levels, machine states, signal behaviours and their fields, process types, expression names and functions, sensor faults, and every enum. Call this first.',
    ctx: () => ({})
  },
  get_schema: {
    command: 'schema', annotations: READ, inputSchema: obj({ kind: str('Which schema', { enum: ['profile', 'archetype', 'binding'] }) }, ['kind']),
    description: 'The JSON schema for a plant profile, an archetype (a reusable machine or module type) or a binding.',
    ctx: a => ({ args: [a.kind] })
  },
  list_archetypes: {
    command: 'archetypes', annotations: READ,
    inputSchema: obj({ kind: str('machine or module', { enum: ['machine', 'module'] }), industry: str('Only archetypes tagged with this industry') }),
    description: 'Reusable machine and module types with their params, signals and failure modes. Reuse these before writing a new archetype.',
    ctx: a => ({ opts: { kind: a.kind, industry: a.industry } })
  },
  get_archetype: {
    command: 'archetype', annotations: READ, inputSchema: obj({ id: str('Archetype id') }, ['id']),
    description: 'One archetype in full: params, signals with behaviours, failure modes and their effects.',
    ctx: a => ({ args: [a.id] })
  },
  list_plant_types: {
    command: 'types', annotations: READ, inputSchema: obj({}),
    description: 'Every plant type with machine and tag counts per size. custom: true marks plants the user built; the rest ship with the simulator and are read-only. problems (also in list_archetypes and validate_plant), when there are any, lists the user\'s own files that cannot be used, with what is wrong: tell the user.',
    ctx: () => ({})
  },
  get_plant: {
    command: 'profile', annotations: READ, inputSchema: obj({ plantType: str('Plant type id') }, ['plantType']),
    description: 'A plant type\'s whole profile document. Read a shipped plant to learn the shape, or a custom one before changing it.',
    ctx: a => ({ args: [a.plantType] })
  },
  preview_plant: {
    command: 'preview', annotations: READ,
    inputSchema: obj({ plantType: str('Plant type id'), size: SIZE, tags: { type: 'boolean', description: 'Include every tag (long)' } }, ['plantType']),
    description: 'Resolve a plant offline: its nodes, machines, failure modes and counts at one size. No sim needed.',
    ctx: a => ({ args: [a.plantType], opts: { size: a.size, tags: a.tags } })
  },
  validate_plant: {
    command: 'lint', annotations: READ,
    inputSchema: obj({ plantType: str('Plant type id'), strict: { type: 'boolean', description: 'Fail on warnings too' } }, ['plantType']),
    description: 'Schema and semantic checks plus authoring advice for one plant. errors[] must be empty before the plant can run; act on warnings or say why one does not apply.',
    ctx: a => ({ opts: { profile: a.plantType, strict: a.strict } })
  },
  create_plant: {
    command: 'new', annotations: WRITE,
    inputSchema: obj({ id: str('New plant type id: lower-case letter first, then lower-case letters, digits and -'), name: str('Display name'), from: str('Copy this plant type instead of the utilities starter') }, ['id']),
    description: 'Start a new custom plant: a valid utilities starter (an air compressor and a chiller), or a copy of an existing plant. Then change it with save_plant.',
    ctx: a => ({ args: ['plant', a.id], opts: { name: a.name, from: a.from } })
  },
  create_archetype: {
    command: 'new', annotations: WRITE,
    inputSchema: obj({ id: str('New archetype id: lower-case letter first, then letters and digits'), from: str('Archetype to copy'), name: str('Display name') }, ['id', 'from']),
    description: 'Start a new archetype as a copy of the closest existing one. Change it with save_archetype.',
    ctx: a => ({ args: ['archetype', a.id], opts: { from: a.from, name: a.name } })
  },
  save_plant: {
    command: 'save', annotations: { ...REPLACE, idempotentHint: true },
    inputSchema: obj({ profile: { type: 'object', description: 'The whole profile document (see get_schema profile). Its id names the plant.' } }, ['profile']),
    description: 'Write a whole custom plant profile under its id, replacing the one there, then validate it. Start from the profile in get_plant. It is saved even when invalid so you can fix it step by step: read errors[] and save again. Shipped plants cannot be changed.',
    ctx: a => ({ args: ['plant'], input: a.profile })
  },
  save_archetype: {
    command: 'save', annotations: { ...REPLACE, idempotentHint: true },
    inputSchema: obj({ archetype: { type: 'object', description: 'The whole archetype document (see get_schema archetype). Its id names it.' } }, ['archetype']),
    description: 'Write a whole custom archetype under its id, replacing the one there, then validate it and the plants that use it. Start from get_archetype. It is saved even when invalid. Shipped archetypes cannot be changed.',
    ctx: a => ({ args: ['archetype'], input: a.archetype })
  },
  delete_plant: {
    command: 'delete', annotations: REPLACE,
    inputSchema: obj({ plantType: str('Custom plant type id') }, ['plantType']),
    description: 'Delete one of the user\'s own plant types. Ask the user first. Shipped plants cannot be deleted. A plant that is running keeps running until another is started.',
    ctx: a => ({ args: ['plant', a.plantType] })
  },
  delete_archetype: {
    command: 'delete', annotations: REPLACE,
    inputSchema: obj({ id: str('Custom archetype id') }, ['id']),
    description: 'Delete one of the user\'s own archetypes. Ask the user first. One that a plant still uses, or that ships with the simulator, is refused.',
    ctx: a => ({ args: ['archetype', a.id] })
  },
  sim_status: {
    command: 'status', annotations: { ...READ, openWorldHint: false },
    inputSchema: obj({}),
    description: 'The running simulator: active plant, sim time, speed, and each machine\'s state and active failures.',
    ctx: () => ({})
  },
  start_plant: {
    command: 'start', annotations: REPLACE,
    inputSchema: obj({ plantType: str('Plant type id'), size: SIZE, seed: int('Random seed: the same seed gives the same plant'), timeFactor: num('Sim seconds per real second, 0.1 to 600', { minimum: 0.1, maximum: 600 }) }, ['plantType']),
    description: 'Swap the running simulator to a plant type, ending the plant that runs now. Its OPC UA address space is rebuilt, so connected clients see the new tags.',
    ctx: a => ({ args: [a.plantType], opts: { size: a.size, seed: a.seed === undefined ? undefined : String(a.seed), 'time-factor': a.timeFactor === undefined ? undefined : String(a.timeFactor) } })
  },
  set_speed: {
    command: 'speed', annotations: WRITE, inputSchema: obj({ timeFactor: num('Sim seconds per real second', { minimum: 0.1, maximum: 600 }) }, ['timeFactor']),
    description: 'Change how fast sim time runs.', ctx: a => ({ args: [String(a.timeFactor)] })
  },
  pause_sim: { command: 'pause', annotations: WRITE, inputSchema: obj({}), description: 'Pause the simulator.', ctx: () => ({}) },
  resume_sim: { command: 'resume', annotations: WRITE, inputSchema: obj({}), description: 'Resume the simulator.', ctx: () => ({}) },
  get_machine: {
    command: 'machine', annotations: READ, inputSchema: obj({ machine: str('Machine code') }, ['machine']),
    description: 'One machine now: state, every signal with its value and quality, and recent events.',
    ctx: a => ({ args: [a.machine] })
  },
  inject_failure: {
    command: 'inject', annotations: WRITE,
    inputSchema: obj({ machine: str('Machine code'), failureMode: str('Failure mode id'), startP: num('How far along the P-F curve to start, 0 to 1', { minimum: 0, maximum: 1 }), pfHours: num('Hours from first sign to failure'), hold: { type: 'boolean', description: 'Hold at startP instead of progressing' } }, ['machine', 'failureMode']),
    description: 'Start a failure mode episode on a machine, to show its signature in the data.',
    ctx: a => ({ args: [a.machine, a.failureMode], opts: { 'start-p': a.startP === undefined ? undefined : String(a.startP), 'pf-hours': a.pfHours === undefined ? undefined : String(a.pfHours), hold: a.hold } })
  },
  clear_failure: {
    command: 'clear', annotations: WRITE, inputSchema: obj({ machine: str('Machine code'), failureMode: str('Only this failure mode') }, ['machine']),
    description: 'Clear failure modes on a machine.', ctx: a => ({ args: [a.machine, a.failureMode].filter(Boolean) })
  },
  sensor_fault: {
    command: 'sensor-fault', annotations: WRITE,
    inputSchema: obj({ path: str('One tag path'), machine: str('Every signal of this machine'), fault: str('Fault kind', { enum: [...SENSOR_FAULTS, 'NONE'] }), holdSec: num('How long, in SIM seconds (at x600, 600 s is one real second)') }, ['fault']),
    description: 'Make a sensor misbehave (comms loss, stale, flatline, drift, spike, counter reset and others) so its OPC UA quality and values show it; NONE clears it. Give path or machine.',
    ctx: a => ({ opts: { path: a.path, machine: a.machine, fault: a.fault, 'hold-sec': a.holdSec === undefined ? undefined : String(a.holdSec) } })
  },
  list_events: {
    command: 'events', annotations: READ,
    inputSchema: obj({ machine: str('Only this machine'), sinceSeq: int('Events after this sequence number'), limit: int('At most this many', { minimum: 1, maximum: 2000 }) }),
    description: 'Recent state changes, failures and other events.',
    ctx: a => ({ opts: { machine: a.machine, 'since-seq': a.sinceSeq === undefined ? undefined : String(a.sinceSeq), limit: a.limit === undefined ? undefined : String(a.limit) } })
  },
  list_tags: {
    command: 'tags', annotations: READ, inputSchema: obj({ subscription: str('Gateway subscription group', { enum: ['A', 'B', 'none'] }) }),
    description: 'The running plant\'s OPC UA tags (node ids, types, units), for setting up a gateway connection.',
    ctx: a => ({ opts: { subscription: a.subscription } })
  }
};

export const INSTRUCTIONS = `fuuz-sim simulates a manufacturing plant and serves it over OPC UA for the Fuuz Gateway. These tools pick, build and drive plants.

To build a custom plant from the user's description:
1. authoring_reference, then list_archetypes and get_archetype: reuse archetypes; write a new one (create_archetype from the closest, then save_archetype) only when nothing fits.
2. create_plant (a valid starter, or from a similar shipped plant), then get_plant, change the document, and save_plant. Build the tree as Area > ProductionLine/ProcessCell > WorkUnit machine > EquipmentModule modules, and pick each machine's process: continuousStrip (coil lines), cyclic (presses, moulding, CNC), batch (phases with setpoints) or continuousFlow (utilities, fillers). Wire utilities to consumers with peer.<KEY>.<Signal> (- in the key written as _). Keep size S small: it is the first gateway test.
3. Repeat save_plant until errors[] is empty, then validate_plant and act on its warnings.
4. preview_plant at S and M: check machines, failure modes and tag counts.
5. start_plant at size S, sim_status, then inject_failure on each failure mode that matters and get_machine to confirm the effect signals move. A plant that was only validated has not been shown to behave.
6. Tell the user what you built, what you checked, and the OPC UA endpoint (sim_status) to point their gateway at.

The plant-sim-authoring skill has the full guide: read it first (skills/list and skills/get, the resource skill://plant-sim-authoring/SKILL.md, or the prompt plant-sim-authoring).

Rules: expressions use only the functions in authoring_reference (no JavaScript); every machine needs at least one failure mode; shipped plants are read-only, so copy one under a new id to change it; ask before delete_plant and delete_archetype. Live tools need fuuz-sim running: if they report it unreachable, ask the user to start it.`;

const TYPES = {
  string: v => typeof v === 'string', number: v => Number.isFinite(v), integer: v => Number.isInteger(v), boolean: v => typeof v === 'boolean',
  object: v => typeof v === 'object' && !Array.isArray(v)
};
const given = v => v !== undefined && v !== null; /* clients send null for "not set" */

/* what is wrong with a call's arguments (null when nothing): the part of JSON Schema that the tools' flat inputSchemas use */
export function argumentError(schema, args) {
  if (!TYPES.object(args)) { return 'arguments must be an object'; }
  const names = Object.keys(schema.properties);
  for (const k of schema.required || []) { if (!given(args[k]) || args[k] === '') { return k + ' is required'; } }
  for (const [k, v] of Object.entries(args)) {
    if (!names.includes(k)) { return 'unknown argument ' + k + ' (' + (names.length ? 'known: ' + names.join(', ') : 'this tool takes none') + ')'; }
    const p = schema.properties[k];
    if (!given(v)) { continue; }
    if (!TYPES[p.type](v)) { return k + ' must be ' + (/^[aeiou]/.test(p.type) ? 'an ' : 'a ') + p.type; }
    if (p.enum && !p.enum.includes(v)) { return k + ' must be one of ' + p.enum.join(', ') + ': ' + v; }
    if (v < p.minimum || v > p.maximum) { return k + ' must be from ' + (p.minimum ?? 'any') + ' to ' + (p.maximum ?? 'any') + ': ' + v; }
  }
  return null;
}

/* run one tool: the CLI command with a ctx built from the tool arguments */
export async function callTool(name, args, base) {
  const tool = TOOLS[name];
  const command = tool.command;
  try {
    const { args: pos = [], opts = {}, input } = tool.ctx(args);
    const clean = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    const res = await COMMANDS[command].run({ ...base, mcp: true, args: pos, opts: clean, input });
    const ok = res.exit === undefined || res.exit === EXIT.OK;
    return { ok, command, data: res.data, ...(res.error ? { error: res.error } : {}), ...(res.problems ? { problems: res.problems } : {}) };
  } catch (e) {
    const err = e instanceof CliError ? e : new CliError('INTERNAL', EXIT.IO, e.message);
    return { ok: false, command, error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } };
  }
}

/* ── skills ── */

/* the YAML frontmatter of a SKILL.md: top-level `key: value` lines (quoted or plain) */
export function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) { return null; }
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) { out[kv[1]] = kv[2].replace(/^(["'])(.*)\1$/, '$2'); }
  }
  return out;
}

const MIME = { '.md': 'text/markdown', '.json': 'application/json', '.txt': 'text/plain', '.mjs': 'text/javascript', '.js': 'text/javascript', '.yaml': 'application/yaml', '.yml': 'application/yaml' };

/* every skill under dir: { name, uri, frontmatter, body, files: [{ uri, rel, file, size, digest, mimeType }] } */
export function loadSkills(dir) {
  if (!dir || !fs.existsSync(dir)) { return []; }
  const skills = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const root = path.join(dir, name), main = path.join(root, 'SKILL.md');
    if (!fs.existsSync(main)) { continue; }
    const text = fs.readFileSync(main, 'utf8');
    const fm = frontmatter(text);
    if (!fm?.name || !fm.description) { continue; }
    const files = [];
    const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { walk(f); } else { files.push(f); } } };
    walk(root);
    const base = 'skill://' + fm.name + '/';
    skills.push({
      name: fm.name, uri: base + 'SKILL.md', frontmatter: fm, body: text.replace(/^---[\s\S]*?\r?\n---\r?\n?/, ''),
      files: files.sort().map(f => {
        const buf = fs.readFileSync(f), rel = path.relative(root, f).split(path.sep).join('/');
        return { uri: base + rel, rel, file: f, size: buf.length, digest: 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex'), mimeType: MIME[path.extname(f).toLowerCase()] || 'application/octet-stream' };
      })
    });
  }
  return skills;
}

const skillEntry = s => ({ uri: s.uri, frontmatter: s.frontmatter, resources: s.files.map(f => ({ uri: f.uri, digest: f.digest, size: f.size })) });
export const DEFAULT_SKILLS = path.resolve(import.meta.dirname, '..', '..', '.claude', 'skills');

/*
 * Serve MCP on a pair of streams. base = { roots, writeRoot, api, fetch, prog, hint, skillsDir? };
 * info = the Implementation: { name, version, title?, description?, websiteUrl? }. extraTools:
 * { name: { description, inputSchema, annotations, run(args) → data } } the host adds (fuuz-sim: the
 * Fuuz tenant tools); extraInstructions: appended. Resolves when input ends.
 */
export function serveMcp({ base, info, input = process.stdin, output = process.stdout, log = s => process.stderr.write(s + '\n'), extraTools = {}, extraInstructions = '' }) {
  const send = msg => output.write(JSON.stringify(msg) + '\n');
  const failure = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
  const skills = loadSkills(base.skillsDir ?? DEFAULT_SKILLS);
  const files = new Map(skills.flatMap(s => s.files.map(f => [f.uri, f])));
  const capabilities = { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false }, ...(skills.length ? { extensions: { [SKILLS_EXTENSION]: {} } } : {}) };
  const CACHE = { ttlMs: 300000, cacheScope: 'public' };
  const ALL = { ...TOOLS, ...extraTools };
  const instructions = INSTRUCTIONS + (extraInstructions ? '\n\n' + extraInstructions : '');

  let negotiated = null; /* the version of the initialize handshake */

  /* one tool call at a time, in the order they came: a save is on disk before the start that follows it */
  let queue = Promise.resolve();
  const callInTurn = (name, args) => {
    const run = queue.then(async () => {
      const wrong = argumentError(ALL[name].inputSchema, args);
      if (wrong) { return { ok: false, command: name, error: { code: 'USAGE', message: wrong } }; }
      if (!Object.hasOwn(extraTools, name)) { return callTool(name, args, base); }
      try { return { ok: true, command: name, data: await extraTools[name].run(args) }; }
      catch (e) { return { ok: false, command: name, error: { code: e.code || 'FAILED', message: e.message } }; }
    });
    queue = run.catch(() => {});
    return run;
  };

  /* one message → its response, or undefined for a notification (never answered, and none needs work here) */
  const handle = async msg => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { return failure(null, -32600, 'not a JSON-RPC message'); }
    const { id, method, params } = msg;
    if (id === undefined && typeof method === 'string') { return undefined; }
    if (method === undefined && ('result' in msg || 'error' in msg)) { return undefined; } /* a response to something we never send */
    const validId = typeof id === 'string' || Number.isInteger(id);
    if (!validId || typeof method !== 'string') { return failure(validId ? id : null, -32600, 'a request needs a method and a string or integer id'); }
    const fail = (...a) => failure(id, ...a);
    /* 2026-07-28: the version rides on every request; results say resultType, lists and reads say how long they keep */
    const asked = params?._meta?.[META + 'protocolVersion'];
    const modern = typeof asked === 'string' && method !== 'initialize';
    if (modern && !MODERN_VERSIONS.includes(asked)) { return fail(-32022, 'Unsupported protocol version ' + asked, { supported: [...MODERN_VERSIONS, ...PROTOCOL_VERSIONS], requested: asked }); }
    if (modern && !params._meta[META + 'clientCapabilities']) { return fail(-32602, '_meta needs ' + META + 'clientCapabilities'); }
    const reply = (result, cacheable = false) => ({ jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result, ...(cacheable ? CACHE : {}), _meta: { [META + 'serverInfo']: info } } : result });
    const notFound = what => fail(modern ? -32602 : -32002, what + ' not found'); /* resources: -32602 since 2026-07-28, -32002 before */

    switch (method) {
      case 'initialize': {
        const v = params?.protocolVersion;
        negotiated = PROTOCOL_VERSIONS.includes(v) ? v : PROTOCOL_VERSIONS[0];
        return reply({ protocolVersion: negotiated, capabilities, serverInfo: info, instructions });
      }
      case 'server/discover':
        return { jsonrpc: '2.0', id, result: { resultType: 'complete', supportedVersions: MODERN_VERSIONS, capabilities, _meta: { [META + 'serverInfo']: info }, instructions, ttlMs: 3600000, cacheScope: 'public' } };
      case 'ping': return reply({});
      case 'tools/list':
        return reply({ tools: Object.entries(ALL).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })) }, true);
      case 'tools/call': {
        const name = params?.name;
        if (!Object.hasOwn(ALL, name ?? '')) { return fail(-32602, 'unknown tool ' + name); }
        const doc = await callInTurn(name, params.arguments ?? {});
        return reply({ content: [{ type: 'text', text: JSON.stringify(doc, null, 2) }], isError: !doc.ok });
      }
      case 'skills/list': return reply({ skills: skills.map(skillEntry) }, true);
      case 'skills/get': {
        const s = skills.find(x => x.uri === params?.uri);
        return s ? reply({ skill: skillEntry(s) }, true) : fail(-32602, 'unknown skill ' + params?.uri);
      }
      case 'resources/list':
        return reply({ resources: skills.flatMap(s => s.files.map(f => ({ uri: f.uri, name: s.name + '/' + f.rel, ...(f.rel === 'SKILL.md' ? { title: s.name + ' skill', description: s.frontmatter.description } : {}), mimeType: f.mimeType, size: f.size }))) }, true);
      case 'resources/templates/list': return reply({ resourceTemplates: [] }, true);
      case 'resources/read': {
        const f = files.get(params?.uri);
        if (!f) { return notFound('resource ' + params?.uri); }
        const buf = fs.readFileSync(f.file);
        const text = /^(text\/|application\/(json|yaml))/.test(f.mimeType);
        return reply({ contents: [{ uri: f.uri, mimeType: f.mimeType, ...(text ? { text: buf.toString('utf8') } : { blob: buf.toString('base64') }) }] }, true);
      }
      case 'prompts/list':
        return reply({ prompts: skills.map(s => ({ name: s.name, title: s.name + ' skill', description: s.frontmatter.description })) }, true);
      case 'prompts/get': {
        const s = skills.find(x => x.name === params?.name);
        if (!s) { return fail(-32602, 'unknown prompt ' + params?.name); }
        return reply({ description: s.frontmatter.description, messages: [{ role: 'user', content: { type: 'text', text: 'Follow this skill (' + s.uri + ') for the task:\n\n' + s.body } }] });
      }
      default:
        return fail(-32601, 'method not found: ' + method);
    }
  };

  const answer = msg => handle(msg).catch(e => { log('[mcp] ' + (e.stack || e.message)); return failure(msg.id, -32603, e.message); });
  const receive = async line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return failure(null, -32700, 'parse error'); }
    /* JSON-RPC batches are in 2025-03-26 only */
    if (!Array.isArray(msg) || !msg.length || negotiated !== '2025-03-26') { return answer(msg); }
    const answers = (await Promise.all(msg.map(answer))).filter(Boolean);
    return answers.length ? answers : undefined;
  };

  return new Promise(resolve => {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    const pending = new Set();
    rl.on('line', line => {
      if (!line.trim()) { return; }
      const p = receive(line).then(m => { if (m) { send(m); } });
      pending.add(p);
      p.finally(() => pending.delete(p));
    });
    rl.on('close', () => Promise.allSettled([...pending]).then(() => resolve()));
  });
}
