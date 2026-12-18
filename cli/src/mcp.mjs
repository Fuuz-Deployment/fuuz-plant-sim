/*
 * mcp.mjs — the plant-sim commands as an MCP server over stdio (newline-delimited JSON-RPC 2.0).
 *
 * Each tool runs one COMMANDS entry from cli.mjs and returns the same { ok, command, data | error }
 * document that `--json` prints, so the CLI and the MCP server cannot drift apart. Authoring tools
 * read and write files (ctx.roots, ctx.writeRoot); live tools call the running sim's control API.
 *
 * Only what MCP clients need is implemented: initialize, ping, tools/list, tools/call, and empty
 * resources/prompts lists. stdout carries protocol messages only: anything else goes to stderr.
 */
import readline from 'node:readline';
import { COMMANDS, EXIT, CliError } from './cli.mjs';
import { SENSOR_FAULTS } from './author.mjs';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const num = (description, extra = {}) => ({ type: 'number', description, ...extra });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const SIZE = str('Plant size: S (small, the first gateway test), M, or L', { enum: ['S', 'M', 'L'] });
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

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
    description: 'Every plant type with machine and tag counts per size. custom: true marks plants the user built; the rest ship with the simulator and are read-only.',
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
    inputSchema: obj({ id: str('New plant type id: lower-case letter first, then letters, digits and -'), name: str('Display name'), from: str('Copy this plant type instead of the utilities starter') }, ['id']),
    description: 'Start a new custom plant: a valid utilities starter (an air compressor and a chiller), or a copy of an existing plant. Then change it with save_plant.',
    ctx: a => ({ args: ['plant', a.id], opts: { name: a.name, from: a.from } })
  },
  create_archetype: {
    command: 'new', annotations: WRITE,
    inputSchema: obj({ id: str('New archetype id'), from: str('Archetype to copy'), name: str('Display name') }, ['id', 'from']),
    description: 'Start a new archetype as a copy of the closest existing one. Change it with save_archetype.',
    ctx: a => ({ args: ['archetype', a.id], opts: { from: a.from, name: a.name } })
  },
  save_plant: {
    command: 'save', annotations: { ...WRITE, idempotentHint: true },
    inputSchema: obj({ profile: { type: 'object', description: 'The whole profile document (see get_schema profile). Its id names the plant.' } }, ['profile']),
    description: 'Write a whole custom plant profile under its id, then validate it. It is saved even when invalid so you can fix it step by step: read errors[] and save again. Shipped plants cannot be changed.',
    ctx: a => ({ args: ['plant'], input: a.profile })
  },
  save_archetype: {
    command: 'save', annotations: { ...WRITE, idempotentHint: true },
    inputSchema: obj({ archetype: { type: 'object', description: 'The whole archetype document (see get_schema archetype). Its id names it.' } }, ['archetype']),
    description: 'Write a whole custom archetype under its id, then validate the plants. Shipped archetypes cannot be changed.',
    ctx: a => ({ args: ['archetype'], input: a.archetype })
  },
  delete_plant: {
    command: 'delete', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: obj({ plantType: str('Custom plant type id') }, ['plantType']),
    description: 'Delete one of the user\'s own plant types. Ask the user first. Shipped plants cannot be deleted.',
    ctx: a => ({ args: ['plant', a.plantType] })
  },
  sim_status: {
    command: 'status', annotations: { ...READ, openWorldHint: false },
    inputSchema: obj({}),
    description: 'The running simulator: active plant, sim time, speed, and each machine\'s state and active failures.',
    ctx: () => ({})
  },
  start_plant: {
    command: 'start', annotations: WRITE,
    inputSchema: obj({ plantType: str('Plant type id'), size: SIZE, seed: num('Random seed: the same seed gives the same plant'), timeFactor: num('Sim seconds per real second, 0.1 to 600', { minimum: 0.1, maximum: 600 }) }, ['plantType']),
    description: 'Swap the running simulator to a plant type. Its OPC UA address space is rebuilt, so connected clients see the new tags.',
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
    inputSchema: obj({ path: str('One tag path'), machine: str('Every signal of this machine'), fault: str('Fault kind', { enum: SENSOR_FAULTS }), holdSec: num('How long, in SIM seconds (at x600, 600 s is one real second)') }, ['fault']),
    description: 'Make a sensor misbehave (comms loss, stale, flatline, drift, spike, counter reset) so its OPC UA quality and values show it. Give path or machine.',
    ctx: a => ({ opts: { path: a.path, machine: a.machine, fault: a.fault, 'hold-sec': a.holdSec === undefined ? undefined : String(a.holdSec) } })
  },
  list_events: {
    command: 'events', annotations: READ,
    inputSchema: obj({ machine: str('Only this machine'), sinceSeq: num('Events after this sequence number'), limit: num('At most this many', { minimum: 1, maximum: 2000 }) }),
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

Rules: expressions use only the functions in authoring_reference (no JavaScript); every machine needs at least one failure mode; shipped plants are read-only, so copy one under a new id to change it; ask before delete_plant. Live tools need fuuz-sim running: if they report it unreachable, ask the user to start it.`;

/* run one tool: the CLI command with a ctx built from the tool arguments */
export async function callTool(name, args, base) {
  const tool = TOOLS[name];
  if (!tool) { return { ok: false, command: name, error: { code: 'UNKNOWN_TOOL', message: 'unknown tool ' + name } }; }
  const command = tool.command;
  try {
    const { args: pos = [], opts = {}, input } = tool.ctx(args || {});
    const clean = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    const res = await COMMANDS[command].run({ ...base, args: pos, opts: clean, input });
    const ok = res.exit === undefined || res.exit === EXIT.OK;
    return { ok, command, data: res.data, ...(res.error ? { error: res.error } : {}) };
  } catch (e) {
    const err = e instanceof CliError ? e : new CliError('INTERNAL', EXIT.IO, e.message);
    return { ok: false, command, error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } };
  }
}

/*
 * Serve MCP on a pair of streams. base = { roots, writeRoot, api, fetch, prog, hint }; info =
 * { name, version }. Resolves when input ends.
 */
export function serveMcp({ base, info, input = process.stdin, output = process.stdout, log = s => process.stderr.write(s + '\n') }) {
  const send = msg => output.write(JSON.stringify(msg) + '\n');
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  const handle = async msg => {
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    if (!method) { return; } /* a response to something we never send */
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
          serverInfo: info, instructions: INSTRUCTIONS
        });
      }
      case 'ping': return reply(id, {});
      case 'tools/list':
        return reply(id, { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })) });
      case 'tools/call': {
        const name = params?.name;
        if (!TOOLS[name]) { return fail(id, -32602, 'unknown tool ' + name); }
        const doc = await callTool(name, params.arguments, base);
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(doc, null, 2) }], isError: !doc.ok });
      }
      case 'resources/list': return reply(id, { resources: [] });
      case 'resources/templates/list': return reply(id, { resourceTemplates: [] });
      case 'prompts/list': return reply(id, { prompts: [] });
      default:
        if (isRequest) { return fail(id, -32601, 'method not found: ' + method); }
    }
  };

  return new Promise(resolve => {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    const pending = new Set();
    rl.on('line', line => {
      if (!line.trim()) { return; }
      let msg;
      try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); return; }
      const p = Promise.resolve(handle(msg)).catch(e => {
        log('[mcp] ' + (e.stack || e.message));
        if (msg.id !== undefined && msg.id !== null) { fail(msg.id, -32603, e.message); }
      });
      pending.add(p);
      p.finally(() => pending.delete(p));
    });
    rl.on('close', () => Promise.allSettled([...pending]).then(() => resolve()));
  });
}
