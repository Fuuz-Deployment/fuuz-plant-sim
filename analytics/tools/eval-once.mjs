#!/usr/bin/env node
/* eval-once.mjs — one health evaluation at tEval against the local QuestDB, printed (dev helper).
   usage: TZ=UTC node tools/eval-once.mjs <plantType> <size> <tEval ISO> [filterRegex] */
import { Qdb } from '../harness/qdb.mjs';
import { healthFeatures, evaluateHealth } from '../harness/pipeline.mjs';
import { buildPlantConfig } from './build-config.mjs';
const [type, size, T, filt] = process.argv.slice(2);
const cfg = buildPlantConfig({ type, size });
const q = new Qdb();
const t0 = Date.now();
const features = await healthFeatures(q, T);
const t1 = Date.now();
const r = await evaluateHealth({ cfg, tEval: T, runId: 'dev', features, prev: [] });
const t2 = Date.now();
const re = filt ? new RegExp(filt) : null;
const ind = r.indicators.filter(i => !re || re.test(i.workunit + '|' + i.module + '|' + i.indicator));
for (const i of ind.sort((a, b) => (b.s ?? -9) - (a.s ?? -9))) {
  console.log([i.workunit, i.module, i.indicator, 'v=' + i.value, 's=' + i.s, 'enter=' + i.enter, 'stay=' + i.stay, 'z=' + i.evidence?.z, 'rul=' + i.rulH, i.learning ? 'LEARN' : '', i.noData ? 'NODATA' : '', 'bn=' + (i.evidence?.baselineN ?? i.evidence?.baselineHours)].join(' '));
}
console.log(`sql ${t1 - t0} ms, jsonata ${t2 - t1} ms, ${r.indicators.length} indicators, ${r.rows.length} rows, ${r.signals.length} signals`);
await q.close();
