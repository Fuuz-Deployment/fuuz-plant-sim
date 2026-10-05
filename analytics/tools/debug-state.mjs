/* debug-state.mjs — evaluate a few consecutive cached tEvals and print one indicator's state (dev helper).
   usage: TZ=UTC node tools/debug-state.mjs <cacheName> <type> <fromISO> <n> <indicatorRegex> */
import fs from 'node:fs';
import path from 'node:path';
import { evaluateHealth, rowsAsPrev } from '../harness/pipeline.mjs';
import { buildPlantConfig } from './build-config.mjs';
const [name, type, from, n, re] = process.argv.slice(2);
const cfg = buildPlantConfig({ type, size: process.env.SIZE || 'M' });
let prev = [];
const rx = new RegExp(re);
for (let k = 0; k < Number(n); k++) {
  const t = Date.parse(from) + k * 3600000;
  const f = path.join('.cache', name, new Date(t).toISOString().replace(/[:.]/g, '-') + '.json');
  const out = await evaluateHealth({ cfg, tEval: t, runId: 'dbg', features: JSON.parse(fs.readFileSync(f, 'utf8')), prev });
  for (const i of out.indicators.filter(x => rx.test(x.workunit + '|' + x.module + '|' + x.indicator))) {
    const row = out.rows.find(r => r.workunit === i.workunit && r.module === i.module && r.indicator === i.indicator);
    console.log(new Date(t).toISOString().slice(5, 16), i.indicator, 'enter', i.enter, 'stay', i.stay, 's', i.s, '→', row.status, JSON.stringify(row.detail.state));
  }
  prev = rowsAsPrev(out.rows);
}
