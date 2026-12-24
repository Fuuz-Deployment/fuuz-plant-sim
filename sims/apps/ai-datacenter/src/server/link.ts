/*
 * link.ts: keeps a listener in step with the core's link (power, comm loss), one change at a time. A port taken by
 * another program while the power was off is logged and tried again every 2 s until it is free.
 */
import type { Simulator } from '@fuuz-sims/sdk';

export function followLink(sim: Simulator, name: string, apply: () => Promise<void>): { stop(): Promise<void> } {
  let work = Promise.resolve();
  let retry: NodeJS.Timeout | undefined;
  const onLink = () => {
    clearTimeout(retry);
    work = work.then(apply).catch((e: unknown) => {
      sim.log.add({ dir: 'error', summary: `${name}: cannot listen: ${(e as Error).message}; trying again` });
      clearTimeout(retry);
      retry = setTimeout(onLink, 2000);
    });
  };
  sim.on('link', onLink);
  return { stop: async () => { sim.off('link', onLink); clearTimeout(retry); await work; clearTimeout(retry); } };
}
