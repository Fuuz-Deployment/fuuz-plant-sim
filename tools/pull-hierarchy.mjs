#!/usr/bin/env node
/*
 * pull-hierarchy.mjs — READ-ONLY snapshot of the MES app's Equipment tree.
 *
 *   FUUZ_MCP_CONFIG=/home/claude/work/mes-mcp.json node tools/pull-hierarchy.mjs [--out hierarchy/mesIsa95.equipment.json]
 *
 * The simulator never talks to Fuuz at runtime. The app's hierarchy is the source of truth for
 * equipment codes, so we snapshot it into the repo and bind plant profiles against the snapshot
 * (hierarchy/bindings/*.json, checked by contracts/validate.mjs). Re-run this whenever the app's
 * hierarchy changes; the diff in git is the change log.
 *
 * Only system_query_model is called. Nothing is written to the tenant.
 *
 * Config: an mcp.json-shaped file ($FUUZ_MCP_CONFIG) holding mcpServers[<server>] = { url, headers.Authorization }.
 * Server key: $FUUZ_MCP_SERVER, default fuuz-reactinfuuz-mesIsa95. Never commit that file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = process.env.FUUZ_MCP_SERVER || 'fuuz-reactinfuuz-mesIsa95';
const argOut = process.argv.indexOf('--out');
const OUT = path.resolve(argOut > -1 ? process.argv[argOut + 1] : path.join(HERE, '..', 'hierarchy', 'mesIsa95.equipment.json'));

function loadServer() {
  const file = process.env.FUUZ_MCP_CONFIG;
  if (!file || !fs.existsSync(file)) { throw new Error('set FUUZ_MCP_CONFIG to an mcp.json-shaped file'); }
  const srv = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers?.[SERVER];
  const auth = srv?.headers?.Authorization || srv?.headers?.authorization;
  if (!srv?.url || !auth) { throw new Error('server ' + SERVER + ' missing url/Authorization in ' + file); }
  return { url: srv.url, auth };
}

const conn = loadServer();
let sessionId = null;
let nextId = 1;

/* Streamable HTTP answers as SSE ("data: {...}") or plain JSON. */
const parseBody = text => {
  const data = text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim());
  const raw = data.length ? data[data.length - 1] : text.trim();
  return raw ? JSON.parse(raw) : null;
};

async function rpc(method, params, notification = false) {
  const body = notification ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: nextId++, method, params };
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: conn.auth };
  if (sessionId) { headers['mcp-session-id'] = sessionId; }
  const res = await fetch(conn.url, { method: 'POST', headers, body: JSON.stringify(body) });
  sessionId = res.headers.get('mcp-session-id') || sessionId;
  const text = await res.text();
  if (notification) { return null; }
  if (!res.ok) { throw new Error(method + ' HTTP ' + res.status + ': ' + text.slice(0, 400)); }
  const parsed = parseBody(text);
  if (parsed?.error) { throw new Error(method + ': ' + JSON.stringify(parsed.error).slice(0, 600)); }
  return parsed?.result;
}

async function queryAll(modelName, fields) {
  const rows = [];
  let after;
  for (;;) {
    const args = { service: 'application', modelName, fields, where: {}, first: 1000, responseFormat: 'json' };
    if (after) { args.after = after; }
    const r = await rpc('tools/call', { name: 'system_query_model', arguments: args });
    const text = (r?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    if (r?.isError) { throw new Error(modelName + ': ' + text.slice(0, 600)); }
    const page = JSON.parse(text.slice(text.indexOf('[')));
    rows.push(...page);
    /* The tool returns no page info; a short page is the last one. Cursor support is used if offered. */
    const m = text.match(/"endCursor"\s*:\s*"([^"]+)"/);
    if (page.length < 1000 || !m) { break; }
    after = m[1];
  }
  return rows;
}

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'plant-sim-pull-hierarchy', version: '1.0.0' } });
await rpc('notifications/initialized', {}, true);

const equipment = await queryAll('Equipment', ['id', 'code', 'equipmentLevelId', 'parentEquipmentId']);
const byId = new Map(equipment.map(e => [e.id, e]));
const pathOf = e => { const p = []; for (let x = e; x; x = byId.get(x.parentEquipmentId)) { p.unshift(x.code); } return p.join('/'); };

const snapshot = {
  _about: 'READ-ONLY snapshot of the MES app Equipment tree. Regenerate with tools/pull-hierarchy.mjs; never hand-edit.',
  tenant: 'mesIsa95',
  app: 'isa95-pure-mes',
  pulledAt: new Date().toISOString(),
  count: equipment.length,
  equipment: equipment
    .map(e => ({ code: e.code, level: e.equipmentLevelId, parentCode: byId.get(e.parentEquipmentId)?.code || null, path: pathOf(e) }))
    .sort((a, b) => a.path.localeCompare(b.path))
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(snapshot, null, 2) + '\n');
console.log('wrote ' + equipment.length + ' equipment rows -> ' + path.relative(process.cwd(), OUT));
