/*
 * transactions.ts: how long Fuuz takes to answer each step of a requested mission.
 *
 * Every phase of a mission somebody requested (not the fleet's own demand) goes out once on <fleetTopic>-steps.
 * The Fuuz flow it starts posts its result to POST /api/v1/mission-acks. Both ends of a round trip are read on this
 * computer's monotonic clock, and the time inside Fuuz on Fuuz's own clock, so the two clocks need not agree.
 * The one-way times do compare the two clocks: they are null when the clocks differ by more than the trip took.
 */
import type { Mission } from '../fleet.ts';
import type { MissionAck } from './schemas.ts';

const KEEP = 20;

export interface Step {
  seq: number; phase: string; robot: string | null; sentAt: string;
  brokerMs: number | null;      /* until the broker confirmed it (QoS 1) */
  toFuuzMs: number | null;      /* edge to Fuuz: sent to the start of the flow, the broker included */
  fuuzMs: number | null;        /* the flow, from its start to its answer */
  toEdgeMs: number | null;      /* Fuuz to edge: the flow's answer to its arrival here */
  roundTripMs: number | null;   /* sent to acknowledged */
  ok: boolean | null; error: string | null;
}
export interface Transaction {
  missionId: string; requestId: string | null; name: string; source: string; requestedAt: string;
  requestMs: number | null;     /* Fuuz to edge: the request, from the flow that sent it (sentAt) to its arrival here */
  answerMs: number | null;      /* the simulator's own time to check the request and answer it */
  steps: Step[];
}
interface Live extends Transaction { sent: number[]; seq: number }

const ms = (n: number): number => Math.round(n * 10) / 10;

export class Transactions {
  list: Live[] = [];
  now: () => number;
  constructor(now: () => number = () => performance.now()) { this.now = now; }

  /* the mission entered a phase: the step to publish */
  step(m: Mission): Step & { missionId: string; requestId: string | null } {
    let t = this.list.find(x => x.missionId === m.id);
    if (!t) {
      t = { missionId: m.id, requestId: m.requestId ?? null, name: m.name, source: m.source, requestedAt: new Date().toISOString(), requestMs: null, answerMs: null, steps: [], sent: [], seq: 0 };
      this.list.unshift(t);
      this.list.length = Math.min(this.list.length, KEEP);
    }
    const s: Step = { seq: ++t.seq, phase: m.phase, robot: m.robot, sentAt: new Date().toISOString(), brokerMs: null, toFuuzMs: null, fuuzMs: null, toEdgeMs: null, roundTripMs: null, ok: null, error: null };
    t.steps.push(s); t.sent[s.seq] = this.now();
    /* a mission can go back to the queue again and again: the last steps */
    if (t.steps.length > 40) { t.steps.shift(); }
    return { missionId: t.missionId, requestId: t.requestId, ...s };
  }
  private find(missionId: string, seq: number): { s: Step; since: number } | null {
    const t = this.list.find(x => x.missionId === missionId), s = t?.steps.find(x => x.seq === seq);
    return s ? { s, since: this.now() - t!.sent[seq]! } : null;
  }
  /* the request was accepted: since when it was here, and when the sender says it left */
  answered(missionId: string, since: number, sentAt?: unknown): void {
    const t = this.list.find(x => x.missionId === missionId);
    if (!t) { return; }
    t.answerMs = ms(this.now() - since);
    const trip = typeof sentAt === 'string' ? Date.now() - t.answerMs - Date.parse(sentAt) : NaN;
    t.requestMs = trip >= 0 ? ms(trip) : null;
  }
  delivered(missionId: string, seq: number): void { const f = this.find(missionId, seq); if (f) { f.s.brokerMs = ms(f.since); } }

  /* the answer to the flow; a second acknowledgment of a step does not change the first */
  ack(a: MissionAck): { ok: boolean; roundTripMs?: number | null; reason?: string } {
    const f = this.find(a.missionId, a.seq);
    if (!f) { return { ok: false, reason: `no step ${a.seq} of mission ${a.missionId}` }; }
    const s = f.s;
    if (s.roundTripMs === null) {
      s.roundTripMs = ms(f.since); s.ok = a.ok ?? true; s.error = a.error || null;
      const inFuuz = Date.parse(a.answeredAt ?? '') - Date.parse(a.startedAt ?? '');
      s.fuuzMs = inFuuz >= 0 && inFuuz <= s.roundTripMs ? inFuuz : null;
      if (s.fuuzMs !== null) {
        const up = Date.parse(a.startedAt ?? '') - Date.parse(s.sentAt), down = ms(s.roundTripMs - s.fuuzMs - up);
        if (up >= 0 && down >= 0) { s.toFuuzMs = up; s.toEdgeMs = down; }
      }
    }
    return { ok: true, roundTripMs: s.roundTripMs };
  }
  view(): Transaction[] { return this.list.map(({ sent: _s, seq: _q, ...t }) => t); }
}
