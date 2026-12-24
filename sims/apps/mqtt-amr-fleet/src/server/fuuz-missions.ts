/*
 * fuuz-missions.ts: robots that ask Fuuz for their next mission.
 *
 * A free robot sends "I need a mission" on <fleetTopic>-needs. The gateway hands it to the Fuuz flow simsAmrMissionNeed,
 * which reads the next mission for that robot, assigns it, and publishes it on <fleetTopic>-orders (or says that
 * none is waiting). The robot then drives it, and every step goes back to Fuuz (transactions.ts).
 *
 * settings.missionSource decides who asks:
 *   simulator   the fleet makes up its own missions; a robot asks once Fuuz has news, until there is nothing for it
 *   fuuz        no missions of its own; every free robot asks, less and less often while there is nothing
 *   manual      no missions of its own; a robot asks only when a user presses the button
 * A user can ask in every mode. One robot asks at a time, so two never compete for the same mission.
 */
import { randomUUID } from 'node:crypto';
import type { FleetRuntime, Mission, Robot } from '../fleet.ts';
import { REQUEST_TYPES } from '../fleet.ts';
import type { MissionSource } from '../fleet-config.ts';
import { MISSIONS } from '../site.ts';
import type { MissionOffer } from './schemas.ts';

const KEEP = 30;
export const ANSWER_MS = 20000;               /* no answer by then: the flow is not installed, not active or not reached */
const AGAIN_MS = { first: 30000, most: 240000, refused: 60000, had: 5000 };

export type AskResult = 'asking' | 'mission' | 'none' | 'refused' | 'no answer' | 'not sent';
export interface Ask {
  needId: string; robot: string; by: 'robot' | 'user'; sentAt: string;
  result: AskResult; reason: string | null; missionId: string | null; missionName: string | null;
  brokerMs: number | null;      /* until the broker confirmed it (QoS 1) */
  toFuuzMs: number | null;      /* robot to Fuuz: sent to the start of the flow, gateway included */
  fuuzMs: number | null;        /* the flow: find the mission and assign it */
  toRobotMs: number | null;     /* Fuuz to robot: the flow's answer to its arrival here */
  roundTripMs: number | null;   /* asked to answered */
  startMs: number | null;       /* asked to driving */
}
export interface Need { needId: string; robot: string; type: string; by: string; battery: number; node: string; x: number; y: number; runId: string; sentAt: string }
export interface OfferAnswer { accepted: boolean; missionId?: string; reason?: string; retry?: boolean; had?: boolean }
export interface FuuzMissionsOptions {
  source: () => MissionSource;
  publish: (need: Need) => Promise<boolean>;
  connected: () => boolean;
  now?: () => number;
}

const ms = (n: number): number => Math.round(n * 10) / 10;

export class FuuzMissions {
  asks: Ask[] = [];                           /* the newest first */
  /* one run of the simulator: Fuuz closes missions a robot had in an earlier run */
  readonly runId = randomUUID();
  private work = new Set<string>();           /* the robots Fuuz may have a mission for */
  private had = new Set<string>();            /* the missions of Fuuz this run took: none is ever run twice */
  private open: { ask: Ask; since: number } | null = null;
  private sent = new Map<string, number>();   /* needId -> when it was sent */
  private byUser: string[] = [];
  private again = new Map<string, { at: number; wait: number }>();
  private fleet: FleetRuntime;
  private o: FuuzMissionsOptions;
  private now: () => number;

  constructor(fleet: FleetRuntime, o: FuuzMissionsOptions) {
    this.fleet = fleet; this.o = o; this.now = o.now ?? (() => performance.now());
    fleet.wanted = r => this.wants(r);
  }

  /* does this robot ask by itself now? */
  private due(r: Robot): boolean {
    const s = this.o.source();
    return this.o.connected() && (s === 'fuuz' || (s === 'simulator' && this.work.has(r.serial))) && this.now() >= (this.again.get(r.serial)?.at ?? 0);
  }
  /* the dispatcher keeps the fleet's own missions away from a robot that asks */
  private wants(r: Robot): boolean { return this.open?.ask.robot === r.serial || this.byUser.includes(r.serial) || this.due(r); }

  /* it can take a mission, and has not just got one */
  private next(r: Robot): Mission | undefined { return this.fleet.queue.find(m => m.fuuzId && m.pinned === r.serial); }
  private free(r: Robot): boolean { return this.fleet.available(r) && !this.next(r); }

  why(r: Robot): string | null {
    if (this.open?.ask.robot === r.serial || this.byUser.includes(r.serial)) { return 'already asking'; }
    if (this.free(r)) { return null; }
    const m = r.mission ?? this.next(r);
    return m ? `on mission ${m.id}` : r.fault ? 'faulted' : r.estop ? 'emergency stop' : r.lost ? 'localization lost' : r.paused ? 'paused'
      : r.task?.kind === 'order' ? 'on an order' : r.charging ? 'charging' : r.battery < this.fleet.cfg.lowBatteryPct + 3 ? 'battery low' : 'busy';
  }

  /* a user asks for a robot ('any' or a serial) */
  ask(robot: unknown): { ok: boolean; robot?: string; reason?: string } {
    const want = String(robot ?? 'any').trim().toUpperCase() || 'ANY';
    const all = this.fleet.robots, r = want === 'ANY' ? all.filter(x => !this.why(x)).sort((a, b) => a.idleSince - b.idleSince)[0] : all.find(x => x.serial === want);
    if (!r) { return { ok: false, reason: want === 'ANY' ? 'No robot is free right now' : `Unknown robot ${want}` }; }
    const why = this.why(r);
    if (why) { return { ok: false, reason: `${r.serial} cannot take a mission now: ${why}` }; }
    if (!this.o.connected()) { return { ok: false, reason: 'Not connected to the MQTT broker' }; }
    this.byUser.push(r.serial);
    this.tick();
    return { ok: true, robot: r.serial };
  }

  /* Fuuz says that missions are waiting: the robots that can do them ask right away */
  news(n: { robot?: unknown; type?: unknown } = {}): void {
    const type = String(n.type ?? ''), def = Object.hasOwn(REQUEST_TYPES, type) ? REQUEST_TYPES[type] : Object.hasOwn(MISSIONS, type) ? MISSIONS[type] : undefined;
    const serial = String(n.robot ?? '').toUpperCase(), one = this.fleet.robots.some(r => r.serial === serial);
    for (const r of this.fleet.robots) { if (one ? r.serial === serial : !def || def.types.includes(r.type)) { this.work.add(r.serial); this.again.delete(r.serial); } }
  }
  private later(serial: string, wait: number): void { this.again.set(serial, { at: this.now() + wait, wait }); }

  /* called every 100 ms: end a request without an answer, send the next one */
  tick(): void {
    if (this.open && this.now() - this.open.since > ANSWER_MS) {
      const a = this.open.ask;
      this.later(a.robot, Math.min(AGAIN_MS.most, (this.again.get(a.robot)?.wait ?? AGAIN_MS.first / 2) * 2));
      this.close(a, 'no answer', 'No answer from Fuuz: is the AMR package installed and the gateway online? After an install, the gateway needs up to 15 minutes');
      this.work.clear();
    }
    if (this.open) { return; }
    this.byUser = this.byUser.filter(s => this.free(this.robot(s)!));
    const user = this.byUser.shift();
    if (user) { this.send(this.robot(user)!, 'user'); return; }
    const r = this.fleet.robots.filter(x => this.due(x) && this.free(x)).sort((a, b) => a.idleSince - b.idleSince)[0];
    if (r) { this.send(r, 'robot'); }
  }
  private robot(serial: string): Robot | undefined { return this.fleet.robots.find(r => r.serial === serial); }

  private send(r: Robot, by: 'robot' | 'user'): void {
    const since = this.now(), ask: Ask = { needId: randomUUID(), robot: r.serial, by, sentAt: new Date().toISOString(), result: 'asking', reason: null, missionId: null, missionName: null,
      brokerMs: null, toFuuzMs: null, fuuzMs: null, toRobotMs: null, roundTripMs: null, startMs: null };
    this.open = { ask, since };
    this.sent.set(ask.needId, since);
    this.asks.unshift(ask);
    for (const old of this.asks.splice(KEEP)) { this.sent.delete(old.needId); }
    this.o.publish({ needId: ask.needId, robot: r.serial, type: r.type, by, battery: Math.round(r.battery), node: r.node, x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, runId: this.runId, sentAt: ask.sentAt })
      .then(ok => {
        if (ok) { ask.brokerMs = ms(this.now() - since); }
        else if (this.open?.ask === ask) { this.later(r.serial, AGAIN_MS.first); this.close(ask, 'not sent', 'Not connected to the MQTT broker'); }
      }, () => { /* the request then ends without an answer */ });
  }
  private close(a: Ask, result: AskResult, reason: string | null): void {
    a.result = result; a.reason = reason;
    if (this.open?.ask === a) { this.open = null; }
  }

  /* the flow's answer: a mission, or none. One that this run took before is not run again (had): Fuuz has missed its steps */
  offer(o: MissionOffer): OfferAnswer {
    const a = this.open?.ask.needId === o.needId ? this.open.ask : null, m = o.mission;
    if (!a) {
      if (m && this.had.has(m.fuuzId)) { return { accepted: true, missionId: m.id, had: true }; }
      return { accepted: false, retry: true, reason: 'This request is no longer open' };
    }
    a.roundTripMs = ms(this.now() - this.open!.since);
    const began = Date.parse(o.startedAt ?? ''), inFuuz = Date.parse(o.answeredAt ?? '') - began, up = began - Date.parse(a.sentAt);
    if (inFuuz >= 0 && inFuuz <= a.roundTripMs) {
      a.fuuzMs = inFuuz;
      const down = ms(a.roundTripMs - inFuuz - up);
      if (up >= 0 && down >= 0) { a.toFuuzMs = up; a.toRobotMs = down; }
    }
    if (!m) {
      this.work.delete(a.robot);
      const wait = this.again.get(a.robot)?.wait;
      this.later(a.robot, wait ? Math.min(AGAIN_MS.most, wait * 2) : AGAIN_MS.first);
      this.close(a, 'none', o.reason || `No mission in Fuuz for ${a.robot}`);
      return { accepted: false, reason: a.reason! };
    }
    if (this.had.has(m.fuuzId)) {
      this.later(a.robot, AGAIN_MS.had);
      this.close(a, 'none', `${m.id} was sent before and is not run again`);
      return { accepted: true, missionId: m.id, had: true };
    }
    const r = this.fleet.requestMission({ ...m, robot: a.robot }, 'Fuuz', { id: m.id, fuuzId: m.fuuzId });
    if (!r.accepted) {
      this.later(a.robot, AGAIN_MS.refused);
      this.close(a, 'refused', r.reason);
      return { accepted: false, reason: r.reason, retry: r.retry ?? false };
    }
    this.had.add(m.fuuzId);
    if (this.had.size > 10000) { this.had.delete(this.had.values().next().value!); }
    a.missionId = m.id; a.missionName = this.fleet.mission(m.id)?.name ?? null;
    this.again.delete(a.robot);
    this.close(a, 'mission', null);
    return { accepted: true, missionId: m.id };
  }

  /* the mission entered a phase */
  phase(m: Mission): void {
    if (!m.fuuzId || !m.phase.startsWith('TO_')) { return; }
    const a = this.asks.find(x => x.missionId === m.id), since = a && this.sent.get(a.needId);
    if (a && since !== undefined) { a.startMs ??= ms(this.now() - since); }
  }

  view() {
    return { source: this.o.source(), connected: this.o.connected(), asks: this.asks,
      robots: this.fleet.robots.map(r => ({ serial: r.serial, model: r.T.seriesName, why: this.why(r) })) };
  }
}
