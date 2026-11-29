#!/usr/bin/env node
/*
 * mcp-call.mjs: call a Fuuz MCP tool over streamable HTTP, reading the arguments from a file, for payloads too
 * large to send inline (the dashboard render flow is ~64 KB).
 *
 *   node mcp-call.mjs <mcpServerName> <toolName> <args.json | args.mjs>
 *
 * The server URL and its Authorization header come from that server's entry in ~/.claude.json (the same
 * configuration Claude Code uses). The token is never printed. Prints the tool's text result.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [serverName, toolName, argsPath] = process.argv.slice(2);
if (!serverName || !toolName || !argsPath) { console.error('usage: mcp-call.mjs <server> <tool> <args.json|args.mjs>'); process.exit(2); }

const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
let server = null;
(function walk(x) {
  if (server || !x || typeof x !== 'object') { return; }
  if (x.mcpServers && x.mcpServers[serverName]) { server = x.mcpServers[serverName]; return; }
  for (const k of Object.keys(x)) { walk(x[k]); }
})(cfg);
if (!server || !server.url) { console.error(`MCP server "${serverName}" not found in ~/.claude.json`); process.exit(2); }

const args = /\.m?js$/.test(argsPath) ? (await import(pathToFileURL(path.resolve(argsPath)).href)).default : JSON.parse(fs.readFileSync(argsPath, 'utf8'));
const headers = { ...(server.headers || {}), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

async function rpc(session, body) {
  const res = await fetch(server.url, { method: 'POST', headers: session ? { ...headers, 'Mcp-Session-Id': session } : headers, body: JSON.stringify(body) });
  const text = await res.text();
  const msgs = (res.headers.get('content-type') || '').includes('text/event-stream')
    ? text.split(/\r?\n/).map(l => l.match(/^data:\s?(.*)$/)).filter(Boolean).map(m => { try { return JSON.parse(m[1]); } catch { return null; } }).filter(Boolean)
    : (() => { try { return [JSON.parse(text)]; } catch { return [{ raw: text.slice(0, 500) }]; } })();
  return { status: res.status, sid: res.headers.get('mcp-session-id') || session, msgs };
}

let r = await rpc(null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sims-mcp-call', version: '1' } } });
if (r.status >= 400) { console.error('initialize failed:', r.status, JSON.stringify(r.msgs).slice(0, 400)); process.exit(1); }
const session = r.sid;
await rpc(session, { jsonrpc: '2.0', method: 'notifications/initialized' });
r = await rpc(session, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args } });
const last = r.msgs[r.msgs.length - 1] || {};
if (last.error) { console.error('ERROR', JSON.stringify(last.error).slice(0, 1500)); process.exit(1); }
const content = (last.result && last.result.content) || last;
const out = Array.isArray(content) ? content.map(c => c.text || JSON.stringify(c)).join('\n') : JSON.stringify(content);
console.log(out);
if (last.result && last.result.isError) { process.exit(1); }
