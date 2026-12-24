/*
 * transactions.ts: how long Fuuz takes to answer each step of a requested mission.
 *
 * Every phase of a mission somebody requested (not the fleet's own demand) goes out once on <fleetTopic>-steps.
 * The Fuuz flow it starts answers on <fleetTopic>-acks. Both ends of a round trip are read on this
 * computer's monotonic clock, and the time inside Fuuz on Fuuz's own clock, so the two clocks need not agree.
 * A step of a mission that came from Fuuz is its record there, so it is sent again until it is acknowledged (due()).
 * The one-way times do compare the two clocks: they are null when the clocks differ by more than the trip took.
 */
import type { Mission } from '../fleet.ts';
import type { MissionAck } from './schemas.ts';

const KEEP = 20;
/* send an unacknowledged step again after 15 s, 30 s, 1 min, ... 10 min apart, 20 times (about 3 hours) */
const RESEND_MS = 15000, RESEND_MOST_MS = 600000, RESENDS = 20;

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
  missionId: string; fuuzId: string | null; requestId: string | null; name: string; route: string; source: string; requestedAt: string;
  requestMs: number | null;     /* Fuuz to edge: the request, from the flow that sent it (sentAt) to its arrival here */
  answerMs: number | null;      /* the simulator's own time to check the request and answer it */
  steps: Step[];
}
interface Live extends Transaction { sent: number[]; seq: number; again: Map<number, { at: number; tries: number }> }
export type SentStep = Step & { missionId: string; fuuzId: string | null; requestId: string | null; route: string };

const ms = (n: number): number => Math.round(n * 10) / 10;

export class Transactions {
  list: Live[] = [];
  now: () => number;
  constructor(now: () => number = () => performance.now()) { this.now = now; }

  /* the mission entered a phase: the step to publish */
  step(m: Mission): SentStep {
    let t = this.list.find(x => x.missionId === m.id);
    if (!t) {
      t = { missionId: m.id, fuuzId: m.fuuzId ?? null, requestId: m.requestId ?? null, name: m.name, route: '', source: m.source, requestedAt: new Date().toISOString(), requestMs: null, answerMs: null, steps: [], sent: [], seq: 0, again: new Map() };
      this.list.unshift(t);
      /* one with steps still to send stays longer */
      this.list = this.list.filter((x, i) => i < KEEP || (x.again.size > 0 && i < KEEP * 10));
    }
    /* a template mission can be moved to another station */
    t.route = m.stops.map(x => x.station).join(' → ');
    const s: Step = { seq: ++t.seq, phase: m.phase, robot: m.robot, sentAt: new Date().toISOString(), brokerMs: null, toFuuzMs: null, fuuzMs: null, toEdgeMs: null, roundTripMs: null, ok: null, error: null };
    t.steps.push(s); t.sent[s.seq] = this.now();
    if (t.fuuzId) { t.again.set(s.seq, { at: this.now() + RESEND_MS, tries: 0 }); }
    /* a mission can go back to the queue again and again: the last steps */
    if (t.steps.length > 40) { t.again.delete(t.steps.shift()!.seq); }
    return { missionId: t.missionId, fuuzId: t.fuuzId, requestId: t.requestId, route: t.route, ...s };
  }
  /* the steps to send again now */
  due(): SentStep[] {
    const out: SentStep[] = [];
    for (const t of this.list) {
      for (const [seq, a] of t.again) {
        if (this.now() < a.at) { continue; }
        const s = t.steps.find(x => x.seq === seq);
        if (!s || ++a.tries > RESENDS) { t.again.delete(seq); continue; }
        a.at = this.now() + Math.min(RESEND_MOST_MS, RESEND_MS * 2 ** a.tries);
        out.push({ missionId: t.missionId, fuuzId: t.fuuzId, requestId: t.requestId, route: t.route, ...s });
      }
    }
    return out;
  }
  /* Fuuz does not know that the mission is here: send its last step again now. false: its steps are no longer kept */
  repeat(missionId: string): boolean {
    const t = this.list.find(x => x.missionId === missionId), s = t?.steps.at(-1);
    if (s) { t!.again.set(s.seq, { at: this.now(), tries: 0 }); }
    return !!s;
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
    if (a.ok !== false) { this.list.find(x => x.missionId === a.missionId)!.again.delete(a.seq); }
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
  view(): Transaction[] { return this.list.map(({ sent: _s, seq: _q, again: _a, ...t }) => t); }
}
