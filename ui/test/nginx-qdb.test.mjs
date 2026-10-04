#!/usr/bin/env node
/*
 * The read-only rule on /api/qdb/exec in docker/nginx.conf, tested without nginx: the `if` lines
 * are read from the real config, their PCRE patterns compiled as JS regexes (the patterns use only
 * syntax both share), and applied to the raw, URL-encoded query strings a browser, curl or a
 * script would send. The order of evaluation does not matter: any matching rule returns 403.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const conf = fs.readFileSync(path.join(ROOT, 'docker', 'nginx.conf'), 'utf8');
const block = conf.match(/location = \/api\/qdb\/exec \{([\s\S]*?)\n {2}\}/);
if (!block) { console.error('nginx-qdb: no `location = /api/qdb/exec` block'); process.exit(1); }
const rules = [...block[1].matchAll(/if \(\$(arg_query|args) (!?~\*) "([^"]+)"\) \{ return 403; \}/g)]
  .map(([, variable, op, re]) => ({ variable, negate: op.startsWith('!'), re: new RegExp(re, 'i') }));

let failures = 0;
const ok = (cond, what) => { if (cond) { console.log('  ok   ' + what); } else { failures += 1; console.log('  FAIL ' + what); } };
ok(rules.length >= 4, 'found ' + rules.length + ' 403 rules in the qdb block');
ok(/limit_except GET \{ deny all; \}/.test(block[1]), 'only GET is allowed');

/* nginx: $args is the raw query string; $arg_query is the raw (still encoded) value of `query` */
function allowed(rawArgs) {
  const m = rawArgs.match(/(?:^|&)query=([^&]*)/);
  const argQuery = m ? m[1] : '';
  for (const r of rules) {
    const v = r.variable === 'args' ? rawArgs : argQuery;
    const hit = r.re.test(v);
    if (r.negate ? !hit : hit) { return false; }
  }
  return true;
}
const enc = sql => 'query=' + encodeURIComponent(sql);                         /* the console (fetch) */
const plus = sql => new URLSearchParams({ query: sql }).toString();            /* form encoding: spaces as + */
const curl = sql => 'query=' + sql.replace(/ /g, '%20').replace(/\n/g, '%0A');     /* a hand-typed URL: only blanks escaped */

const ALLOW = [
  "SELECT ts, v, q FROM signal_raw WHERE path = 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/RF01-STANDS/GearboxVibration' AND ts >= '2026-10-04T00:00:00.000Z' AND ts < '2026-10-04T01:00:00.000Z' ORDER BY ts LIMIT 20000",
  "SELECT ts, avg_v, min_v, max_v, n, n_bad, n_uncertain FROM signal_5m WHERE path = 'A/B/Status/Speed' AND ts >= '2026-10-01T00:00:00.000Z' AND ts < '2026-10-04T00:00:00.000Z' ORDER BY ts",
  "SELECT ts, state, prev_state, reason FROM machine_state WHERE workunit = 'RF02' AND ts < '2026-10-04T00:00:00.000Z' LATEST ON ts PARTITION BY workunit",
  'select count() from signal_raw',
  '  select 1',
  '\nSELECT 1',
  'WITH w AS (SELECT * FROM signal_1m) SELECT count() FROM w',
  'with(x)',
  'show tables',
  'SHOW COLUMNS FROM signal_raw',
  'explain select * from signal_raw',
  "SELECT * FROM signal_raw WHERE path = 'X/Y/UpdateCount' AND signal = 'Status/SetPoint'",
  "SELECT * FROM plc_fact WHERE type = 'Stop'"
];
const DENY = [
  'DROP TABLE signal_raw',
  'drop table signal_raw',
  'TRUNCATE TABLE plc_fact',
  "INSERT INTO sim_truth VALUES (now(), 'x')",
  'UPDATE asset_health SET score = 100',
  'ALTER TABLE signal_raw DROP PARTITION LIST \'2026-10-04\'',
  'CREATE TABLE x (a INT)',
  'select 1; drop table signal_raw',
  'select 1;',
  'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x',
  'select 1 --\ndrop table signal_raw',
  'REFRESH MATERIALIZED VIEW signal_1m FULL',
  'COPY signal_raw FROM \'x.csv\'',
  'SET param = 1',
  'selectx from t',
  'selected',
  '',
  'VACUUM TABLE signal_raw',
  'RENAME TABLE a TO b',
  'BACKUP DATABASE',
  'CANCEL QUERY 1',
  'REINDEX TABLE signal_raw',
  '(DROP TABLE x)'
];

console.log('nginx /api/qdb/exec read-only rule');
for (const [name, f] of [['encodeURIComponent', enc], ['form (+)', plus], ['curl (%20 only)', curl]]) {
  for (const q of ALLOW) { ok(allowed(f(q)), 'allow [' + name + '] ' + JSON.stringify(q.slice(0, 70))); }
  for (const q of DENY) { ok(!allowed(f(q)), 'deny  [' + name + '] ' + JSON.stringify(q.slice(0, 70))); }
}
ok(!allowed(enc('select 1') + '&' + enc('drop table x')), 'deny a second query= argument');
ok(!allowed('count=true'), 'deny a request with no query at all');
ok(allowed(enc('select 1') + '&count=true&limit=10'), 'allow QuestDB options beside a select');

console.log(failures ? '\nnginx-qdb: ' + failures + ' FAILED' : '\nnginx-qdb: all passed');
process.exit(failures ? 1 : 0);
