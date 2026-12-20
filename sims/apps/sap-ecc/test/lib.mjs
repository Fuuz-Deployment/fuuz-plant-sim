/* test helpers: a fresh simulator on free ports with its own database */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/main.mjs';

export const CONN = { user: 'RFC_FUUZ', passwd: 'Fuuz-Sim-1', client: '100', lang: 'EN' };
export const READ = { user: 'RFC_READ', passwd: 'Fuuz-Sim-1', client: '100', lang: 'EN' };

export async function start({ dir = null, preset = 'ecc-plant-1000' } = {}) {
  const d = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'sap-ecc-'));
  const ctx = await main({
    env: { PRESET: preset, STATE_FILE: path.join(d, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' },
    dbFile: path.join(d, 'ecc.sqlite'),
    protocolPort: 0, rfcPort: 0, protocolHost: '127.0.0.1',
    handleSignals: false
  });
  const base = `http://127.0.0.1:${ctx.server.port}`;
  const ui = `http://127.0.0.1:${ctx.port}`;
  const post = async (p, body, headers = {}) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  /* what the gateway driver's call({ functionName, parameters }) returns, or throws */
  const call = async (functionName, parameters = {}, connection = CONN) => {
    const r = await post('/rfc/v1/call', { connection, functionName, parameters });
    if (r.status !== 200) { const e = new Error(r.body.error?.message); e.rfc = r.body.error; e.status = r.status; throw e; }
    return r.body;
  };
  const batch = async (calls, connection = CONN, extra = {}) => (await post('/rfc/v1/batch', { connection, calls, ...extra })).body;
  const api = async (method, p, body) => { const r = await fetch(ui + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return r.json(); };
  return { ...ctx, dir: d, base, ui, post, call, batch, api, stop: async (keep = false) => { await ctx.shutdown(); if (!keep) { fs.rmSync(d, { recursive: true, force: true }); } } };
}

export const fc = (functionName, parameters = {}) => ({ functionName, parameters });
