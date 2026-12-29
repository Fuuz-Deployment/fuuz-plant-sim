/* plant-sim mcp: the MCP handshake and tools over stdio, against a scratch copy of the repo. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOOLS, frontmatter, argumentError, serveMcp, SKILLS_EXTENSION } from '../src/mcp.mjs';
import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { COMMANDS } from '../src/cli.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(CLI, '..');

/* the scratch folders this file made, removed when its tests end (only these) */
const scratchDirs = [];
after(() => { for (const d of scratchDirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* still in use (Windows): left for the OS */ } } });

function scratchRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plant-sim-mcp-'));
  scratchDirs.push(dir);
  fs.cpSync(path.join(REPO, 'profiles', '_archetypes'), path.join(dir, 'profiles', '_archetypes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'hierarchy', 'bindings'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'hierarchy', 'mesIsa95.equipment.json'), path.join(dir, 'hierarchy', 'mesIsa95.equipment.json'));
  fs.cpSync(path.join(REPO, 'contracts'), path.join(dir, 'contracts'), { recursive: true, filter: s => !s.includes('node_modules') });
  return dir;
}

/* a client: send(method, params) → result (or throws the JSON-RPC error) */
function client(env) {
  const child = spawn(process.execPath, [path.join(CLI, 'bin', 'plant-sim.mjs'), 'mcp'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let next = 1;
  const waiting = new Map();
  const stray = [];
  child.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const msg = JSON.parse(line); /* every stdout line must be JSON-RPC */
      if (waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); } else { stray.push(msg); }
    }
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, m => (m.error ? reject(Object.assign(new Error(m.error.message), { code: m.error.code })) : resolve(m.result)));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const call = async (name, args = {}) => {
    const r = await request('tools/call', { name, arguments: args });
    return { isError: r.isError, doc: JSON.parse(r.content[0].text) };
  };
  const close = () => new Promise(r => { child.on('exit', r); child.stdin.end(); });
  return { request, notify, call, close, stray };
}

test('every tool runs a real command and has an object schema', () => {
  for (const [name, t] of Object.entries(TOOLS)) {
    assert.ok(COMMANDS[t.command], name + ' → ' + t.command);
    assert.equal(t.inputSchema.type, 'object', name);
    for (const r of t.inputSchema.required) { assert.ok(t.inputSchema.properties[r], name + ' requires ' + r); }
    assert.ok(/^[a-z_]+$/.test(name) && name.length <= 64, name);
  }
});

test('handshake, tool list, and a build loop over stdio', async () => {
  const root = scratchRoot();
  const c = client({ PLANT_SIM_ROOT: root, PLANT_SIM_API: 'http://127.0.0.1:9' });
  try {
    const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.protocolVersion, '2025-06-18');
    assert.equal(init.serverInfo.name, 'plant-sim');
    assert.ok(init.capabilities.tools);
    assert.match(init.instructions, /save_plant/);
    c.notify('notifications/initialized');
    const old = await c.request('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'x', version: '0' } });
    assert.equal(old.protocolVersion, '2025-11-25', 'an unknown version gets the newest of the initialize era');
    assert.deepEqual(await c.request('ping'), {});

    const { tools } = await c.request('tools/list');
    assert.equal(tools.length, Object.keys(TOOLS).length);
    assert.ok(tools.find(t => t.name === 'delete_plant').annotations.destructiveHint);

    const ref = await c.call('authoring_reference');
    assert.equal(ref.isError, false);
    assert.ok(ref.doc.data.behaviors.length > 0);

    const made = await c.call('create_plant', { id: 'mcp-plant', name: 'From MCP' });
    assert.equal(made.isError, false, JSON.stringify(made.doc));
    const got = await c.call('get_plant', { plantType: 'mcp-plant' });
    const profile = got.doc.data.profile;
    profile.tree[0].children[1].machine.archetype = 'nope';
    const bad = await c.call('save_plant', { profile });
    assert.equal(bad.isError, true);
    assert.ok(bad.doc.data.errors.length > 0);
    profile.tree[0].children[1].machine.archetype = 'chiller';
    const good = await c.call('save_plant', { profile });
    assert.equal(good.isError, false, JSON.stringify(good.doc));
    const lint = await c.call('validate_plant', { plantType: 'mcp-plant' });
    assert.equal(lint.doc.data.valid, true);
    const pv = await c.call('preview_plant', { plantType: 'mcp-plant', size: 'M' });
    assert.equal(pv.doc.data.machines.length, 2);

    const live = await c.call('sim_status');
    assert.equal(live.isError, true);
    assert.equal(live.doc.error.code, 'UNREACHABLE');

    await assert.rejects(c.request('tools/call', { name: 'nope', arguments: {} }), e => e.code === -32602);
    await assert.rejects(c.request('no/such/method'), e => e.code === -32601);
    assert.deepEqual(c.stray, []);
  } finally { await c.close(); }
});

/* the MCP spec's own channels for instructions and skills: initialize (2025-11-25), server/discover
   (2026-07-28), the Skills extension (skills/list, skills/get, resources/read of skill://), and the
   resource and prompt fallbacks */
test('instructions and the authoring skill, over both protocol eras', async () => {
  const skillFile = path.join(REPO, '.claude', 'skills', 'plant-sim-authoring', 'SKILL.md');
  const raw = fs.readFileSync(skillFile);
  const c = client({ PLANT_SIM_ROOT: scratchRoot(), PLANT_SIM_API: 'http://127.0.0.1:9' });
  try {
    const init = await c.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.protocolVersion, '2025-11-25');
    assert.match(init.instructions, /plant-sim-authoring/);
    assert.ok(init.capabilities.resources && init.capabilities.prompts);
    assert.deepEqual(init.capabilities.extensions, { [SKILLS_EXTENSION]: {} });

    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' }, 'io.modelcontextprotocol/clientCapabilities': {} };
    const disc = await c.request('server/discover', { _meta: meta });
    assert.equal(disc.resultType, 'complete');
    assert.deepEqual(disc.supportedVersions, ['2026-07-28']);
    assert.match(disc.instructions, /save_plant/);
    assert.equal(disc._meta['io.modelcontextprotocol/serverInfo'].name, 'plant-sim');
    assert.ok(disc.capabilities.resources, 'the Skills extension needs resources');
    assert.ok(disc.capabilities.extensions[SKILLS_EXTENSION]);
    assert.ok(disc.ttlMs >= 0 && ['public', 'private'].includes(disc.cacheScope));

    const list = await c.request('skills/list', { _meta: meta });
    assert.equal(list.resultType, 'complete');
    assert.ok(list.ttlMs >= 0 && list.cacheScope);
    const skill = list.skills.find(s => s.frontmatter.name === 'plant-sim-authoring');
    assert.ok(skill, JSON.stringify(list.skills));
    assert.equal(skill.uri, 'skill://plant-sim-authoring/SKILL.md');
    assert.deepEqual(skill.frontmatter, frontmatter(raw.toString('utf8')));
    assert.ok(skill.frontmatter.description.length > 20);
    const main = skill.resources.find(r => r.uri === skill.uri);
    assert.equal(main.size, raw.length);
    assert.equal(main.digest, 'sha256:' + crypto.createHash('sha256').update(raw).digest('hex'));
    assert.deepEqual((await c.request('skills/get', { _meta: meta, uri: skill.uri })).skill, skill);
    await assert.rejects(c.request('skills/get', { _meta: meta, uri: 'skill://nope/SKILL.md' }), e => e.code === -32602);

    const read = await c.request('resources/read', { _meta: meta, uri: skill.uri });
    assert.equal(read.contents[0].text, raw.toString('utf8'));
    assert.equal(read.contents[0].mimeType, 'text/markdown');
    await assert.rejects(c.request('resources/read', { _meta: meta, uri: 'skill://nope/SKILL.md' }), e => e.code === -32602);
    await assert.rejects(c.request('resources/read', { uri: 'skill://nope/SKILL.md' }), e => e.code === -32002, 'the 2025 code without the 2026 _meta');
    await assert.rejects(c.request('tools/list', { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } }), e => e.code === -32022 && /Unsupported protocol version/.test(e.message));
    await assert.rejects(c.request('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } }), e => e.code === -32602, 'the client\'s capabilities are required');

    const res = await c.request('resources/list');
    assert.ok(res.resources.some(r => r.uri === skill.uri && r.mimeType === 'text/markdown'));
    assert.equal(res.resultType, undefined, 'no 2026 fields in the 2025 era');
    const prompts = await c.request('prompts/list');
    assert.deepEqual(prompts.prompts.map(p => p.name), ['plant-sim-authoring']);
    const prompt = await c.request('prompts/get', { name: 'plant-sim-authoring' });
    assert.equal(prompt.messages[0].role, 'user');
    assert.ok(prompt.messages[0].content.text.includes('# Authoring a plant type'));
    assert.equal((await c.request('tools/list', { _meta: meta })).resultType, 'complete');
    assert.deepEqual(c.stray, []);
  } finally { await c.close(); }
});

/* the server on streams: lines in → the messages it wrote, once the input has ended */
async function exchange(lines, { extraTools = {}, base = {} } = {}) {
  const input = new PassThrough(), output = new PassThrough();
  let text = '';
  output.on('data', d => { text += d; });
  const done = serveMcp({ base: { roots: [REPO], writeRoot: REPO, api: 'http://127.0.0.1:9', fetch: globalThis.fetch, prog: 'plant-sim', ...base }, info: { name: 't', version: '0' }, input, output, log: () => {}, extraTools });
  input.end(lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''));
  await done;
  return text.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}
const rpc = (id, method, params) => ({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params });
const toolCall = (id, name, args) => rpc(id, 'tools/call', { name, arguments: args });

test('lines that are not requests: an error for a bad one, silence for a notification or a response, and the server goes on', async () => {
  const out = await exchange(['null', '5', '{bad', { jsonrpc: '2.0', id: 1 }, { jsonrpc: '2.0', id: null, method: 'ping' }, { jsonrpc: '2.0', id: 9, result: {} },
    rpc(undefined, 'tools/list'), toolCall(undefined, 'delete_plant', { plantType: 'x' }), rpc(2, 'ping')]);
  assert.deepEqual(out.map(m => [m.id, m.error?.code ?? 'ok']).sort(), [[null, -32600], [null, -32600], [null, -32700], [1, -32600], [null, -32600], [2, 'ok']].sort());
});

test('batches: answered as one in 2025-03-26, refused in every other version', async () => {
  const init = v => rpc(1, 'initialize', { protocolVersion: v });
  const batch = [rpc(2, 'ping'), rpc(undefined, 'notifications/initialized'), rpc(3, 'ping')];
  const old = await exchange([init('2025-03-26'), batch]);
  assert.deepEqual(old.find(Array.isArray).map(m => m.id), [2, 3]);
  assert.equal((await exchange([init('2025-06-18'), batch])).find(m => m.id === null).error.code, -32600);
});

test('arguments are checked before a tool runs, extra tools included; inherited names are no tool', async () => {
  const ran = [];
  const extraTools = { assign: { description: 'd', inputSchema: { type: 'object', properties: { simulator: { type: 'string' }, tenant: { type: 'string' } }, required: ['simulator'], additionalProperties: false }, run: async a => { ran.push(a); return {}; } } };
  const out = await exchange([toolCall(1, 'assign', { simulator: 's', tenantId: 'B' }), toolCall(2, 'assign', {}), toolCall(3, 'assign', { simulator: 's', tenant: null }), toolCall(4, 'constructor', {}), toolCall(5, 'preview_plant', { plantType: 'food-beverage', size: 5 })], { extraTools });
  const at = id => out.find(m => m.id === id);
  assert.match(at(1).result.content[0].text, /unknown argument tenantId \(known: simulator, tenant\)/);
  assert.equal(at(1).result.isError, true);
  assert.match(at(2).result.content[0].text, /simulator is required/);
  assert.equal(at(3).result.isError, false);
  assert.equal(at(4).error.code, -32602);
  assert.match(at(5).result.content[0].text, /size must be a string/);
  assert.deepEqual(ran, [{ simulator: 's', tenant: null }]);

  const speed = TOOLS.set_speed.inputSchema;
  assert.equal(argumentError(speed, { timeFactor: 60 }), null);
  assert.match(argumentError(speed, { timeFactor: 9999 }), /from 0.1 to 600/);
  assert.match(argumentError(TOOLS.start_plant.inputSchema, { plantType: 'x', seed: 1.5 }), /seed must be an integer/);
  assert.match(argumentError(TOOLS.list_archetypes.inputSchema, { kind: 'bogus' }), /one of machine, module/);
  assert.match(argumentError(speed, []), /must be an object/);
});

test('tool calls run one at a time, in order', async () => {
  const log = [];
  const tool = (name, ms) => ({ description: name, inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false }, run: async () => { log.push(name + ' starts'); await new Promise(r => setTimeout(r, ms)); log.push(name + ' ends'); if (name === 'save') { throw new Error('no'); } return {}; } });
  await exchange([toolCall(1, 'save', {}), toolCall(2, 'start', {})], { extraTools: { save: tool('save', 50), start: tool('start', 0) } });
  assert.deepEqual(log, ['save starts', 'save ends', 'start starts', 'start ends']);
});

test('a size that includes an unknown node is saved and reported in errors[]; a new id fits its schema', async () => {
  const root = scratchRoot();
  const base = { roots: [root], writeRoot: root };
  const doc = (out, id) => JSON.parse(out.find(m => m.id === id).result.content[0].text);
  const made = await exchange([toolCall(1, 'create_plant', { id: 'mine' }), toolCall(2, 'get_plant', { plantType: 'mine' }),
    toolCall(3, 'create_plant', { id: 'myPlant' }), toolCall(4, 'create_archetype', { id: 'my-pump', from: 'centrifugalPump' }), toolCall(5, 'create_archetype', { id: 'myPump', from: 'centrifugalPump' })], { base });
  assert.match(doc(made, 3).error.message, /new plant must .*: myPlant/);
  assert.match(doc(made, 4).error.message, /new archetype must .*: my-pump/);
  assert.equal(doc(made, 5).ok, true);
  const { profile } = doc(made, 2).data;
  profile.sizes.S.include = ['GONE'];
  const saved = await exchange([toolCall(1, 'save_plant', { profile }), toolCall(2, 'validate_plant', { plantType: 'mine' })], { base });
  for (const id of [1, 2]) {
    assert.equal(doc(saved, id).error.code, 'INVALID');
    assert.deepEqual(doc(saved, id).data.errors.map(e => e.message), ['size S includes unknown node GONE']);
  }
});

test('shipped plants are read-only over MCP in a checkout too, and tools that overwrite say so', async () => {
  const file = path.join(REPO, 'profiles', 'food-beverage', 'profile.json'), before = fs.readFileSync(file, 'utf8');
  const root = scratchRoot();
  fs.mkdirSync(path.join(root, 'profiles', 'food-beverage'));
  fs.writeFileSync(path.join(root, 'profiles', 'food-beverage', 'profile.json'), before);
  const out = await exchange([toolCall(1, 'save_plant', { profile: { id: 'food-beverage' } }), toolCall(2, 'delete_plant', { plantType: 'food-beverage' }), toolCall(3, 'delete_archetype', { id: 'chiller' }),
    toolCall(4, 'create_plant', { id: 'mine' }), toolCall(5, 'create_plant', { id: 'mine' })], { base: { roots: [root], writeRoot: root } });
  const doc = id => JSON.parse(out.find(m => m.id === id).result.content[0].text);
  for (const id of [1, 2, 3]) { assert.equal(doc(id).error.code, 'READ_ONLY'); assert.ok(!doc(id).error.message.includes('--'), doc(id).error.message); }
  assert.equal(fs.readFileSync(path.join(root, 'profiles', 'food-beverage', 'profile.json'), 'utf8'), before);
  assert.match(doc(5).error.message, /save_plant/);
  for (const name of ['save_plant', 'save_archetype', 'delete_plant', 'delete_archetype', 'start_plant']) { assert.equal(TOOLS[name].annotations.destructiveHint, true, name); }
});
