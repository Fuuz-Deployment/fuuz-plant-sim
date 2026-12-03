/* api.ts: the screens' only server is the bootcampApi flow (Screen type). No GraphQL in the screen. */
import { CONFIG } from './config';

export const FLOW_API = 'bootcampApi';

function unwrap(raw: any): any {
  if (raw && typeof raw === 'object' && raw.data && !Array.isArray(raw)) {
    const keys = Object.keys(raw);
    if (keys.length <= 2 && keys.indexOf('data') !== -1) return raw.data;
  }
  return raw;
}

/* the platform user, if the sandbox exposes one; the flow prefers its own idea of the user */
function userId(): string | undefined {
  const f = (globalThis as any).fuuz;
  const u = f && (f.user || f.currentUser || (f.context && f.context.user));
  return u && typeof u.id === 'string' ? u.id : undefined;
}

export async function api<T = any>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const f = (globalThis as any).fuuz;
  if (!f || typeof f.executeFlow !== 'function') throw new Error('fuuz.executeFlow is not available (not running inside a Fuuz sandbox screen).');
  const res = unwrap(await f.executeFlow({ flowId: FLOW_API, payload: { action, userId: userId(), ...payload } }));
  if (!res) throw new Error(`${FLOW_API}.${action} returned nothing`);
  return res as T;
}

export type Status = 'pass' | 'fail' | 'warn' | 'attest' | 'open' | 'attested';
export type CheckResult = {
  id: string; title: string; kind: string; status: Status; detail?: string; missing?: string[]; fix?: string | null;
  members?: { id: string; title: string; status: Status; detail?: string; optional?: boolean }[];
};
export type Course = { id: string; number: number; title: string; summary: string; minutes: number; sims: string[]; packages: string[]; prereqs: string[]; stepCount: number; done?: number };
export type NameIt = { record: string; field: string; value: string };
export type Step = {
  id: string; courseId: string; key: string; number: number; title: string; minutes?: number; page?: string; deepLink?: string; routeConfirmed?: boolean;
  screenshot?: string; image?: string | null; shot?: { show?: string; highlight?: string } | null; checkId?: string; checkKind?: string; actions?: string[]; nameIt?: NameIt[]; html?: string;
};
export type Progress = { id: string; stepId: string; checkId?: string; status: Status; detail?: any; checkedAt?: string };
export type Home = { ok: boolean; user: string; contentVersion: string; needsSeed: boolean; courses: Course[]; prereqs: { landing: string[]; courses: Record<string, string> }; error?: string };

export const home = () => api<Home>('home');
export const seed = () => api<{ ok: boolean; contentVersion: string }>('seed');
export const prereqs = () => api<{ ok: boolean; results: CheckResult[]; probeError?: string; error?: string }>('prereqs');
export const loadCourse = (courseId: string) => api<{ ok: boolean; course: Course; steps: Step[]; progress: Progress[]; error?: string }>('course', { courseId });
export const runCheck = (stepId: string) => api<{ ok: boolean; result: CheckResult; progress: Progress; error?: string }>('check', { stepId });
export const attest = (stepId: string, done: boolean) => api<{ ok: boolean; result: CheckResult; progress: Progress; error?: string }>('attest', { stepId, done });
export const mark = (courseId: string, kind: string) => api<{ ok: boolean; id?: string; error?: string }>('mark', { courseId, kind });
export const evidence = (courseId: string) => api<{ ok: boolean; rows: any[] }>('evidence', { courseId });

/* deep links: the tenant's origin as seen from inside the sandbox frame, else the configured one */
export function tenantBase(): string {
  try {
    const a = (window.location as any).ancestorOrigins;
    if (a && a.length) return String(a[a.length - 1]);
  } catch (e) { /* not available */ }
  try { if (document.referrer) return new URL(document.referrer).origin; } catch (e) { /* no referrer */ }
  return CONFIG.tenantUrl;
}
export function openPage(path: string) {
  const f = (globalThis as any).fuuz;
  if (f && typeof f.navigate === 'function') { try { f.navigate(path); return; } catch (e) { /* fall through */ } }
  window.open(tenantBase() + path, '_blank', 'noopener');
}
/* ?course=<id>&step=<key> on the page that hosts the frame, when the browser shares it */
export function requested(): { course?: string; step?: string } {
  try {
    const q = new URL(document.referrer).searchParams;
    return { course: q.get('course') || undefined, step: q.get('step') || undefined };
  } catch (e) { return {}; }
}
