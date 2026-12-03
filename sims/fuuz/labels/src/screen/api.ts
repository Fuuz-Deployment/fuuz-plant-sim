/* api.ts: the screen's only server is the labelsDesignApi flow (Screen type). Every call is an imperative
 * `await fuuz.executeFlow(...)`; no GraphQL in the screen. */

export const FLOW_API = 'labelsDesignApi';

function unwrap(raw: any): any {
  if (raw && typeof raw === 'object' && raw.data && !Array.isArray(raw)) {
    const keys = Object.keys(raw);
    if (keys.length <= 2 && keys.indexOf('data') !== -1) return raw.data;
  }
  return raw;
}

export async function api<T = any>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const f = (globalThis as any).fuuz;
  if (!f || typeof f.executeFlow !== 'function') throw new Error('fuuz.executeFlow is not available (not running inside a Fuuz sandbox screen).');
  const res = unwrap(await f.executeFlow({ flowId: FLOW_API, payload: { action, ...payload } }));
  if (!res) throw new Error(`${FLOW_API}.${action} returned nothing`);
  return res as T;
}

export type Binding = { name: string; path: string; sample: string; description?: string; format?: string };
export type Trigger = {
  device: string; mode: 'change' | 'everyN' | 'always'; enabled?: boolean; subscription?: string; topicFilter?: string;
  keyPath?: string; countPath?: string; everyN?: number; decode?: any[]; read?: any; ack?: any;
};
export type Stock = { widthDots: number; heightDots: number; dpmm: number; dpi: number; displayUnit?: string };
export type StoredDesign = {
  engine: string; formatVersion: number; stock: Stock; template: string; bindings: Binding[]; samplePayload: any;
  site: string; productFamily: string; trigger: Trigger | null; printerDeviceId: string | null; copies: number;
};
export type Row = {
  id: string; name: string; description?: string; active: boolean; updatedAt?: string; deployed: boolean;
  site?: string; productFamily?: string; stock?: Stock; source?: string; sourceKey?: string; printerDeviceId?: string | null;
};
export type Version = { id: string; number: string; description?: string; deployed: boolean; createdAt: string; live: boolean };
export type Render = {
  id: string; name: string; createdAt: string; version?: string; source?: string; printed?: boolean; printError?: string;
  printerDeviceId?: string; zpl?: string; event?: any; values?: Record<string, unknown>;
};
export type Printer = { id: string; name: string; driver: string; active: boolean };
export type Subscription = { id: string; key: string; name: string; device: string; type: string; topics?: string[] };

export const listDesigns = (search: string) => api<{ ok: boolean; rows: Row[]; error?: string }>('list', { search });
export const getDesign = (id: string) => api<{
  ok: boolean; error?: string; id: string; name: string; description?: string; active: boolean;
  deployedVersionId?: string; design: StoredDesign; versions: Version[]; renders: Render[];
}>('get', { id });
export const lookups = () => api<{ ok: boolean; printers: Printer[]; subscriptions: Subscription[] }>('lookups');
export const saveDesign = (id: string | null, design: Record<string, unknown>) =>
  api<{ ok: boolean; id?: string; created?: boolean; number?: string; errors?: string[]; warnings?: string[] }>('save', { id, design });
export const setActive = (id: string, active: boolean) => api<{ ok: boolean; id: string; active: boolean }>('setActive', { id, active });
export type PrintAnswer = {
  ok: boolean; stage?: string; error?: string; zpl?: string; values?: Record<string, unknown>; missing?: string[]; event?: any;
  printed?: boolean; printError?: string; renderId?: string;
};
/* dry run with the unsaved design: the server evaluates the JSONata bindings over the event or raw message */
export const previewOnServer = (designId: string | null, design: StoredDesign, source: { message?: any; read?: any; event?: any; device?: string }) =>
  api<PrintAnswer>('preview', { designId: designId || '__unsaved__', design, ...source });
export const printNow = (designId: string, args: { message?: any; read?: any; event?: any; values?: Record<string, unknown>; printerDeviceId?: string; copies?: number; allowMissing?: boolean }) =>
  api<PrintAnswer>('print', { designId, ...args });
export const seedFormats = () => api<{ ok: boolean; created: string[]; existing: string[]; warnings: string[] }>('seed');
