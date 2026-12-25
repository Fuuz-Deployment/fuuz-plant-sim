/*
 * node-agent.ts — an MTConnect agent in Node, fed directly by the feed (no SHDR hop).
 *
 * Used for the Haas presets (the real NGC agent is not cppagent: sender "NGC", header version
 * "1.2.0.1.2", a 333-entry buffer, Haas' own component element names; PROTOCOL.md §4.2, §6.12) and
 * as the fallback for every preset when the cppagent binary is not installed (native development).
 *
 * Behaviour copied from the standard and cppagent (PROTOCOL.md §2):
 *   /probe /current[?at=&path=&interval=] /sample[?from=&count=&to=&path=&interval=&heartbeat=] /assets
 *   also under /<device name or uuid>/…; ring buffer of bufferSize observations with first / last /
 *   next sequence; a checkpoint so /current?at= works anywhere in the buffer; instanceId = start
 *   time in epoch seconds, new on every restart (and on a model change); every item UNAVAILABLE at
 *   start and whenever the adapter link drops; MTConnectError documents (OUT_OF_RANGE, INVALID_XPATH,
 *   NO_DEVICE, INVALID_REQUEST, ASSET_NOT_FOUND, INVALID_URI) with 400 / 404; multipart/x-mixed-replace
 *   streaming with heartbeats, or settings.streaming = 'refuse' to close interval requests (what
 *   field reports say the Haas does).
 * The query parameters are decoded by ../schemas.ts (decodeQuery, intParam).
 */
import os from 'node:os';
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Settings } from '@fuuz-sims/sdk';
import { devicesDoc, streamsDoc, assetsDoc, errorDoc } from './xml.ts';
import type { Header, Obs, StoredObs } from './xml.ts';
import type { DataItem, DeviceModelDoc, ModelNode } from './devices.ts';
import type { Feed } from './feed.ts';
import type { LogFn } from './shdr.ts';
import { decodeQuery, intParam as decodeInt } from '../schemas.ts';
import type { MtcQuery } from '../schemas.ts';

export class MtcError extends Error {
  code: string;
  status: number;
  constructor(code: string, msg: string, status = 400) { super(msg); this.code = code; this.status = status; }
}

/* ── XPath subset ──────────────────────────────────────────────────────────────────────────── */

const attrOf = (o: object, k: string): string => String((o as Record<string, unknown>)[k] ?? '');

/*
 * Supported (enough for the paths clients really send): terms joined by '|', each a chain of
 * //Element[@attr="v" and @attr2='w'] steps. Element = DataItem (last step), a component element
 * name (Controller, Linear, Contourcontrol…), Device / Devices / Components / DataItems (structural).
 */
export function compilePath(expr: unknown, _model?: DeviceModelDoc): (di: DataItem) => boolean {
  const terms = String(expr).split('|').map(s => s.trim()).filter(Boolean);
  if (!terms.length) { throw new MtcError('INVALID_XPATH', 'empty path'); }
  const preds = terms.map(term => {
    if (!term.startsWith('/')) { throw new MtcError('INVALID_XPATH', `The path could not be parsed. Invalid syntax: ${term}`); }
    const steps: Array<{ el: string; conds: Array<[string, string]> }> = [];
    const rx = /\/\/?([A-Za-z_:][\w:.-]*|\*)(\[([^\]]*)\])?/y;
    let i = 0;
    while (i < term.length) {
      rx.lastIndex = i;
      const m = rx.exec(term);
      if (!m) { throw new MtcError('INVALID_XPATH', `The path could not be parsed. Invalid syntax: ${term}`); }
      const conds: Array<[string, string]> = [];
      if (m[3] !== undefined) {
        for (const part of m[3].split(/\s+and\s+/)) {
          const c = part.trim().match(/^@([A-Za-z]+)\s*=\s*(["'])(.*)\2$/);
          if (!c) { throw new MtcError('INVALID_XPATH', `The path could not be parsed. Unsupported predicate: ${part}`); }
          conds.push([c[1]!, c[3]!]);
        }
      }
      steps.push({ el: m[1]!, conds });
      i = rx.lastIndex;
    }
    return (di: DataItem): boolean => {
      const chain: ModelNode[] = di.ancestors || [];   /* [device, …components] */
      let ci = 0;
      for (let s = 0; s < steps.length; s++) {
        const st = steps[s]!;
        if (st.el === 'DataItem') {
          if (s !== steps.length - 1) { return false; }
          return st.conds.every(([k, v]) => attrOf(di, k) === v);
        }
        if (['Devices', 'Components', 'DataItems', '*'].includes(st.el)) { continue; }
        /* find a component (or the device) at or after ci matching this step */
        let found = -1;
        for (let k = ci; k < chain.length; k++) {
          const c = chain[k]!;
          if ((st.el === c.type || (st.el === 'Device' && c.type === 'Device')) && st.conds.every(([a, v]) => attrOf(c, a) === v)) { found = k; break; }
        }
        if (found < 0) { return false; }
        ci = found + 1;
      }
      return true;   /* path ended at a component: all its (descendant) data items */
    };
  });
  return di => preds.some(p => p(di));
}

/* ── the agent ─────────────────────────────────────────────────────────────────────────────── */

/* a data item's latest observation, or (conditions) its active lines by nativeCode ('' = the Normal / Unavailable one) */
type ItemState = StoredObs | Map<string | undefined, StoredObs>;
type State = Map<string, ItemState>;
export interface StreamInfo { kind: string; interval: number | string | undefined }
export interface AgentHooks { stream?: (info: StreamInfo) => () => void }
export interface NodeAgentOptions { settings?: () => Settings; log?: LogFn }
interface Stream { poke(): void; stop(): void }

const intParam = (v: string, name: string): number => {
  const r = decodeInt(v, name);
  if (!r.ok) { throw new MtcError('INVALID_REQUEST', r.error); }
  return r.value;
};

/* setTimeout's longest delay: anything over it would fire at once */
const MAX_MS = 2 ** 31 - 1;
const msParam = (v: string, name: string): number => {
  const n = intParam(v, name);
  if (n > MAX_MS) { throw new MtcError('INVALID_REQUEST', `'${name}' must be at most ${MAX_MS}`); }
  return n;
};
/* unread output of a stream past which its next parts wait */
const STREAM_BACKLOG = 1 << 20;

export class NodeAgent {
  feed: Feed;
  settings: () => Settings;
  log: LogFn;
  streams: Set<Stream>;
  lastInstance: number;
  onObs: (o: Obs) => void;
  onLink: (up: boolean) => void;
  onModel: () => void;
  model!: DeviceModelDoc;
  order!: Map<string, number>;
  instanceId!: number;
  modelChangeTime!: string;
  seq!: number;
  ring!: StoredObs[];
  current!: State;
  checkpoint!: State;

  /* opts: { settings: () => settings, log, client hooks via handle() } */
  constructor(feed: Feed, opts: NodeAgentOptions = {}) {
    this.feed = feed;
    this.settings = opts.settings || (() => ({}));
    this.log = opts.log || (() => {});
    this.streams = new Set();
    this.lastInstance = 0;
    this.onObs = o => { if (this.feed.linkUp) { this.add(o); } };
    this.onLink = up => { if (up) { this.ingestSnapshot(); } else { this.allUnavailable(); } };
    this.onModel = () => this.reset('device model changed');
    feed.on('obs', this.onObs);
    feed.on('link', this.onLink);
    feed.on('model', this.onModel);
    this.reset('start');
  }

  close(): void {
    this.feed.off('obs', this.onObs); this.feed.off('link', this.onLink); this.feed.off('model', this.onModel);
    for (const s of this.streams) { s.stop(); }
  }

  get s(): Settings { return this.settings() || {}; }
  get schemaVersion(): string { return String(this.s['schemaVersion'] || '1.3'); }
  get capacity(): number { return Math.max(8, Math.floor(Number(this.s['bufferSize']) || 131072)); }

  /* New buffer life: new instanceId, sequences from 1, every item UNAVAILABLE, then the snapshot. */
  reset(why: string): void {
    for (const s of this.streams) { s.stop(); }
    this.model = this.feed.model;
    const anc = new Map<string, ModelNode[]>();
    const walk = (c: ModelNode, chain: ModelNode[]) => { const here = [...chain, c]; anc.set(c.id, here); c.children.forEach(k => walk(k, here)); };
    walk(this.model.root, []);
    this.model.root.type = 'Device';
    this.order = new Map(this.model.dataItems.map((d, i) => [d.id, i]));
    for (const d of this.model.dataItems) { d.ancestors = anc.get(d.component) || [this.model.root]; }
    let id = Math.floor(Date.now() / 1000);
    if (id <= this.lastInstance) { id = this.lastInstance + 1; }
    this.instanceId = this.lastInstance = id;
    this.modelChangeTime = new Date().toISOString();
    this.seq = 1;
    this.ring = [];
    this.current = new Map();
    this.checkpoint = new Map();
    this.allUnavailable();
    if (this.feed.linkUp) { this.ingestSnapshot(); }
    this.log('info', `MTConnect agent buffer reset (${why}): instanceId ${this.instanceId}`);
  }

  allUnavailable(): void {
    const ts = Date.now();
    for (const di of this.model.dataItems) {
      this.add(di.category === 'CONDITION' ? { kind: 'condition', id: di.id, level: 'UNAVAILABLE', ts } : { kind: 'value', id: di.id, value: 'UNAVAILABLE', ts });
    }
  }

  ingestSnapshot(): void { for (const o of this.feed.snapshot()) { this.add(o); } }

  add(o: Obs): void {
    const di = this.model.byId.get(o.id);
    if (!di) { return; }
    if (o.kind === 'value') {
      const cur = this.current.get(di.id);
      if (cur && !(cur instanceof Map) && cur.kind === 'value' && cur.value === o.value) { return; }    /* agents filter duplicates */
    }
    const obs: StoredObs = { ...o, seq: this.seq++, di };
    this.ring.push(obs);
    if (this.ring.length > this.capacity) { const old = this.ring.shift(); if (old) { NodeAgent.apply(this.checkpoint, old); } }
    NodeAgent.apply(this.current, obs);
    for (const s of this.streams) { s.poke(); }
  }

  static apply(state: State, obs: StoredObs): void {
    if (obs.kind !== 'condition') { state.set(obs.di.id, obs); return; }
    const prev = state.get(obs.di.id);
    if (obs.level === 'UNAVAILABLE' || (obs.level === 'NORMAL' && !obs.nativeCode)) { state.set(obs.di.id, new Map([['', obs]])); return; }
    let m = new Map(prev instanceof Map ? prev : []);
    if (obs.level === 'NORMAL') {
      m.delete(obs.nativeCode);
      if (![...m.keys()].some(k => k !== '')) { m = new Map([['', obs]]); }
    } else { m.delete(''); m.set(obs.nativeCode, obs); }
    state.set(obs.di.id, m);
  }

  get firstSequence(): number { return this.ring[0]?.seq ?? this.seq; }
  get lastSequence(): number { return this.seq - 1; }

  header(extra: Partial<Header> = {}): Header {
    const s = this.s;
    return {
      creationTime: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), sender: s['sender'] || os.hostname(), instanceId: this.instanceId,
      version: s['headerVersion'] || `${this.schemaVersion}.0.0`, bufferSize: this.capacity,
      assetBufferSize: s['assetBufferSize'] ?? 1024, assetCount: 0, deviceModelChangeTime: this.modelChangeTime, ...extra
    };
  }

  /* ── documents ── */
  probe(): string { return devicesDoc(this.model, this.header(), this.schemaVersion, this.s['extensionNamespace']); }

  currentDoc(q: MtcQuery): string {
    const filter = q.path ? compilePath(q.path, this.model) : null;
    let state = this.current;
    let at: number | null = null;
    if (q.at !== undefined) {
      at = intParam(q.at, 'at');
      if (at < this.firstSequence - 1 || at > this.lastSequence) { throw new MtcError('OUT_OF_RANGE', `'at' must be between ${this.firstSequence - 1} and ${this.lastSequence}`); }
      state = new Map(this.checkpoint);
      for (const o of this.ring) { if (o.seq > at) { break; } NodeAgent.apply(state, o); }
    }
    const obs: StoredObs[] = [];
    for (const v of state.values()) {
      if (v instanceof Map) { for (const c of v.values()) { if (!filter || filter(c.di)) { obs.push(c); } } }
      else if (!filter || filter(v.di)) { obs.push(v); }
    }
    const rank = (d: DataItem) => this.order.get(d.id) ?? NaN;
    obs.sort((a, b) => (rank(a.di) - rank(b.di)) || (a.seq - b.seq));
    const next = at !== null ? at + 1 : this.lastSequence + 1;
    return streamsDoc(this.model, this.header({ nextSequence: next, firstSequence: this.firstSequence, lastSequence: this.lastSequence }), this.schemaVersion, obs, this.s['extensionNamespace']);
  }

  /* returns { doc, next, count } */
  sampleDoc(q: MtcQuery, fromOverride?: number): { doc: string; next: number; count: number } {
    const filter = q.path ? compilePath(q.path, this.model) : null;
    const first = this.firstSequence, last = this.lastSequence;
    const from = fromOverride ?? (q.from !== undefined ? intParam(q.from, 'from') : first);
    const count = q.count !== undefined ? intParam(q.count, 'count') : 100;
    const to = q.to !== undefined ? intParam(q.to, 'to') : null;
    if (count === 0) { throw new MtcError('INVALID_REQUEST', "'count' must not be zero"); }
    if (Math.abs(count) > this.capacity) { throw new MtcError('OUT_OF_RANGE', `'count' must be between ${-this.capacity} and ${this.capacity}`); }
    if (from < first || from > last + 1) { throw new MtcError('OUT_OF_RANGE', `'from' must be between ${first} and ${last + 1}`); }
    const obs: StoredObs[] = [];
    let next = last + 1;
    if (count > 0) {
      for (const o of this.ring) {
        if (o.seq < from) { continue; }
        if (to !== null && o.seq >= to) { next = o.seq; break; }
        if (!filter || filter(o.di)) { obs.push(o); if (obs.length >= count) { next = o.seq + 1; break; } }
      }
    } else {
      const end = to ?? last + 1;
      for (let k = this.ring.length - 1; k >= 0 && obs.length < -count; k--) { const o = this.ring[k]!; if (o.seq < end && (!filter || filter(o.di))) { obs.push(o); } }
      obs.reverse();
      const lastObs = obs[obs.length - 1];
      next = lastObs ? lastObs.seq + 1 : end;
    }
    const doc = streamsDoc(this.model, this.header({ nextSequence: next, firstSequence: first, lastSequence: last }), this.schemaVersion, obs, this.s['extensionNamespace']);
    return { doc, next, count: obs.length };
  }

  error(code: unknown, msg: unknown): string { return errorDoc(this.header(), this.schemaVersion, code, msg); }

  /* ── HTTP ── */
  /*
   * handle(req, res, hooks): hooks = { stream(info) → called when a stream opens, returns a close fn }.
   * The front server (server/index.ts) has already applied faults, latency and client tracking.
   */
  handle(req: IncomingMessage, res: ServerResponse, hooks: AgentHooks = {}): void {
    let url: URL;   /* a malformed request line answers 400 and must not end the process */
    try { url = new URL(String(req.url), 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); res.end('bad request'); return; }
    const q = decodeQuery(url.searchParams);
    let p: string;
    try { p = decodeURIComponent(url.pathname).replace(/\/+$/, '') || '/'; } catch { res.writeHead(400, { 'content-type': 'text/plain' }); res.end('bad request'); return; }
    const send = (status: number, body: string) => { res.writeHead(status, { 'Content-Type': 'text/xml', 'Cache-Control': 'private, max-age=0' }); res.end(body); };
    try {
      /* device prefix: /<name>/… or /<uuid>/… (a Haas name may contain a slash: VF-5/50) */
      const d = this.model.device;
      for (const pre of [d.name, d.uuid]) {
        if (pre && (p === '/' + pre || p.startsWith('/' + pre + '/'))) { p = p.slice(pre.length + 1) || '/'; break; }
      }
      const parts = p.split('/').filter(Boolean);
      const verb = parts[0] || 'probe';
      if (parts.length > 1 && !['asset', 'assets'].includes(verb)) { throw new MtcError('NO_DEVICE', `Could not find the device '${parts[0]}'`, 404); }
      if (req.method !== 'GET' && req.method !== 'HEAD') { throw new MtcError('UNSUPPORTED', 'Only GET is supported', 400); }
      switch (verb) {
        case 'probe': send(200, this.probe()); return;
        case 'current':
          if (q.interval !== undefined) { this.stream(req, res, q, 'current', hooks); return; }
          send(200, this.currentDoc(q)); return;
        case 'sample':
          if (q.interval !== undefined) { this.stream(req, res, q, 'sample', hooks); return; }
          send(200, this.sampleDoc(q).doc); return;
        case 'assets':
        case 'asset':
          if (parts.length > 1) { throw new MtcError('ASSET_NOT_FOUND', `Cannot find asset: ${parts.slice(1).join('/')}`, 404); }
          send(200, assetsDoc(this.header(), this.schemaVersion)); return;
        default:
          /* a single unknown segment is a device name cppagent does not know */
          throw new MtcError('NO_DEVICE', `Could not find the device '${verb}'`, 404);
      }
    } catch (e) {
      if (e instanceof MtcError) { send(e.status, this.error(e.code, e.message)); return; }
      const message = (e as Error).message;
      this.log('error', 'agent error: ' + message);
      send(500, this.error('INTERNAL_ERROR', message));
    }
  }

  stream(req: IncomingMessage, res: ServerResponse, q: MtcQuery, kind: 'current' | 'sample', hooks: AgentHooks): void {
    if (this.s['streaming'] === 'refuse') { req.socket.destroy(); return; }   /* "connection opened then closed" (Haas, reported) */
    const interval = Math.max(10, msParam(q.interval ?? '', 'interval'));
    const heartbeat = q.heartbeat !== undefined ? Math.max(2, msParam(q.heartbeat, 'heartbeat')) : 10000;
    let from = 0;
    if (kind === 'sample') { this.sampleDoc(q); from = q.from !== undefined ? Number(q.from) : this.firstSequence; }   /* validates first */
    else { this.currentDoc(q); }
    const boundary = crypto.randomBytes(16).toString('hex');
    res.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace;boundary=${boundary}`, 'Cache-Control': 'private, max-age=0', Connection: 'close' });
    const part = (doc: string) => { const b = Buffer.from(doc); res.write(`--${boundary}\r\nContent-type: text/xml\r\nContent-length: ${b.length}\r\n\r\n`); res.write(b); res.write('\r\n'); };
    let timer: NodeJS.Timeout | undefined, lastSent = 0, stopped = false, dirty = true;
    const close = hooks.stream ? hooks.stream({ kind, interval }) : () => {};
    const s: Stream = {
      poke: () => { dirty = true; },
      stop: () => { if (stopped) { return; } stopped = true; clearTimeout(timer); this.streams.delete(s); close(); res.end(); }
    };
    const tick = () => {
      if (stopped) { return; }
      /* a client that does not read gets no more parts: it falls out of the buffer (OUT_OF_RANGE) instead of filling memory */
      if (res.writableLength > STREAM_BACKLOG) { timer = setTimeout(tick, interval); return; }
      try {
        const now = Date.now();
        if (kind === 'current') {
          part(this.currentDoc(q)); lastSent = now;
        } else if (dirty || now - lastSent >= heartbeat) {
          if (from < this.firstSequence) { part(this.error('OUT_OF_RANGE', `Client can't keep up with event stream, stopping`)); s.stop(); return; }
          const r = this.sampleDoc(q, from);
          if (r.count || now - lastSent >= heartbeat) { part(r.doc); lastSent = now; }
          from = r.next;
          dirty = r.next <= this.lastSequence;
        }
      } catch (e) {
        const err = e as { code?: unknown; message?: unknown };
        part(this.error(err.code || 'INTERNAL_ERROR', err.message)); s.stop(); return;
      }
      timer = setTimeout(tick, interval);
    };
    this.streams.add(s);
    res.on('close', () => s.stop());
    tick();
  }
}
