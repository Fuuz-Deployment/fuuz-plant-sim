/*
 * Types for the two deep imports of @plant-sim/enip-logix (the ControlLogix simulator v1.4.0 tarball, plain JS)
 * that this app uses: the EtherNet/IP server and the controller's meta / validators. Only the names used here.
 */
declare module '@plant-sim/enip-logix/src/server/index.mjs' {
  import type { Sim } from '@fuuz-sims/sdk';
  export interface StartServerOptions {
    /* default PROTOCOL_PORT or 44818 */
    port?: number | undefined;
    /* default 0.0.0.0 */
    host?: string | undefined;
    /* also answer ListIdentity on UDP (default true) */
    udp?: boolean | undefined;
    advertisePort?: number | undefined;
  }
  export interface LogixServer {
    readonly port: number;
    connections(): unknown[];
    close(): Promise<void>;
  }
  export function startServer(sim: Sim, opts?: StartServerOptions): Promise<LogixServer>;
}

declare module '@plant-sim/enip-logix/src/main.mjs' {
  import type { Endpoint, MetaField, Settings, Sim, SimConfig, Tag } from '@fuuz-sims/sdk';
  export const meta: {
    addressFields: MetaField[];
    identityFields: MetaField[];
    settingsFields: MetaField[];
    endpoints: (sim: Sim) => Endpoint[];
    notes: string;
  };
  export function validateAddress(tag: Tag): string[];
  export function validateSettings(raw: Settings | null | undefined, cfg?: Partial<SimConfig> | null | undefined): string[];
}
