/*
 * The MQTT side of the auto plant: the mqtt-factory publisher (@fuuz-sims/mqtt-factory: Sparkplug B 3.0
 * edge nodes + UNS JSON), reused by deep import, with three changes for this plant:
 *   - Tags with address.onChange = true (andon, line states, current VINs …) are also published at
 *     once when they change: one retained UNS message and a DDATA with just those metrics (queued in the
 *     edge node's session queue, so it never interleaves with a birth).
 *   - settings.plant (the plant model) changes do not reconnect the MQTT sessions.
 *   - An empty group or UNS prefix means this plant's (ACME-Spartanburg, acme/spartanburg), not mqtt-factory's.
 * UNS `_status` is a JSON envelope ({"value":"online",…}, Will {"value":"offline"}) in mqtt-factory itself, so a
 * consumer that parses every message under acme/spartanburg/# as JSON (the Fuuz mqttClient with payloadEncoding
 * json) never sees a bare string. UNS <metric>/cmd and Sparkplug NCMD / DCMD are handled by mqtt-factory.
 * Tags with address { plantControl } are scenario controls: not published (the factory skips tags
 * without a device).
 */
import type { SettingsEvent, Settings, Simulator, Tag, ValueChange } from '@fuuz-sims/sdk';
import { Factory, validateSettings as factorySettings, validateAddress as factoryAddress } from '@fuuz-sims/mqtt-factory/src/server/index.ts';
import type { FactoryOptions } from '@fuuz-sims/mqtt-factory/src/server/index.ts';
import { onChangeErrors, plantControlErrors, plantErrors } from './schemas.ts';

export function validateAddress(tag: Tag): string[] {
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

const deviceOf = (t: Tag | null): string | undefined => { const d = t?.address['device']; return d ? String(d) : undefined; };

export class AutoFactory extends Factory {
  pending: Set<string>;
  flushTimer: NodeJS.Timeout | null;

  /* opts.bdSeqFile: the Sparkplug bdSeq store (main.ts puts it next to the config file) */
  constructor(sim: Simulator, opts?: FactoryOptions) {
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

  override settings(): ReturnType<Factory['settings']> {
    const s = super.settings(), own = this.sim.cfg.settings;
    return { ...s, groupId: s.groupId || 'ACME-Spartanburg', unsPrefix: own?.['unsPrefix'] ? s.unsPrefix : 'acme/spartanburg' };
  }

  async flushChanged(): Promise<void> {
    const ids = [...this.pending];
    this.pending.clear();
    const byDev = new Map<string, Set<string>>();
    for (const id of ids) {
      const dev = deviceOf(this.sim.tag(id));
      if (!dev) { continue; }
      let set = byDev.get(dev);
      if (!set) { set = new Set(); byDev.set(dev, set); }
      set.add(id);
    }
    for (const [devId, changed] of byDev) {
      const d = this.device(devId);
      if (!d) { continue; }
      const tags = d.tags.filter(t => changed.has(t.id));
      const u = this.uns.get(devId);
      if (u?.conn.connected && !u.offline()) { await u.publishTags(d, tags); }
      const n = this.nodes.get(d.edgeNode);
      if (n && d.styles.includes('sparkplug')) {
        /* in the node's session queue (never between an NBIRTH and its DBIRTHs); a failed publish fails the session */
        await n.run(async () => {
          if (!n.born || !n.conn.connected || n.offline.has(devId)) { return; }
          const metrics = n.deviceMetrics(d, false, t => changed.has(t.id)).filter(m => m.template_value === undefined && m.dataset_value === undefined);
          if (metrics.length) { await n._pub('DDATA', devId, { timestamp: Date.now(), seq: n.nextSeq(), metrics }); }
        });
      }
    }
  }

  override async stop(): Promise<void> { clearTimeout(this.flushTimer ?? undefined); await super.stop(); }
}

export async function startServer(sim: Simulator, opts: FactoryOptions = {}): Promise<AutoFactory> {
  const f = new AutoFactory(sim, opts);
  await f.start();
  return f;
}
