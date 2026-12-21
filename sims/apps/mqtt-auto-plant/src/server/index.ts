/*
 * The MQTT side of the auto plant: the mqtt-factory publisher (Sparkplug B 3.0 edge nodes + UNS JSON),
 * reused by deep import, with three changes for this plant:
 *   - UNS `_status` is a JSON envelope too ({"value":"online",…}), so a consumer that parses every
 *     message under acme/spartanburg/# as JSON (the Fuuz mqttClient with payloadEncoding json) never
 *     sees a bare string. The Will carries {"value":"offline"}.
 *   - Tags with address.onChange = true (andon, line states, current VINs …) are also published at
 *     once when they change: one retained UNS message and a DDATA with just those metrics.
 *   - settings.plant (the plant model) changes do not reconnect the MQTT sessions.
 * Tags with address { plantControl } are scenario controls: not published (the factory skips tags
 * without a device).
 * UNS <metric>/cmd payloads are decoded by schemas.ts (unsCommandValue); Sparkplug NCMD / DCMD stay with
 * the mqtt-factory edge node.
 */
import type { SettingsEvent, Settings, Simulator, Tag, ValueChange } from '@fuuz-sims/sdk';
import { Factory, validateSettings as factorySettings, validateAddress as factoryAddress } from '@plant-sim/mqtt-factory/src/server/index.mjs';
import type { Conn, FactoryDevice } from '@plant-sim/mqtt-factory/src/server/index.mjs';
import { UnsDevice } from '@plant-sim/mqtt-factory/src/server/uns.mjs';
import { metricFor } from '@plant-sim/mqtt-factory/src/sparkplug.mjs';
import { onChangeErrors, plantControlErrors, plantErrors, unsCommandValue } from './schemas.ts';

export function validateAddress(tag: { address?: Record<string, unknown> | null }): string[] {
  const a = tag.address || {};
  if (a['plantControl'] !== undefined) { return plantControlErrors(a['plantControl']); }
  const errs = factoryAddress(tag);
  errs.push(...onChangeErrors(a['onChange']));
  return errs;
}

export function validateSettings(s: Record<string, unknown>): string[] {
  const errs = factorySettings(s);
  errs.push(...plantErrors(s['plant']));
  return errs;
}

class AutoUns extends UnsDevice {
  constructor(f: Factory, d: FactoryDevice) {
    super(f, d);
    this.conn.opts.will = () => ({ topic: this.base() + '/_status', payload: this.status('offline'), qos: 1, retain: true });
  }
  override status(s: string): string { return JSON.stringify({ value: s, timestamp: this.ts(Date.now()), quality: 'GOOD' }); }
  override async _onConnect(c: Conn): Promise<void> {
    await c.subscribe([this.base() + '/+/cmd', this.base() + '/+/+/cmd', this.base() + '/+/+/+/cmd'], 1);
    await c.publish(this.base() + '/_status', this.status('online'), { qos: 1, retain: true });
    await this.publishAll();
  }
  /* a write on <metric>/cmd: as mqtt-factory v1.4.0 (uns.mjs), with the payload decoded by unsCommandValue */
  override _onMessage(topic: string, payload: Buffer): void {
    const d = this.device();
    if (!d || !topic.endsWith('/cmd')) { return; }
    const metric = topic.slice(this.base().length + 1, -4);
    const tag = d.tags.find(t => t.address['metric'] === metric);
    const text = payload.toString('utf8');
    this.conn.log('in', `UNS write ${metric} = ${text.slice(0, 80)}`);
    if (!tag) { this.conn.log('error', `UNS write: unknown metric ${metric}`); return; }
    const v = unsCommandValue(text);
    try {
      this.sim.write(tag.id, v, 'client');
      const nv = this.sim.get(tag.id);
      if (nv) { void this._pub(`${this.base()}/${metric}`, this.payloadFor(tag, nv, d.options.envelope || this.f.settings().unsEnvelope || 'envelope')); }
    } catch (e) { this.conn.log('error', `UNS write ${metric} refused: ${(e as Error).message}`); }
  }
  override async stop(): Promise<void> { await this.conn.end(async c => { await c.publish(this.base() + '/_status', this.status('offline'), { qos: 1, retain: true }); }); }
}

const metricOf = (t: Tag): string => String(t.address['metric']);
const deviceOf = (t: Tag | null): string | undefined => { const d = t?.address['device']; return d ? String(d) : undefined; };

export class AutoFactory extends Factory {
  pending: Set<string>;
  flushTimer: NodeJS.Timeout | null;

  constructor(sim: Simulator, opts?: { brokerUrl?: string | undefined }) {
    super(sim, opts);
    /* plant-model settings are not MQTT settings: do not reconnect when only they change */
    const i = this.handlers.findIndex(([ev]) => ev === 'settings');
    const [ev, orig] = this.handlers[i] as [string, (e: SettingsEvent) => void];
    sim.off(ev, orig);
    const strip = (o: Settings | undefined): Settings | undefined => { if (!o) { return o; } const { plant, ...rest } = o; void plant; return rest; };
    const wrapped = (e: SettingsEvent) => orig({ settings: strip(e.settings) as Settings, prev: strip(e.prev) as Settings });
    this.handlers[i] = [ev, wrapped];
    sim.on(ev, wrapped);
    /* publish on change */
    this.pending = new Set();
    this.flushTimer = null;
    const onValues = (batch: ValueChange[]) => {
      for (const v of batch) { if (this.sim.tag(v.id)?.address['onChange']) { this.pending.add(v.id); } }
      if (this.pending.size && !this.flushTimer) { this.flushTimer = setTimeout(() => { this.flushTimer = null; void this.serial(() => this.flushChanged()); }, 30); }
    };
    this.handlers.push(['values', onValues]);
    sim.on('values', onValues);
  }

  override _ensure(d: FactoryDevice): void {
    if (d.styles.includes('uns') && !this.uns.has(d.id)) { const u = new AutoUns(this, d); this.uns.set(d.id, u); u.start(); }
    super._ensure(d);
  }

  async flushChanged(): Promise<void> {
    const ids = [...this.pending];
    this.pending.clear();
    const byDev = new Map<string, Tag[]>();
    for (const id of ids) {
      const t = this.sim.tag(id);
      const dev = deviceOf(t);
      if (!t || !dev) { continue; }
      let list = byDev.get(dev);
      if (!list) { list = []; byDev.set(dev, list); }
      list.push(t);
    }
    const env = this.settings().unsEnvelope || 'envelope';
    for (const [devId, tags] of byDev) {
      const d = this.device(devId);
      if (!d) { continue; }
      const u = this.uns.get(devId);
      if (u?.conn.connected && devId !== this.offlineDevice) {
        for (const t of tags) { const v = this.sim.get(t.id); if (v) { await u._pub(`${u.base()}/${metricOf(t)}`, u.payloadFor(t, v, d.options.envelope || env)); } }
      }
      const n = this.nodes.get(d.edgeNode);
      if (n?.born && n.conn.connected && !n.offline.has(devId) && d.styles.includes('sparkplug')) {
        /* the tags were looked up just above, so each has a value */
        const metrics = tags.map(t => { const v = this.sim.get(t.id)!; return metricFor(t, v.value, { name: metricOf(t), alias: n._alias(devId, metricOf(t)), ts: v.ts, quality: v.quality }); });
        await n._pub('DDATA', devId, { timestamp: Date.now(), seq: n.nextSeq(), metrics });
      }
    }
  }

  override async stop(): Promise<void> { clearTimeout(this.flushTimer ?? undefined); await super.stop(); }
}

export async function startServer(sim: Simulator, opts: { brokerUrl?: string | undefined } = {}): Promise<AutoFactory> {
  const f = new AutoFactory(sim, opts);
  await f.start();
  return f;
}
