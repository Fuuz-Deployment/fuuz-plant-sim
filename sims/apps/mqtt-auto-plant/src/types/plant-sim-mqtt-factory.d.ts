/*
 * Types for the parts of @plant-sim/mqtt-factory v1.4.0 (plain JS, deep imports) this app uses: the Factory
 * publisher and its UNS device, the Sparkplug metric builder, and the factory's settings / address checks.
 * Only the members the auto plant reads, calls or overrides are declared.
 */

declare module '@plant-sim/mqtt-factory/src/server/index.mjs' {
  import type { Simulator, Tag } from '@fuuz-sims/sdk';
  import type { UnsDevice } from '@plant-sim/mqtt-factory/src/server/uns.mjs';

  export const ENVELOPES: string[];
  export function validateSettings(s: Record<string, unknown>): string[];
  export function validateAddress(tag: { address?: Record<string, unknown> | null }): string[];

  /* settings.devices[<device>] */
  export interface DeviceOptions { styles?: string[]; edgeNode?: string; unsPath?: string; envelope?: string; [k: string]: unknown }
  /* the tags of one device (address.device) */
  export interface FactoryDevice { id: string; tags: Tag[]; options: DeviceOptions; styles: string[]; edgeNode: string }
  /* the factory's settings with its defaults filled in */
  export interface FactorySettings { unsEnvelope?: string; unsPrefix?: string; [k: string]: unknown }

  /* one MQTT session (conn.mjs) */
  export interface Conn {
    connected: boolean;
    opts: { will?: () => { topic: string; payload: string | Buffer; qos: 0 | 1 | 2; retain: boolean } | null; [k: string]: unknown };
    publish(topic: string, payload: string | Buffer, opts?: { qos?: 0 | 1 | 2; retain?: boolean }): Promise<boolean>;
    subscribe(topics: string[], qos?: 0 | 1 | 2): Promise<void>;
    end(before?: (c: Conn) => Promise<void>, disconnect?: Record<string, unknown>): Promise<void>;
    log(dir: string, summary: string, detail?: unknown): void;
  }

  /* one Sparkplug B edge node (sparkplug-node.mjs) */
  export interface SparkplugNode {
    born: boolean;
    conn: Conn;
    offline: Set<string>;
    _alias(device: string, metric: string): number | undefined;
    nextSeq(): number;
    _pub(type: string, device: string | null, payload: { timestamp: number; seq: number; metrics?: unknown[] }): Promise<boolean>;
  }

  export class Factory {
    constructor(sim: Simulator, opts?: { brokerUrl?: string | undefined });
    sim: Simulator;
    nodes: Map<string, SparkplugNode>;
    uns: Map<string, UnsDevice>;
    offlineDevice: string;
    /* the core events the factory listens to, [event, listener] */
    handlers: Array<[string, (e: never) => void]>;
    settings(): FactorySettings;
    device(id: string): FactoryDevice | null;
    serial(fn: () => unknown): Promise<unknown>;
    _ensure(d: FactoryDevice): void;
    start(): Promise<void>;
    stop(): Promise<void>;
  }
}

declare module '@plant-sim/mqtt-factory/src/server/uns.mjs' {
  import type { Simulator, Tag, TagValue } from '@fuuz-sims/sdk';
  import type { Conn, Factory, FactoryDevice } from '@plant-sim/mqtt-factory/src/server/index.mjs';

  export class UnsDevice {
    constructor(factory: Factory, device: FactoryDevice);
    f: Factory;
    sim: Simulator;
    deviceId: string;
    conn: Conn;
    device(): FactoryDevice | null;
    base(): string;
    start(): void;
    ts(ms: number): number | string;
    status(s: string): string;
    payloadFor(tag: Tag, v: TagValue, env: string): string;
    publishAll(): Promise<void>;
    _onConnect(c: Conn): Promise<void>;
    _onMessage(topic: string, payload: Buffer): void;
    _pub(topic: string, text: string): Promise<boolean>;
    stop(): Promise<void>;
  }
}

declare module '@plant-sim/mqtt-factory/src/sparkplug.mjs' {
  import type { Quality, Tag } from '@fuuz-sims/sdk';

  /* a Sparkplug B metric for a tag (name in births or when not aliased, alias when aliased) */
  export function metricFor(tag: Tag, value: unknown, o: { name: string; alias: number | undefined; ts: number; quality: Quality; birth?: boolean; unit?: string }): Record<string, unknown>;
}
