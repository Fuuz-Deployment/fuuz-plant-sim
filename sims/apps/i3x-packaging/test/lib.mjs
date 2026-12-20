/* Test helpers: start the app on random ports with a temp state file; a small i3X client. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { main } from '../src/main.mjs';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function startApp(extra = {}, env = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'i3x-'));
  const ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', ...env }, handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1', ...extra });
  const base = () => `http://127.0.0.1:${ctx.server.port}/v1`;
  const ui = `http://127.0.0.1:${ctx.port}`;
  const stop = async () => { await ctx.server.close(); await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); };
  return { ctx, sim: ctx.sim, base, ui, stop };
}

/* raw request → { status, headers, body (parsed JSON or text) }; gzip decoded when asked for */
export function request(url, { method = 'GET', body, headers = {}, gzip = false, timeout = 5000 } = {}) {
  return new Promise((res, rej) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request(url, { method, headers: { Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...(gzip ? { 'Accept-Encoding': 'gzip' } : {}), ...headers } }, resp => {
      const chunks = [];
      resp.on('data', c => chunks.push(c));
      resp.on('end', () => {
        let buf = Buffer.concat(chunks);
        if (resp.headers['content-encoding'] === 'gzip') { buf = zlib.gunzipSync(buf); }
        const text = buf.toString('utf8');
        let parsed = text;
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        res({ status: resp.statusCode, headers: resp.headers, body: parsed });
      });
    });
    r.on('error', rej);
    r.setTimeout(timeout, () => r.destroy(new Error('timeout')));
    if (data) { r.write(data); }
    r.end();
  });
}

export const client = base => ({
  get: (p, o) => request(base() + p, o),
  post: (p, body, o) => request(base() + p, { method: 'POST', body, ...o }),
  put: (p, body, o) => request(base() + p, { method: 'PUT', body, ...o })
});

/* SSE reader: collects every `data:` event as parsed JSON */
export function openStream(url, body, { gzip = false } = {}) {
  const events = [];
  const waiters = [];
  let resp = null;
  const data = Buffer.from(JSON.stringify(body));
  const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, Accept: 'text/event-stream', ...(gzip ? { 'Accept-Encoding': 'gzip' } : {}) } });
  const ready = new Promise((res, rej) => {
    req.on('response', r => {
      resp = r;
      const src = r.headers['content-encoding'] === 'gzip' ? r.pipe(zlib.createGunzip()) : r;
      let buf = '';
      src.setEncoding('utf8');
      src.on('data', d => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = block.split('\n').find(l => l.startsWith('data: '));
          if (line) { events.push(JSON.parse(line.slice(6))); waiters.splice(0).forEach(w => w()); }
        }
      });
      res(r);
    });
    req.on('error', rej);
  });
  req.write(data); req.end();
  const closed = new Promise(res => req.on('close', res));
  return {
    ready, events, closed,
    get status() { return resp?.statusCode; },
    get headers() { return resp?.headers; },
    next: (ms = 4000) => new Promise((res, rej) => { const n = events.length; const t = setTimeout(() => rej(new Error('no SSE event')), ms); const w = () => { if (events.length > n) { clearTimeout(t); res(events[events.length - 1]); } else { waiters.push(w); } }; waiters.push(w); }),
    close: () => req.destroy()
  };
}

/* VQT rules from the guide (and the CESMII conformance validators) */
export const QUALITIES = ['Good', 'GoodNoData', 'Bad', 'Uncertain'];
export function vqtProblems(v, p = 'vqt') {
  const out = [];
  if (!v || typeof v !== 'object') { return [`${p} missing`]; }
  if (!QUALITIES.includes(v.quality)) { out.push(`${p}.quality ${v.quality}`); }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v.timestamp)) { out.push(`${p}.timestamp ${v.timestamp}`); }
  if (v.value === null && ['Good', 'Uncertain'].includes(v.quality)) { out.push(`${p}: null with ${v.quality}`); }
  if (v.value !== null && v.value !== undefined && ['Bad', 'GoodNoData'].includes(v.quality)) { out.push(`${p}: value with ${v.quality}`); }
  if (!('value' in v)) { out.push(`${p}.value missing`); }
  return out;
}
