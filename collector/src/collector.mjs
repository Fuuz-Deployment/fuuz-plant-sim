/*
 * collector.mjs — the local stand-in for gateway subscription A (plus the fact rings of B).
 *
 *   control API  GET /plant (poll) ─┐ plant changed → GET /tags?subscription=A and =B
 *                                   ▼
 *   OPC UA  ── monitored items (per-tag sampleMs) ──▶ deadband ─▶ signalPoint ──┐
 *               Events/Ring per WorkUnit ───────────▶ RingTracker ─▶ eventPoint ├─▶ toIlp ─▶ IlpWriter ─▶ QuestDB
 *               PLC/Facts/Ring per WorkUnit (sub B) ─▶ RingTracker ─▶ factPoint ─┘
 *
 * Mirrors what Phase F's edge flow A does on the gateway, so local runs work with no gateway.
 */
import {
  OPCUAClient, AttributeIds, TimestampsToReturn, MessageSecurityMode, SecurityPolicy
} from 'node-opcua';
import { signalPoint, eventPoint, factPoint, pointToIlp } from './points.mjs';
import { Deadband } from './deadband.mjs';
import { RingTracker } from './rings.mjs';
import { IlpWriter } from './writer.mjs';
import { applyDdl, lastFactSeqs, healMaterializedViews } from './qdb.mjs';
import { NAMESPACE_URI } from '../../contracts/lib/resolve.mjs';

const EVENT_RING = 'Events/Ring';
const FACT_RING = 'PLC/Facts/Ring';
/* Opaque values that are not stored as signals: the event ring is decoded into the event tables,
   the fact ring into plc_fact (both carry up to 128/64 JSON records per change). */
const RING_SIGNALS = new Set([EVENT_RING, FACT_RING]);

const CONTROL_TIMEOUT_MS = 10000;   /* a hung control API must not stop the plant watch */

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* OPC UA Variant value → plain JS (Int64/UInt64 arrive as [hi, lo]). */
function plainValue(v) {
  if (v === null || v === undefined) { return null; }
  if (Array.isArray(v) && v.length === 2 && v.every(Number.isInteger)) { return v[0] * 4294967296 + v[1]; }
  if (v instanceof Date) { return v.toISOString(); }
  if (typeof v === 'object') { return String(v); }
  return v;
}

export class Collector {
  constructor({
    endpoint, simControl, qdbHttp,
    plantPollMs = 5000, applySchema = true, seedFacts = true, heartbeatMs = 0,
    writer = {}, log = console, src = 'live', publishingIntervalMs = 1000
  }) {
    Object.assign(this, { endpoint, simControl: simControl.replace(/\/$/, ''), qdbHttp, plantPollMs, applySchema, seedFacts, log, src, publishingIntervalMs });
    this.writer = new IlpWriter({ url: qdbHttp, log, ...writer });
    this.writerGate = !applySchema;           /* no ILP before the DDL exists (ILP would auto-create wrong tables) */
    this.ddlReady = new Promise(res => { this.ddlResolve = res; });
    if (!applySchema) { this.ddlResolve(); }
    this.deadband = new Deadband({ heartbeatMs });
    this.facts = new RingTracker('fact', { log });
    this.events = new RingTracker('event', { log });
    this.client = null;
    this.session = null;
    this.subscription = null;
    this.tags = [];
    this.plant = null;
    this.plantKey = null;
    this.stopped = false;
    this.polling = false;
    this.startedAt = new Date();
    this.st = {
      connected: false, reconnects: 0, namespaceIndex: null, plantSwaps: 0, subscribeCount: 0, monitoredItems: 0, badItems: 0, samplingGroups: {},
      lastNotificationAt: null, samples: 0, unknownEventKinds: 0, refusedPoints: 0,
      ddl: { applied: false, statements: 0, at: null, error: null },
      control: { up: null, lastError: null, lastPollAt: null },
      lastSubscribeError: null
    };
  }

  /* ── lifecycle ──────────────────────────────────────────────────────────────────────────── */
  async start() {
    this.writer.gate = () => this.writerGate;
    this.writer.start();
    if (this.applySchema) { this.ddlLoop(); }
    await this.connect();
    this.plantLoop();
    return this;
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.plantTimer);
    try { if (this.subscription) { await this.subscription.terminate(); } } catch { /* closing */ }
    try { if (this.session) { await this.session.close(); } } catch { /* closing */ }
    try { if (this.client) { await this.client.disconnect(); } } catch { /* closing */ }
    await this.writer.stop({ drain: true });
  }

  async ddlLoop() {
    let delay = 500;
    while (!this.stopped) {
      try {
        const n = await applyDdl(this.qdbHttp);
        this.st.ddl = { applied: true, statements: n, at: new Date().toISOString(), error: null };
        this.log.log(`[collector] contracts/questdb.sql applied (${n} statements)`);
        try {
          const healed = await healMaterializedViews(this.qdbHttp);
          this.st.ddl.mvRefreshed = healed;
          if (healed.length) { this.log.error('[collector] materialized views were INVALID and got a FULL refresh: ' + healed.join(', ')); }
        } catch (e) { this.log.error('[collector] could not check materialized views: ' + e.message); }
        this.writerGate = true;
        this.ddlResolve();
        this.writer.kick();
        return;
      } catch (e) {
        this.st.ddl.error = String(e.cause?.code || e.message).slice(0, 300);
        this.log.error(`[collector] QuestDB DDL not applied yet (${this.st.ddl.error}); retry in ${delay} ms`);
        await sleep(delay);
        delay = Math.min(15000, delay * 2);
      }
    }
  }

  async connect() {
    this.client = OPCUAClient.create({
      applicationName: 'plant-sim-collector',
      endpointMustExist: false,
      securityMode: MessageSecurityMode.None,
      securityPolicy: SecurityPolicy.None,
      keepSessionAlive: true,
      requestedSessionTimeout: 60000,
      connectionStrategy: { initialDelay: 1000, maxRetry: 1e9, maxDelay: 10000 }
    });
    this.client.on('backoff', (n, d) => { if (n % 10 === 0) { this.log.log(`[collector] OPC UA ${this.endpoint} unreachable, retry ${n} in ${d} ms`); } });
    this.client.on('connection_lost', () => { this.st.connected = false; this.log.error('[collector] OPC UA connection lost'); });
    this.client.on('connection_reestablished', () => { this.st.connected = true; this.st.reconnects++; this.log.log('[collector] OPC UA connection re-established'); });
    this.client.on('after_reconnection', () => { this.st.connected = true; });
    await this.client.connect(this.endpoint);
    this.session = await this.client.createSession();
    this.st.connected = true;
    this.log.log('[collector] OPC UA connected: ' + this.endpoint);
  }

  /* ── plant watch: poll GET /plant, resubscribe on change ─────────────────────────────────── */
  async plantLoop() {
    if (this.stopped || this.polling) { return; }   /* one loop: a request during a poll is served by the next one */
    this.polling = true;
    try {
      const r = await fetch(this.simControl + '/plant', { signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) });
      if (!r.ok) { throw new Error('GET /plant ' + r.status); }
      const plant = await r.json();
      this.st.control = { up: true, lastError: null, lastPollAt: new Date().toISOString() };
      const key = plant ? [plant.type, plant.size, plant.seed, plant.appliedAt].join('|') : null;
      if (key !== this.plantKey || this.resubscribeRequested) {
        const swap = this.plantKey !== null && key !== this.plantKey;
        this.resubscribeRequested = false;
        await this.subscribe(plant, key, swap);
      }
    } catch (e) {
      this.st.control = { ...this.st.control, up: false, lastError: String(e.cause?.code || e.message).slice(0, 200) };
    } finally { this.polling = false; }
    if (this.stopped) { return; }
    this.plantTimer = setTimeout(() => this.plantLoop(), this.plantPollMs);
    this.plantTimer.unref?.();
  }

  requestResubscribe() { this.resubscribeRequested = true; clearTimeout(this.plantTimer); this.plantLoop(); }

  async fetchTags(sub) {
    const r = await fetch(this.simControl + '/tags?format=json&subscription=' + sub, { signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) });
    if (!r.ok) { throw new Error('GET /tags?subscription=' + sub + ' ' + r.status); }
    const j = await r.json();
    const list = Array.isArray(j) ? j : (j.tags || []);
    return list;
  }

  async subscribe(plant, key, swap) {
    try {
      if (this.subscription) {
        try { await this.subscription.terminate(); } catch { /* old session may be gone */ }
        this.subscription = null;
      }
      this.tags = [];
      this.st.monitoredItems = 0;
      this.st.badItems = 0;
      this.st.samplingGroups = {};
      if (swap) {
        this.st.plantSwaps++;
        this.log.log(`[collector] plant changed (${this.plantKey} → ${key}): resubscribing`);
      }
      /* a different plant is a different sequence space */
      if (swap || this.plantKey === null) { this.deadband.reset(); this.facts.reset(); this.events.reset(); }
      this.plant = plant;
      this.plantKey = key;
      if (!plant) { this.log.log('[collector] no active plant; nothing to subscribe'); return; }

      const [a0, b, r] = await Promise.all([this.fetchTags('A'), this.fetchTags('B'), this.fetchTags('R')]);
      /* sub A: every tag (signals + Status + Events/*); sub R: the roofing control points (contracts/roll-former-hmi.md),
         recorded like A so reconciliation (HMI-SPEC §4.3) has them in QuestDB; sub B: only the fact ring is consumed here
         (PLC/Facts/Seq is redundant with the ring's own seq). */
      const a = [...a0, ...r];
      const tags = [...a, ...b.filter(t => t.signal === FACT_RING)];
      if (this.seedFacts) {
        await Promise.race([this.ddlReady, sleep(10000)]);
        try {
          const seeds = await lastFactSeqs(this.qdbHttp, plant.startSimTime);
          for (const [wu, s] of Object.entries(seeds)) { this.facts.seed(wu, s); }
        } catch (e) { this.log.error('[collector] could not seed fact seqs from QuestDB: ' + e.message); }
      }
      await this.monitor(await this.mapNamespace(tags));
      this.tags = tags;
      this.st.subscribeCount++;
      this.st.lastSubscribeError = null;
      this.log.log(`[collector] subscribed ${tags.length} tags (${a.length} A + ${tags.length - a.length} fact rings) for ${key}`);
      if (this.st.badItems) { this.log.error(`[collector] ${this.st.badItems} monitored items were refused by the server (unknown node ids?)`); }
    } catch (e) {
      this.st.lastSubscribeError = { at: new Date().toISOString(), message: String(e.message).slice(0, 300) };
      this.log.error('[collector] subscribe failed: ' + e.message);
      this.plantKey = null;           /* retry on the next poll */
    }
  }

  /* namespace.md: urn:plant-sim is index 1 and the tag list says ns=1. Check it against the server's
     NamespaceArray; if the server put it elsewhere, say so loudly and remap rather than read nothing. */
  async mapNamespace(tags) {
    let idx = 1;
    try {
      const arr = await this.session.readNamespaceArray();
      idx = arr.indexOf(NAMESPACE_URI);
    } catch (e) { this.log.error('[collector] could not read the NamespaceArray: ' + e.message); return tags; }
    this.st.namespaceIndex = idx;
    if (idx === 1) { return tags; }
    if (idx < 0) { this.log.error(`[collector] server has no ${NAMESPACE_URI} namespace; subscribing to ns=1 as listed`); return tags; }
    this.log.error(`[collector] CONTRACT: ${NAMESPACE_URI} is namespace ${idx} on this server, not 1 (namespace.md); remapping node ids`);
    return tags.map(t => ({ ...t, nodeId: t.nodeId.replace(/^ns=1;/, 'ns=' + idx + ';') }));
  }

  async monitor(tags) {
    const sub = await this.session.createSubscription2({
      requestedPublishingInterval: this.publishingIntervalMs, publishingEnabled: true,
      requestedLifetimeCount: 600, requestedMaxKeepAliveCount: 20, maxNotificationsPerPublish: 0, priority: 1
    });
    this.subscription = sub;
    /* one monitored-item group per sampling interval, in chunks the server will accept */
    const bySample = new Map();
    for (const t of tags) {
      const ms = RING_SIGNALS.has(t.signal) ? Math.min(t.sampleMs || 1000, 1000) : (t.sampleMs || 1000);
      if (!bySample.has(ms)) { bySample.set(ms, []); }
      bySample.get(ms).push(t);
    }
    const CHUNK = 1000;
    for (const [ms, list] of bySample) {
      for (let i = 0; i < list.length; i += CHUNK) {
        const chunk = list.slice(i, i + CHUNK);
        const queueSize = Math.max(2, Math.ceil(this.publishingIntervalMs / ms) + 1);
        const group = await sub.monitorItems(
          chunk.map(t => ({ nodeId: t.nodeId, attributeId: AttributeIds.Value })),
          { samplingInterval: ms, queueSize, discardOldest: true },
          TimestampsToReturn.Both
        );
        group.on('changed', (_mi, dv, idx) => this.onChange(chunk[idx], dv));
        group.on('err', m => this.log.error('[collector] monitored item group error: ' + m));
        this.st.monitoredItems += chunk.length;
        const revised = group.monitoredItems[0]?.monitoringParameters?.samplingInterval ?? ms;
        this.st.samplingGroups[ms] = { items: (this.st.samplingGroups[ms]?.items || 0) + chunk.length, revisedMs: revised };
        const bad = group.monitoredItems.filter(mi => mi.statusCode && mi.statusCode.isNotGood && mi.statusCode.isNotGood()).length;
        this.st.badItems += bad;
      }
    }
  }

  /* ── per notification ───────────────────────────────────────────────────────────────────── */
  onChange(tag, dv) {
    if (!tag) { return; }
    const rt = Date.now();
    this.st.samples++;
    this.st.lastNotificationAt = new Date(rt).toISOString();
    const statusCode = dv.statusCode ? dv.statusCode.value : 0;
    const value = plainValue(dv.value ? dv.value.value : null);
    const sourceTimestamp = dv.sourceTimestamp || null;
    const serverTimestamp = dv.serverTimestamp || null;

    if (tag.signal === EVENT_RING || tag.signal === FACT_RING) {
      if ((statusCode | 0) < 0 || typeof value !== 'string') { return; }   /* a Bad ring carries nothing to apply */
      const tracker = tag.signal === FACT_RING ? this.facts : this.events;
      const fresh = tracker.ingest(tag.workunit, value);
      for (const rec of fresh) {
        const p = tag.signal === FACT_RING
          ? factPoint(tag, rec, { src: this.src, rt })
          : eventPoint(tag, rec, { src: this.src, rt });
        if (!p) { this.st.unknownEventKinds++; continue; }
        this.emit(p);
      }
      return;
    }

    const sample = { value, statusCode, sourceTimestamp, serverTimestamp };
    const p = signalPoint(tag, sample, { src: this.src, rt });
    const cmp = p.fields.vs !== undefined ? p.fields.vs : (p.fields.v !== undefined ? p.fields.v : null);
    if (!this.deadband.accept(tag, cmp, p.fields.q, p.timestamp)) { return; }
    this.emit(p);
  }

  emit(p) {
    const line = pointToIlp(p);
    if (line === null) { this.st.refusedPoints++; return; }
    this.writer.push(p.measurement, line);
  }

  /* ── /stats ─────────────────────────────────────────────────────────────────────────────── */
  stats() {
    const w = this.writer.stats();
    const facts = this.facts.snapshot();
    const events = this.events.snapshot();
    const wus = new Set([...Object.keys(facts.perWorkUnit), ...Object.keys(events.perWorkUnit)]);
    const perWorkUnit = {};
    for (const wu of [...wus].sort()) {
      const f = facts.perWorkUnit[wu] || {};
      const e = events.perWorkUnit[wu] || {};
      perWorkUnit[wu] = {
        lastFactSeq: f.lastSeq ?? null, factsApplied: f.applied || 0, factGaps: f.gaps || 0, factsMissing: f.missing || 0,
        lastEventSeq: e.lastSeq ?? null, eventsApplied: e.applied || 0, eventGaps: e.gaps || 0, eventsMissing: e.missing || 0
      };
    }
    const strip = ({ perWorkUnit: _p, ...rest }) => rest;
    return {
      service: 'plant-sim-collector',
      now: new Date().toISOString(),
      startedAt: this.startedAt.toISOString(),
      uptimeSec: Math.round((Date.now() - this.startedAt.getTime()) / 1000),
      opcua: {
        endpoint: this.endpoint, connected: this.st.connected, reconnects: this.st.reconnects, namespaceIndex: this.st.namespaceIndex,
        subscribedTags: this.tags.length, monitoredItems: this.st.monitoredItems, badItems: this.st.badItems,
        samplingGroups: this.st.samplingGroups,
        lastNotificationAt: this.st.lastNotificationAt, lastSubscribeError: this.st.lastSubscribeError
      },
      plant: this.plant ? { type: this.plant.type, size: this.plant.size, seed: this.plant.seed, appliedAt: this.plant.appliedAt ?? null } : null,
      plantSwaps: this.st.plantSwaps,
      control: { url: this.simControl, ...this.st.control },
      questdb: {
        url: this.qdbHttp, up: w.up, ddl: this.st.ddl,
        lastFlush: w.lastFlush, lastError: w.lastError, consecutiveFailures: w.consecutiveFailures,
        backoffMs: w.backoffMs, nextRetryAt: w.nextRetryAt
      },
      buffer: { ...w.buffer, dropped: w.dropped, rejected: w.rejected },
      rowsPerSec: w.rowsPerSec,
      totals: {
        written: w.written,
        samplesReceived: this.st.samples,
        deadband: { ...this.deadband.stats },
        refusedPoints: this.st.refusedPoints,
        unknownEventKinds: this.st.unknownEventKinds
      },
      rings: { facts: strip(facts), events: strip(events), perWorkUnit }
    };
  }

  health() {
    return {
      ok: true, service: 'plant-sim-collector',
      opcuaConnected: this.st.connected, questdbUp: this.writer.up, ddlApplied: this.st.ddl.applied,
      subscribedTags: this.tags.length, bufferRows: this.writer.depth, plant: this.plantKey
    };
  }
}
