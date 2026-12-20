/*
 * i3X 1.0 subscriptions (Implementation Guide, Subscriptions):
 *   - scoped by clientId: another client's subscription behaves as if it did not exist (404)
 *   - updates are staged as values change (and once on register: the current value)
 *   - sync(lastSequenceNumber): drop batches ≤ last (-1 drops everything), bundle the staged
 *     updates into ONE new batch with the next sequence number (uint64 from 1), return every
 *     unacknowledged batch; nothing new → []
 *   - queue limit (settings.queueLimit, default 1000 updates): oldest dropped first, the next sync answers 206
 *   - one SSE stream per subscription; opening a second closes the first; while a stream is open sync → 400;
 *     queued updates are flushed to a new stream first, then delivery is at-most-once
 *   - TTL (settings.subscriptionTtlS, default 300 s) with no sync and no open stream → deleted
 */
import crypto from 'node:crypto';
import type { Settings } from '@fuuz-sims/sdk';
import type { Space } from './space.ts';
import type { ComponentEntry, Values, Vqt } from './values.ts';

export interface Update extends Vqt { elementId: string; components?: Record<string, ComponentEntry> }
export interface Batch { sequenceNumber: number; updates: Update[] }
/* an open SSE stream (server/index.ts) */
export interface Stream { send(updates: Update[]): void; close(): void; onClose(f: () => void): void }
export interface Subscription {
  subscriptionId: string; clientId: string; displayName: string;
  monitored: Map<string, number>;   /* elementId -> maxDepth */
  staged: Update[]; batches: Batch[]; nextSeq: number; highest: number; dropped: number;
  stream: Stream | null; lastSeen: number;
}
export type SyncResult = { status: 400; detail: string } | { status: 200 | 206; batches: Batch[]; dropped: number };
export interface SubscriptionsOptions { settings: () => Settings; values: Values; space: () => Space; log?: ((m: string) => void) | undefined }

export class Subscriptions {
  settings: () => Settings;
  values: Values;
  space: () => Space;
  log: ((m: string) => void) | undefined;
  subs: Map<string, Subscription>;
  sweeper: NodeJS.Timeout;

  constructor({ settings, values, space, log }: SubscriptionsOptions) {
    this.settings = settings;
    this.values = values;
    this.space = space;
    this.log = log;
    this.subs = new Map();
    this.sweeper = setInterval(() => this.sweep(), 15000);
    this.sweeper.unref();
  }

  limit(): number { return Math.max(1, Number(this.settings()['queueLimit']) || 1000); }
  ttlMs(): number { return Math.max(5, Number(this.settings()['subscriptionTtlS']) || 300) * 1000; }

  create(clientId: string, displayName: string | null): Subscription {
    const subscriptionId = crypto.randomUUID();
    /* the guide's POST /subscriptions response table makes displayName a required string: default to the id */
    const sub: Subscription = { subscriptionId, clientId, displayName: displayName ?? subscriptionId, monitored: new Map(), staged: [], batches: [], nextSeq: 1, highest: 0, dropped: 0, stream: null, lastSeen: Date.now() };
    this.subs.set(subscriptionId, sub);
    this.log?.(`subscription ${subscriptionId} created for ${clientId}`);
    return sub;
  }

  owned(clientId: string, id: string): Subscription | null {
    const s = this.subs.get(id);
    return s && s.clientId === clientId ? s : null;
  }

  delete(sub: Subscription): void {
    sub.stream?.close();
    this.subs.delete(sub.subscriptionId);
  }

  view(sub: Subscription) {
    return { subscriptionId: sub.subscriptionId, displayName: sub.displayName, monitoredObjects: [...sub.monitored.entries()].map(([elementId, maxDepth]) => ({ elementId, maxDepth })) };
  }

  register(sub: Subscription, id: string, maxDepth: number): void {
    const had = sub.monitored.has(id);
    sub.monitored.set(id, maxDepth);
    if (!had) { this.stage(sub, [this.update(id, maxDepth)]); }
  }

  unregister(sub: Subscription, id: string): boolean { return sub.monitored.delete(id); }

  /* id is in the address space (register and changed check it) */
  update(id: string, maxDepth: number): Update {
    const v = this.values.vqt(id) as Vqt;
    const u: Update = { elementId: id, value: v.value, quality: v.quality, timestamp: v.timestamp };
    const comps = this.values.components(id, maxDepth);
    if (comps) { u.components = comps; }
    return u;
  }

  queued(sub: Subscription): number { return sub.staged.length + sub.batches.reduce((n, b) => n + b.updates.length, 0); }

  stage(sub: Subscription, updates: Update[]): void {
    if (!updates.length) { return; }
    if (sub.stream) { sub.stream.send(updates); return; }
    sub.staged.push(...updates);
    let over = this.queued(sub) - this.limit();
    if (over <= 0) { return; }
    sub.dropped += over;
    /* oldest first: unacknowledged batches, then the oldest staged */
    while (over > 0 && sub.batches.length) {
      const b = sub.batches[0] as Batch;
      const n = Math.min(over, b.updates.length);
      b.updates.splice(0, n); over -= n;
      if (!b.updates.length) { sub.batches.shift(); }
    }
    if (over > 0) { sub.staged.splice(0, over); }
  }

  /* changed: Set of elementIds whose own VQT changed (leaves + their owning compositions) */
  changed(changed: Set<string>): void {
    if (!this.subs.size || !changed.size) { return; }
    const space = this.space();
    for (const sub of this.subs.values()) {
      const out: Update[] = [];
      for (const [id, depth] of sub.monitored) {
        if (!space.objects.has(id)) { continue; }
        if (changed.has(id)) { out.push(this.update(id, depth)); }
      }
      this.stage(sub, out);
    }
  }

  /* last: the client's lastSequenceNumber as it sent it → { status: 200 | 206 | 400, batches?, detail? } */
  sync(sub: Subscription, last: unknown): SyncResult {
    sub.lastSeen = Date.now();
    if (sub.stream) { return { status: 400, detail: 'Subscription has an open stream; close it before calling sync' }; }
    if (last === -1) { sub.batches = []; sub.staged = []; }
    else if (last !== undefined && last !== null) {
      if (typeof last === 'number' && Number.isInteger(last) && last >= 0 && last <= sub.highest) { sub.batches = sub.batches.filter(b => b.sequenceNumber > last); }
      /* any other value is invalid and clears nothing */
    }
    if (sub.staged.length) {
      const b: Batch = { sequenceNumber: sub.nextSeq++, updates: sub.staged };
      sub.highest = b.sequenceNumber;
      sub.staged = [];
      sub.batches.push(b);
    }
    const dropped = sub.dropped;
    sub.dropped = 0;
    return { status: dropped ? 206 : 200, batches: sub.batches, dropped };
  }

  attachStream(sub: Subscription, stream: Stream): void {
    if (sub.stream) { sub.stream.close(); }
    sub.stream = stream;
    const pending = [...sub.batches.flatMap(b => b.updates), ...sub.staged];
    sub.batches = []; sub.staged = [];
    if (pending.length) { stream.send(pending); }
    stream.onClose(() => { if (sub.stream === stream) { sub.stream = null; sub.lastSeen = Date.now(); } });
  }

  sweep(now = Date.now()): void {
    for (const sub of [...this.subs.values()]) {
      if (!sub.stream && now - sub.lastSeen > this.ttlMs()) { this.delete(sub); this.log?.(`subscription ${sub.subscriptionId} expired (no sync or stream for ${this.ttlMs() / 1000} s)`); }
    }
  }

  close(): void { clearInterval(this.sweeper); for (const s of this.subs.values()) { s.stream?.close(); } this.subs.clear(); }
}
