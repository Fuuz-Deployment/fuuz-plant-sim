/*
 * Mocks of the services the console reaches besides the sim, so every tab can be built and
 * screenshot-tested headless:
 *
 *   /api/harness/*    contracts/harness-api.md        (agent F is building the real one)
 *   /api/collector/*  collector/README.md § GET /stats
 *   /api/netctl/*     netctl/README.md (GET/POST /wan)
 *   /api/qdb/exec     QuestDB /exec, for the queries the console issues (src/lib/qdb.js) only
 *
 * Everything is driven by the mock plant (engine.mjs), so the numbers move with it.
 * Mock-only coupling, chosen to rehearse Phase F: cutting the WAN at netctl also takes the
 * harness sink offline, because in Phase F the 5-minute push runs on the gateway and needs the WAN.
 * The local collector is NOT affected by a cut, which is the point of the demo.
 */
import { STATES } from '../../contracts/lib/resolve.mjs';

const MIN = 60_000;
const WINDOW = 5 * MIN;
const STREAMS = ['health', 'usage', 'aggregate', 'quality'];
const hash = s => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
const iso = ms => new Date(ms).toISOString();
const qdbTs = ms => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
async function readBody(req) {
  const chunks = [];
  for await (const c of req) { chunks.push(c); }
  const t = Buffer.concat(chunks).toString('utf8');
  return t ? JSON.parse(t) : {};
}

export function createServices(getSim, { netctl = process.env.MOCK_NETCTL !== '0', harnessRunWallMs = 15000 } = {}) {
  /* ── shared link state ── */
  const wan = { state: 'up', mode: null, since: iso(Date.now()), autoRestoreAt: null, lastError: null };
  const sink = { offline: false, since: null };
  const streams = new Map();
  const pushed = [];
  let lastHealthRows = [];
  let score = null;
  let plantKey = null;
  let nextRunAt = Date.now() + harnessRunWallMs;
  let running = false;
  const collector = { startedAt: Date.now(), written: 0, byTable: { signal_raw: 0, plc_fact: 0, machine_state: 0, production_event: 0, alarm_event: 0 }, lastTick: Date.now() };

  const resetForPlant = () => {
    const sim = getSim();
    const k = sim.type + '|' + sim.size + '|' + sim.seed;
    if (k === plantKey) { return; }
    streams.clear();
    for (const s of STREAMS) {
      /* the 5-min push is a little behind live, as it always is (now − 2 min, 5-min windows) */
      const wm = Math.floor((sim.simMs - 7 * MIN) / WINDOW) * WINDOW;
      streams.set(s, { stream: s, watermark: wm, lastRun: null });
    }
    score = makeScore(sim, null);
    lastHealthRows = healthRows(sim);
    plantKey = k;
  };

  /* ── harness run: [watermark, min(now − 2 min, watermark + 1 h)) per stream, push, advance on success ── */
  function runOnce(only) {
    const sim = getSim();
    resetForPlant();
    running = true;
    const out = {};
    const t0 = Date.now();
    for (const s of only && only.length ? only : STREAMS) {
      const st = streams.get(s);
      if (!st) { continue; }
      const target = Math.min(sim.simMs - 2 * MIN, st.watermark + 60 * MIN);
      const windows = Math.max(0, Math.floor((target - st.watermark) / WINDOW));
      let r;
      if (!windows) { r = { at: iso(Date.now()), ok: true, windows: 0, rows: 0, ms: 3, message: 'up to date' }; }
      else if (sink.offline) { r = { at: iso(Date.now()), ok: false, windows: 0, rows: 0, ms: 2000, message: 'push failed: sink offline (watermark held)' }; }
      else {
        const per = { health: sim.machines.length * 3, usage: sim.machines.length, aggregate: Math.round(sim.plant.counts.push5m), quality: Math.max(1, Math.round(sim.machines.length / 2)) }[s];
        const rows = windows * per;
        st.watermark += windows * WINDOW;
        r = { at: iso(Date.now()), ok: true, windows, rows, ms: 40 + windows * 12, message: windows > 1 ? 'caught up ' + windows + ' windows' : 'pushed 1 window' };
        pushed.push({ stream: s, at: iso(Date.now()), windowStart: iso(st.watermark - WINDOW), windowEnd: iso(st.watermark), rows, sample: s === 'health' ? lastHealthRows.slice(0, 2) : { rows } });
        if (pushed.length > 400) { pushed.shift(); }
        if (s === 'health') { lastHealthRows = healthRows(sim); }
      }
      st.lastRun = r;
      out[s] = r;
    }
    running = false;
    nextRunAt = Date.now() + harnessRunWallMs;
    out.ms = Date.now() - t0;
    return out;
  }
  const timer = setInterval(() => { try { runOnce(); } catch { /* the plant may be mid-swap */ } }, harnessRunWallMs);
  const autoRestore = setInterval(() => { if (wan.autoRestoreAt && Date.now() >= Date.parse(wan.autoRestoreAt)) { setWan({ state: 'up' }); } }, 500);

  function setWan(b) {
    if (b.state === 'up') {
      if (wan.state !== 'up') { Object.assign(wan, { state: 'up', mode: null, since: iso(Date.now()), autoRestoreAt: null }); }
      sink.offline = false; sink.since = null;
    } else {
      const mode = b.mode || 'drop';
      if (wan.state !== 'down' || wan.mode !== mode) { Object.assign(wan, { state: 'down', mode, since: iso(Date.now()) }); }
      wan.autoRestoreAt = b.autoRestoreSec ? iso(Date.now() + Number(b.autoRestoreSec) * 1000) : null;
      if (!sink.offline) { sink.offline = true; sink.since = iso(Date.now()); }
    }
    return wanView();
  }
  const wanView = () => ({
    ...wan, ipv6: 'unavailable',
    rules: wan.state === 'down' ? ['-o lo -j RETURN', '-d 127.0.0.0/8 -j RETURN', '-d 10.0.0.0/8 -j RETURN', '-d 172.16.0.0/12 -j RETURN', '-d 192.168.0.0/16 -j RETURN',
      '-d 100.64.0.0/10 -j RETURN', '-d 169.254.0.0/16 -j RETURN', '-m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY -j RETURN',
      wan.mode === 'reject' ? '-p tcp -j REJECT --reject-with tcp-reset' : '-j DROP'].map(r => 'ip4: -A PSIM_WAN ' + r) : []
  });

  /* ── collector /stats ── */
  function stats() {
    const sim = getSim();
    const now = Date.now();
    const rate = sim.paused ? 0 : Math.max(0, sim.plant.counts.estSamplesPerSec / 3 * (0.92 + 0.16 * Math.abs(Math.sin(now / 7000))));
    const dt = (now - collector.lastTick) / 1000;
    collector.lastTick = now;
    collector.byTable.signal_raw += Math.round(rate * dt);
    collector.byTable.plc_fact += Math.round(dt * sim.machines.length * 0.05);
    collector.byTable.machine_state += Math.round(dt * sim.machines.length * 0.02);
    const total = Object.values(collector.byTable).reduce((a, b) => a + b, 0);
    const perWorkUnit = {};
    for (const x of sim.machines) {
      perWorkUnit[x.code] = { lastFactSeq: x.factsSeq, factsApplied: x.facts.length, factGaps: 0, factsMissing: 0, lastEventSeq: x.eventsSeq, eventsApplied: x.events.length, eventGaps: 0, eventsMissing: 0 };
    }
    return {
      service: 'plant-sim-collector', mock: true, now: iso(now), startedAt: iso(collector.startedAt), uptimeSec: Math.round((now - collector.startedAt) / 1000),
      opcua: { endpoint: 'opc.tcp://plant-sim:4850/UA/PlantSim', connected: true, reconnects: 0, namespaceIndex: 1, subscribedTags: sim.plant.counts.subscriptionA + sim.plant.counts.subscriptionB,
        monitoredItems: sim.plant.counts.subscriptionA + sim.plant.counts.subscriptionB, badItems: 0, lastNotificationAt: iso(now), lastSubscribeError: null },
      plant: { type: sim.type, size: sim.size, seed: sim.seed, appliedAt: sim.appliedAt }, plantSwaps: 0,
      control: { url: 'http://plant-sim:4851', up: true, lastError: null, lastPollAt: iso(now) },
      questdb: { url: 'http://questdb:9000', up: true, ddl: { applied: true, statements: 13 }, lastFlush: { at: iso(now), rows: Math.round(rate), ms: 4 }, lastError: null, consecutiveFailures: 0, backoffMs: 0, nextRetryAt: null },
      buffer: { rows: 0, signalRows: 0, eventRows: 0, maxSignalRows: 200000, maxEventRows: 50000, highWater: Math.round(rate * 2), dropped: { total: 0, byTable: {} }, rejected: { total: 0, byTable: {} } },
      rowsPerSec: { windowSec: 10, total: Math.round(rate * 10) / 10, byTable: { signal_raw: Math.round(rate * 0.97 * 10) / 10, plc_fact: Math.round(rate * 0.02 * 10) / 10, machine_state: Math.round(rate * 0.01 * 10) / 10 } },
      totals: { written: { total, byTable: { ...collector.byTable } }, samplesReceived: Math.round(total * 1.4), deadband: { seen: Math.round(total * 1.4), stored: total, suppressed: Math.round(total * 0.4), qualityEdges: 0 }, refusedPoints: 0, unknownEventKinds: 0 },
      rings: {
        facts: { snapshots: 0, applied: sim.machines.reduce((a, x) => a + x.facts.length, 0), duplicates: 0, gaps: 0, missing: 0, rejected: 0, resets: 0, parseErrors: 0, lastGap: null },
        events: { snapshots: 0, applied: sim.machines.reduce((a, x) => a + x.events.length, 0), duplicates: 0, gaps: 0, missing: 0, rejected: 0, resets: 0, parseErrors: 0, lastGap: null },
        perWorkUnit
      }
    };
  }

  async function handle(svc, req, res, p, q) {
    resetForPlant();
    const sim = getSim();
    const m = req.method;
    if (svc === 'netctl') {
      if (!netctl) { return json(res, 502, { error: 'netctl not running (no gateway)' }); }
      if (p === '/' || p === '/health') { return json(res, 200, { ok: true, service: 'plant-sim-netctl', state: wan.state, mode: wan.mode, mock: true }); }
      if (p === '/wan' && m === 'GET') { return json(res, 200, wanView()); }
      if (p === '/wan' && m === 'POST') {
        const b = await readBody(req);
        if (!['up', 'down'].includes(b.state) || (b.mode && !['drop', 'reject'].includes(b.mode))) { return json(res, 400, { error: 'state must be up|down, mode drop|reject' }); }
        return json(res, 200, setWan(b));
      }
    }
    if (svc === 'collector') {
      if (p === '/stats') { return json(res, 200, stats()); }
      if (p === '/health' || p === '/') { return json(res, 200, { ok: true, opcuaConnected: true, questdbUp: true, ddlApplied: true, subscribedTags: sim.plant.counts.subscriptionA, bufferRows: 0, plant: plantKey }); }
    }
    if (svc === 'harness') {
      if (p === '/health' || p === '/') {
        return json(res, 200, { ok: true, mock: true, qdb: { up: true, lastError: null }, schedule: { everySec: harnessRunWallMs / 1000, nextRunAt: iso(nextRunAt), running }, sink: { ...sink } });
      }
      if (p === '/streams') {
        return json(res, 200, STREAMS.map(s => {
          const st = streams.get(s);
          const pending = Math.max(0, Math.floor((sim.simMs - 2 * MIN - st.watermark) / WINDOW));
          return { stream: s, watermark: iso(st.watermark), lagSec: Math.round((sim.simMs - st.watermark) / 1000), lastRun: st.lastRun, pendingWindows: pending };
        }));
      }
      if (p === '/run' && m === 'POST') { const b = await readBody(req); return json(res, 200, runOnce(b.streams)); }
      if (p === '/health-table') {
        const rows = healthRows(sim);
        return json(res, 200, q.get('workunit') ? rows.filter(r => r.workunit === q.get('workunit')) : rows);
      }
      if (p === '/signals') { return json(res, 200, signalsFrom(lastHealthRows)); }
      if (p === '/sink') {
        const lim = Math.min(1000, Number(q.get('limit') || 100));
        return json(res, 200, pushed.filter(x => !q.get('stream') || x.stream === q.get('stream')).slice(-lim));
      }
      if (p === '/sink/offline' && m === 'POST') {
        const b = await readBody(req);
        sink.offline = !!b.offline; sink.since = sink.offline ? iso(Date.now()) : null;
        return json(res, 200, { ...sink });
      }
      if (p === '/score/latest') { return score ? json(res, 200, score) : json(res, 404, { error: 'no score yet' }); }
      if (p === '/score' && m === 'POST') { const b = await readBody(req); score = makeScore(sim, b); return json(res, 200, score); }
    }
    if (svc === 'qdb' && p === '/exec') {
      if (m !== 'GET') { return json(res, 403, { error: 'read-only' }); }
      return json(res, 200, execQuery(sim, q.get('query') || ''));
    }
    return json(res, 404, { error: 'no route ' + m + ' /api/' + svc + p });
  }

  return {
    handle,
    close() { clearInterval(timer); clearInterval(autoRestore); },
    /* tests poke the link without HTTP */
    state: () => ({ wan: { ...wan }, sink: { ...sink } })
  };
}

/* ── analytics stand-ins ─────────────────────────────────────────────────────────────────── */
const INDICATOR = { bearing: 'vibration_zone', thermal: 'thermal_rise', filter: 'filter_dp_slope', tooling: 'usage_pm', hydraulic: 'hydraulic_health',
  wear: 'wear_trend', lubrication: 'lube_flow', safety: 'brake_stop_trend', mechanical: 'anomaly_z', electrical: 'current_signature' };
const pfH = f => (Number.isFinite(Number(f.pfHours)) && Number(f.pfHours) > 0 ? Number(f.pfHours) : 72);
const statusOf = score => (score >= 80 ? 'Good' : score >= 60 ? 'Watch' : score >= 40 ? 'Alert' : 'Alarm');

function healthRows(sim) {
  const rows = [];
  for (const x of sim.machines) {
    const scopes = [{ module: '', fms: x.def.failureModes.filter(f => !f.moduleCode) }, ...x.def.modules.map(mo => ({ module: mo.code, fms: x.def.failureModes.filter(f => f.moduleCode === mo.code) }))];
    for (const sc of scopes) {
      for (const f of sc.fms) {
        const h = hash(x.code + sc.module + f.id);
        const active = x.activeFailures.find(a => a.id === f.id);
        const sensor = x.sensorFaults.length && h % 3 === 0;
        /* detection lags the truth: nothing visible while incipient */
        const seen = active && active.phase !== 'incipient' ? active.p : 0;
        let score = 100 - (h % 12) - seen * 92 - (sensor ? 35 : 0);
        score = Math.max(2, Math.min(100, Math.round(score * 10) / 10));
        const status = statusOf(score);
        const rulH = seen > 0.3 ? Math.round((1 - seen) * pfH(f) * 10) / 10 : null;
        rows.push({
          workunit: x.code, module: sc.module, indicator: INDICATOR[f.category] || 'anomaly_z', value: Math.round((1 - score / 100) * 1000) / 100,
          score, status, rulH, confidence: rulH !== null ? Math.round((0.55 + seen * 0.4) * 100) / 100 : Math.round((0.3 + (h % 40) / 100) * 100) / 100,
          failureMode: f.id, since: iso(sim.simMs - ((h % 600) + 30) * MIN), detail: { slope: Math.round(seen * 1000) / 1000, r2: rulH !== null ? 0.82 : null, zone: status === 'Alarm' ? 'D' : status === 'Alert' ? 'C' : 'A' }
        });
      }
      if (!sc.module) {
        const worst = x.activeFailures.reduce((a, f) => Math.max(a, f.phase === 'incipient' ? 0 : f.p), 0);
        const score = Math.round(Math.max(5, 97 - (hash(x.code) % 8) - worst * 80) * 10) / 10;
        rows.push({ workunit: x.code, module: '', indicator: 'health_index', value: score, score, status: statusOf(score), rulH: null, confidence: 0.9, failureMode: null, since: iso(sim.simMs - 90 * MIN), detail: {} });
      }
    }
  }
  return rows.sort((a, b) => a.score - b.score);
}

function signalsFrom(rows) {
  return rows.filter(r => r.status === 'Alert' || r.status === 'Alarm').map(r => ({
    id: 'ps:' + r.workunit + ':' + (r.module || '-') + ':' + r.indicator + ':' + r.since,
    signalType: 'PS_' + r.indicator.toUpperCase(), equipmentCode: r.module || r.workunit, severity: r.status === 'Alarm' ? 4 : 3,
    confidence: r.confidence, state: 'Open', detectedAt: r.since,
    payload: { workunit: r.workunit, module: r.module, indicator: r.indicator, score: r.score, status: r.status, rulH: r.rulH, failureMode: r.failureMode, evidence: r.detail }
  }));
}

function makeScore(sim, body) {
  const to = body?.to ? Date.parse(body.to) : sim.simMs;
  const from = body?.from ? Date.parse(body.from) : to - 14 * 24 * 60 * MIN;
  const fms = sim.machines.flatMap(x => x.def.failureModes.map(f => ({ x, f })));
  const events = [];
  const byFm = new Map();
  fms.forEach(({ x, f }, i) => {
    const h = hash(sim.seed + x.code + f.id);
    if (h % 3 !== 0) { return; }
    const onset = from + (h % 9) * 24 * 60 * MIN;
    const p = onset + (48 + (h % 48)) * 60 * MIN;
    const fts = p + pfH(f) * 60 * MIN;
    const detected = h % 5 !== 0;
    const lead = detected ? Math.round(((h % 90) + 6) * 10) / 10 : null;
    events.push({ truthId: 'T-' + x.code + '-' + f.id, workunit: x.code, module: f.moduleCode || '', failureMode: f.id, onset: iso(onset), p: iso(p), f: iso(fts),
      firstAlert: detected ? iso(fts - lead * 60 * MIN) : null, leadH: lead, indicator: detected ? (INDICATOR[f.category] || 'anomaly_z') : null });
    const b = byFm.get(f.id) || { failureMode: f.id, n: 0, detected: 0, leads: [], missed: [] };
    b.n += 1; if (detected) { b.detected += 1; b.leads.push(lead); } else { b.missed.push(x.code); }
    byFm.set(f.id, b);
  });
  const med = a => { if (!a.length) { return null; } const s = [...a].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
  const det = events.filter(e => e.leadH !== null);
  const assetWeeks = Math.round(sim.machines.length * ((to - from) / (7 * 24 * 60 * MIN)) * 10) / 10;
  const falseAlertList = sim.machines.filter(x => hash(x.code + sim.seed) % 4 === 0).map(x => ({ workunit: x.code, indicator: 'anomaly_z', at: iso(from + (hash(x.code) % 10) * 24 * 60 * MIN), status: 'Alert' }));
  return {
    mock: true, window: { from: iso(from), to: iso(to) }, assetWeeks,
    summary: { failures: events.length, detectedBeforeF: det.length, detectedBeforeF24h: det.filter(e => e.leadH >= 24).length, missed: events.length - det.length,
      falseAlerts: falseAlertList.length, falseAlertsPerAssetWeek: assetWeeks ? Math.round(falseAlertList.length / assetWeeks * 100) / 100 : 0, medianLeadH: med(det.map(e => e.leadH)) },
    byFailureMode: [...byFm.values()].map(b => ({ failureMode: b.failureMode, n: b.n, detected: b.detected, medianLeadH: med(b.leads), missed: b.missed })),
    events, falseAlertList
  };
}

/* ── QuestDB /exec stand-in: answers the console's own query shapes (src/lib/qdb.js) ──────── */
const COLS = {
  raw: [['ts', 'TIMESTAMP'], ['v', 'DOUBLE'], ['q', 'INT']],
  roll: [['ts', 'TIMESTAMP'], ['avg_v', 'DOUBLE'], ['min_v', 'DOUBLE'], ['max_v', 'DOUBLE'], ['n', 'LONG'], ['n_bad', 'LONG'], ['n_uncertain', 'LONG']],
  state: [['ts', 'TIMESTAMP'], ['state', 'SYMBOL'], ['prev_state', 'SYMBOL'], ['reason', 'SYMBOL']]
};
const result = (query, cols, dataset) => ({ query, columns: cols.map(([name, type]) => ({ name, type })), timestamp: 0, dataset, count: dataset.length });
const BUCKET = { signal_1m: MIN, signal_5m: 5 * MIN, signal_1h: 60 * MIN };
const BAD = -2147483648;

export function execQuery(sim, query) {
  const table = (query.match(/\bFROM\s+(\w+)/i) || [])[1];
  const str = name => (query.match(new RegExp('\\b' + name + "\\s*=\\s*'((?:[^']|'')*)'", 'i')) || [])[1]?.replace(/''/g, "'");
  const from = Date.parse((query.match(/ts\s*>=\s*'([^']+)'/i) || [])[1] || '') || sim.simMs - 60 * MIN;
  const toM = (query.match(/ts\s*<\s*'([^']+)'/i) || [])[1];
  const to = Math.min(sim.simMs, toM ? Date.parse(toM) : sim.simMs);
  const limit = Number((query.match(/LIMIT\s+(\d+)/i) || [])[1] || 100000);
  const path = str('path');
  const tag = path && sim.plant.tags.find(t => t.path === path);
  const valueAt = (t, ms) => {
    const lo = tag?.lo ?? 0; const hi = tag?.hi ?? 100;
    const h = hash(path) / 4294967296;
    const day = Math.sin((ms / 3_600_000) * Math.PI / 12 + h * 6);
    const wear = Math.max(0, (ms - (sim.simMs - 3 * 24 * 60 * MIN)) / (3 * 24 * 60 * MIN)) * 0.15 * (h > 0.6 ? 1 : 0);
    /* slow process drift plus a little fast noise: smooth at 1-min buckets, still alive at raw */
    const noise = Math.sin(ms / 2_200_000 + h * 100) * 0.05 + Math.sin(ms / 540_000 + h * 7) * 0.02 + Math.sin(ms / 9_100) * 0.006;
    return Math.round((lo + (hi - lo) * (0.45 + 0.12 * day + wear + noise)) * 100) / 100;
  };
  if (table === 'signal_raw' && path) {
    if (!tag || tag.dataType === 'String') { return result(query, COLS.raw, []); }
    const step = Math.max(tag.sampleMs || 1000, Math.ceil((to - from) / Math.min(limit, 4000)));
    const rows = [];
    for (let t = Math.ceil(from / step) * step; t < to && rows.length < limit; t += step) {
      const k = hash(path + t);
      if (k % 211 === 0) { rows.push([qdbTs(t), k % 2 ? null : valueAt(tag, t), BAD + 100]); continue; }
      if (k % 503 === 0) { rows.push([qdbTs(t), valueAt(tag, t), 1073741824]); continue; }
      rows.push([qdbTs(t), valueAt(tag, t), 0]);
    }
    return result(query, COLS.raw, rows);
  }
  if (BUCKET[table] && path) {
    if (!tag || tag.dataType === 'String') { return result(query, COLS.roll, []); }
    const b = BUCKET[table];
    const rows = [];
    for (let t = Math.floor(from / b) * b; t < to && rows.length < limit; t += b) {
      const n = Math.round(b / Math.max(1000, tag.sampleMs || 1000) / 3);
      const k = hash(path + t);
      const nBad = k % 37 === 0 ? Math.max(1, Math.round(n * 0.2)) : 0;
      const nUnc = k % 53 === 0 ? 1 : 0;
      const avg = valueAt(tag, t + b / 2);
      const spread = (tag.hi - tag.lo || 1) * 0.03;
      rows.push([qdbTs(t), avg, Math.round((avg - spread) * 100) / 100, Math.round((avg + spread) * 100) / 100, n, nBad, nUnc]);
    }
    return result(query, COLS.roll, rows);
  }
  if (table === 'machine_state') {
    const wu = str('workunit');
    const x = sim.machines.find(m => m.code === wu);
    if (!x) { return result(query, COLS.state, []); }
    const evs = sim.globalEvents.filter(e => e.workUnit === wu && e.kind === 'state').map(e => [Date.parse(e.occurredAt), e.data]);
    /* synthesise older history (before the mock started) so long ranges are not empty */
    const firstKnown = evs.length ? evs[0][0] : sim.simMs;
    const synth = [];
    let t = Math.min(firstKnown, to) - 1;
    let state = evs.length ? evs[0][1].prevState : x.state;
    while (t > from - 12 * 60 * MIN && synth.length < 2000) {
      const k = hash(wu + Math.floor(t / MIN));
      const dur = (5 + (k % 50)) * MIN;
      const prev = STATES[[2, 2, 2, 3, 4, 8, 6, 7, 2, 5][k % 10]];
      synth.unshift([t, { state, prevState: prev, reason: state === 'Fault' ? 'JAM' : state === 'Starved' ? 'WAIT_COIL' : null }]);
      state = prev;
      t -= dur;
    }
    const all = [...synth, ...evs];
    if (/LATEST\s+ON/i.test(query)) {
      const before = all.filter(([ts]) => ts < (toM ? Date.parse(toM) : sim.simMs)).pop();
      return result(query, COLS.state, before ? [[qdbTs(before[0]), before[1].state, before[1].prevState, before[1].reason]] : []);
    }
    return result(query, COLS.state, all.filter(([ts]) => ts >= from && ts < to).slice(0, limit).map(([ts, d]) => [qdbTs(ts), d.state, d.prevState, d.reason]));
  }
  return result(query, [['result', 'STRING']], []);
}
