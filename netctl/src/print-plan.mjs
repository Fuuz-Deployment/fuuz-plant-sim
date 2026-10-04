#!/usr/bin/env node
/* Print the exact iptables/ip6tables commands netctl runs, e.g. `npm run plan -- down reject`. */
import { planDown, planUp, renderPlan } from './rules.mjs';

const [state = 'down', mode = 'drop'] = process.argv.slice(2);
for (const [fam, bin] of [[4, 'iptables'], [6, 'ip6tables']]) {
  console.log(`# ${bin} — WAN ${state}${state === 'down' ? ' (' + mode + ')' : ''}`);
  console.log(renderPlan(bin, state === 'down' ? planDown(fam, mode) : planUp()).join('\n'));
  console.log();
}
