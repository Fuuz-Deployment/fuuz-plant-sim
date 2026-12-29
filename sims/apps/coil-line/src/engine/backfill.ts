/*
 * backfill.ts — history into QuestDB from a separate, headless engine (contracts/control-api.md § Backfill).
 *
 * Same plant (type + size), same seed, over [from, to). MES-driven machines are driven by the
 * built-in autoMes stand-in so the history has jobs, cut lines, acks and plc_command rows instead of
 * seven days of WAIT_JOB. Every table is written with src=backfill and rt = ts (no transport latency).
 * The collector's deadband (ilp.shouldStore) is applied to signal_raw. Ring strings (Events/Ring,
 * PLC/Facts/Ring) are not stored raw: they are decoded into the event tables and plc_fact.
 *
 * Runs inside a worker thread (backfill-worker.ts) so the live engine never stalls; it can also be
 * called in-process (tests, CLI).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitSql } from './contracts/sql.ts';
import { Engine, seqBaseFor } from './engine.ts';
import { loadPlant } from './plant.ts';
import { signalPrefix, signalValue, shouldStore, newDeadbandState, markStored, eventLines, eventTable, factLine, commandLine, truthLine, postIlp, execSql } from './ilp.ts';
import type { DeadbandState } from './ilp.ts';
import type { TruthRow } from './failures.ts';
import type { CmdRec, EventRec, FactRec, Machine } from './machine.ts';
import type { Sink } from './engine.ts';
import { messageOf } from './types.ts';
import type { EngineValue } from './types.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DDL_FILE = path.join(HERE, '..', '..', 'plant', 'contracts', 'questdb.sql');
export const TABLES = ['signal_raw', 'machine_state', 'production_event', 'alarm_event', 'quality_measure', 'plc_fact', 'plc_command', 'sim_truth'];

export async function applyDdl(qdbHttp: string): Promise<number> {
  const stmts = splitSql(fs.readFileSync(DDL_FILE, 'utf8'));
  for (const s of stmts) { await execSql(qdbHttp, s); }
  return stmts.length;
}

/* Collects ILP lines from a headless engine. */
export class BackfillSink implements Sink {
  prefix: string[];
  store: Uint8Array;
  deadband: Float64Array;
  db: DeadbandState;
  src: string;
  truthOn: boolean;
  buf: string[];
  rows: Record<string, number>;
  truthRows: Map<string | null, number>;
  constructor(engine: Engine, { truth = true, src = 'backfill' }: { truth?: boolean; src?: string } = {}) {
    const tags = engine.tags;
    this.prefix = tags.map(t => signalPrefix(t, src));
    /* collector stores subscription-A tags; ring strings are decoded, not stored raw */
    this.store = Uint8Array.from(tags, t => (t.subscription === 'A' && !/(^|\/)Events\/Ring$/.test(t.signal) ? 1 : 0));
    this.deadband = Float64Array.from(tags, t => t.deadband || 0);
    this.db = newDeadbandState(tags.length);
    this.src = src;
    this.truthOn = truth;
    this.buf = [];
    this.rows = Object.fromEntries(TABLES.map(t => [t, 0]));
    this.truthRows = new Map();
  }
  /* (the counters of every TABLES entry exist from the constructor on) */
  private bump(table: string): void { this.rows[table] = this.rows[table]! + 1; }
  sample(i: number, t: number, v: EngineValue, q: number): void {
    if (!this.store[i] || !shouldStore(this.db, i, v, q, this.deadband[i]!)) { return; }
    const s = signalValue(v, q, t, null);
    if (s === null) { return; }
    markStored(this.db, i, v, q);
    this.buf.push(this.prefix[i] + s);
    this.bump('signal_raw');
  }
  event(m: Machine, rec: EventRec): void { const l = eventLines(m, rec, this.src, null); if (l) { this.buf.push(l); this.bump(eventTable[rec.kind]!); } }
  fact(m: Machine, rec: FactRec): void { this.buf.push(factLine(m, rec, this.src, null)); this.bump('plc_fact'); }
  command(m: Machine, rec: CmdRec): void { this.buf.push(commandLine(m, rec, null)); this.bump('plc_command'); }
  truth(row: TruthRow): void {
    if (!this.truthOn) { return; }
    this.buf.push(truthLine(row, this.src));
    if (!this.truthRows.has(row.truth_id)) { this.truthRows.set(row.truth_id, 1); this.bump('sim_truth'); }
  }
  take(): string[] { const b = this.buf; this.buf = []; return b; }
}

/*
 * opts: { plantRoot, type, size, seed, faultRate, noise, irregularity, modes, from, to (ms), chunkHours=6,
 *         truth=true, qdb, onProgress(status), batchLines=100000 }
 * Returns the final status object.
 */
export interface BackfillScenario { machine: string; failureMode: string; at: number | string; startP?: number; pfHours?: number | null }
export interface BackfillOptions {
  plantRoot: string; type: string; size: string; seed: unknown; qdb: string;
  faultRate?: number; noise?: number; irregularity?: number; modes?: Record<string, string>; from: number; to: number; chunkHours?: number;
  truth?: boolean; onProgress?: (s: BackfillStatus) => void; batchLines?: number; scenarios?: BackfillScenario[];
}
export interface BackfillStatus {
  status: string; simFrom: string; simTo: string; simCursor: string; progress: number; rows: Record<string, number>;
  rowsPerSec: number; simDaysPerWallMin: number; tags: number; error: string | null;
  wallSec?: number; rowsTotal?: number; ddlStatements?: number; nanCount?: number; warnings?: string[];
}
export async function runBackfill(opts: BackfillOptions): Promise<BackfillStatus> {
  const { plantRoot, type, size, seed, qdb } = opts;
  const from = Number(opts.from), to = Number(opts.to);
  if (!(to > from)) { throw new Error('backfill needs from < to'); }
  const loaded = loadPlant(plantRoot, type, size);
  const engine = new Engine(loaded.plant, {
    seed, startMs: from, profile: loaded.profile, faultRate: opts.faultRate ?? 1, noise: opts.noise ?? 1, irregularity: opts.irregularity ?? 0,
    modes: opts.modes || {}, autoMes: true, keepRings: false, seqBase: seqBaseFor(from)
  });
  const sink = new BackfillSink(engine, { truth: opts.truth !== false });
  engine.sink = sink;
  /* the initial samples were published before the sink was attached: publish them now */
  for (let i = 0; i < engine.tags.length; i++) { sink.sample(i, engine.now, engine.val[i]!, engine.q[i]!); }

  const status: BackfillStatus = { status: 'running', simFrom: new Date(from).toISOString(), simTo: new Date(to).toISOString(), simCursor: new Date(from).toISOString(), progress: 0, rows: sink.rows, rowsPerSec: 0, simDaysPerWallMin: 0, tags: engine.tags.length, error: null };
  const t0 = Date.now();
  const report = () => {
    const el = (Date.now() - t0) / 1000;
    const total = Object.values(sink.rows).reduce((a, b) => a + b, 0);
    status.simCursor = new Date(engine.now).toISOString();
    status.progress = status.status === 'done' ? 1 : Math.min(1, (engine.now - from) / (to - from));
    status.rowsPerSec = el > 0 ? Math.round(total / el) : 0;
    status.simDaysPerWallMin = el > 0 ? Math.round(((engine.now - from) / 86400000) / (el / 60) * 100) / 100 : 0;
    status.wallSec = Math.round(el * 10) / 10;
    status.rowsTotal = total;
    if (opts.onProgress) { opts.onProgress({ ...status, rows: { ...sink.rows } }); }
  };
  try {
    status.ddlStatements = await applyDdl(qdb);
    const sliceMs = 15 * 60000;
    const chunkMs = Math.max(1, Number(opts.chunkHours) || 6) * 3600000;
    let nextChunk = from + chunkMs;
    const batchLines = opts.batchLines || 100000;
    let pending: Promise<void> | null = null;
    let lastReport = 0;
    const flush = async (force: boolean): Promise<void> => {
      if (sink.buf.length < batchLines && !force) { return; }
      const body = sink.take().join('');
      if (pending) { await pending; }
      if (!body) { return; }
      pending = postIlp(qdb, body);
      /* let the request start before generating the next slice */
      await new Promise(r => setImmediate(r));
    };
    /* optional scheduled failures (extension): [{machine, failureMode, at, startP?, pfHours?}] → injected_by 'scenario' */
    const scen = (opts.scenarios || []).map(s => ({ ...s, atMs: typeof s.at === 'number' ? s.at : Date.parse(s.at) })).filter(s => Number.isFinite(s.atMs)).sort((a, b) => a.atMs - b.atMs);
    const last = to - 1;   /* [from, to): no sample at `to` itself */
    while (engine.now + engine.stepMs <= last) {
      let target = Math.min(last, engine.now + sliceMs);
      if (scen.length && scen[0]!.atMs < target) { target = Math.max(engine.now, scen[0]!.atMs); }
      engine.advanceTo(target);
      while (scen.length && scen[0]!.atMs <= engine.now + engine.stepMs - 1 && scen[0]!.atMs < to) {
        const s = scen.shift()!;
        try { engine.inject({ machine: s.machine, failureMode: s.failureMode, startP: s.startP ?? 0, pfHours: s.pfHours ?? null, injectedBy: 'scenario' }); }
        catch (e) { engine.warn('scenario ' + s.machine + '/' + s.failureMode + ': ' + messageOf(e)); }
      }
      /* every chunkHours everything generated so far is handed to QuestDB, whatever the batch size */
      if (engine.now >= nextChunk) { nextChunk += chunkMs; await flush(true); } else { await flush(false); }
      if (Date.now() - lastReport > 500) { lastReport = Date.now(); report(); }
      if (engine.now + engine.stepMs > last) { break; }
    }
    await flush(true);
    if (pending) { await pending; }
    status.status = 'done';
  } catch (e) {
    status.status = 'failed';
    status.error = messageOf(e);
  }
  report();
  status.rows = { ...sink.rows };
  status.nanCount = engine.nanCount;
  status.warnings = engine.warnings.slice(0, 20);
  return status;
}
