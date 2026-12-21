/*
 * The pod's HTTP faces (PROTOCOL.md §4), each on its own port like the real services:
 *
 *   dcgm-exporter  :9400  GET /metrics                  Prometheus text, every GPU of the pod (one exporter per
 *                         GET /node/<host>/metrics      tray in the field; the per-node path is that exporter)
 *   Prometheus     :9090  GET|POST /api/v1/query        instant queries (promql.ts subset), JSON
 *                         /api/v1/labels, /api/v1/label/<l>/values, /api/v1/targets, /-/healthy, /-/ready
 *   Redfish        :80    /redfish/v1 …                 per-tray BMCs behind one aggregator, rack chassis, the CDUs
 *                                                       (Redfish for liquid cooling, ThermalEquipment / CDUs)
 *   slurmrestd     :6820  /slurm/v0.0.41/jobs|nodes|ping|diag
 *
 * Device faults reach every face: power off closes the ports, comm loss drops connections and refuses new ones,
 * latency delays replies, protocol errors answer 503.
 * The Prometheus query / time parameters are decoded by schemas.ts.
 */
import http from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { ClientHandle, Link, Simulator } from '@fuuz-sims/sdk';
import { parse, evaluate, promValue, PromQLError } from './promql.ts';
import type { Labels, Series } from './promql.ts';
import { DRIVER, FB_TOTAL_MIB, GPU_MODEL, MEM_MHZ, RACKS, TRAYS, GPUS_PER_TRAY, REASON, hostName } from '../model.ts';
import type { DataCenterModel, Gpu, Job, Snapshot } from '../model.ts';
import { decodePromQuery } from '../schemas.ts';

const safeDecode = (v: string) => { try { return decodeURIComponent(v); } catch { return v; } };

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/* one exporter sample: metric name, labels, value */
export interface Sample { name: string; labels: Labels; value: number }
/* [name, type, help, value of one GPU] */
export type MetricDef = readonly [name: string, type: string, help: string, value: (g: Gpu, ctx: { cap: number }) => number];
/* what a face handler answers */
interface Reply { status?: number; type?: string; body: unknown; headers?: OutgoingHttpHeaders }
type Handler = (req: IncomingMessage, url: URL, body: string) => Reply | Promise<Reply>;

/* ── metric series from the model ── */
export const DCGM_METRICS: readonly MetricDef[] = [
  ['DCGM_FI_DEV_SM_CLOCK', 'gauge', 'SM clock frequency (in MHz).', g => g.sm],
  ['DCGM_FI_DEV_MEM_CLOCK', 'gauge', 'Memory clock frequency (in MHz).', g => (g.util > 0.02 ? MEM_MHZ : 1593)],
  ['DCGM_FI_DEV_MEMORY_TEMP', 'gauge', 'Memory temperature (in C).', g => Math.round(g.memTemp)],
  ['DCGM_FI_DEV_GPU_TEMP', 'gauge', 'GPU temperature (in C).', g => Math.round(g.temp)],
  ['DCGM_FI_DEV_POWER_USAGE', 'gauge', 'Power draw (in W).', g => +g.power.toFixed(3)],
  ['DCGM_FI_DEV_POWER_MGMT_LIMIT', 'gauge', 'Power management limit (in W).', (g, ctx) => ctx.cap],
  ['DCGM_FI_DEV_TOTAL_ENERGY_CONSUMPTION', 'counter', 'Total energy consumption since boot (in mJ).', g => Math.floor(g.energyMJ)],
  ['DCGM_FI_DEV_PCIE_REPLAY_COUNTER', 'counter', 'Total number of PCIe retries.', g => g.pcieReplay],
  ['DCGM_FI_DEV_GPU_UTIL', 'gauge', 'GPU utilization (in %).', g => Math.round(100 * g.util)],
  ['DCGM_FI_DEV_MEM_COPY_UTIL', 'gauge', 'Memory utilization (in %).', g => Math.round(62 * g.util)],
  ['DCGM_FI_DEV_FB_FREE', 'gauge', 'Frame buffer memory free (in MiB).', g => FB_TOTAL_MIB - 570 - Math.round(g.fb)],
  ['DCGM_FI_DEV_FB_USED', 'gauge', 'Frame buffer memory used (in MiB).', g => 570 + Math.round(g.fb)],
  ['DCGM_FI_DEV_XID_ERRORS', 'gauge', 'Value of the last XID error encountered.', g => g.xid],
  ['DCGM_FI_DEV_CLOCKS_EVENT_REASONS', 'gauge', 'Current clock event reasons (bitmask of DCGM_CLOCKS_EVENT_REASON_*).', g => g.reasons],
  ['DCGM_FI_PROF_GR_ENGINE_ACTIVE', 'gauge', 'Ratio of time the graphics engine is active.', g => +(g.util * 0.98).toFixed(6)],
  ['DCGM_FI_PROF_PIPE_TENSOR_ACTIVE', 'gauge', 'Ratio of cycles the tensor (HMMA) pipe is active.', g => +(g.util * 0.71 * g.cf).toFixed(6)],
  ['DCGM_FI_PROF_DRAM_ACTIVE', 'gauge', 'Ratio of cycles the device memory interface is active sending or receiving data.', g => +(g.util * 0.55).toFixed(6)]
];
const gpuLabels = (g: Gpu): Labels => ({ gpu: String(g.idx), UUID: g.uuid, pci_bus_id: g.pci, device: 'nvidia' + g.idx, modelName: GPU_MODEL, Hostname: g.host, DCGM_FI_DRIVER_VERSION: DRIVER });

export function gpuSeries(snap: Snapshot, cap: number): Sample[] {
  const out: Sample[] = [];
  for (const g of snap.gpus) {
    if (!g.onBus) { continue; }                       /* a GPU that fell off the bus disappears from its exporter */
    const base = gpuLabels(g);
    for (const [name, , , f] of DCGM_METRICS) { out.push({ name, labels: base, value: f(g, { cap }) }); }
  }
  return out;
}
export function slurmSeries(snap: Snapshot): Sample[] {
  const nodes = slurmNodes(snap);
  const st = (s: string) => nodes.filter(n => n.state.includes(s)).length;
  const alloc = snap.gpus.filter(g => g.onBus && nodeBusy(snap, g.rack, g.tray)).length;
  const total = snap.gpus.length;
  return [
    ['slurm_queue_running', snap.jobs.filter(j => j.state === 'RUNNING').length],
    ['slurm_queue_pending', snap.pending + snap.jobs.filter(j => j.state === 'REQUEUED').length],
    ['slurm_nodes_alloc', st('ALLOCATED')], ['slurm_nodes_idle', st('IDLE')], ['slurm_nodes_drain', st('DRAIN')], ['slurm_nodes_down', st('DOWN')],
    ['slurm_gpus_alloc', alloc], ['slurm_gpus_idle', total - alloc], ['slurm_gpus_total', total], ['slurm_gpus_utilization', +(alloc / total).toFixed(4)]
  ].map(([name, value]) => ({ name: name as string, labels: {}, value: value as number }));
}
export function promText(series: readonly Sample[], meta: readonly MetricDef[]): string {
  const by = new Map<string, Sample[]>();
  for (const s of series) { (by.get(s.name) || by.set(s.name, []).get(s.name)!).push(s); }
  let out = '';
  for (const [name, rows] of by) {
    const m = meta.find(x => x[0] === name);
    if (m) { out += `# HELP ${name} ${m[2]}\n# TYPE ${name} ${m[1]}\n`; }
    for (const r of rows) { out += name + '{' + Object.entries(r.labels).map(([k, v]) => `${k}="${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',') + '} ' + r.value + '\n'; }
  }
  return out;
}

/* ── slurm helpers ── */
function nodeBusy(snap: Snapshot, rack: number, tray: number): boolean {
  const tr = Number(snap.settings.trainingRacks);
  if (snap.phase === 'Drained') { return false; }
  if (rack < tr) { return ['Training', 'Checkpoint', 'Restarting'].includes(snap.phase); }
  if (tray < 12) { return true; }
  return snap.jobs.some(j => j.kind === 'finetune' && j.state === 'RUNNING' && j.trays?.includes(tray));
}
export function hostlist(hosts: readonly string[]): string {
  const by = new Map<string, Array<number | null>>();
  for (const h of hosts) { const m = /^(.*-ct)(\d+)$/.exec(h); const k = m ? m[1]! : h; (by.get(k) || by.set(k, []).get(k)!).push(m ? +m[2]! : null); }
  return [...by].map(([p, ns]) => {
    if (ns[0] === null) { return p; }
    (ns as number[]).sort((a, b) => a - b);
    const parts: string[] = []; let a: number | null | undefined = ns[0], b: number | null | undefined = ns[0];
    for (const n of ns.slice(1).concat([null])) { if (n === (b as number) + 1) { b = n; continue; } parts.push(a === b ? String(a).padStart(2, '0') : `${String(a).padStart(2, '0')}-${String(b).padStart(2, '0')}`); a = b = n; }
    return ns.length === 1 ? p + String(ns[0]).padStart(2, '0') : `${p}[${parts.join(',')}]`;
  }).join(',');
}
function jobHosts(snap: Snapshot, j: Job): string[] {
  const tr = Number(snap.settings.trainingRacks);
  if (j.kind === 'training') { const h: string[] = []; for (let r = 0; r < tr; r++) { for (let t = 0; t < TRAYS; t++) { h.push(hostName(r, t)); } } return h; }
  if (j.kind === 'inference') { const h: string[] = []; for (let r = tr; r < RACKS; r++) { for (let t = 0; t < 12; t++) { h.push(hostName(r, t)); } } return h; }
  return (j.trays || []).map(t => hostName(RACKS - 1, t));
}
export function slurmNodes(snap: Snapshot) {
  return snap.trays.map(t => {
    const busy = nodeBusy(snap, t.rack, t.tray);
    const sick = t.gpus.some(g => !g.onBus);
    return {
      name: t.host, hostname: t.host, architecture: 'aarch64', cpus: 144, sockets: 2, cores: 72, threads: 1, real_memory: 884736,
      gres: `gpu:gb200:${GPUS_PER_TRAY}`, gres_used: `gpu:gb200:${busy && !sick ? GPUS_PER_TRAY : 0}(IDX:${busy && !sick ? '0-3' : 'N/A'})`,
      state: sick ? (busy ? ['ALLOCATED', 'DRAIN'] : ['IDLE', 'DRAIN']) : busy ? ['ALLOCATED'] : ['IDLE'],
      reason: sick ? 'XID 79 GPU fallen off the bus' : '', partitions: [t.rack < Number(snap.settings.trainingRacks) ? 'train' : t.tray < 12 ? 'serve' : 'batch'],
      alloc_cpus: busy ? 144 : 0, alloc_memory: busy ? 786432 : 0, features: `rack${t.rack + 1},nvl72`
    };
  });
}

/* ── one HTTP listener that obeys the core's link (power / comm loss / latency / errors) ── */
interface Face { listen(): Promise<void>; close(): Promise<void>; onLink(l: Link): Promise<void>; readonly port: number }
function face(sim: Simulator, name: string, port: number, handler: Handler): Face {
  let server: Server | null = null;
  const socks = new Map<Socket, ClientHandle>();
  const onReq = async (req: IncomingMessage, res: ServerResponse) => {
    const l = sim.link();
    const c = socks.get(req.socket);
    c?.request();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().up) { req.socket.destroy(); return; }
    let url: URL;   /* a malformed request line answers 400 and must not end the process */
    try { url = new URL(req.url as string, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    if (sim.log.on) { sim.log.add({ dir: 'in', client: c?.id, summary: `${name} ${req.method} ${url.pathname}${url.search.length > 1 ? ' ' + safeDecode(url.search).slice(0, 160) : ''}` }); }
    if (l.error) { c?.error('injected protocol error'); res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('Service Unavailable\n'); return; }
    let body = '';
    if (req.method === 'POST') { for await (const ch of req) { body += ch; if (body.length > 1e6) { break; } } }
    try {
      const r = await handler(req, url, body);
      const status = r.status || 200;
      const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
      res.writeHead(status, { 'Content-Type': r.type || 'application/json', ...(r.headers || {}) });
      res.end(text);
      if (sim.log.on) { sim.log.add({ dir: status >= 400 ? 'error' : 'out', client: c?.id, summary: `${name} ${status} ${url.pathname} (${text.length} bytes)` }); }
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end((e as Error).message);
      sim.log.add({ dir: 'error', client: c?.id, summary: `${name} 500 ${(e as Error).message}` });
    }
  };
  const listen = () => new Promise<void>((resolve, reject) => {
    const srv = http.createServer(onReq);
    server = srv;
    srv.keepAliveTimeout = 5000;
    srv.on('connection', (s: Socket) => {
      if (!sim.link().accept) { s.destroy(); return; }
      socks.set(s, sim.clients.add({ protocol: name, remote: `${s.remoteAddress}:${s.remotePort}`, kick: () => s.destroy() }));
      s.on('close', () => { const c = socks.get(s); if (c) { socks.delete(s); c.close(); } });
    });
    srv.once('error', reject);
    srv.listen(port, '0.0.0.0', () => { port = (srv.address() as AddressInfo).port; resolve(); });
  });
  const close = () => new Promise<void>(resolve => { for (const s of socks.keys()) { s.destroy(); } if (!server) { return resolve(); } const s = server; server = null; s.close(() => resolve()); });
  const onLink = async (l: Link) => {
    if (!l.powered) { if (server) { await close(); } return; }
    if (!server) { await listen(); }
    if (!l.up) { for (const s of socks.keys()) { s.destroy(); } }
  };
  return { listen, close, onLink, get port() { return port; } };
}

export interface HttpPorts { dcgm: number; prom: number; redfish: number; slurm: number }
export interface HttpFaces { readonly ports: HttpPorts; close(): Promise<void> }

export async function startHttp(sim: Simulator, ports: Partial<HttpPorts> = {}): Promise<HttpFaces> {
  const model = () => sim.model as DataCenterModel;
  const cap = () => { const v = Number(sim.get('SP_GpuPowerCapW')?.value); return Number.isFinite(v) && v > 0 ? v : 1200; };
  const site = (): Record<string, unknown> => ({ name: sim.cfg.device.name, ...sim.cfg.device.identity });

  /* dcgm-exporter */
  const dcgm = face(sim, 'dcgm-exporter', ports.dcgm ?? 9400, (req, url) => {
    const snap = model().snapshot();
    const m = /^\/node\/([^/]+)\/metrics$/.exec(url.pathname);
    if (url.pathname === '/metrics' || m) {
      let s = gpuSeries(snap, cap());
      if (m) { if (!snap.trays.some(t => t.host === m[1])) { return { status: 404, type: 'text/plain', body: 'unknown node\n' }; } s = s.filter(x => x.labels.Hostname === m[1]); }
      return { type: 'text/plain; version=0.0.4; charset=utf-8', body: promText(s, DCGM_METRICS) };
    }
    if (url.pathname === '/health') { return { type: 'text/plain', body: 'OK' }; }
    return { status: 404, type: 'text/plain', body: '404 page not found\n' };
  });

  /* Prometheus (scrapes the 72 exporters + the slurm exporter) */
  const promAll = () => {
    const snap = model().snapshot();
    const now = Date.now() / 1000;
    const series: Series[] = [];
    for (const s of gpuSeries(snap, cap())) { series.push({ labels: { __name__: s.name, ...s.labels, instance: s.labels['Hostname'] + ':9400', job: 'dcgm-exporter', rack: s.labels['Hostname']!.slice(0, 3) }, value: s.value }); }
    for (const s of slurmSeries(snap)) { series.push({ labels: { __name__: s.name, instance: 'slurmctld:8080', job: 'slurm' }, value: s.value }); }
    for (const t of snap.trays) { series.push({ labels: { __name__: 'up', instance: t.host + ':9400', job: 'dcgm-exporter', rack: t.host.slice(0, 3) }, value: 1 }); }
    series.push({ labels: { __name__: 'up', instance: 'slurmctld:8080', job: 'slurm' }, value: 1 });
    return { series, now };
  };
  const prom = face(sim, 'prometheus', ports.prom ?? 9090, (req, url, body) => {
    const p = url.pathname;
    /* the web UI: / redirects to /query (Prometheus 3); a status probe (e.g. Fuuz's HTTP Client) sees the server as up */
    if (p === '/') { return { status: 302, headers: { Location: '/query' }, type: 'text/plain', body: 'Found.\n' }; }
    if (p === '/query' || p === '/graph') { return { type: 'text/html; charset=utf-8', body: '<!doctype html><title>Prometheus Time Series Collection and Processing Server</title><p>Prometheus (simulated): use /api/v1/query</p>' }; }
    if (p === '/-/healthy') { return { type: 'text/plain', body: 'Prometheus Server is Healthy.\n' }; }
    if (p === '/-/ready') { return { type: 'text/plain', body: 'Prometheus Server is Ready.\n' }; }
    if (p === '/api/v1/query') {
      const params = new URLSearchParams(req.method === 'POST' ? body : url.search);
      const qp = decodePromQuery(params);
      if (!qp.ok) { return { status: 400, body: { status: 'error', errorType: 'bad_data', error: qp.error } }; }
      const { query: q, time } = qp.value;
      try {
        const ast = parse(q);
        const { series, now } = promAll();
        const ts = time ? +time : +now.toFixed(3);
        const rows = evaluate(ast, series);
        return { body: { status: 'success', data: { resultType: 'vector', result: rows.map(r => ({ metric: r.metric, value: [ts, promValue(r.value)] })) } } };
      } catch (e) {
        if (e instanceof PromQLError) { return { status: 400, body: { status: 'error', errorType: 'bad_data', error: `invalid parameter "query": 1:1: parse error: ${e.message}` } }; }
        throw e;
      }
    }
    if (p === '/api/v1/labels') { const ls = new Set<string>(); promAll().series.forEach(s => Object.keys(s.labels).forEach(k => ls.add(k))); return { body: { status: 'success', data: [...ls].sort() } }; }
    const lv = /^\/api\/v1\/label\/([^/]+)\/values$/.exec(p);
    if (lv) { const vs = new Set<string>(); promAll().series.forEach(s => { const v = s.labels[lv[1]!]; if (v !== undefined) { vs.add(v); } }); return { body: { status: 'success', data: [...vs].sort() } }; }
    if (p === '/api/v1/targets') {
      const snap = model().snapshot();
      const t = [...snap.trays.map(x => ({ job: 'dcgm-exporter', instance: x.host + ':9400', rack: x.host.slice(0, 3) })), { job: 'slurm', instance: 'slurmctld:8080' }];
      return { body: { status: 'success', data: { activeTargets: t.map(x => ({ discoveredLabels: { __address__: x.instance }, labels: x, scrapePool: x.job, scrapeUrl: `http://${x.instance}/metrics`, health: 'up', lastScrape: new Date().toISOString(), lastScrapeDuration: 0.012, lastError: '' })), droppedTargets: [] } } };
    }
    return { status: 404, type: 'text/plain', body: '404 page not found\n' };
  });

  /* Redfish */
  const rf = (type: string, id: string, name: string, extra: Record<string, unknown>) => ({ '@odata.type': type, '@odata.id': id, Id: id.split('/').filter(Boolean).pop(), Name: name, ...extra });
  const coll = (type: string, id: string, name: string, members: readonly string[]) => ({ '@odata.type': type, '@odata.id': id, Name: name, 'Members@odata.count': members.length, Members: members.map(m => ({ '@odata.id': m })) });
  const health = (g: Gpu) => (!g.onBus ? 'Critical' : g.temp > Number(model().settings().gpuSlowdownC) ? 'Warning' : 'OK');
  const worst = (hs: readonly string[]) => (hs.includes('Critical') ? 'Critical' : hs.includes('Warning') ? 'Warning' : 'OK');
  const redfish = face(sim, 'redfish', ports.redfish ?? 80, (req, url) => {
    const snap = model().snapshot();
    const p = url.pathname.replace(/\/$/, '');
    const R = '/redfish/v1';
    if (p === '/redfish') { return { body: { v1: R + '/' } }; }
    if (p === R) {
      return { body: rf('#ServiceRoot.v1_16_0.ServiceRoot', R, 'Root Service', { Id: 'RootService', RedfishVersion: '1.18.0', UUID: '5f3c1d0e-7a4b-4c2e-9b1a-' + ((sim.cfg.device.identity?.['serial'] || 'aidcpod00001') as string).toLowerCase().replace(/[^0-9a-f]/g, '0').padEnd(12, '0').slice(0, 12),
        Product: 'AI Pod Redfish Aggregator', Vendor: site()['vendor'] || 'NVIDIA', Systems: { '@odata.id': R + '/Systems' }, Chassis: { '@odata.id': R + '/Chassis' }, ThermalEquipment: { '@odata.id': R + '/ThermalEquipment' } }) };
    }
    if (p === R + '/Systems') { return { body: coll('#ComputerSystemCollection.ComputerSystemCollection', p, 'Computer System Collection', snap.trays.map(t => `${p}/${t.host}`)) }; }
    if (p === R + '/Chassis') { return { body: coll('#ChassisCollection.ChassisCollection', p, 'Chassis Collection', [...snap.racks.map((_, k) => `${p}/Rack_R0${k + 1}`), ...snap.trays.map(t => `${p}/${t.host}`)]) }; }
    let m = /^\/redfish\/v1\/Systems\/([^/]+)(\/Processors(?:\/([^/]+))?)?$/.exec(p);
    if (m) {
      const host = m[1];
      const t = snap.trays.find(x => x.host === host); if (!t) { return nf(); }
      const st = { State: 'Enabled', Health: worst(t.gpus.map(health)) };
      if (!m[2]) {
        return { body: rf('#ComputerSystem.v1_22_0.ComputerSystem', p, t.host, { HostName: t.host, Manufacturer: 'NVIDIA', Model: 'GB200 NVL72 Compute Tray', SerialNumber: t.serial, PowerState: 'On', Status: st,
          ProcessorSummary: { Count: 2, CoreCount: 144, Model: 'NVIDIA Grace CPU', Status: { State: 'Enabled', Health: 'OK' } }, MemorySummary: { TotalSystemMemoryGiB: 864 }, Processors: { '@odata.id': p + '/Processors' } }) };
      }
      const ids = ['CPU_0', 'CPU_1', ...t.gpus.map(g => 'GPU_' + g.idx)];
      if (!m[3]) { return { body: coll('#ProcessorCollection.ProcessorCollection', p, 'Processor Collection', ids.map(i => `${p}/${i}`)) }; }
      const g = /^GPU_(\d)$/.exec(m[3]) ? t.gpus[+m[3].slice(4)] : null;
      if (g) { return { body: rf('#Processor.v1_20_0.Processor', p, 'GPU ' + g.idx, { ProcessorType: 'GPU', Manufacturer: 'NVIDIA', Model: 'NVIDIA Blackwell B200', SerialNumber: g.serial, UUID: g.uuid.slice(4), MaxSpeedMHz: 1965, OperatingSpeedMHz: g.onBus ? g.sm : null, Status: { State: g.onBus ? 'Enabled' : 'UnavailableOffline', Health: health(g) }, Oem: { Nvidia: { LastXid: g.xid } } }) }; }
      if (/^CPU_[01]$/.test(m[3])) { return { body: rf('#Processor.v1_20_0.Processor', p, 'CPU ' + m[3].slice(4), { ProcessorType: 'CPU', ProcessorArchitecture: 'ARM', InstructionSet: 'ARM-A64', Manufacturer: 'NVIDIA', Model: 'Grace A02P', TotalCores: 72, Status: { State: 'Enabled', Health: 'OK' } }) }; }
      return nf();
    }
    m = /^\/redfish\/v1\/Chassis\/([^/]+)(?:\/(EnvironmentMetrics|Thermal|Power))?$/.exec(p);
    if (m) {
      const rk = /^Rack_R0(\d)$/.exec(m[1]!);
      if (rk) {
        const k = +rk[1]! - 1, r = snap.racks[k]; if (!r) { return nf(); }
        if (!m[2]) { return { body: rf('#Chassis.v1_25_0.Chassis', p, `Rack R0${k + 1} (GB200 NVL72)`, { ChassisType: 'Rack', Manufacturer: 'NVIDIA', Model: 'GB200 NVL72', Status: { State: 'Enabled', Health: r.thr ? 'Warning' : 'OK' }, EnvironmentMetrics: { '@odata.id': p + '/EnvironmentMetrics' }, Links: { Contains: snap.trays.filter(t => t.rack === k).map(t => ({ '@odata.id': `${R}/Chassis/${t.host}` })) } }) }; }
        if (m[2] === 'EnvironmentMetrics') { return { body: rf('#EnvironmentMetrics.v1_3_2.EnvironmentMetrics', p, 'Rack Environment Metrics', { TemperatureCelsius: { Reading: +r.inlet.toFixed(1) }, PowerWatts: { Reading: Math.round(r.kw * 1000) }, EnergykWh: { Reading: Math.floor(r.energy) } }) }; }
        return nf();
      }
      const host = m[1];
      const t = snap.trays.find(x => x.host === host); if (!t) { return nf(); }
      const r = snap.racks[t.rack]!;
      if (!m[2]) { return { body: rf('#Chassis.v1_25_0.Chassis', p, t.host, { ChassisType: 'Sled', Manufacturer: 'NVIDIA', Model: 'GB200 Compute Tray', SerialNumber: t.serial, PowerState: 'On', Status: { State: 'Enabled', Health: worst(t.gpus.map(health)) },
        EnvironmentMetrics: { '@odata.id': p + '/EnvironmentMetrics' }, Thermal: { '@odata.id': p + '/Thermal' }, Power: { '@odata.id': p + '/Power' }, Links: { ContainedBy: { '@odata.id': `${R}/Chassis/Rack_R0${t.rack + 1}` }, ComputerSystems: [{ '@odata.id': `${R}/Systems/${t.host}` }] } }) }; }
      if (m[2] === 'EnvironmentMetrics') { return { body: rf('#EnvironmentMetrics.v1_3_2.EnvironmentMetrics', p, 'Tray Environment Metrics', { TemperatureCelsius: { Reading: +r.supply.toFixed(1) }, PowerWatts: { Reading: Math.round(t.kw * 1000) } }) }; }
      if (m[2] === 'Thermal') {
        const temps = [
          { Name: 'Coolant Inlet', ReadingCelsius: +r.supply.toFixed(1), PhysicalContext: 'LiquidInlet' },
          { Name: 'Coolant Outlet', ReadingCelsius: +r.ret.toFixed(1), PhysicalContext: 'LiquidOutlet' },
          ...t.gpus.map(g => ({ Name: `GPU_${g.idx} Temp`, ReadingCelsius: g.onBus ? Math.round(g.temp) : null, UpperThresholdNonCritical: Number(model().settings().gpuSlowdownC), UpperThresholdCritical: Number(model().settings().gpuShutdownC), PhysicalContext: 'GPU', Status: { State: g.onBus ? 'Enabled' : 'UnavailableOffline', Health: health(g) } }))
        ].map((x, i) => ({ '@odata.id': `${p}#/Temperatures/${i}`, MemberId: String(i), ...x }));
        return { body: rf('#Thermal.v1_7_1.Thermal', p, 'Thermal', { Temperatures: temps, Fans: [] }) };
      }
      return { body: rf('#Power.v1_7_1.Power', p, 'Power', { PowerControl: [{ '@odata.id': p + '#/PowerControl/0', MemberId: '0', Name: 'Tray Power', PowerConsumedWatts: Math.round(t.kw * 1000), PowerCapacityWatts: 7200, PowerLimit: { LimitInWatts: cap() * GPUS_PER_TRAY + 1400, LimitException: 'LogEventOnly' } }] }) };
    }
    if (p === R + '/ThermalEquipment') { return { body: rf('#ThermalEquipment.v1_1_2.ThermalEquipment', p, 'Thermal Equipment', { Id: 'ThermalEquipment', CDUs: { '@odata.id': p + '/CDUs' } }) }; }
    if (p === R + '/ThermalEquipment/CDUs') { return { body: coll('#CoolingUnitCollection.CoolingUnitCollection', p, 'CDU Collection', snap.cdus.map((_, i) => `${p}/${i + 1}`)) }; }
    m = /^\/redfish\/v1\/ThermalEquipment\/CDUs\/(\d)(?:\/(Pumps|SecondaryCoolantConnectors)(?:\/(\d))?)?$/.exec(p);
    if (m) {
      const c = snap.cdus[+m[1]! - 1]; if (!c) { return nf(); }
      const healthOf = c.status === 4 ? 'Critical' : c.status === 3 ? 'Warning' : 'OK';
      if (!m[2]) {
        return { body: rf('#CoolingUnit.v1_2_0.CoolingUnit', p, c.name, { EquipmentType: 'CDU', Manufacturer: 'Vertiv', Model: 'CoolChip CDU (in-row, liquid-to-liquid)', CoolingCapacityWatts: 600000,
          Status: { State: c.status === 0 ? 'Disabled' : 'Enabled', Health: healthOf }, Coolant: { CoolantType: 'PropyleneGlycol', AdditiveName: 'PG25', AdditivePercent: 25, DensityKgPerCubicMeter: 1030, SpecificHeatkJoulesPerKgK: 3.8 },
          PumpRedundancy: [{ RedundancyType: 'NPlusM', MinNeededInGroup: 1, MaxSupportedInGroup: 2, RedundancyGroup: c.pumps.map((_, j) => ({ '@odata.id': `${p}/Pumps/${j + 1}` })), Status: { State: 'Enabled', Health: c.pumps.some(x => x.state === 3) ? 'Warning' : 'OK' } }],
          Pumps: { '@odata.id': p + '/Pumps' }, SecondaryCoolantConnectors: { '@odata.id': p + '/SecondaryCoolantConnectors' }, LeakDetection: { DetectorState: c.leakAt != null ? 'Critical' : 'OK' }, ReservoirLevelPercent: +c.level.toFixed(1) }) };
      }
      if (m[2] === 'Pumps') {
        if (!m[3]) { return { body: coll('#PumpCollection.PumpCollection', p, 'Pump Collection', c.pumps.map((_, j) => `${p}/${j + 1}`)) }; }
        const pu = c.pumps[+m[3] - 1]; if (!pu) { return nf(); }
        return { body: rf('#Pump.v1_1_0.Pump', p, `${c.name} Pump ${m[3]}`, { PumpType: 'Liquid', PumpSpeedPercent: { Reading: +pu.speed.toFixed(1), SpeedRPM: Math.round(pu.speed * 36) }, Status: { State: pu.state === 1 ? 'Enabled' : pu.state === 2 ? 'StandbySpare' : 'Disabled', Health: pu.state === 3 ? 'Critical' : 'OK' } }) };
      }
      if (!m[3]) { return { body: coll('#CoolantConnectorCollection.CoolantConnectorCollection', p, 'Secondary Coolant Connectors', [`${p}/1`]) }; }
      if (m[3] !== '1') { return nf(); }
      return { body: rf('#CoolantConnector.v1_1_0.CoolantConnector', p, `${c.name} TCS`, { CoolantConnectorType: 'Pair', SupplyTemperatureCelsius: { Reading: +c.supply.toFixed(1) }, ReturnTemperatureCelsius: { Reading: +c.ret.toFixed(1) },
        FlowLitersPerMinute: { Reading: +c.flow.toFixed(1) }, DeltaPressurekPa: { Reading: +(c.flow > 1 ? snap.loop.dp : 0).toFixed(1) }, HeatRemovedkW: { Reading: +c.heat.toFixed(1) } }) };
    }
    return nf();
    function nf(): Reply { return { status: 404, body: { error: { code: 'Base.1.18.ResourceNotFound', message: `The requested resource of type ${p} was not found.`, '@Message.ExtendedInfo': [] } } }; }
  });

  /* slurmrestd */
  const meta = () => ({ plugin: { type: 'openapi/slurmctld', name: 'Slurm OpenAPI slurmctld', data_parser: 'data_parser/v0.0.41' }, client: { source: '', user: 'fuuz', group: 'fuuz' }, slurm: { version: { major: '24', micro: '4', minor: '11' }, release: '24.11.4', cluster: 'aipod1' } });
  const slurm = face(sim, 'slurmrestd', ports.slurm ?? 6820, req => {
    let url: URL;
    try { url = new URL(req.url as string, 'http://x'); } catch { return { status: 400, type: 'text/plain', body: 'Bad Request' }; }
    const s = model().settings();
    if (s.slurmRequireToken && !req.headers['x-slurm-user-token']) { return { status: 401, type: 'text/plain', body: 'Authentication failure' }; }
    const snap = model().snapshot();
    const v = /^\/slurm\/(v0\.0\.4[0-2])\/(jobs|nodes|ping|diag)\/?$/.exec(url.pathname);
    if (!v) { return { status: 404, body: { meta: meta(), errors: [{ description: 'Unable find requested URL', error_number: 9003, error: 'Requested REST method not found', source: url.pathname }], warnings: [] } }; }
    const nowS = Math.floor(Date.now() / 1000), t0 = nowS - Math.floor(snap.t);
    if (v[2] === 'jobs') {
      const jobs = snap.jobs.map(j => {
        const hosts = jobHosts(snap, j);
        return { job_id: j.id, name: j.name, user_name: j.user, account: j.partition === 'train' ? 'foundation' : j.partition === 'serve' ? 'product' : 'research', partition: j.partition,
          job_state: [j.state], state_reason: j.state === 'REQUEUED' ? 'BeginTime' : 'None', nodes: hostlist(hosts), node_count: { set: true, infinite: false, number: hosts.length },
          tres_alloc_str: `cpu=${hosts.length * 144},mem=${hosts.length * 768}G,node=${hosts.length},billing=${hosts.length * 144},gres/gpu=${hosts.length * GPUS_PER_TRAY}`,
          start_time: { set: true, infinite: false, number: t0 + Math.floor(j.start) }, time_limit: { set: true, infinite: j.kind === 'inference', number: j.kind === 'training' ? 20160 : 1440 },
          restart_cnt: j.restartOf ? 1 : 0, requeue: j.kind === 'training' };
      });
      return { body: { meta: meta(), errors: [], warnings: [], jobs, last_backfill: { set: true, infinite: false, number: nowS - 20 }, last_update: { set: true, infinite: false, number: nowS } } };
    }
    if (v[2] === 'nodes') { return { body: { meta: meta(), errors: [], warnings: [], nodes: slurmNodes(snap), last_update: { set: true, infinite: false, number: nowS } } }; }
    if (v[2] === 'ping') { return { body: { meta: meta(), errors: [], warnings: [], pings: [{ hostname: 'slurmctld', pinged: 'UP', latency: 120, mode: 'primary', primary: true, responding: true }] } }; }
    return { body: { meta: meta(), errors: [], warnings: [], statistics: { parts_packed: 1, req_time: { set: true, infinite: false, number: nowS }, jobs_submitted: snap.jobs.length + 1400, jobs_running: snap.jobs.filter(j => j.state === 'RUNNING').length, jobs_pending: snap.pending, server_thread_count: 3 } } };
  });

  const faces = [dcgm, prom, redfish, slurm];
  const onLink = async (l: Link) => { for (const f of faces) { await f.onLink(l); } };
  sim.on('link', onLink);
  if (sim.link().powered) { for (const f of faces) { await f.listen(); } }
  console.log(`[${sim.app.id}] HTTP: dcgm-exporter :${dcgm.port}, Prometheus :${prom.port}, Redfish :${redfish.port}, slurmrestd :${slurm.port}`);
  return {
    get ports() { return { dcgm: dcgm.port, prom: prom.port, redfish: redfish.port, slurm: slurm.port }; },
    close: async () => { sim.off('link', onLink); for (const f of faces) { await f.close(); } }
  };
}
export { REASON };
