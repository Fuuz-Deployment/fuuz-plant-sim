/*
 * Types for the part of @plant-sim/mqtt-factory v1.4.0 (plain JS, deep import) this app uses: Conn, one MQTT
 * session with the device faults applied (src/server/conn.mjs), and its sleep helper. Only the members the fleet
 * publisher passes, reads or calls are declared.
 */

declare module '@plant-sim/mqtt-factory/src/server/conn.mjs' {
  import type { ClientHandle, Simulator } from '@fuuz-sims/sdk';

  /* what Conn reads from its owner: the simulator, the MQTT settings (coerced with + / ||) and the broker URL */
  export interface ConnHost {
    sim: Simulator;
    settings(): { mqttVersion?: unknown; keepaliveS?: unknown; username?: unknown; password?: unknown; reconnectDelayMs?: unknown };
    brokerUrl(): string;
  }
  export interface Will { topic: string; payload: string | Buffer; qos: 0 | 1 | 2; retain: boolean }
  export interface ConnOptions {
    kind: string;
    clientId: () => string;
    will?: () => Will | null;
    info?: () => Record<string, unknown>;
    onConnect?: (c: Conn) => unknown;
    onMessage?: (topic: string, payload: Buffer, c: Conn) => void;
    onClose?: (c: Conn) => void;
  }

  export class Conn {
    constructor(host: ConnHost, opts: ConnOptions);
    connected: boolean;
    handle: ClientHandle | null;
    open(): void;
    publish(topic: string, payload: string | Buffer, opts?: { qos?: 0 | 1 | 2; retain?: boolean }): Promise<boolean>;
    subscribe(topics: string[], qos?: 0 | 1 | 2): Promise<void>;
    /* lose the connection without DISCONNECT, so the broker publishes the Will */
    drop(why?: string): void;
    /* clean shutdown: `before` publishes the last messages, then DISCONNECT */
    end(before?: (c: Conn) => Promise<void>, disconnect?: Record<string, unknown>): Promise<void>;
    log(dir: string, summary: string, detail?: unknown): void;
  }

  export function sleep(ms: number): Promise<void>;
}
