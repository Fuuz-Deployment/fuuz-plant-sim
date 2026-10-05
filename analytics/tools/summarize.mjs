#!/usr/bin/env node
/* summarize.mjs — the per-plant summary table and the misses from score/reports/official-*.json (dev helper). */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'score', 'reports');
for (const f of fs.readdirSync(DIR).filter(x => x.startsWith('official-')).sort()) {
  const r = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
  const s = r.summary;
  console.log(`${r.plantType}: failures ${s.failures}, detected before F ${s.detectedBeforeF}, ≥24 h ${s.detectedBeforeF24h}/${s.eligible24h} (${s.pctDetected24hOfEligible} %), false ${s.falseAlerts} = ${s.falseAlertsPerAssetWeek}/asset-week (${r.assetWeeks} aw), unexplained ${s.unexplainedAlerts} = ${s.unexplainedPerAssetWeek}/aw, median lead ${s.medianLeadH} h, planned repairs caught ${s.caughtBeforePlannedRepair}/${s.plannedRepairs}`);
  for (const e of r.events.filter(x => x.leadH === null || x.leadH < 24)) {
    console.log(`   ${e.workunit}/${e.module || '-'} ${e.failureMode} (${e.injectedBy}) P→F ${e.pfH} h${e.shortPF ? ' SHORT' : ''}: lead ${e.leadH} ${e.indicator ?? ''} (any alert lead ${e.anyAlertLeadH})`);
  }
  for (const e of (r.plannedRepairEvents || []).filter(x => x.leadH === null)) { console.log(`   planned-repair miss ${e.workunit}/${e.module} ${e.failureMode} onset ${e.onset} repaired ${e.cleared}`); }
  for (const x of r.falseAlertList) { console.log('   FALSE ' + JSON.stringify(x)); }
  for (const x of r.unexplainedList || []) { console.log('   unexplained ' + JSON.stringify(x)); }
}
