/* Test helpers: start the app on random ports with a temp state file, fetch and parse MTConnect XML. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { XMLParser } from 'fast-xml-parser';
import { main } from '../src/main.mjs';

export const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', parseAttributeValue: false, parseTagValue: false, textNodeName: '#text', isArray: (name) => ['Device', 'DataItem', 'ComponentStream', 'Error'].includes(name) });

export async function startApp(preset, extra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mtc-'));
  const ctx = await main({
    env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: preset, AGENT_DIR: path.join(tmp, 'agent') },
    handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1', backend: 'node', ...extra
  });
  const agent = `http://127.0.0.1:${ctx.server.port}`;
  const ui = `http://127.0.0.1:${ctx.port}`;
  const stop = async () => { await ctx.server.close(); await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); };
  return { ctx, sim: ctx.sim, agent: () => `http://127.0.0.1:${ctx.server.port}`, ui, stop, tmp, agentUrl: agent };
}

/* GET → { status, text, xml } (xml parsed when the body is XML) */
export function get(url, { timeout = 5000 } = {}) {
  return new Promise((res, rej) => {
    const r = http.get(url, resp => {
      let b = '';
      resp.setEncoding('utf8');
      resp.on('data', d => { b += d; });
      resp.on('end', () => { let xml = null; if (b.startsWith('<?xml')) { xml = parser.parse(b); } res({ status: resp.statusCode, text: b, xml, headers: resp.headers }); });
    });
    r.on('error', rej);
    r.setTimeout(timeout, () => r.destroy(new Error('timeout')));
  });
}

export const api = (base, method, p, body) => fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }).then(r => r.json());
export const sleep = ms => new Promise(r => setTimeout(r, ms));

/* All observations of a streams document as [{ el, attrs, text }] */
export function observations(xml) {
  const out = [];
  /* cppagent 2.x adds the Agent device as a second DeviceStream */
  for (const ds of [].concat(xml.MTConnectStreams.Streams.DeviceStream || []))
  for (const cs of [].concat(ds.ComponentStream || [])) {
    for (const cat of ['Samples', 'Events', 'Condition']) {
      const g = cs[cat];
      if (!g) { continue; }
      for (const [el, v] of Object.entries(g)) {
        for (const o of [].concat(v)) { out.push({ el, cat, component: cs.component, id: o.dataItemId, seq: +o.sequence, text: typeof o === 'string' ? o : (o['#text'] ?? ''), ...o }); }
      }
    }
  }
  return out;
}

export const header = xml => (xml.MTConnectStreams || xml.MTConnectDevices || xml.MTConnectError || xml.MTConnectAssets).Header;

/* All data items of a probe with their component chain */
export function probeItems(xml) {
  const out = [];
  const walk = (node, el, chain) => {
    for (const di of [].concat(node?.DataItems?.DataItem || [])) { out.push({ ...di, component: el, chain }); }
    const comps = node?.Components || {};
    for (const [ce, v] of Object.entries(comps)) { for (const c of [].concat(v)) { walk(c, ce, [...chain, ce]); } }
  };
  const dev = xml.MTConnectDevices.Devices.Device[0];
  walk(dev, 'Device', ['Device']);
  return out;
}
