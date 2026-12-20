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
 */
import { Factory, validateSettings as factorySettings, validateAddress as factoryAddress } from '@plant-sim/mqtt-factory/src/server/index.mjs';
import { UnsDevice } from '@plant-sim/mqtt-factory/src/server/uns.mjs';
import { metricFor } from '@plant-sim/mqtt-factory/src/sparkplug.mjs';
import { PLANT_CONTROLS } from '../layout.mjs';
import { DEFAULT_PLANT } from '../plant.mjs';

export function validateAddress(tag) {
  const a = tag.address || {};
  if (a.plantControl !== undefined) { return PLANT_CONTROLS.includes(a.plantControl) ? [] : ['plantControl must be one of ' + PLANT_CONTROLS.join(', ')]; }
  const errs = factoryAddress(tag);
  if (a.onChange !== undefined && typeof a.onChange !== 'boolean') { errs.push('onChange must be true or false'); }
  return errs;
}

export function validateSettings(s) {
  const errs = factorySettings(s);
  const p = s.plant;
  if (p !== undefined) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) { errs.push('plant must be an object'); return errs; }
    for (const k of ['bodyCycleS', 'bodyIdealCycleS', 'paintCycleS', 'eolCycleS', 'andonMtbfS', 'pressMtbfS', 'robotMtbfS', 'paintMtbfS', 'gaMtbfS', 'shiftHours', 'bodyStoreCap', 'pbsCap', 'tipDressWelds', 'capLifeDresses', 'capChangeS']) {
      if (p[k] !== undefined && !(+p[k] > 0)) { errs.push(`plant.${k} must be > 0`); }
    }
    for (const k of ['initialBodyStore', 'initialPbs', 'pressScrapRate', 'paintDefectBase', 'weldDefectKa']) { if (p[k] !== undefined && !(+p[k] >= 0)) { errs.push(`plant.${k} must be >= 0`); } }
    if (p.shiftHours !== undefined && !(+p.shiftHours >= 4 && +p.shiftHours <= 12)) { errs.push('plant.shiftHours must be 4..12'); }
    if (p.utcOffsetH !== undefined && !(+p.utcOffsetH >= -12 && +p.utcOffsetH <= 14)) { errs.push('plant.utcOffsetH must be -12..14'); }
    if (p.firstShiftStartH !== undefined && !(+p.firstShiftStartH >= 0 && +p.firstShiftStartH < 24)) { errs.push('plant.firstShiftStartH must be 0..23'); }
    if (p.startTime && Number.isNaN(Date.parse(p.startTime))) { errs.push('plant.startTime must be an ISO date-time or empty'); }
    const known = new Set(Object.keys(DEFAULT_PLANT));
    for (const k of Object.keys(p)) { if (!known.has(k)) { errs.push('plant: unknown setting ' + k); } }
  }
  return errs;
}

class AutoUns extends UnsDevice {
  constructor(f, d) {
    super(f, d);
    this.conn.opts.will = () => ({ topic: this.base() + '/_status', payload: this.status('offline'), qos: 1, retain: true });
  }
  status(s) { return JSON.stringify({ value: s, timestamp: this.ts(Date.now()), quality: 'GOOD' }); }
  async _onConnect(c) {
    await c.subscribe([this.base() + '/+/cmd', this.base() + '/+/+/cmd', this.base() + '/+/+/+/cmd'], 1);
    await c.publish(this.base() + '/_status', this.status('online'), { qos: 1, retain: true });
    await this.publishAll();
  }
  async stop() { await this.conn.end(async c => { await c.publish(this.base() + '/_status', this.status('offline'), { qos: 1, retain: true }); }); }
}

export class AutoFactory extends Factory {
  constructor(sim, opts) {
    super(sim, opts);
    /* plant-model settings are not MQTT settings: do not reconnect when only they change */
    const i = this.handlers.findIndex(([ev]) => ev === 'settings');
    const [ev, orig] = this.handlers[i];
    sim.off(ev, orig);
    const strip = o => { if (!o) { return o; } const { plant, ...rest } = o; void plant; return rest; };
    const wrapped = e => orig({ settings: strip(e.settings), prev: strip(e.prev) });
    this.handlers[i] = [ev, wrapped];
    sim.on(ev, wrapped);
    /* publish on change */
    this.pending = new Set();
    this.flushTimer = null;
    const onValues = batch => {
      for (const v of batch) { if (this.sim.tag(v.id)?.address?.onChange) { this.pending.add(v.id); } }
      if (this.pending.size && !this.flushTimer) { this.flushTimer = setTimeout(() => { this.flushTimer = null; this.serial(() => this.flushChanged()); }, 30); }
    };
    this.handlers.push(['values', onValues]);
    sim.on('values', onValues);
  }

  _ensure(d) {
    if (d.styles.includes('uns') && !this.uns.has(d.id)) { const u = new AutoUns(this, d); this.uns.set(d.id, u); u.start(); }
    super._ensure(d);
  }

  async flushChanged() {
    const ids = [...this.pending];
    this.pending.clear();
    const byDev = new Map();
    for (const id of ids) {
      const t = this.sim.tag(id);
      if (!t?.address?.device) { continue; }
      if (!byDev.has(t.address.device)) { byDev.set(t.address.device, []); }
      byDev.get(t.address.device).push(t);
    }
    const env = this.settings().unsEnvelope || 'envelope';
    for (const [devId, tags] of byDev) {
      const d = this.device(devId);
      if (!d) { continue; }
      const u = this.uns.get(devId);
      if (u?.conn.connected && devId !== this.offlineDevice) {
        for (const t of tags) { const v = this.sim.get(t.id); if (v) { await u._pub(`${u.base()}/${t.address.metric}`, u.payloadFor(t, v, d.options.envelope || env)); } }
      }
      const n = this.nodes.get(d.edgeNode);
      if (n?.born && n.conn.connected && !n.offline.has(devId) && d.styles.includes('sparkplug')) {
        const metrics = tags.map(t => { const v = this.sim.get(t.id); return metricFor(t, v.value, { name: t.address.metric, alias: n._alias(devId, t.address.metric), ts: v.ts, quality: v.quality }); });
        await n._pub('DDATA', devId, { timestamp: Date.now(), seq: n.nextSeq(), metrics });
      }
    }
  }

  async stop() { clearTimeout(this.flushTimer); await super.stop(); }
}

export async function startServer(sim, opts = {}) {
  const f = new AutoFactory(sim, opts);
  await f.start();
  return f;
}
