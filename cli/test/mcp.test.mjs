/* plant-sim mcp: the MCP handshake and tools over stdio, against a scratch copy of the repo. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOOLS } from '../src/mcp.mjs';
import { COMMANDS } from '../src/cli.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(CLI, '..');

function scratchRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plant-sim-mcp-'));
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
    assert.equal(old.protocolVersion, '2025-06-18');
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
