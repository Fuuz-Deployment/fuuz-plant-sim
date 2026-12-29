/*
 * model.ts: the AI pod's behavior, on simulated time (the core's device model, via modelFactory).
 *
 *   workload   a Slurm-style scheduler: one large pre-training job on the first `trainingRacks` racks
 *              (iteration power ripple, periodic checkpoints, crash and restart from checkpoint on an XID),
 *              an inference service and short fine-tune jobs on the last rack
 *   GPUs       288 × B200 (4 GB200 NVL72 racks × 18 compute trays × 4): utilisation, clocks, power, die and
 *              HBM temperature with thermal lag, power cap and thermal throttling, XIDs
 *   liquid     2 CDUs (2 pumps each, duty / standby), secondary loop (TCS) on DP control, rack manifolds,
 *              liquid-to-liquid heat exchangers onto the facility water (FWS)
 *   air        2 CRAHs for the heat the cold plates do not capture, rack inlet / exhaust temperatures
 *   plant      dry coolers + trim chiller, outdoor temperature over the day
 *   power      2N UPS (A / B), rack A / B feeds, utility outage → battery → generator, EPMS totals, PUE
 *
 * Every Modbus point (points.ts) is fed through its tag's manual generator, so tag faults (stuck, drift, bad
 * quality …) still apply on top. The GPU level is served over HTTP (dcgm-exporter, Prometheus, Redfish,
 * slurmrestd) from snapshot().
 *
 * Equipment faults are app settings (Protocol settings, or a scenario's `settings` step): see SETTINGS_DEFAULTS.
 */
import { varied } from '@fuuz-sims/sdk';
import type { DeviceModel, Pace, Rng, Simulator } from '@fuuz-sims/sdk';
import { allPoints, SITE_ALARM_BITS, SITE_ALARM_BITS2 } from './points.ts';
import type { Point } from './points.ts';

export const RACKS = 4, TRAYS = 18, GPUS_PER_TRAY = 4, SWITCH_TRAYS = 9;
export const GPU_COUNT = RACKS * TRAYS * GPUS_PER_TRAY;
export const FB_TOTAL_MIB = 190464;          /* 186 GB HBM3e per B200 in GB200 NVL72 (13.4 TB / 72) */
export const GPU_MODEL = 'NVIDIA GB200';
export const DRIVER = '570.124.06';
export const MAX_SM_MHZ = 1965, IDLE_SM_MHZ = 375, MEM_MHZ = 3996;
/* NVML / DCGM clocks event reasons */
export const REASON = { GPU_IDLE: 0x1, SW_POWER_CAP: 0x4, HW_SLOWDOWN: 0x8, SW_THERMAL: 0x20, HW_THERMAL: 0x40 };

export const SETTINGS_DEFAULTS = {
  trainingRacks: 3,            /* racks that run the pre-training job (the rest: inference + fine-tunes) */
  checkpointEveryMin: 30, checkpointS: 90, restartS: 240, iterationS: 4.2,
  inferencePeakPct: 85, inferenceTroughPct: 30,
  gpuSlowdownC: 85, gpuShutdownC: 92,
  startHour: 10,               /* local hour of day at simulated t = 0 (drives the outdoor temperature) */
  outdoorMeanC: 21, outdoorSwingC: 7, outdoorOffsetC: 0,
  /* equipment faults */
  cduAPump1Fail: false, cduAPump2Fail: false, cduBPump1Fail: false, cduBPump2Fail: false,
  cduALeak: false, cduBLeak: false, leakAutoIsolate: true,
  blockedTray: '',             /* e.g. "r02-ct07": that tray's cold plates are clogged (flow 15 %) */
  xidGpu: '',                  /* e.g. "r03-ct11:2": GPU 2 of that tray falls off the bus (XID 79) */
  chillerTrip: false, crah1Fail: false, crah2Fail: false,
  utilityOutage: false, upsAFault: false, upsBFault: false,
  /* HTTP faces */
  slurmRequireToken: false
};
/* the live settings: the defaults with the saved ones over them, values as saved (read with Number() / truthiness) */
export type DataCenterSettings = { readonly [K in keyof typeof SETTINGS_DEFAULTS]: unknown } & { readonly [k: string]: unknown };

export type Phase = 'Training' | 'Checkpoint' | 'Restarting' | 'Idle' | 'Drained';
export type WorkKind = 'training' | 'inference' | 'finetune';
export interface Gpu {
  i: number; rack: number; tray: number; idx: number; host: string; uuid: string; pci: string; serial: string;
  rth: number; pIdle: number; util: number; cf: number; power: number; temp: number; memTemp: number; fb: number; sm: number; reasons: number;
  /* over the shutdown temperature: off until it has cooled below the slowdown temperature */
  tripped: boolean;
  energyMJ: number; xid: number; onBus: boolean; pcieReplay: number; eccSbe: number;
}
export interface Tray { rack: number; tray: number; host: string; serial: string; gpus: Gpu[]; cpuKw: number; kw: number; flowFactor: number; clog: number; posOffset: number; util?: number }
export interface Rack {
  kw: number; feedA: number; feedB: number; liqKw: number; airKw: number; flow: number; supply: number; ret: number; inlet: number; outlet: number;
  energy: number; gpuMax: number; util: number; thr: number; recirc: number; imbalance: number;
}
export interface Pump { state: number; speed: number; startAt: number | null }
export interface Cdu {
  name: string; pumps: [Pump, Pump]; flow: number; supply: number; ret: number; heat: number; valve: number; fwsFlow: number; fwsRet: number; level: number;
  leakAt: number | null; isolated: boolean; hours: number; hoursAcc: number; status: number; pumpKw?: number;
}
export interface Crah { status: number; supply: number; ret: number; fan: number; airflow: number; valve: number; kw: number; fanKw: number; rh: number }
export interface Plant { mode: number; fwsSup: number; fwsRet: number; outdoor: number; fan: number; comp: number; chillerKw: number; dryKw: number; rejected: number; cop: number; fwsFlow?: number }
export interface Ups { mode: number; kw: number; soc: number; energy: number; batTemp: number; eta?: number; loss?: number }
export interface Site {
  it: number; fac: number; cooling: number; upsLoss: number; pue: number; itE: number; facE: number; util: number; alloc: number; thr: number;
  utility: number; outageAt: number | null; genKw: number; heartbeat: number;
}
export interface Job {
  id: number; name: string; user: string; partition: string; kind: WorkKind; state: string; start: number;
  end?: number; util?: number; trays?: number[]; restartOf?: number | undefined;
}
export type FinetuneJob = Job & { end: number; util: number; trays: number[] };
export interface Finetune { trays: number[]; job: FinetuneJob | null; idleUntil: number }
export interface Loop { q: number; dp: number }
export interface Snapshot {
  t: number; phase: Phase; gpus: Gpu[]; trays: Tray[]; racks: Rack[]; cdus: [Cdu, Cdu]; jobs: Job[]; pending: number; site: Site; loop: Loop; settings: DataCenterSettings;
}

/* the one rule for what runs on a tray: the GPU load, SITE_GpusAllocated and the Slurm faces all follow it */
export function workOn(w: Pick<Snapshot, 'phase' | 'jobs' | 'settings'>, rack: number, tray: number): WorkKind | null {
  if (w.phase === 'Drained') { return null; }
  if (rack < Number(w.settings.trainingRacks)) { return w.phase === 'Idle' ? null : 'training'; }
  if (tray < 12) { return 'inference'; }
  return rack === RACKS - 1 && w.jobs.some(j => j.kind === 'finetune' && j.trays?.includes(tray)) ? 'finetune' : null;
}
/* the trays a job runs on, by that rule */
export const hostsOf = (w: Pick<Snapshot, 'phase' | 'jobs' | 'settings' | 'trays'>, j: Job): string[] =>
  w.trays.filter(t => workOn(w, t.rack, t.tray) === j.kind && (!j.trays || j.trays.includes(t.tray))).map(t => t.host);

const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));
const lag = (x: number, target: number, dt: number, tau: number): number => x + (target - x) * (1 - Math.exp(-dt / Math.max(1e-6, tau)));
const RHO_CP_GLYCOL = 1.03 * 3.8;            /* PG25, kJ / (L·K) */
const RHO_CP_WATER = 4.18;
const Q_RACK_DESIGN = 170, Q_LOOP_DESIGN = RACKS * Q_RACK_DESIGN, Q_CDU_MAX = 450;    /* L/min */
const RACK_BUDGET_KW = 132, AUX_IT_KW = 30, LIGHTING_KW = 12;
const UPS_RATED_KW = 1000, BATTERY_KWH = 100;
const LIQUID_FRACTION = 0.85;

export const hostName = (r: number, t: number): string => `r${String(r + 1).padStart(2, '0')}-ct${String(t + 1).padStart(2, '0')}`;

export class DataCenterModel implements DeviceModel {
  sim: Simulator;
  rng: Rng;
  state: Phase;
  auto: boolean;
  t: number;
  acc: number;
  points: Point[];
  alarms: Set<string>;
  active?: Set<string>;
  gpus!: Gpu[];
  trays!: Tray[];
  racks!: Rack[];
  cdus!: [Cdu, Cdu];
  crahs!: [Crah, Crah];
  plant!: Plant;
  ups!: [Ups, Ups];
  site!: Site;
  loop!: Loop;
  phase!: Phase;
  phaseT!: number;
  iterPhase!: number;
  loadT!: number;                    /* the time the request load runs on: bursts come at uneven moments */
  phaseK!: number;                   /* how long this checkpoint takes, against the setting */
  pace: { training: Pace; requests: Pace };
  phaseRng: Rng;
  nextCkpt!: number;
  jobSeq!: number;
  jobs!: Job[];
  finetune!: Finetune[];
  pending!: number;
  lastXid!: unknown;
  failed!: number;
  failoverAt?: number | null;
  jobFailedAt?: number | null;

  constructor(sim: Simulator, rng: Rng) {
    this.sim = sim;
    this.rng = rng;
    this.state = 'Training';
    this.auto = true;
    this.t = 0;                 /* simulated seconds */
    this.acc = 0;
    this.points = allPoints();
    this.alarms = new Set();
    this.pace = { training: sim.pace('training', 'press'), requests: sim.pace('requests', 'energy') };
    this.phaseRng = rng.fork('phases');
    this._build();
  }

  /* ── core model interface ── */
  states(): Phase[] { return ['Training', 'Checkpoint', 'Restarting', 'Idle', 'Drained']; }
  alarmFor(): string | null { return null; }
  release(): void { this.auto = true; }
  set(state: string, hold = true): string {
    if (!(this.states() as string[]).includes(state)) { throw Object.assign(new Error('unknown state ' + state), { status: 400 }); }
    this.auto = !hold;
    this._phase(state as Phase);
    return state;
  }
  settings(): DataCenterSettings { return { ...SETTINGS_DEFAULTS, ...(this.sim.cfg?.settings || {}) }; }

  tick(dtS: number): string | null {
    const prev = this.state;
    this.acc += dtS;
    /* physics in steps of at most 1 s of simulated time (cap the work per real tick under time acceleration) */
    let n = 0;
    while (this.acc >= 0.5 && n < 120) { const dt = Math.min(1, this.acc); this.acc -= dt; this._step(dt); n++; }
    if (n >= 120) { this.acc = 0; }
    if (n) { this._publish(); }
    return this.state !== prev ? this.state : null;
  }

  /* ── topology ── */
  _build(): void {
    const r = this.rng;
    const hex = (n: number) => Array.from({ length: n }, () => Math.floor(r.next() * 16).toString(16)).join('');
    this.gpus = [];
    this.trays = [];
    for (let k = 0; k < RACKS; k++) {
      for (let t = 0; t < TRAYS; t++) {
        const tray: Tray = { rack: k, tray: t, host: hostName(k, t), serial: `1821${String(k * TRAYS + t + 1).padStart(4, '0')}${hex(4).toUpperCase()}`, gpus: [], cpuKw: 0.2, kw: 1, flowFactor: 1, clog: 1, posOffset: 0.6 * t / (TRAYS - 1) };
        for (let g = 0; g < GPUS_PER_TRAY; g++) {
          const gpu: Gpu = {
            i: this.gpus.length, rack: k, tray: t, idx: g, host: tray.host,
            uuid: `GPU-${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`,
            pci: `00000008:${(0x01 + [0x01, 0x02, 0x05, 0x06][g]!).toString(16).padStart(2, '0').toUpperCase()}:00.0`,
            serial: `16523240${String(this.gpus.length).padStart(5, '0')}`,
            rth: 0.036 * (1 + 0.06 * r.normal()), pIdle: 140 + 15 * r.next(),
            util: 0, cf: 1, power: 150, temp: 32, memTemp: 35, fb: 0, sm: IDLE_SM_MHZ, reasons: REASON.GPU_IDLE, tripped: false,
            energyMJ: Math.floor(r.uniform(4e9, 9e9)), xid: 0, onBus: true, pcieReplay: 0, eccSbe: 0
          };
          tray.gpus.push(gpu); this.gpus.push(gpu);
        }
        this.trays.push(tray);
      }
    }
    const mk = (): Rack => ({ kw: 0, feedA: 0, feedB: 0, liqKw: 0, airKw: 0, flow: Q_RACK_DESIGN, supply: 30, ret: 38, inlet: 24, outlet: 35, energy: Math.floor(r.uniform(2e5, 4e5)), gpuMax: 0, util: 0, thr: 0, recirc: 0, imbalance: 0 });
    this.racks = Array.from({ length: RACKS }, mk);
    this.racks.forEach((x, i) => { x.recirc = [0.6, 1.0, 1.4, 2.0][i] ?? 1; x.imbalance = 0.49 + 0.02 * r.next(); });
    const cdu = (name: string): Cdu => ({ name, pumps: [{ state: 1, speed: 55, startAt: null }, { state: 2, speed: 0, startAt: null }], flow: Q_LOOP_DESIGN / 2, supply: 30, ret: 40, heat: 0, valve: 50, fwsFlow: 200, fwsRet: 33, level: 88 + 4 * r.next(), leakAt: null, isolated: false, hours: Math.floor(r.uniform(8000, 14000)), hoursAcc: 0, status: 1 });
    this.cdus = [cdu('CDU-A'), cdu('CDU-B')];
    const crah = (): Crah => ({ status: 1, supply: 24, ret: 36, fan: 40, airflow: 12000, valve: 40, kw: 45, fanKw: 0.5, rh: 45 });
    this.crahs = [crah(), crah()];
    this.plant = { mode: 1, fwsSup: 25, fwsRet: 33, outdoor: 20, fan: 50, comp: 0, chillerKw: 0, dryKw: 5, rejected: 500, cop: 20 };
    const ups = (): Ups => ({ mode: 1, kw: 0, soc: 100, energy: Math.floor(r.uniform(3e6, 6e6)), batTemp: 24 + r.next() });
    this.ups = [ups(), ups()];
    this.site = { it: 0, fac: 0, cooling: 0, upsLoss: 0, pue: 1.15, itE: Math.floor(r.uniform(4e6, 8e6)), facE: 0, util: 0, alloc: 0, thr: 0, utility: 0, outageAt: null, genKw: 0, heartbeat: 0 };
    this.site.facE = Math.floor(this.site.itE * 1.16);
    /* workload */
    this.phase = 'Training';
    this.phaseT = 0;
    this.iterPhase = 0;
    this.loadT = 0;
    this.phaseK = 1;
    this.nextCkpt = 60 * SETTINGS_DEFAULTS.checkpointEveryMin * (0.3 + 0.5 * r.next());
    this.jobSeq = 41207;
    this.jobs = [
      { id: this.jobSeq++, name: 'llm-405b-pretrain', user: 'mlops', partition: 'train', kind: 'training', state: 'RUNNING', start: 0 },
      { id: this.jobSeq++, name: 'chat-serving-prod', user: 'inference', partition: 'serve', kind: 'inference', state: 'RUNNING', start: 0 }
    ];
    this.finetune = Array.from({ length: 6 }, (_, i) => ({ trays: [12 + i], job: null, idleUntil: r.uniform(0, 300) }));
    this.pending = 3;
    this.lastXid = '';
    this.failed = 0;
  }

  /* ── workload ── */
  _phase(p: Phase): void {
    if (p === this.phase) { return; }
    this.phase = p; this.phaseT = 0; this.state = p;
    this.phaseK = varied(this.phaseRng, 1, this.sim.irregularity(), 0.15);
    const train = this.jobs.find(j => j.kind === 'training');
    if (train) { train.state = p === 'Restarting' ? 'REQUEUED' : p === 'Idle' || p === 'Drained' ? 'CANCELLED' : 'RUNNING'; }
  }
  _workload(dt: number, s: DataCenterSettings): void {
    this.phaseT += dt;
    this.iterPhase = (this.iterPhase + this.pace.training.advance(dt) / Math.max(0.5, Number(s.iterationS))) % 1;
    this.loadT += this.pace.requests.advance(dt);
    if (this.auto) {
      if (this.phase === 'Training' && this.phaseT >= this.nextCkpt) { this._phase('Checkpoint'); }
      else if (this.phase === 'Checkpoint' && this.phaseT >= Number(s.checkpointS) * this.phaseK) { this._phase('Training'); this.nextCkpt = 60 * Number(s.checkpointEveryMin) * (0.95 + 0.1 * this.rng.next()); }
      else if (this.phase === 'Restarting' && this.phaseT >= Number(s.restartS)) { this._phase('Training'); this.nextCkpt = 60 * Number(s.checkpointEveryMin); }
      else if (this.phase === 'Idle' && this.phaseT >= 600) { this._phase('Training'); }
    }
    /* an XID 79 on a training GPU kills the job: Slurm requeues it, it restarts from the last checkpoint */
    const xg = this._xidGpu(s.xidGpu);
    if (s.xidGpu !== this.lastXid) {
      this.lastXid = s.xidGpu;
      this.gpus.forEach(g => { if (!g.onBus) { g.onBus = true; g.xid = 0; } });
      if (xg) {
        xg.onBus = false; xg.xid = 79;
        if (xg.rack < Number(s.trainingRacks) && (this.phase === 'Training' || this.phase === 'Checkpoint')) {
          this.failed++;
          const old = this.jobs.find(j => j.kind === 'training');
          if (old) { old.state = 'NODE_FAIL'; }
          this.jobs = this.jobs.filter(j => j.kind !== 'training');
          this.jobs.unshift({ id: this.jobSeq++, name: 'llm-405b-pretrain', user: 'mlops', partition: 'train', kind: 'training', state: 'REQUEUED', start: this.t, restartOf: old?.id });
          this._phase('Restarting');
          this.jobFailedAt = this.t;
        }
      }
    }
    /* fine-tune jobs on the last rack */
    for (const f of this.finetune) {
      if (f.job && this.t >= f.job.end) { this.jobs = this.jobs.filter(j => j !== f.job); f.job = null; f.idleUntil = this.t + this.rng.uniform(60, 600); this.pending = Math.max(0, this.pending - (this.rng.chance(0.5) ? 1 : 0)); }
      if (!f.job && this.t >= f.idleUntil && this.phase !== 'Drained' && Number(s.trainingRacks) < RACKS) {
        f.job = { id: this.jobSeq++, name: ['ft-llama-code', 'ft-rlhf-reward', 'eval-mmlu', 'ft-vision-ocr', 'distill-8b'][Math.floor(this.rng.next() * 5)]!, user: ['akim', 'jlopez', 'pnair', 'rchen'][Math.floor(this.rng.next() * 4)]!, partition: 'batch', kind: 'finetune', state: 'RUNNING', start: this.t, end: this.t + this.rng.uniform(600, 2400), util: this.rng.uniform(0.55, 0.95), trays: f.trays };
        this.jobs.push(f.job);
      }
    }
    if (this.rng.chance(dt / 400)) { this.pending = clamp(this.pending + (this.rng.chance(0.55) ? 1 : -1), 0, 9); }
  }
  _xidGpu(spec: unknown): Gpu | null {
    const m = /^r(\d+)-ct(\d+)(?::(\d))?$/.exec(String(spec || '').trim());
    if (!m) { return null; }
    const tr = this.trays.find(x => x.rack === +m[1]! - 1 && x.tray === +m[2]! - 1);
    return tr ? tr.gpus[+(m[3] || 0)] || null : null;
  }
  /* demanded utilisation (0..1) and HBM use (MiB) for one GPU */
  _demand(g: Gpu, s: DataCenterSettings): [number, number, WorkKind | null] {
    const tod = this._tod();
    const kind = workOn({ phase: this.phase, jobs: this.jobs, settings: s }, g.rack, g.tray);
    if (!kind) { return [0, 0, null]; }
    if (kind === 'training') {
      if (this.phase === 'Training') { return [0.965 * (0.9 + 0.1 * Math.cos(2 * Math.PI * this.iterPhase)), 174000, 'training']; }
      if (this.phase === 'Checkpoint') { return [0.07, 174000, 'training']; }
      const ld = this.phaseT > Number(s.restartS) - 60;      /* Restarting */
      return [ld ? 0.35 : 0, ld ? 120000 * (this.phaseT - (Number(s.restartS) - 60)) / 60 : 0, 'training'];
    }
    if (kind === 'finetune') { return [this.finetune.find(f => f.job && f.trays.includes(g.tray))!.job!.util * (0.92 + 0.08 * Math.sin(this.loadT / 7 + g.i)), 150000, 'finetune']; }
    /* inference: diurnal request load, peak mid-afternoon, plus bursts */
    const day = 0.5 + 0.5 * Math.sin(2 * Math.PI * (tod - 9 * 3600) / 86400);
    const u = (Number(s.inferenceTroughPct) + (Number(s.inferencePeakPct) - Number(s.inferenceTroughPct)) * day) / 100;
    return [clamp(u + 0.06 * Math.sin(this.loadT / 13 + g.i * 0.7), 0.05, 1), 142000, 'inference'];
  }
  /* the jobs Slurm shows: one that runs has nodes (a training job without racks, a fine-tune on a rack now training or drained has none) */
  _jobs(): Job[] { const w = { phase: this.phase, jobs: this.jobs, settings: this.settings(), trays: this.trays }; return this.jobs.filter(j => j.state !== 'RUNNING' || hostsOf(w, j).length > 0); }
  _tod(): number { return ((Number(this.settings().startHour) * 3600 + this.t) % 86400 + 86400) % 86400; }

  /* ── one physics step ── */
  _step(dt: number): void {
    this.t += dt;
    const s = this.settings();
    const sp = (id: string): number | null => { const v = this.sim.get('SP_' + id)?.value; return Number.isFinite(Number(v)) ? Number(v) : null; };
    const cap = clamp(sp('GpuPowerCapW') ?? 1200, 400, 1200);
    if (sp('AlarmReset') === 1) { this.sim.rts.get('SP_AlarmReset')?.gens[0]!.set(0); this.failed = 0; this.jobFailedAt = null; }
    this._workload(dt, s);
    const dark = !!s.upsAFault && !!s.upsBFault;                 /* no UPS left: nothing feeds the IT load */

    /* ── GPUs and trays ── */
    const blocked = String(s.blockedTray || '').trim();
    for (const tr of this.trays) {
      const rk = this.racks[tr.rack]!;
      /* cold plates clog over a minute or so, slowly enough for the GPUs to throttle instead of shutting down */
      tr.clog = lag(tr.clog, tr.host === blocked ? 0.15 : 1, dt, 30);
      tr.flowFactor = (rk.flow / Q_RACK_DESIGN) * tr.clog;
      let gk = 0, ua = 0;
      for (const g of tr.gpus) {
        if (g.temp >= Number(s.gpuShutdownC)) { g.tripped = true; } else if (g.temp < Number(s.gpuSlowdownC)) { g.tripped = false; }
        const on = g.onBus && !g.tripped && !dark;
        const [u, fb] = on ? this._demand(g, s) : [0, 0];
        g.util = lag(g.util, u, dt, 0.8);
        const pDemand = g.pIdle + (1200 - g.pIdle) * Math.pow(g.util, 0.92);
        let reasons = 0, cfT = 1;
        if (g.util < 0.02) { reasons |= REASON.GPU_IDLE; }
        if (g.temp > Number(s.gpuSlowdownC)) { cfT = clamp(1 - 0.08 * (g.temp - Number(s.gpuSlowdownC)), 0.5, 1); reasons |= REASON.SW_THERMAL; }
        if (g.tripped || g.temp > Number(s.gpuShutdownC) - 2) { cfT = Math.min(cfT, 0.45); reasons |= REASON.HW_THERMAL | REASON.HW_SLOWDOWN; }
        let cfP = 1;
        if (pDemand > cap) { cfP = clamp((cap - g.pIdle) / Math.max(1, pDemand - g.pIdle), 0.3, 1); reasons |= REASON.SW_POWER_CAP; }
        g.cf = lag(g.cf, Math.min(cfT, cfP), dt, 1.5);
        g.reasons = g.onBus ? reasons : 0;
        g.power = on ? g.pIdle + (pDemand - g.pIdle) * Math.pow(g.cf, 1.3) + 6 * this.rng.normal() : 0;
        g.sm = g.util < 0.02 ? IDLE_SM_MHZ : Math.round(MAX_SM_MHZ * g.cf / 15) * 15;
        g.fb = lag(g.fb, fb, dt, fb > g.fb ? 20 : 3);
        const tIn = rk.supply + tr.posOffset;
        const tSs = tIn + Math.max(0, g.power) * g.rth * Math.pow(Math.max(0.05, tr.flowFactor), -0.6);
        g.temp = lag(g.temp, on ? tSs : rk.supply + 2, dt, 8);
        g.memTemp = lag(g.memTemp, g.temp + 3 + 4 * g.util, dt, 15);
        g.energyMJ += Math.max(0, g.power) * dt * 1000;
        if (this.rng.chance(dt / 20000)) { g.pcieReplay++; }
        gk += Math.max(0, g.power); ua += g.util;
      }
      tr.util = ua / GPUS_PER_TRAY;
      tr.cpuKw = dark ? 0 : 2 * (0.09 + 0.21 * tr.util);
      tr.kw = dark ? 0 : gk / 1000 + tr.cpuKw + 0.6;
    }

    /* ── racks: power, air side, manifold ── */
    const auxKw = dark ? 0 : AUX_IT_KW;
    let itKw = auxKw, liqKw = 0, airKw = auxKw + 4;
    this.racks.forEach((rk, k) => {
      const trs = this.trays.filter(t => t.rack === k);
      const u = trs.reduce((a, t) => a + (t.util as number), 0) / TRAYS;
      const compute = dark ? 0 : trs.reduce((a, t) => a + t.kw, 0) + SWITCH_TRAYS * (0.6 + 0.5 * u);
      rk.kw = dark ? 0 : compute * 1.025 + 0.4 * this.rng.normal();
      rk.liqKw = compute * LIQUID_FRACTION;
      rk.airKw = rk.kw - rk.liqKw;
      itKw += rk.kw; liqKw += rk.liqKw; airKw += rk.airKw;
      const gs = this.gpus.filter(g => g.rack === k && g.onBus);
      rk.gpuMax = Math.max(...gs.map(g => g.temp));
      rk.util = 100 * gs.reduce((a, g) => a + g.util, 0) / Math.max(1, gs.length);
      rk.thr = gs.filter(g => g.reasons & (REASON.SW_THERMAL | REASON.HW_THERMAL | REASON.SW_POWER_CAP)).length;
      rk.energy += rk.kw * dt / 3600;
    });

    /* ── CDUs: pumps, flow, DP ── */
    const enable = [sp('CduAEnable') !== 0, sp('CduBEnable') !== 0];
    const pumpFail = [[s.cduAPump1Fail, s.cduAPump2Fail], [s.cduBPump1Fail, s.cduBPump2Fail]];
    const leak = [s.cduALeak, s.cduBLeak];
    this.cdus.forEach((c, i) => {
      if (leak[i]) { c.leakAt ??= this.t; c.level = Math.max(0, c.level - dt * (c.isolated ? 0 : 0.25)); if (s.leakAutoIsolate && this.t - c.leakAt > 5) { c.isolated = true; } }
      else { c.leakAt = null; c.isolated = false; c.level = lag(c.level, 90, dt, 600); }
      const avail = enable[i] && !c.isolated;
      c.pumps.forEach((p, j) => {
        if (pumpFail[i]![j]) { if (p.state !== 3) { p.state = 3; p.startAt = null; } return; }
        if (p.state === 3) { p.state = 2; }                      /* repaired: back to standby */
        if (!avail) { p.state = 0; p.startAt = null; return; }
        if (p.state === 0) { p.state = j === 0 ? 1 : 2; }
      });
      if (avail) {
        const running = c.pumps.filter(p => p.state === 1);
        if (!running.length) {
          /* duty pump lost: the standby pump starts after its start delay */
          const sb = c.pumps.find(p => p.state === 2);
          if (sb) { sb.startAt ??= this.t + 6; if (this.t >= sb.startAt) { sb.state = 1; sb.startAt = null; this.failoverAt = this.t; } }
        }
      }
    });
    const runningCdus = this.cdus.filter(c => c.pumps.some(p => p.state === 1));
    const share = Q_LOOP_DESIGN / Math.max(1, runningCdus.length);
    let qTot = 0;
    this.cdus.forEach(c => {
      c.pumps.forEach(p => {
        const target = p.state === 1 ? clamp(100 * share / Q_CDU_MAX, 20, 100) : 0;
        p.speed = lag(p.speed, target, dt, p.state === 1 ? 3 : 1.5);
      });
      c.flow = Q_CDU_MAX * Math.max(...c.pumps.map(p => (p.state === 1 || p.speed > 1 ? p.speed : 0))) / 100;
      qTot += c.flow;
    });
    const dpSp = sp('DpSP') ?? 120;
    this.loop = { q: qTot, dp: dpSp * Math.pow(qTot / Q_LOOP_DESIGN, 2) };
    this.racks.forEach(rk => { rk.flow = lag(rk.flow, qTot / RACKS, dt, 2); });

    /* ── heat exchange onto facility water ── */
    const fws = this.plant.fwsSup;
    let supMix = 0;
    this.cdus.forEach((c, i) => {
      const frac = qTot > 1 ? c.flow / qTot : 0;
      c.heat = liqKw * frac;
      const setp = sp(i ? 'CduBSupplySP' : 'CduASupplySP') ?? 30;
      const ua = 150;                                            /* kW/K at full valve */
      const approachMin = c.heat / ua;
      let target: number, valve: number;
      if (c.flow < 1) { target = c.ret; valve = 0; }
      else if (fws + approachMin <= setp) { target = setp; valve = clamp(100 * approachMin / Math.max(0.3, setp - fws), 8, 100); }
      else { target = fws + approachMin; valve = 100; }
      c.supply = lag(c.supply, target, dt, 30);
      c.valve = lag(c.valve, valve, dt, 10);
      c.fwsFlow = Q_CDU_MAX * c.valve / 100;
      c.fwsRet = fws + (c.fwsFlow > 1 ? c.heat * 60 / (c.fwsFlow * RHO_CP_WATER) : 0);
      supMix += c.supply * frac;
    });
    if (qTot < 1) { supMix = this.racks[0]!.supply; }
    this.racks.forEach(rk => {
      rk.supply = lag(rk.supply, supMix, dt, 5);
      const dT = rk.flow > 1 ? Math.min(40, rk.liqKw * 60 / (rk.flow * RHO_CP_GLYCOL)) : 40;
      rk.ret = lag(rk.ret, rk.supply + dT, dt, 20);
    });
    const retMix = this.racks.reduce((a, r) => a + r.ret, 0) / RACKS;
    this.cdus.forEach(c => { c.ret = lag(c.ret, c.flow > 1 ? retMix : c.ret, dt, 5); });

    /* ── air side ── */
    const crahFail = [s.crah1Fail, s.crah2Fail];
    const chwOk = !s.chillerTrip && this.site.utility !== 1;
    const crahOk = this.crahs.map((c, i) => !crahFail[i]);
    const nOk = crahOk.filter(Boolean).length;
    const spAir = sp('CrahSupplySP') ?? 24;
    const needM3h = airKw / (1.2 * 1.006 * 12) * 3600;
    this.crahs.forEach((c, i) => {
      if (!crahOk[i]) { c.status = 4; c.fan = lag(c.fan, 0, dt, 3); c.airflow = 30000 * c.fan / 100; c.kw = 0; c.valve = lag(c.valve, 0, dt, 5); c.supply = lag(c.supply, c.ret, dt, 30); }
      else {
        c.status = 1;
        c.fan = lag(c.fan, clamp(100 * needM3h / Math.max(1, nOk) / 30000, 30, 100), dt, 8);
        c.airflow = 30000 * c.fan / 100;
        c.kw = airKw / Math.max(1, nOk);
        c.valve = lag(c.valve, chwOk ? clamp(100 * c.kw / 150, 10, 100) : 100, dt, 10);
        c.supply = lag(c.supply, chwOk ? spAir : c.ret - 2, dt, chwOk ? 60 : 240);
      }
      c.ret = lag(c.ret, c.supply + (c.airflow > 100 ? airKw / Math.max(1, nOk) / (1.2 * 1.006 * c.airflow / 3600) : 10), dt, 30);
      c.fanKw = 7.5 * Math.pow(c.fan / 100, 3);
      c.rh = clamp(c.rh + 0.05 * this.rng.normal(), 38, 55);
    });
    const supAir = this.crahs.filter((_, i) => crahOk[i]).reduce((a, c, _, arr) => a + c.supply / arr.length, 0) || this.crahs[0].supply;
    this.racks.forEach(rk => {
      rk.inlet = lag(rk.inlet, supAir + rk.recirc + (nOk < 2 ? 1.2 : 0) + 0.05 * this.rng.normal(), dt, 30);
      rk.outlet = lag(rk.outlet, rk.inlet + rk.airKw / (1.2 * 1.006 * 1.1), dt, 45);
    });

    /* ── heat rejection plant ── */
    const tod = this._tod();
    const pl = this.plant;
    pl.outdoor = Number(s.outdoorMeanC) + Number(s.outdoorSwingC) * Math.sin(2 * Math.PI * (tod - 9 * 3600) / 86400) + Number(s.outdoorOffsetC);
    const fwsSp = sp('FwsSupplySP') ?? 26;
    const qFws = this.cdus.reduce((a, c) => a + c.heat, 0);
    const qCrah = this.crahs.reduce((a, c) => a + c.kw, 0);
    const powered = this.site.utility !== 1;
    const apFull = 4 * qFws / 800 + 1;
    let fan: number, trim = 0, fwsTarget: number;
    if (!powered) { fan = 0; fwsTarget = pl.fwsRet; }
    else if (pl.outdoor + apFull <= fwsSp) { fan = clamp(100 * Math.sqrt(apFull / Math.max(0.5, fwsSp - pl.outdoor)), 15, 100); fwsTarget = fwsSp; }
    else if (!s.chillerTrip) { fan = 100; trim = clamp(qFws * (pl.outdoor + apFull - fwsSp) / apFull / 4, 0, qFws); fwsTarget = fwsSp; }
    else { fan = 100; fwsTarget = pl.outdoor + apFull; }
    pl.fan = lag(pl.fan, fan, dt, 15);
    pl.fwsSup = lag(pl.fwsSup, fwsTarget, dt, 120);
    const fwsFlow = this.cdus.reduce((a, c) => a + c.fwsFlow, 0);
    pl.fwsRet = lag(pl.fwsRet, pl.fwsSup + (fwsFlow > 1 ? qFws * 60 / (fwsFlow * RHO_CP_WATER) : 8), dt, 20);
    const copMech = clamp(6.5 - 0.1 * (pl.outdoor - 20), 2.5, 8);
    const chillerLoad = powered && !s.chillerTrip ? qCrah + trim : 0;
    pl.comp = lag(pl.comp, clamp(100 * chillerLoad / 400, 0, 100), dt, 20);
    pl.chillerKw = powered && !s.chillerTrip ? 400 * pl.comp / 100 / copMech : 0;
    pl.dryKw = 24 * Math.pow(pl.fan / 100, 3);
    pl.mode = s.chillerTrip ? 4 : !powered ? 0 : trim > 1 ? 3 : 1;
    pl.rejected = qFws + qCrah;
    pl.cop = pl.rejected / Math.max(0.5, pl.chillerKw + pl.dryKw);
    pl.fwsFlow = fwsFlow;

    /* ── power chain ── */
    const st = this.site;
    if (s.utilityOutage) { if (st.outageAt == null) { st.outageAt = this.t; } st.utility = this.t - st.outageAt >= 15 ? 2 : 1; }
    else { st.outageAt = null; st.utility = 0; }
    const upsFault = [s.upsAFault, s.upsBFault];
    const okUps = upsFault.map(f => !f);
    const nUps = okUps.filter(Boolean).length;
    const share2 = [this.racks.reduce((a, r) => a + r.kw * r.imbalance, 0) + auxKw / 2, 0];
    share2[1] = itKw - share2[0]!;
    let upsLoss = 0;
    this.ups.forEach((u, i) => {
      u.kw = !okUps[i] ? 0 : nUps === 2 ? share2[i]! : itKw;
      const load = u.kw / UPS_RATED_KW;
      const eta = 0.975 - 0.06 * Math.exp(-load / 0.12);
      u.eta = eta;
      u.loss = okUps[i] ? u.kw * (1 / eta - 1) + 2 : 0;
      upsLoss += u.loss;
      u.mode = !okUps[i] ? 5 : st.utility === 1 ? 3 : 1;
      if (u.mode === 3) { u.soc = Math.max(0, u.soc - 100 * (u.kw + u.loss) * dt / 3600 / BATTERY_KWH); }
      else if (u.mode === 1 && u.soc < 100) { u.soc = Math.min(100, u.soc + dt * 100 / 3600 / 2); }
      u.batTemp = lag(u.batTemp, 24.5 + (u.mode === 3 ? 4 : 0), dt, 600);
      u.energy += u.kw * dt / 3600;
    });
    const pumpKw = this.cdus.reduce((a, c) => a + c.pumps.reduce((b, p) => b + 11 * Math.pow(p.speed / 100, 3), 0), 0);
    this.cdus.forEach(c => { c.pumpKw = c.pumps.reduce((b, p) => b + 11 * Math.pow(p.speed / 100, 3), 0); });
    const crahKw = this.crahs.reduce((a, c) => a + c.fanKw, 0);
    st.cooling = pumpKw + crahKw + pl.chillerKw + pl.dryKw;
    st.upsLoss = upsLoss;
    st.it = itKw;
    st.fac = itKw + upsLoss + st.cooling + LIGHTING_KW + 0.012 * itKw;
    st.genKw = st.utility === 2 ? st.fac : 0;
    st.pue = itKw > 0 ? st.fac / itKw : 0;                       /* undefined without an IT load: 0 */
    st.itE += itKw * dt / 3600; st.facE += st.fac * dt / 3600;
    const on = this.gpus.filter(g => g.onBus);
    st.util = 100 * on.reduce((a, g) => a + g.util, 0) / GPU_COUNT;
    st.thr = this.racks.reduce((a, r) => a + r.thr, 0);
    st.alloc = this.gpus.filter(g => g.onBus && this._demand(g, s)[2]).length;
    st.heartbeat = (st.heartbeat + 1) & 0xFFFF;
    this.cdus.forEach(c => { c.hoursAcc += dt; if (c.hoursAcc >= 3600) { c.hours++; c.hoursAcc -= 3600; } });

    this._alarms(s, supMix);
  }

  /* ── alarms (catalog ids in the preset) ── */
  _alarms(s: DataCenterSettings, supMix: number): void {
    const want = new Set<string>();
    const cdusRunning = this.cdus.map(c => c.pumps.some(p => p.state === 1));
    this.cdus.forEach((c, i) => {
      const nm = i ? 'CDUB' : 'CDUA';
      if (!cdusRunning[i] && this.sim.get(`SP_Cdu${i ? 'B' : 'A'}Enable`)?.value !== 0) { want.add(nm + '_FAULT'); }
      if (c.pumps.some(p => p.state === 3)) { want.add(nm + '_PUMP_FAIL'); }
      if (c.leakAt != null) { want.add(nm + '_LEAK'); }
      c.status = c.isolated ? 4 : !cdusRunning[i] ? (c.pumps.every(p => p.state === 0) ? 0 : 4) : c.pumps.some(p => p.state === 3) || c.leakAt != null ? 3 : 1;
    });
    if (this.failoverAt != null && this.t - this.failoverAt < 120) { want.add('CDU_PUMP_FAILOVER'); }
    if (supMix > 36) { want.add('TCS_SUPPLY_HIGH'); }
    if (this.loop.q < 0.8 * Q_LOOP_DESIGN) { want.add('TCS_FLOW_LOW'); }
    if (this.site.thr > 0) { want.add('GPU_THROTTLE'); }
    if (this.gpus.some(g => !g.onBus)) { want.add('GPU_XID'); }
    if (this.jobFailedAt != null && this.t - this.jobFailedAt < 600) { want.add('JOB_FAILED'); }
    if (this.ups.some(u => u.mode === 3)) { want.add('UPS_ON_BATTERY'); }
    if (this.ups.some(u => u.mode === 5)) { want.add('UPS_FAULT'); }
    if (this.ups.some(u => u.soc < 40)) { want.add('BATTERY_LOW'); }
    if (this.site.utility === 1) { want.add('UTILITY_OUTAGE'); }
    if (this.site.utility === 2) { want.add('GENERATOR_RUNNING'); }
    if (s.chillerTrip) { want.add('CHILLER_TRIP'); }
    if (this.plant.fwsSup > ((this.sim.get('SP_FwsSupplySP')?.value ?? 26) as number) + 3) { want.add('FWS_SUPPLY_HIGH'); }
    if (this.racks.some(r => r.inlet > 27)) { want.add('RACK_INLET_HIGH'); }
    if (this.racks.some(r => r.kw > 0.95 * RACK_BUDGET_KW)) { want.add('RACK_POWER_HIGH'); }
    if (this.crahs.some(c => c.status === 4)) { want.add('CRAH_FAULT'); }
    if (this.site.pue > 1.35) { want.add('PUE_HIGH'); }
    const catalog = new Set((this.sim.cfg.alarms || []).map(a => a.id));
    for (const id of want) { if (!this.alarms.has(id) && catalog.has(id)) { try { this.sim.raiseAlarm(id); } catch { /* */ } } }
    for (const id of this.alarms) { if (!want.has(id)) { try { this.sim.clearAlarm(id); } catch { /* */ } } }
    this.alarms = new Set([...want].filter(id => catalog.has(id)));
    this.active = want;
  }
  _word(bits: readonly string[], extra: { cduA?: boolean; cduB?: boolean } = {}): number { let w = 0; bits.forEach((b, i) => { if (this.active?.has(b) || (b === 'LEAK' && (this.active?.has('CDUA_LEAK') || this.active?.has('CDUB_LEAK'))) || (b === 'CDUA_FAULT' && extra.cduA) || (b === 'CDUB_FAULT' && extra.cduB)) { w |= 1 << i; } }); return w; }

  /* ── feed the Modbus points (tag manual generators) ── */
  _values(): Record<string, unknown> {
    const v: Record<string, unknown> = {};
    const st = this.site, pl = this.plant;
    Object.assign(v, {
      SITE_Heartbeat: st.heartbeat, SITE_PUE: st.pue, SITE_ItKw: st.it, SITE_FacilityKw: st.fac, SITE_CoolingKw: st.cooling, SITE_UpsLossKw: st.upsLoss,
      SITE_OutdoorTemp: pl.outdoor, SITE_FwsSupplyTemp: pl.fwsSup, SITE_GpuUtil: st.util, SITE_GpusAllocated: st.alloc, SITE_GpusTotal: GPU_COUNT,
      SITE_GpusThrottling: st.thr, SITE_JobsRunning: this._jobs().filter(j => j.state === 'RUNNING').length, SITE_JobsPending: this.pending + this.jobs.filter(j => j.state === 'REQUEUED').length,
      SITE_Phase: ({ Idle: 0, Training: 1, Checkpoint: 2, Restarting: 3, Drained: 4 } as Record<string, number>)[this.phase] ?? 0,
      SITE_AlarmWord1: this._word(SITE_ALARM_BITS), SITE_AlarmWord2: this._word(SITE_ALARM_BITS2),
      SITE_ItEnergy: Math.floor(st.itE), SITE_FacilityEnergy: Math.floor(st.facE), SITE_UtilityState: st.utility, SITE_GeneratorKw: st.genKw
    });
    this.cdus.forEach((c, i) => {
      const p = i ? 'CDUB_' : 'CDUA_';
      const sup = 1.6 + 0.5 * this.loop.dp / 120;
      Object.assign(v, {
        [p + 'Status']: c.status, [p + 'SupplyTemp']: c.supply, [p + 'ReturnTemp']: c.ret, [p + 'SupplySP']: this.sim.get(i ? 'SP_CduBSupplySP' : 'SP_CduASupplySP')?.value ?? 30,
        [p + 'Flow']: c.flow, [p + 'SupplyPressure']: c.flow > 1 ? sup : 1.2, [p + 'ReturnPressure']: c.flow > 1 ? sup - this.loop.dp / 100 : 1.2, [p + 'DiffPressure']: c.flow > 1 ? this.loop.dp : 0,
        [p + 'Pump1Speed']: c.pumps[0].speed, [p + 'Pump2Speed']: c.pumps[1].speed, [p + 'Pump1State']: c.pumps[0].state, [p + 'Pump2State']: c.pumps[1].state,
        [p + 'FwsSupplyTemp']: pl.fwsSup, [p + 'FwsReturnTemp']: c.fwsRet, [p + 'FwsFlow']: c.fwsFlow, [p + 'ValvePos']: c.valve, [p + 'HeatLoad']: c.heat,
        [p + 'Approach']: c.supply - pl.fwsSup, [p + 'ReservoirLevel']: c.level, [p + 'Leak']: c.leakAt != null ? 1 : 0, [p + 'PumpKw']: c.pumpKw,
        [p + 'AlarmWord']: (c.pumps[0].state === 3 ? 1 : 0) | (c.pumps[1].state === 3 ? 2 : 0) | (c.leakAt != null ? 4 : 0) | (c.isolated ? 8 : 0) | (c.supply > 36 ? 16 : 0) | (c.level < 50 ? 32 : 0),
        [p + 'RunHours']: c.hours
      });
    });
    this.ups.forEach((u, i) => {
      const p = i ? 'UPSB_' : 'UPSA_';
      const kva = u.kw / 0.98;
      const freq = this.site.utility === 2 ? 60 + 0.08 * Math.sin(this.t / 3) : 60 + 0.01 * this.rng.normal();
      Object.assign(v, {
        [p + 'Mode']: u.mode, [p + 'InputVoltage']: this.site.utility === 1 ? 0 : 480 + 2 * this.rng.normal(), [p + 'OutputVoltage']: u.mode === 5 ? 0 : 480 + 0.4 * this.rng.normal(),
        [p + 'OutputKw']: u.kw, [p + 'OutputKva']: kva, [p + 'LoadPct']: 100 * u.kw / UPS_RATED_KW, [p + 'Efficiency']: u.mode === 5 ? 0 : 100 * (u.eta || 0.96),
        [p + 'BatterySoc']: u.soc, [p + 'BatteryRuntime']: u.kw > 1 ? 60 * BATTERY_KWH * u.soc / 100 / (u.kw + (u.loss || 0)) : 999, [p + 'BatteryTemp']: u.batTemp,
        [p + 'InputFreq']: this.site.utility === 1 ? 0 : freq, [p + 'OutputCurrent']: kva * 1000 / (Math.sqrt(3) * 480),
        [p + 'AlarmWord']: (u.mode === 3 ? 1 : 0) | (u.mode === 5 ? 2 : 0) | (u.soc < 40 ? 4 : 0) | (this.site.utility === 1 ? 8 : 0), [p + 'Energy']: Math.floor(u.energy)
      });
    });
    this.racks.forEach((rk, k) => {
      const p = `R0${k + 1}_`;
      const ups = this.ups;
      const aShare = ups[0].mode === 5 ? 0 : ups[1].mode === 5 ? 1 : rk.imbalance;
      Object.assign(v, {
        [p + 'Status']: rk.thr > 0 || rk.inlet > 27 ? 3 : rk.gpuMax > 80 ? 2 : 1, [p + 'FeedAKw']: rk.kw * aShare, [p + 'FeedBKw']: rk.kw * (1 - aShare), [p + 'Kw']: rk.kw,
        [p + 'InletTemp']: rk.inlet, [p + 'OutletTemp']: rk.outlet, [p + 'LiquidSupply']: rk.supply, [p + 'LiquidReturn']: rk.ret, [p + 'LiquidFlow']: rk.flow,
        [p + 'GpuTempMax']: rk.gpuMax, [p + 'GpuUtil']: rk.util, [p + 'GpusThrottling']: rk.thr, [p + 'Leak']: 0, [p + 'PowerUsedPct']: 100 * rk.kw / RACK_BUDGET_KW, [p + 'Energy']: Math.floor(rk.energy)
      });
    });
    this.crahs.forEach((c, i) => {
      const p = `CRAH${i + 1}_`;
      Object.assign(v, {
        [p + 'Status']: c.status, [p + 'SupplyAir']: c.supply, [p + 'ReturnAir']: c.ret, [p + 'SupplyAirSP']: this.sim.get('SP_CrahSupplySP')?.value ?? 24, [p + 'FanSpeed']: c.fan,
        [p + 'Airflow']: c.airflow, [p + 'ValvePos']: c.valve, [p + 'CoolingKw']: c.kw, [p + 'FanKw']: c.fanKw, [p + 'Humidity']: c.rh, [p + 'AlarmWord']: c.status === 4 ? 1 : 0
      });
    });
    Object.assign(v, {
      PLANT_Mode: pl.mode, PLANT_FwsSupplyTemp: pl.fwsSup, PLANT_FwsReturnTemp: pl.fwsRet, PLANT_FwsSupplySP: this.sim.get('SP_FwsSupplySP')?.value ?? 26, PLANT_FwsFlow: pl.fwsFlow,
      PLANT_CompressorLoad: pl.comp, PLANT_ChillerKw: pl.chillerKw, PLANT_DryCoolerFan: pl.fan, PLANT_DryCoolerKw: pl.dryKw, PLANT_OutdoorTemp: pl.outdoor,
      PLANT_HeatRejected: pl.rejected, PLANT_Cop: Math.min(99, pl.cop), PLANT_AlarmWord: (pl.mode === 4 ? 1 : 0) | (this.active?.has('FWS_SUPPLY_HIGH') ? 2 : 0)
    });
    return v;
  }
  _publish(): void {
    const v = this._values();
    for (const [id, x] of Object.entries(v)) {
      const rt = this.sim.rts.get(id);
      if (!rt || !Number.isFinite(x)) { continue; }
      const t = rt.tag;
      const sc = t.address?.['scale'] as number;
      const d = t.decimals ?? (sc >= 1000 ? 3 : sc >= 100 ? 2 : sc >= 10 ? 1 : 0);
      const p = 10 ** d;
      rt.gens[0]!.set(Math.round((x as number) * p) / p);
    }
  }

  /* ── for the HTTP faces ── */
  snapshot(): Snapshot {
    return { t: this.t, phase: this.phase, gpus: this.gpus, trays: this.trays, racks: this.racks, cdus: this.cdus, jobs: this._jobs(), pending: this.pending, site: this.site, loop: this.loop, settings: this.settings() };
  }
}
