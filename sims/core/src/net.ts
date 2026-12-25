/*
 * net.ts: what every raw TCP listener shares.
 *
 *   keepAlive(sock)            a client that lost its power or its cable sends no FIN: without keep-alive its connection,
 *                              and the slot it takes of the device's connection limit, is held for ever
 *   requestQueue(sock, …)      a client's requests, one at a time and in order, with a bound on what may wait
 *   followLink(sim, …)         keeps a listener in step with the core's link (power, comm loss)
 */
import type { Socket } from 'node:net';
import type { Simulator } from './engine.ts';

export const KEEP_ALIVE_MS = 30000;
export const keepAlive = (sock: Socket): void => { sock.setKeepAlive(true, KEEP_ALIVE_MS); };

export interface QueueOptions {
  /* requests that may wait before the socket is no longer read (default 64) */
  max?: number;
  /* run the requests still waiting when the client is gone (a print job), default: drop them */
  afterClose?: boolean;
}

/*
 * requestQueue(sock, onError) → push(task). A full queue stops reading the socket until there is room, so TCP holds the
 * client back. The next request also waits while the client does not read its answers. An error goes to onError; the
 * next request still runs.
 */
export function requestQueue(sock: Socket, onError: (e: Error) => void, { max = 64, afterClose = false }: QueueOptions = {}): (task: () => unknown) => void {
  const waiting: Array<() => unknown> = [];
  let running = false, full = false;
  const run = async () => {
    running = true;
    await null;   /* never inside push: the caller finishes parsing first */
    for (let task = waiting.shift(); task; task = waiting.shift()) {
      if (full && waiting.length < max) { full = false; sock.resume(); }
      if (sock.destroyed && !afterClose) { continue; }
      try { await task(); } catch (e) { onError(e instanceof Error ? e : new Error(String(e))); }
      if (sock.writableNeedDrain && !sock.destroyed) { await drained(sock); }
    }
    running = false;
  };
  return task => {
    waiting.push(task);
    if (!full && waiting.length >= max) { full = true; sock.pause(); }
    if (!running) { void run(); }
  };
}

const drained = (sock: Socket) => new Promise<void>(resolve => {
  const done = () => { sock.off('drain', done); sock.off('close', done); resolve(); };
  sock.on('drain', done);
  sock.on('close', done);
});

/*
 * followLink(sim, name, apply): runs apply() on every link change, and on run(), one at a time. A port taken by another program while
 * the power was off is logged and tried again until it is free.
 */
export function followLink(sim: Simulator, name: string, apply: () => Promise<void>, retryMs = 2000): { run(): void; stop(): Promise<void> } {
  let work = Promise.resolve();
  let retry: NodeJS.Timeout | undefined;
  const run = () => {
    clearTimeout(retry);
    work = work.then(apply).catch((e: unknown) => {
      sim.log.add({ dir: 'error', summary: `${name}: cannot listen: ${(e as Error).message}; trying again` });
      clearTimeout(retry);
      retry = setTimeout(run, retryMs);
    });
  };
  sim.on('link', run);
  return { run, stop: async () => { sim.off('link', run); clearTimeout(retry); await work; clearTimeout(retry); } };
}
