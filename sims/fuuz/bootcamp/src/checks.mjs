/*
 * checks.mjs: every check the landing page and "Check my work" run, by id.
 *
 * A check is one of:
 *   auto     `expr`: JSONata evaluated (with $eval) over { f, p, now, cfg } and answering { status, detail, missing? }
 *              f    the facts: one GraphQL query of the tenant (FACTS_QUERY), flattened by FACTS_TRANSFORM
 *              p    the probes: device functions run through the gateway (config.json probes), { ran, ok, status?, body?, error? }
 *              now  epoch milliseconds; cfg { gateways, maxAge }
 *   attest   the platform cannot see it (a page on the learner's PC, something they looked at): the step shows
 *            `attest` as the instruction and a "Mark as done" box; it passes once marked
 *   all      every check in `members` (those in `optional` may fail): the course's "Check my work" and its prerequisites
 * status: pass | fail | warn (cannot tell yet, or works with a caveat) | attest (waiting for "Mark as done").
 * `fix` is what to do when it does not pass.
 *
 * Learner-created flows, channels, connections and mappings are matched by id or by name, because the platform derives
 * the id from the name. Learner-created devices are matched by id or by name too: the New Device form has no Id field,
 * so a device made in the form gets a generated id and only its name is the learner's. Their evidence: the learner's flows end with Execute Flow bootcampRecord, which writes a
 * BootcampEvidence row { course, kind, key, ok, data, sourceTime, receivedAt } that the checks read.
 */
import fs from 'node:fs';
import { readConfig } from '../../gateway.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const cfg = readConfig(path.join(HERE, '..', 'config.json'));
const Q = JSON.stringify;
const P = cfg.printer;
const REST = cfg.probes.find(p => p.id === 'mesRest');
/* a learner-created device: by its id (made through the API) or its name (made in the New Device form) */
const learnerDevice = (id, name) => `f.devices[id = ${Q(id)} or name = ${Q(name)}][0]`;
const PRINTER = learnerDevice(P.id, P.name);
const S = cfg.subscriptions;

const pass = d => `{ "status": "pass", "detail": ${d} }`;
const fail = (d, missing) => `{ "status": "fail", "detail": ${d}${missing ? `, "missing": ${missing}` : ''} }`;
const warn = d => `{ "status": "warn", "detail": ${d} }`;

/* ---------------------------------------------------------------------------------------------- building blocks */

/* a device: exists, active, linked to one of cfg.gateways, its link not reporting a problem */
const deviceExpr = id => `(
  $gws := cfg.gateways;
  $d := f.devices[id = ${Q(id)}][0];
  $l := $d.links[gateway in $gws][0];
  $not($exists($d)) ? ${fail(`"Device ${id} does not exist in this tenant."`, Q([`Device ${id}`]))} :
  $d.active != true ? ${fail(`"Device ${id} exists but is not active."`, Q([`Device ${id} active`]))} :
  $not($exists($l)) ? ${fail(`"Device ${id} is not linked to " & $join($gws, " or ") & ($count($d.links) > 0 ? " (it is on " & $join([$d.links.gateway], ", ") & ")" : "") & "."`, Q(['Gateway link']))} :
  $l.statusOk = false ? ${warn(`"Device ${id} is on " & $l.gateway & ", which reports: " & $string($l.statusMessage)`)} :
  ${pass(`"Device ${id} is on " & $l.gateway & ($type($l.statusMessage) = "string" ? " (" & $l.statusMessage & ")" : "") & "."`)}
)`;

/* a simulator package: its marker records exist (devices, flows, screens); the installed version when the platform lists it */
const packageExpr = pk => {
  const parts = [];
  if (pk.devices) { parts.push(`${Q(pk.devices)}[$not($ in $devs)]`); }
  if (pk.flows) { parts.push(`${Q(pk.flows)}[$not($ in $fls)]`); }
  if (pk.screens) { parts.push(`${Q(pk.screens)}[$not($ in $scs)]`); }
  const miss = parts.reduce((a, b) => `$append(${a}, ${b})`, '[]');
  return `(
  $devs := [f.devices.id]; $fls := [f.flows.id]; $scs := [f.screens];
  $miss := [${miss}];
  $pkg := f.packages[name = ${Q(pk.name)}][0];
  $count($miss) = 0 ? ${pass(`${Q(pk.name)} & " is installed" & ($exists($pkg) ? " (version " & $pkg.version & ")" : "") & "."`)} :
  ${fail(`${Q(pk.name)} & " is not installed: missing " & $join($miss, ", ") & "."`, '$miss')}
)`;
};

/* a learner flow: exists (id or name), of the right type, deployed; Integration flows also active */
const flowExpr = (name, type) => `(
  $fl := f.flows[id = ${Q(name)} or name = ${Q(name)}][0];
  $not($exists($fl)) ? ${fail(`"There is no data flow named ${name} yet."`, Q([`Data flow ${name}`]))} :
  $not($fl.type = ${Q(type)}) ? ${fail(`"${name} is a " & $string($fl.type) & " flow. It must be a ${type} flow: create it again with type ${type}."`)} :
  $fl.deployed != true ? ${fail(`"${name} exists but has never been deployed. Save it, then Deploy."`)} :
  ${type === 'Integration' ? `$fl.active != true ? ${fail(`"${name} is deployed but not active. Switch Active on."`)} :` : ''}
  ${pass(`"${name} is deployed" & ($fl.active = true ? " and active." : ".")`)}
)`;

/* evidence rows the learner's flow recorded (newest first) */
const ev = (course, kind) => `f.evidence[course = ${Q(course)} and kind = ${Q(kind)}]`;

/* ---------------------------------------------------------------------------------------------- the checks */

const D = {};
const def = (id, o) => { if (D[id]) { throw new Error('duplicate check ' + id); } D[id] = { id, kind: 'auto', ...o }; };

def('self.read', { kind: 'attest', title: 'Read this page', attest: 'Read the page, then mark it as done.', fix: 'Mark it as done when you have read it.' });

/* gateway */
def('gateway.registered', { title: `Gateway ${cfg.gateway} is registered`, fix: `Pair the gateway with this tenant and name it exactly ${cfg.gateway} (Device Gateways). The simulator packages bind their devices to that id.`,
  expr: `( $g := f.gateways[id = ${Q(cfg.gateway)}][0]; $exists($g) ? ${pass(`"Gateway ${cfg.gateway} is registered (version " & $string($g.version) & ")."`)} : ${fail(`"No device gateway with id ${cfg.gateway}."`, Q([`Device gateway ${cfg.gateway}`]))} )` });
def('gateway.online', { title: `Gateway ${cfg.gateway} is online`, fix: `Start the gateway container (docker compose --profile gateway up -d in docker/, or the installer's gateway) and wait a minute. In Device Gateways, ${cfg.gateway} should show a recent status.`,
  expr: `(
  $g := f.gateways[id = ${Q(cfg.gateway)}][0];
  $age := $type($g.statusLastUpdatedAt) = "string" ? $round((now - $toMillis($g.statusLastUpdatedAt)) / 1000) : null;
  $max := $max([cfg.maxAge, 3 * ($type($g.statusSyncIntervalSeconds) = "number" ? $g.statusSyncIntervalSeconds : 0)]);
  $not($exists($g)) ? ${fail(`"No device gateway with id ${cfg.gateway}."`, Q([`Device gateway ${cfg.gateway}`]))} :
  $g.socketActive = true ? ${pass(`"Gateway ${cfg.gateway} is connected (live socket)."`)} :
  $g.statusOk = true and $type($age) = "number" and $age <= $max ? ${pass(`"Gateway ${cfg.gateway} reported OK " & $string($age) & " s ago."`)} :
  $g.statusOk = false ? ${fail(`"Gateway ${cfg.gateway} reports a problem: " & $string($g.statusMessage)`)} :
  ${fail(`"Gateway ${cfg.gateway} has not reported " & ($type($age) = "number" ? "for " & $string($round($age / 60)) & " min" : "yet") & ". It is offline or not paired."`)}
)` });

/* simulator packages and their devices */
for (const pk of cfg.simPackages) {
  def(`pkg.${pk.key}`, { title: `${pk.name} package installed`, fix: `Install the ${pk.name} package (Fuuz Packages, Manual Installation, drop the .fuuz file). Its build lives in ${pk.source}.`, expr: packageExpr(pk) });
  for (const dv of pk.devices || []) {
    def(`device.${pk.key}`, { title: `Device ${dv} on the gateway`, fix: `Install ${pk.name}, which creates ${dv} on ${cfg.gateway}. If the device exists but is not linked, open it in Devices and add the gateway ${cfg.gateway}. Then start the simulator (${pk.sim}).`, expr: deviceExpr(dv) });
  }
}

/* ---------------------------------------------------------------------------------------------- 1 labels */
def('labels.printerRunning', { kind: 'attest', title: 'Printer simulator running', attest: `Open ${cfg.simPackages.find(x => x.key === 'labels').ui} on the PC that runs the simulators. The printer drawing shows "READY".`, fix: 'Start it: docker compose -f apps/zpl-printer/docker-compose.yml up -d --build (from sims/).' });
def('labels.driver', { kind: 'auto', title: 'TCP Printer driver on the gateway', fix: `Add the TCP Printer driver (tcpPrinter) to ${cfg.gateway}: open the gateway in Device Gateways and install the driver, or ask your Fuuz administrator. Then restart the gateway container.`,
  expr: `(
  $has := "tcpPrinter" in f.drivers;
  $d := ${PRINTER};
  $l := $d.links[0];
  $pr := p.printer;
  $not($has) ? ${fail('"This tenant offers no TCP Printer driver (tcpPrinter)."', Q(['Driver tcpPrinter']))} :
  $pr.ok = true ? ${pass(`"The TCP Printer driver answers through the gateway (printerStatus on " & $d.name & ")."`)} :
  $pr.ran = true and $contains($lowercase($string($pr.error)), "driver") ? ${fail(`"The gateway has no TCP Printer driver: " & $string($pr.error)`)} :
  $pr.ran = true ? ${warn(`"printerStatus on " & $d.name & " failed: " & $string($pr.error) & ". Check the printer simulator is running and the device configuration."`)} :
  $l.statusOk = false and $contains($lowercase($string($l.statusMessage)), "driver") ? ${fail(`"The gateway cannot load the driver: " & $string($l.statusMessage)`)} :
  ${warn(`"The tenant offers the TCP Printer driver. Whether ${cfg.gateway} has it installed shows once the printer device ${P.name} exists (step 4)."`)}
)` });
def('labels.printerDevice', { title: `Printer device ${P.name}`, fix: `Create the device exactly as the Name it exactly table says: name ${P.name}, driver TCP Printer, host ${P.host}, port ${P.port}, then add the gateway ${cfg.gateway} on its Connected Gateways tab.`,
  expr: `(
  $d := ${PRINTER};
  $c := $d.configuration;
  $issues := [
    $not($d.deviceDriverId = ${Q(P.driver)}) ? "its driver is " & $string($d.deviceDriverId) & ", not TCP Printer (${P.driver})" : null,
    $not($c.host = ${Q(P.host)}) ? "configuration host is " & $string($c.host) & ", not ${P.host}" : null,
    $not($number($string($c.port)) = ${P.port}) ? "configuration port is " & $string($c.port) & ", not ${P.port}" : null,
    $not(${Q(cfg.gateway)} in $d.links.gateway) ? "it is not linked to ${cfg.gateway} (Connected Gateways tab)" : null,
    $d.active != true ? "it is not active" : null
  ][$type($) = "string"];
  $not($exists($d)) ? ${fail(`"There is no device named ${P.name} yet."`, Q([`Device ${P.name}`]))} :
  $count($issues) > 0 ? ${fail(`"Device ${P.name}: " & $join($issues, "; ") & "."`)} :
  ${pass(`"Device ${P.name} is a TCP Printer on ${cfg.gateway} at ${P.host}:${P.port}."`)}
)` });
def('labels.samples', { title: 'Sample label formats loaded', fix: 'Open Label Designs and click Load sample formats.',
  expr: `( $exists(f.designs[id = ${Q(P.design)}]) ? ${pass(`"The sample formats are loaded (${P.design} is there)."`)} : ${fail(`"Label design ${P.design} does not exist."`, Q([P.design]))} )` });
def('labels.designPrinter', { title: 'Milk case label prints on your printer', fix: `Open ${P.design} in Label Designs, Mapping tab: pick the printer ${P.name}, then Save.`,
  expr: `( $d := f.designs[id = ${Q(P.design)}][0];
  $pr := ${PRINTER};
  $not($exists($d)) ? ${fail(`"Label design ${P.design} does not exist."`)} :
  $not($exists($pr)) ? ${fail(`"Create the printer device ${P.name} first (step 4)."`)} :
  $d.printerDeviceId = $pr.id ? ${pass(`"${P.design} prints on ${P.name}."`)} :
  ${fail(`"${P.design} prints on " & ($type($d.printerDeviceId) = "string" ? $d.printerDeviceId : "no printer") & ", not ${P.name} (" & $pr.id & ")."`)} )` });
def('labels.printed', { title: 'A label printed on the printer', fix: `In Label Designs, select ${P.design}, click Print now with the printer ${P.name}. If it reports an error, check the driver (step 3) and the printer simulator.`,
  expr: `( $pid := ${PRINTER}.id;
  $r := f.renders[$exists($pid) and printerDeviceId = $pid];
  $ok := $r[printed = true][0];
  $bad := $r[printed != true][0];
  $exists($ok) ? ${pass(`"Label " & $ok.designId & " printed on ${P.name} at " & $ok.createdAt & "."`)} :
  $exists($bad) ? ${fail(`"The last label for ${P.name} did not print: " & $string($bad.printError)`)} :
  ${fail(`"No label has been sent to ${P.name} yet."`)} )` });
def('labels.signalFlow', { title: `Integration flow ${P.signalFlow} active`, fix: `Open Data Flows, find ${P.signalFlow}, switch Active on and deploy it.`,
  expr: `( $fl := f.flows[id = ${Q(P.signalFlow)}][0];
  $not($exists($fl)) ? ${fail(`"Flow ${P.signalFlow} is missing: install Plant Sim Labels."`)} :
  $fl.active = true and $fl.deployed = true ? ${pass(`"${P.signalFlow} is active."`)} :
  ${fail(`"${P.signalFlow} is installed but not active."`)} )` });
def('labels.signalPrinted', { title: 'The filler printed a case label by itself', fix: `Keep the Food Plant filler running (it counts bottles). Every 12 bottles a label prints. Check ${P.signalFlow} is active and ${S.fillerCount} receives values in Event Explorer.`,
  expr: `( $r := f.renders[source = "signal" and designId = ${Q(P.design)}];
  $ok := $r[printed = true][0];
  $exists($ok) ? ${pass(`"The filler printed a case label at " & $ok.createdAt & "."`)} :
  $exists($r[0]) ? ${fail(`"The filler signal produced a label that did not print: " & $string($r[0].printError)`)} :
  ${fail('"No label from the filler signal yet."')} )` });
def('labels.prereqs', { kind: 'all', title: 'Prerequisites: print a label', members: ['gateway.online', 'pkg.labels', 'pkg.foodPlant', 'device.foodPlant', 'labels.printerRunning'], fix: 'Fix each item that does not pass.' });
def('labels.all', { kind: 'all', title: 'Print a label: everything works', members: ['labels.printerDevice', 'labels.driver', 'labels.designPrinter', 'labels.printed', 'labels.signalFlow', 'labels.signalPrinted'], fix: 'Go back to the step of each item that does not pass.' });

/* ---------------------------------------------------------------------------------------------- 2 OEE */
def('oee.explored', { kind: 'attest', title: 'You found the MIX01 OEE inputs', attest: 'In the MES simulator (http://localhost:7012, Tags) you found the WC-MIX01 nodes Availability, Performance, Quality and OEE.', fix: 'Open the MES simulator and filter the tags on MIX01.' });
def('oee.flow', { title: 'Flow bootcampOeeCalculator', fix: 'Create the System flow bootcampOeeCalculator as the step shows, save and deploy it.', expr: flowExpr('bootcampOeeCalculator', 'System') });
def('oee.firstResult', { title: 'The flow recorded an OEE result', fix: 'Run bootcampOeeCalculator once from the flow designer. Its last node must be Execute Flow bootcampRecord with course "oee" and kind "oeeResult".',
  expr: `( $e := ${ev('oee', 'oeeResult')};
  $good := $e[$type(data.oee) = "number" and data.oee >= 0 and data.oee <= 1.5][0];
  $exists($good) ? ${pass(`"OEE " & $string($round($good.data.oee * 100, 1)) & " % (A " & $string($round($good.data.availability * 100, 1)) & ", P " & $string($round($good.data.performance * 100, 1)) & ", Q " & $string($round($good.data.quality * 100, 1)) & ")."`)} :
  $exists($e[0]) ? ${fail('"An OEE result was recorded but data.oee is not a ratio between 0 and 1.5: " & $string($e[0].data)')} :
  ${fail('"No OEE result recorded yet."')} )` });
def('oee.schedule', { title: 'Schedule bootcampOeeEveryMinute', fix: 'Create the data flow schedule bootcampOeeEveryMinute for bootcampOeeCalculator with a frequency of every 1 minute, and switch it Active.',
  expr: `( $fl := f.flows[id = "bootcampOeeCalculator" or name = "bootcampOeeCalculator"][0];
  $s := $fl.schedules[active = true];
  $not($exists($fl)) ? ${fail('"Create the flow bootcampOeeCalculator first."')} :
  $exists($s[name = "bootcampOeeEveryMinute"]) ? ${pass('"bootcampOeeEveryMinute runs bootcampOeeCalculator."')} :
  $exists($s[0]) ? ${warn('"bootcampOeeCalculator has an active schedule named " & $s[0].name & ", not bootcampOeeEveryMinute."')} :
  ${fail('"bootcampOeeCalculator has no active schedule."')} )` });
def('oee.matches', { title: 'Your OEE agrees with the MES', fix: 'Divide each MES percentage by 100 before you multiply: oee = (Availability / 100) x (Performance / 100) x (Quality / 100). The MES publishes OEE in percent, yours is a ratio; record the MES OEE unchanged as mesOee.',
  expr: `( $r := ${ev('oee', 'oeeResult')}[$type(data.oee) = "number" and $type(data.mesOee) = "number"][0];
  $diff := $exists($r) ? $abs($r.data.oee * 100 - $r.data.mesOee) : null;
  $not($exists($r)) ? ${fail('"No result with both oee and mesOee recorded yet."')} :
  $diff <= 2 ? ${pass('"Yours " & $string($round($r.data.oee * 100, 1)) & " %, the MES " & $string($round($r.data.mesOee, 1)) & " %."')} :
  $diff <= 10 ? ${warn('"Yours " & $string($round($r.data.oee * 100, 1)) & " %, the MES " & $string($round($r.data.mesOee, 1)) & " %: close, but more than 2 points apart. Check you divided each percentage by 100 and read all four nodes in one call."')} :
  ${fail('"Yours " & $string($round($r.data.oee * 100, 1)) & " %, the MES " & $string($round($r.data.mesOee, 1)) & " %."')} )` });
def('oee.running', { title: 'OEE is calculated every minute', fix: 'Check that bootcampOeeEveryMinute is active and that the flow does not fail (flow logs).',
  expr: `( $since := now - 600000; $e := ${ev('oee', 'oeeResult')}[receivedAt >= $since];
  $count($e) >= 3 ? ${pass('$string($count($e)) & " results in the last 10 minutes."')} :
  ${fail('"Only " & $string($count($e)) & " results in the last 10 minutes; at least 3 expected."')} )` });
def('oee.prereqs', { kind: 'all', title: 'Prerequisites: OEE', members: ['gateway.online', 'pkg.mes', 'device.mes'], fix: 'Fix each item that does not pass.' });
def('oee.all', { kind: 'all', title: 'OEE: everything works', members: ['oee.flow', 'oee.firstResult', 'oee.schedule', 'oee.matches', 'oee.running'], fix: 'Go back to the step of each item that does not pass.' });

/* ---------------------------------------------------------------------------------------------- 3 ERP */
const probeOk = (id, label) => `( $r := p.${id};
  $r.ok = true ? ${pass(`"${label} answers (HTTP " & $string($r.status) & ")."`)} :
  $r.ran = true ? ${fail(`"${label} does not answer through the gateway: " & $string($exists($r.error) ? $r.error : "HTTP " & $string($r.status))`)} :
  ${warn(`"${label} was not asked: its device does not exist yet or the gateway could not be reached."`)} )`;
def('erp.reachable', { title: 'SAP S/4HANA simulator answers', fix: 'Start the simulator (docker compose -f apps/sap-s4hana/docker-compose.yml up -d from sims/) and check device simsSapS4 has the right base URL and Authorization header.', expr: probeOk('sapS4', 'SAP S/4HANA') });
def('erp.suite', { kind: 'attest', title: 'The sample suite passes', attest: 'Run simsSapS4SampleSuite from the flow designer with an empty payload: passed 14, failed 0.', fix: 'If cases fail, restart the S/4HANA simulator (it resets its data) and run the suite again.' });
def('erp.pullFlow', { title: 'Flow bootcampErpPullOrders', fix: 'Create the System flow bootcampErpPullOrders as the step shows, save and deploy it.', expr: flowExpr('bootcampErpPullOrders', 'System') });
def('erp.pulled', { title: 'Orders pulled from SAP', fix: 'Run bootcampErpPullOrders once. It must end with Execute Flow bootcampRecord, course "erp", kind "erpPull", data { count, orders }.',
  expr: `( $e := ${ev('erp', 'erpPull')}[ok = true and data.count > 0][0];
  $exists($e) ? ${pass('"Pulled " & $string($e.data.count) & " released orders (first: " & $string($e.data.orders[0].order) & ")."')} :
  $exists(${ev('erp', 'erpPull')}[0]) ? ${fail('"A pull was recorded but with no orders or ok false."')} :
  ${fail('"No pull recorded yet."')} )` });
def('erp.pushFlow', { title: 'Flow bootcampErpPushConfirmation', fix: 'Create the System flow bootcampErpPushConfirmation as the step shows, save and deploy it.', expr: flowExpr('bootcampErpPushConfirmation', 'System') });
def('erp.pushed', { title: 'A confirmation posted to SAP', fix: 'Run bootcampErpPushConfirmation with { "order": "1000003", "operation": "0010", "yield": 5 }. It must record kind "erpPush" with the answer of simsSapS4Confirm as data.',
  expr: `( $e := ${ev('erp', 'erpPush')}[ok = true and $type(data.confirmation) = "string"][0];
  $exists($e) ? ${pass('"SAP confirmation " & $e.data.confirmation & " (counter " & $string($e.data.counter) & ") on order " & $string($e.data.order) & "."')} :
  ${fail('"No successful confirmation recorded yet."')} )` });
def('erp.negative', { title: 'An SAP error is handled', fix: 'Run bootcampErpPushConfirmation with { "order": "9999999", "operation": "0010", "yield": 1 }. The flow must still record kind "erpPush", with ok false and the SAP error in data.',
  expr: `( $e := ${ev('erp', 'erpPush')}[ok = false][0];
  $exists($e) ? ${pass('"SAP refused it and your flow recorded why: " & $substring($string($exists($e.data.error.message) ? $e.data.error.message : $e.data.error), 0, 160)')} :
  ${fail('"No failed confirmation recorded yet."')} )` });
def('erp.prereqs', { kind: 'all', title: 'Prerequisites: ERP', members: ['gateway.online', 'pkg.sapS4', 'device.sapS4', 'erp.reachable'], fix: 'Fix each item that does not pass.' });
def('erp.all', { kind: 'all', title: 'ERP push and pull: everything works', members: ['erp.pullFlow', 'erp.pulled', 'erp.pushFlow', 'erp.pushed', 'erp.negative'], fix: 'Go back to the step of each item that does not pass.' });

/* ---------------------------------------------------------------------------------------------- 4 historian */
def('historian.reachable', { title: 'Historian answers', fix: 'Start it (docker compose -f apps/historian/docker-compose.yml up -d --build from sims/) and check device simsHistorian: base URL http://172.30.0.124:9000 and the Authorization header.', expr: probeOk('historian', 'The historian (QuestDB)') });
def('historian.explored', { kind: 'attest', title: 'You read the tag catalog', attest: 'You ran simsHistorianTags with { "site": "BARDSTOWN" } and simsHistorianLatest with { "site": "DETROIT" } and saw tags and values.', fix: 'Open Data Flows, open simsHistorianTags, and run it with the payload from the step.' });
def('historian.readFlow', { title: 'Flow bootcampHistorianTrend', fix: 'Create the System flow bootcampHistorianTrend as the step shows, save and deploy it.', expr: flowExpr('bootcampHistorianTrend', 'System') });
def('historian.read', { title: 'History read from the historian', fix: 'Run bootcampHistorianTrend. It must record kind "historianRead" with data { tag, count, min, max }.',
  expr: `( $e := ${ev('historian', 'historianRead')}[ok = true and data.count > 0][0];
  $exists($e) ? ${pass('"Read " & $string($e.data.count) & " points of " & $string($e.data.tag) & " (" & $string($e.data.min) & " to " & $string($e.data.max) & ")."')} :
  ${fail('"No history read recorded yet."')} )` });
def('historian.writeFlow', { title: 'Flow bootcampHistorianWriteback', fix: 'Create the Integration flow bootcampHistorianWriteback on the subscription ' + S.foodSiloLevel + ', deploy it and switch it Active.', expr: flowExpr('bootcampHistorianWriteback', 'Integration') });
def('historian.written', { title: 'Fuuz wrote values into the historian', fix: 'Check bootcampHistorianWriteback is active and that its Execute Flow node calls simsHistorianWrite with site DETROIT and tag SILO01.LevelFromFuuz. Look at its flow logs for errors.',
  expr: `( $r := p.historianWritten;
  $b := $type($r.body) = "string" and $substring($trim($r.body), 0, 1) = "{" ? $eval($r.body) : $r.body;
  $n := $b.dataset[0][0];
  $r.ok = true and $type($n) = "number" and $n > 0 ? ${pass('"The historian holds " & $string($n) & " values of SILO01.LevelFromFuuz written by Fuuz (last " & $string($b.dataset[0][1]) & ")."')} :
  $r.ok = true ? ${fail('"The historian has no SILO01.LevelFromFuuz values from Fuuz yet."')} :
  ${warn('"Could not ask the historian: " & $string($exists($r.error) ? $r.error : "device simsHistorian missing")')} )` });
def('historian.prereqs', { kind: 'all', title: 'Prerequisites: historian', members: ['gateway.online', 'pkg.historian', 'device.historian', 'historian.reachable', 'pkg.foodPlant'], fix: 'Fix each item that does not pass.' });
def('historian.all', { kind: 'all', title: 'Historian: everything works', members: ['historian.readFlow', 'historian.read', 'historian.writeFlow', 'historian.written'], fix: 'Go back to the step of each item that does not pass.' });

/* ---------------------------------------------------------------------------------------------- 5 controller */
def('controller.reachable', { title: 'ControlLogix answers', fix: 'Start the simulator (docker compose -f apps/enip-logix/docker-compose.yml up -d --build from sims/). The device simsLogixL83e reads the PLC at 172.30.0.31, slot 0.',
  expr: `( $r := p.logix;
  $r.ok = true ? ${pass('"The PLC answers plcStatus through the gateway."')} :
  $r.ran = true ? ${fail('"plcStatus failed: " & $string($r.error)')} :
  ${warn('"The PLC was not asked: device simsLogixL83e does not exist yet."')} )` });
def('controller.explored', { kind: 'attest', title: 'You found the line tags', attest: 'In the ControlLogix simulator (http://localhost:7031, Tags) you found Line.Speed, Line.SpeedSP, Line.State, AlarmCode and HMI_Reset.', fix: 'Open the simulator and filter the tags on Line.' });
def('controller.readFlow', { title: 'Flow bootcampPlcRead', fix: 'Create the System flow bootcampPlcRead as the step shows, save and deploy it.', expr: flowExpr('bootcampPlcRead', 'System') });
def('controller.read', { title: 'Tags read from the PLC', fix: 'Run bootcampPlcRead. It must record kind "plcRead" with data { speed, speedSetpoint, state, alarmCode }.',
  expr: `( $e := ${ev('controller', 'plcRead')}[ok = true and $type(data.speedSetpoint) = "number"][0];
  $exists($e) ? ${pass('"Line speed " & $string($e.data.speed) & " of " & $string($e.data.speedSetpoint) & " bpm, state " & $string($e.data.state) & ", alarm " & $string($e.data.alarmCode) & "."')} :
  ${fail('"No PLC read recorded yet."')} )` });
def('controller.writeFlow', { title: 'Flow bootcampPlcWriteSetpoint', fix: 'Create the System flow bootcampPlcWriteSetpoint as the step shows, save and deploy it.', expr: flowExpr('bootcampPlcWriteSetpoint', 'System') });
def('controller.wrote', { title: 'Set point written and read back', fix: 'Run bootcampPlcWriteSetpoint with { "speed": 300 }. It must write Line.SpeedSP, read it back and record kind "plcWrite" with data { requested, readBack }.',
  expr: `( $e := ${ev('controller', 'plcWrite')}[ok = true and $type(data.requested) = "number" and $type(data.readBack) = "number" and data.requested != 240][0];
  $exists($e) and $abs($e.data.requested - $e.data.readBack) < 0.5 ? ${pass('"Wrote " & $string($e.data.requested) & " bpm; the PLC reads back " & $string($e.data.readBack) & "."')} :
  $exists($e) ? ${fail('"Wrote " & $string($e.data.requested) & " but the PLC reads back " & $string($e.data.readBack) & "."')} :
  ${fail('"No set point write (other than 240) recorded yet."')} )` });
def('controller.reset', { title: 'Alarm reset from Fuuz', fix: 'Raise Infeed conveyor jam in the simulator (Alarms), then run bootcampPlcResetAlarms. It must record kind "plcReset" with data { before, after }: before 120, after 0.',
  expr: `( $e := ${ev('controller', 'plcReset')}[$type(data.before) = "number"];
  $ok := $e[data.before != 0 and data.after = 0][0];
  $exists($ok) ? ${pass('"AlarmCode " & $string($ok.data.before) & " was reset to 0 from Fuuz."')} :
  $exists($e[data.before = 0][0]) ? ${fail('"Your reset ran while no alarm was active (before = 0). Raise the alarm in the simulator first."')} :
  $exists($e[0]) ? ${fail('"The alarm was still active after the reset (after = " & $string($e[0].data.after) & "). A safety alarm (E-stop, guard door) cannot be reset remotely."')} :
  ${fail('"No alarm reset recorded yet."')} )` });
def('controller.restored', { title: 'Set point back to 240', fix: 'Run bootcampPlcWriteSetpoint with { "speed": 240 }.',
  expr: `( $e := ${ev('controller', 'plcWrite')}[ok = true][0];
  $exists($e) and $e.data.requested = 240 and $abs($e.data.readBack - 240) < 0.5 ? ${pass('"The line runs at its normal set point, 240 bpm."')} :
  ${fail('"The last set point you wrote is " & $string($e.data.requested) & ", not 240."')} )` });
def('controller.prereqs', { kind: 'all', title: 'Prerequisites: two-way controller', members: ['gateway.online', 'pkg.logix', 'device.logix', 'controller.reachable'], fix: 'Fix each item that does not pass.' });
def('controller.all', { kind: 'all', title: 'Two-way controller: everything works', members: ['controller.readFlow', 'controller.read', 'controller.writeFlow', 'controller.wrote', 'controller.reset', 'controller.restored'], fix: 'Go back to the step of each item that does not pass.' });

/* ---------------------------------------------------------------------------------------------- 6 mapping */
const MAP = 'bootcampPostingToProductionRecord';
def('mapping.sample', { kind: 'attest', title: 'You captured a PostProduction message', attest: `In Event Explorer you watched ${S.mqttUns} and found a message whose topic ends in /PostProduction.`, fix: 'Open Event Explorer, pick the subscription and wait for a PostProduction message (one every few minutes per cell).' });
def('mapping.created', { title: `Data mapping ${MAP}`, fix: `Create the data mapping ${MAP} in Data Mappings with the input and output schemas from the step.`,
  expr: `( $m := f.mappings[id = ${Q(MAP)} or name = ${Q(MAP)}][0];
  $exists($m) ? ${pass(`"Data mapping ${MAP} exists."`)} : ${fail(`"There is no data mapping named ${MAP} yet."`, Q([`Data mapping ${MAP}`]))} )` });
def('mapping.deployed', { title: 'Mapping tested and deployed', fix: `Add the test case asmZeroOneSample to ${MAP}, run it, then deploy the mapping.`,
  expr: `( $m := f.mappings[id = ${Q(MAP)} or name = ${Q(MAP)}][0];
  $not($exists($m)) ? ${fail('"Create the data mapping first."')} :
  $m.deployed != true ? ${fail(`"${MAP} is not deployed."`)} :
  $m.testCases < 1 ? ${warn(`"${MAP} is deployed but has no test case."`)} :
  ${pass(`"${MAP} is deployed with " & $string($m.testCases) & " test case(s)."`)} )` });
def('mapping.flow', { title: 'Flow bootcampPostingMapper', fix: `Create the Integration flow bootcampPostingMapper on ${S.mqttUns}, deploy it and switch it Active.`, expr: flowExpr('bootcampPostingMapper', 'Integration') });
def('mapping.mapped', { title: 'Postings mapped to production records', fix: 'Wait for a PostProduction message (watch Event Explorer). The flow must record kind "mapped" with the mapping output as data.',
  expr: `( $e := ${ev('mapping', 'mapped')}[0];
  $d := $e.data;
  $issues := [
    $type($d.workOrder) = "string" ? null : "workOrder (text)",
    $type($d.partNumber) = "string" ? null : "partNumber (text)",
    $type($d.quantity) = "number" ? null : "quantity (a number)",
    $type($d.station) = "string" ? null : "station (text)",
    $type($d.postedAt) = "string" ? null : "postedAt (date-time text)",
    $d.site = "DETROIT" ? null : "site (DETROIT)"
  ][$type($) = "string"];
  $not($exists($e)) ? ${fail('"No mapped posting recorded yet."')} :
  $count($issues) > 0 ? ${fail('"The last mapped record lacks or has the wrong type for: " & $join($issues, ", ") & "."')} :
  ${pass('"Work order " & $d.workOrder & ", " & $string($d.quantity) & " x " & $d.partNumber & " at " & $d.station & "."')} )` });
def('mapping.prereqs', { kind: 'all', title: 'Prerequisites: data mapping', members: ['gateway.online', 'pkg.mqtt', 'device.mqtt'], fix: 'Fix each item that does not pass.' });
def('mapping.all', { kind: 'all', title: 'Data mapping: everything works', members: ['mapping.created', 'mapping.deployed', 'mapping.flow', 'mapping.mapped'], fix: 'Go back to the step of each item that does not pass.' });

/* ---------------------------------------------------------------------------------------------- 7 web APIs */
def('webApi.internet', { kind: 'attest', title: 'Fuuz can reach the internet', attest: 'Open https://api.open-meteo.com/v1/forecast?latitude=37.81&longitude=-85.47&current=temperature_2m in a browser: it answers JSON. (Fuuz calls it from the cloud, not from your PC.)', fix: 'If Open-Meteo is down or blocked, do steps 6 to 8 only (the simulator REST API); steps 3 to 5 are then optional.' });
def('webApi.connection', { title: 'Connection bootcampOpenMeteo', fix: 'Create the connection bootcampOpenMeteo with the URL https://api.open-meteo.com and no credentials.',
  expr: `( $c := f.connections[id = "bootcampOpenMeteo" or name = "bootcampOpenMeteo"][0];
  $not($exists($c)) ? ${fail('"There is no connection named bootcampOpenMeteo yet."', Q(['Connection bootcampOpenMeteo']))} :
  $not($contains($string($c.url), "api.open-meteo.com")) ? ${fail('"bootcampOpenMeteo points at " & $string($c.url) & ", not https://api.open-meteo.com."')} :
  $c.active != true ? ${fail('"bootcampOpenMeteo is not active."')} :
  ${pass('"bootcampOpenMeteo points at " & $c.url & "."')} )` });
def('webApi.weatherFlow', { title: 'Flow bootcampWeatherFetch', fix: 'Create the System flow bootcampWeatherFetch as the step shows, save and deploy it.', expr: flowExpr('bootcampWeatherFetch', 'System') });
def('webApi.weather', { title: 'Weather fetched', fix: 'Run bootcampWeatherFetch. It must record kind "webWeather" with data { temperatureC, humidity, observedAt }.',
  expr: `( $e := ${ev('webApi', 'webWeather')}[ok = true and $type(data.temperatureC) = "number"][0];
  $exists($e) ? ${pass('"Bardstown: " & $string($e.data.temperatureC) & " °C, " & $string($e.data.humidity) & " % RH at " & $string($e.data.observedAt) & "."')} :
  ${fail('"No weather recorded yet."')} )` });
def('webApi.device', { title: `Device ${REST.deviceName}`, fix: `Create the HTTP Client device ${REST.deviceName}, base URL http://172.30.0.12:8080, then add the gateway ${cfg.gateway} on its Connected Gateways tab.`,
  expr: `( $d := ${learnerDevice(REST.device, REST.deviceName)};
  $not($exists($d)) ? ${fail(`"There is no device named ${REST.deviceName} yet."`, Q([`Device ${REST.deviceName}`]))} :
  $not($d.deviceDriverId = "HTTPClient") ? ${fail('$d.name & " uses the driver " & $string($d.deviceDriverId) & ", not HTTP Client."')} :
  $not($contains($string($d.configuration.baseUrl), "172.30.0.12:8080")) ? ${fail('$d.name & " has base URL " & $string($d.configuration.baseUrl) & ", not http://172.30.0.12:8080."')} :
  $not(${Q(cfg.gateway)} in $d.links.gateway) ? ${fail(`$d.name & " is not linked to ${cfg.gateway} (Connected Gateways tab)."`)} :
  p.mesRest.ran = true and p.mesRest.ok != true ? ${warn('$d.name & " exists, but GET /api/health failed: " & $string($exists(p.mesRest.error) ? p.mesRest.error : "HTTP " & $string(p.mesRest.status))')} :
  ${pass('$d.name & " is an HTTP Client on the gateway" & (p.mesRest.ok = true ? " and the MES simulator answers." : ".")')} )` });
def('webApi.simFlow', { title: 'Flow bootcampMesStatusFetch', fix: 'Create the System flow bootcampMesStatusFetch as the step shows, save and deploy it.', expr: flowExpr('bootcampMesStatusFetch', 'System') });
def('webApi.simStatus', { title: 'MES status fetched over REST', fix: 'Run bootcampMesStatusFetch. It must record kind "webSim" with data { state, running, uptimeS }.',
  expr: `( $e := ${ev('webApi', 'webSim')}[ok = true and $type(data.state) = "string"][0];
  $exists($e) ? ${pass('"The MES simulator is " & $e.data.state & " (up " & $string($e.data.uptimeS) & " s)."')} :
  ${fail('"No MES status recorded yet."')} )` });
def('webApi.prereqs', { kind: 'all', title: 'Prerequisites: web APIs', members: ['gateway.online', 'pkg.mes', 'device.mes', 'webApi.internet'], optional: ['webApi.internet'], fix: 'Fix each item that does not pass.' });
def('webApi.all', { kind: 'all', title: 'Web APIs: everything works', members: ['webApi.connection', 'webApi.weatherFlow', 'webApi.weather', 'webApi.device', 'webApi.simFlow', 'webApi.simStatus'], optional: ['webApi.connection', 'webApi.weatherFlow', 'webApi.weather'], fix: 'Go back to the step of each item that does not pass. Without internet, the Open-Meteo items are optional.' });

/* ---------------------------------------------------------------------------------------------- 8 notifications */
def('notify.channel', { title: 'Channel bootcampCheeseAlarms', fix: 'Create the notification channel with id bootcampCheeseAlarms and name Bootcamp Cheese Plant Alarms.',
  expr: `( $c := f.channels[id = "bootcampCheeseAlarms" or name = "Bootcamp Cheese Plant Alarms"][0];
  $exists($c) ? ${pass('"Channel " & $c.name & " exists."')} : ${fail('"There is no notification channel bootcampCheeseAlarms yet."', Q(['Notification channel bootcampCheeseAlarms']))} )` });
def('notify.recipient', { title: 'You receive the channel', fix: 'Create a recipient for yourself and add it to the channel bootcampCheeseAlarms.',
  expr: `( $c := f.channels[id = "bootcampCheeseAlarms" or name = "Bootcamp Cheese Plant Alarms"][0];
  $not($exists($c)) ? ${fail('"Create the channel first."')} :
  $c.recipients > 0 ? ${pass('$string($c.recipients) & " recipient(s) on the channel."')} : ${fail('"The channel has no recipients."')} )` });
def('notify.flow', { title: 'Flow bootcampAlarmNotifier', fix: `Create the Integration flow bootcampAlarmNotifier on ${S.cheeseAlarmText}, deploy it and switch it Active.`, expr: flowExpr('bootcampAlarmNotifier', 'Integration') });
def('notify.sent', { title: 'An alarm notification was sent', fix: 'Raise Receiving pump fault in the cheese plant simulator (Alarms). The flow must send the notification and record kind "alarmNotified" with data { alarm, active: true }.',
  expr: `( $e := ${ev('notify', 'alarmNotified')}[data.active = true][0];
  $exists($e) ? ${pass('"Notified: " & $string($e.data.alarm) & " at " & $fromMillis($e.receivedAt) & "."')} : ${fail('"No alarm notification recorded yet."')} )` });
def('notify.cleared', { title: 'The all-clear was sent', fix: 'Clear the alarm in the simulator. The flow must notify again and record kind "alarmNotified" with data { active: false }.',
  expr: `( $on := ${ev('notify', 'alarmNotified')}[data.active = true][0];
  $off := ${ev('notify', 'alarmNotified')}[data.active = false and receivedAt > $on.receivedAt][0];
  $not($exists($on)) ? ${fail('"Raise an alarm first."')} :
  $exists($off) ? ${pass('"The all-clear went out " & $string($round(($off.receivedAt - $on.receivedAt) / 1000)) & " s after the alarm."')} :
  ${fail('"No all-clear recorded after the last alarm."')} )` });
def('notify.prereqs', { kind: 'all', title: 'Prerequisites: notifications', members: ['gateway.online', 'pkg.cheese', 'device.cheese'], fix: 'Fix each item that does not pass.' });
def('notify.all', { kind: 'all', title: 'Notifications: everything works', members: ['notify.channel', 'notify.recipient', 'notify.flow', 'notify.sent', 'notify.cleared'], fix: 'Go back to the step of each item that does not pass.' });

/* ---------------------------------------------------------------------------------------------- 9 cut the cord */
const CORD_SUB = 'bootcamp.simsMesOpcua.MesTimeBuffered';
def('cord.netctl', { kind: 'attest', title: 'You can cut the uplink', attest: 'On the PC that runs the gateway, http://localhost:4860/wan answers {"state":"up", ...}.', fix: 'Start the gateway with its netctl sidecar: in docker/, docker compose --profile gateway up -d gateway netctl.' });
def('cord.subscription', { title: `Subscription ${CORD_SUB}`, fix: 'Create the subscription exactly as the Name it exactly table says. Store and forward must be on.',
  expr: `( $s := f.subscriptions[id = ${Q(CORD_SUB)} or name = "bootcampMesTimeBuffered"][0];
  $c := $s.configuration;
  $issues := [
    $s.device = "simsMesOpcua" ? null : "it is on device " & $string($s.device) & ", not simsMesOpcua",
    $c.storeAndForward = true ? null : "store and forward is off",
    "ns=1;s=MES/Info/MesTime" in $c.nodes ? null : "it does not read ns=1;s=MES/Info/MesTime",
    $s.updateFrequencySeconds = 1 ? null : "update frequency is " & $string($s.updateFrequencySeconds) & " s, not 1"
  ][$type($) = "string"];
  $not($exists($s)) ? ${fail(`"There is no subscription ${CORD_SUB} yet."`, Q([`Device subscription ${CORD_SUB}`]))} :
  $count($issues) > 0 ? ${fail(`"${CORD_SUB}: " & $join($issues, "; ") & "."`)} :
  ${pass('"Store and forward is on, one value a second."')} )` });
def('cord.flow', { title: 'Flow bootcampCordRecorder', fix: `Create the Integration flow bootcampCordRecorder on ${CORD_SUB}, deploy it and switch it Active.`, expr: flowExpr('bootcampCordRecorder', 'Integration') });
const TICKS = ev('cord', 'tick');
def('cord.baseline', { title: 'Values arrive every second', fix: 'Check bootcampCordRecorder is active, records kind "tick" with sourceTime set to the MES time, and the gateway is online.',
  expr: `( $since := now - 120000; $t := ${TICKS}[receivedAt >= $since and $type(sourceTime) = "number"];
  $ts := $sort($t.sourceTime);
  $gaps := $count($ts) > 1 ? [$map([1..$count($ts) - 1], function($i) { $ts[$i] - $ts[$i - 1] })] : [];
  $count($t) = 0 ? ${fail('"No ticks in the last 2 minutes."')} :
  $count($t) < 60 ? ${warn('$string($count($t)) & " ticks in the last 2 minutes; about 120 expected. Wait a little and check again."')} :
  $max($gaps) > 3000 ? ${warn('"Values arrive, but with a gap of " & $string($round($max($gaps) / 1000, 1)) & " s."')} :
  ${pass('$string($count($t)) & " ticks in the last 2 minutes, none missing."')} )` });
def('cord.cut', { title: 'You cut the uplink and restored it', fix: 'Click "I cut the uplink" just before you cut it and "I restored the uplink" just after you restore it. Keep it cut for at least 2 minutes.',
  expr: `( $start := $max([${ev('cord', 'cutStart')}.receivedAt]);
  $end := $min([${ev('cord', 'cutEnd')}[receivedAt > $start].receivedAt]);
  $not($exists($start)) ? ${fail('"No cut started yet."')} :
  $not($exists($end)) ? ${fail('"The cut started at " & $fromMillis($start) & " has not been marked as restored."')} :
  ($end - $start) < 60000 ? ${fail('"The cut lasted " & $string($round(($end - $start) / 1000)) & " s. Cut for at least 2 minutes."')} :
  ${pass('"Cut for " & $string($round(($end - $start) / 1000)) & " s."')} )` });
def('cord.noLoss', { title: 'Nothing was lost', fix: 'If values are missing, store and forward was off on the subscription, or the cut was not marked around the outage. Repeat steps 6 and 7.',
  expr: `( $start := $max([${ev('cord', 'cutStart')}.receivedAt]);
  $end := $min([${ev('cord', 'cutEnd')}[receivedAt > $start].receivedAt]);
  $t := ${TICKS}[$type(sourceTime) = "number"];
  $win := $t[sourceTime >= $start - 30000 and sourceTime <= $end + 30000];
  $ts := $sort($distinct($win.sourceTime));
  $in := [$ts[$ >= $start and $ <= $end]];
  $late := [$win[sourceTime >= $start + 5000 and sourceTime <= $end - 5000 and receivedAt >= $end - 2000]];
  $gaps := $count($ts) > 1 ? [$map([1..$count($ts) - 1], function($i) { { "gap": $ts[$i] - $ts[$i - 1], "at": $ts[$i - 1] } })] : [];
  $big := $gaps[gap > 3000];
  $not($exists($start)) or $not($exists($end)) ? ${fail('"Mark the cut first (steps 6 and 7)."')} :
  $count($in) = 0 ? ${fail('"No value from inside the cut arrived. Store and forward was off, or the recorder was not running."')} :
  $count($big) > 0 ? ${fail('"Values were lost: " & $string($count($big)) & " gap(s), the largest " & $string($round($max($big.gap) / 1000, 1)) & " s after " & $fromMillis($big[0].at) & "."')} :
  $count($late) = 0 ? ${warn('"Every second is there, but none arrived late: the uplink was probably not cut. Check the gateway showed offline."')} :
  ${pass('$string($count($in)) & " values from the " & $string($round(($end - $start) / 1000)) & " s cut, no gap over 3 s; " & $string($count($late)) & " arrived after you restored the link."')} )` });
def('cord.prereqs', { kind: 'all', title: 'Prerequisites: cut the cord', members: ['gateway.online', 'pkg.mes', 'device.mes', 'cord.netctl'], fix: 'Fix each item that does not pass.' });
def('cord.all', { kind: 'all', title: 'Cut the cord: everything works', members: ['cord.subscription', 'cord.flow', 'cord.baseline', 'cord.cut', 'cord.noLoss'], fix: 'Go back to the step of each item that does not pass.' });

/* ---------------------------------------------------------------------------------------------- 10 connect Claude */
/* Most of this course happens on the learner's PC (VS Code, the extension, Claude), which Fuuz cannot see: attest.
 * The last step leaves an artifact in the tenant, the saved script bootcampCourseTimes, which a check can read. */
const TIMES = 'bootcampCourseTimes';
def('claude.tools', { kind: 'attest', title: 'VS Code, Claude Code and the Fuuz extension', attest: 'VS Code 1.101 or later, Claude Code, and Fuuz for VS Code (pre-release) are installed; the Fuuz icon shows in the activity bar.', fix: 'Do step 1: install the three, then reload VS Code.' });
def('claude.apiKey', { kind: 'attest', title: 'You have an API key with a policy', attest: 'You have your API key, kept secret, and your API user (App Users, Tenant Access Type apiAccess) has a policy on Attached Policies.', fix: 'Ask your instructor for the key and for the policy on your API user. A key issued before the policy was attached needs replacing.' });
def('claude.connection', { kind: 'attest', title: 'The connection works', attest: 'In the Fuuz view, Test endpoints shows a green MCP badge, MCP Tools shows MCP V2, and the Bootcamp 301 models are listed.', fix: 'Follow If it does not work on step 4: a 401 is the key, an empty connection is the policy.' });
def('claude.registered', { kind: 'attest', title: 'Claude sees the tenant', attest: 'The secrets service runs, and /mcp in Claude Code lists the Fuuz server for bootcamp301Sandbox as connected.', fix: 'Start the secrets service (Fuuz: Start Secrets Service), run Fuuz: Register MCP Server with Claude, and restart Claude.' });
def('claude.firstPrompts', { kind: 'attest', title: 'Claude answered from the tenant', attest: 'Claude named the tenant and its tools, listed the Bootcamp 301 models and the twelve courses, using the Fuuz MCP tools.', fix: 'Ask Claude to use the Fuuz MCP tools; if it has none, go back to step 5.' });
def('claude.progress', { kind: 'attest', title: 'Claude reported your progress and times', attest: 'Claude found your user id by your email and showed your progress per course, your minutes per course next to the estimates, and your failing steps.', fix: 'Name yourself by email first (step 7, prompt 1): Claude works as the API user.' });
def('claude.transform', { title: `Saved script ${TIMES}`, fix: `Ask Claude to create the JSONata saved script ${TIMES}, active, and to deploy it (step 8).`,
  expr: `( $t := f.transforms[id = ${Q(TIMES)} or name = ${Q(TIMES)}][0];
  $not($exists($t)) ? ${fail(`"There is no saved script named ${TIMES} yet."`, Q([`Saved script ${TIMES}`]))} :
  $t.active != true ? ${fail(`"${TIMES} is saved but not active."`)} :
  $t.deployed != true ? ${fail(`"${TIMES} is saved but has never been deployed. Ask Claude to deploy it."`)} :
  ${pass(`"${TIMES} is saved, active and deployed."`)} )` });
def('claude.prereqs', { kind: 'all', title: 'Prerequisites: connect Claude', members: ['claude.tools'], fix: 'Fix each item that does not pass.' });
def('claude.all', { kind: 'all', title: 'Connect Claude: everything works', members: ['claude.apiKey', 'claude.connection', 'claude.registered', 'claude.firstPrompts', 'claude.progress', 'claude.transform'], fix: 'Go back to the step of each item that does not pass.' });

/* ---------------------------------------------------------------------------------------------- 11 enterprise meets plant floor */
/* Claude builds the models and flows over MCP; the checks look at what exists and at what the flows recorded. */
const FLOOR_MODELS = ['BootcampOrderTracker', 'BootcampProductionCount'];
def('floor.models', { title: `Models ${FLOOR_MODELS.join(' and ')}`, fix: `Ask Claude to create and deploy ${FLOOR_MODELS.join(' and ')} in the module Bootcamp 301 (step 2).`,
  expr: `(
  $want := ${Q(FLOOR_MODELS)};
  $have := f.models[name in $want or id in $want];
  $missing := [$want[$not($ in $have.name)]];
  $notDeployed := [$have[deployed != true].name];
  $otherModule := [$have[moduleId != ${Q(cfg.module)}].name];
  $count($missing) > 0 ? ${fail('"Missing data model(s): " & $join($missing, ", ") & "."', '$missing')} :
  $count($notDeployed) > 0 ? ${fail('"Not deployed yet: " & $join($notDeployed, ", ") & ". Ask Claude to deploy them."')} :
  $count($otherModule) > 0 ? ${warn(`$join($otherModule, ", ") & " is not in the module ${cfg.moduleName}."`)} :
  ${pass(`"${FLOOR_MODELS.join(' and ')} are deployed in ${cfg.moduleName}."`)}
)` });
/* a flow Claude built, and what it recorded: the flow check first, so its message says what is missing */
const flowThen = (name, type, rest) => `( $fc := ${flowExpr(name, type)}; $fc.status != "pass" ? $fc : ${rest} )`;
def('floor.pulled', { title: 'Orders pulled from SAP into the tracker', fix: 'Ask Claude to build, save and deploy the System flow bootcampFloorOrderPull, then run it. It must end with Execute Flow bootcampRecord, course "floor", kind "orderPull", data { count, orders }.',
  expr: flowThen('bootcampFloorOrderPull', 'System', `( $e := ${ev('floor', 'orderPull')};
  $ok := $e[ok = true and data.count > 0][0];
  $exists($ok) ? ${pass('"Pulled " & $string($ok.data.count) & " released orders from SAP into BootcampOrderTracker (first: " & $string($ok.data.orders[0]) & ")."')} :
  $exists($e[0]) ? ${fail('"A pull was recorded but with no orders or ok false: " & $string($e[0].data.error)')} :
  ${fail('"No pull recorded yet."')} )`) });
def('floor.started', { title: 'An order is on the line', fix: 'Ask Claude to build and deploy the System flow bootcampFloorOrderStart, then run it with { "order": "<an open order>", "target": 30 }. It must record kind "orderStart" with data { order, target }.',
  expr: flowThen('bootcampFloorOrderStart', 'System', `( $e := ${ev('floor', 'orderStart')}[ok = true and $type(data.order) = "string"][0];
  $exists($e) ? ${pass('"Order " & $e.data.order & " is on the line, target " & $string($e.data.target) & "."')} :
  ${fail('"No order started yet."')} )`) });
def('floor.countFlow', { title: 'Flow bootcampFloorCount', fix: `Ask Claude to build the Integration flow bootcampFloorCount on ${S.fillerCount}, deploy it and switch it active (step 5).`, expr: flowExpr('bootcampFloorCount', 'Integration') });
def('floor.confirmFlow', { title: 'Flow bootcampFloorAutoConfirm', fix: 'Ask Claude to build the Integration flow bootcampFloorAutoConfirm with a Data Changes trigger on BootcampOrderTracker, deploy it and switch it active (step 6).', expr: flowExpr('bootcampFloorAutoConfirm', 'Integration') });
def('floor.confirmed', { title: 'The floor completed an order and SAP confirmed it', fix: 'Keep the filler running until the running order reaches its target. bootcampFloorCount must then record kind "orderComplete" with data { order, produced, target }, and bootcampFloorAutoConfirm must post it with simsSapS4Confirm and record kind "autoConfirm" with data { order, yield, confirmation }.',
  expr: `( $done := ${ev('floor', 'orderComplete')}[$type(data.produced) = "number" and $type(data.target) = "number"][0];
  $e := ${ev('floor', 'autoConfirm')};
  $ok := $e[ok = true and $type(data.confirmation) = "string"][0];
  $not($exists($done)) ? ${fail('"No order completed on the floor yet (no orderComplete recorded by bootcampFloorCount)."')} :
  $done.data.produced < $done.data.target ? ${fail('"Order " & $string($done.data.order) & " was recorded complete at " & $string($done.data.produced) & " of " & $string($done.data.target) & ": the completion test in bootcampFloorCount is wrong."')} :
  $exists($ok) ? ${pass('"SAP confirmation " & $ok.data.confirmation & " for order " & $string($ok.data.order) & " (yield " & $string($ok.data.yield) & "), posted when the floor finished it."')} :
  $exists($e[0]) ? ${fail('"The confirmation failed: " & $substring($string($exists($e[0].data.error.message) ? $e[0].data.error.message : $e[0].data.error), 0, 160)')} :
  ${fail('"No automatic confirmation recorded yet."')} )` });
def('floor.asked', { kind: 'attest', title: 'You asked across ERP and floor', attest: 'You asked Claude the three questions of step 8 and one of your own, and it answered from BootcampOrderTracker and BootcampProductionCount.', fix: 'Ask the questions in step 8.' });
def('floor.prereqs', { kind: 'all', title: 'Prerequisites: enterprise meets plant floor', members: ['gateway.online', 'pkg.sapS4', 'device.sapS4', 'erp.reachable', 'pkg.foodPlant', 'device.foodPlant'], fix: 'Fix each item that does not pass.' });
def('floor.all', { kind: 'all', title: 'Enterprise meets plant floor: everything works', members: ['floor.models', 'floor.pulled', 'floor.started', 'floor.countFlow', 'floor.confirmFlow', 'floor.confirmed', 'floor.asked'], fix: 'Go back to the step of each item that does not pass.' });
/* ---------------------------------------------------------------------------------------------- 12 EDI (extra credit) */
/* a learner data mapping: exists, deployed, has a test case */
const mappingExpr = name => `( $m := f.mappings[id = ${Q(name)} or name = ${Q(name)}][0];
  $not($exists($m)) ? ${fail(`"There is no data mapping named ${name} yet."`, Q([`Data mapping ${name}`]))} :
  $m.deployed != true ? ${fail(`"${name} exists but is not deployed. Save it, then Deploy."`)} :
  $m.testCases < 1 ? ${warn(`"${name} is deployed but has no test case."`)} :
  ${pass(`"${name} is deployed with " & $string($m.testCases) & " test case(s)."`)} )`;
const EDI = {
  x12: { id: 'x12_ACMEBUYER_4500012345', po: '4500012345', flow: 'bootcampEdiX12Inbound', total: 6828, ackType: '997',
    lines: [[120, 'EA', 'BRK-4410-A'], [48, 'CS', 'BRK-5520-C']], ack: ['ST*997*', 'AK1*PO*905', 'AK2*850*0001', 'AK5*A'], ackOf: 'group 905' },
  edifact: { id: 'edifact_ACMEBUYER_4500012346', po: '4500012346', flow: 'bootcampEdiEdifactInbound', total: 3414, ackType: 'CONTRL',
    lines: [[60, 'EA', 'BRK-4410-A'], [24, 'CS', 'BRK-5520-C']], ack: ['UNH+1+CONTRL', 'UCI+000000906+', 'UCM+1+ORDERS:D:96A:UN+7'], ackOf: 'interchange 000000906',
    description: 'BRAKE PAD SET + SHIMS' }
};
/* the sample order: stored with its two lines (quantities, units, total) and acknowledged */
const ediOrderExpr = x => `(
  $o := f.ediOrders[id = ${Q(x.id)}][0];
  $l := $sort(f.ediLines[orderId = ${Q(x.id)}], function($a, $b) { $a.lineNo > $b.lineNo });
  $want := ${Q(x.lines)};
  $bad := [$map($want, function($w, $i) { (
    $g := $l[lineNo = $i + 1][0];
    $g.quantity = $w[0] and $g.uom = $w[1] and $g.partNumber = $w[2] ? null :
      "line " & $string($i + 1) & " is " & ($exists($g) ? $string($g.quantity) & " " & $string($g.uom) & " " & $string($g.partNumber) : "missing") & ", not " & $join($map($w, $string), " ")
  ) })[$type($) = "string"]];
  ${x.description ? `$d2 := $l[lineNo = 2][0].description;` : ''}
  $missAck := ${Q(x.ack)}[$not($contains($string($o.ack), $))];
  $not($exists($o)) ? ${fail(`"There is no BootcampEdiOrder ${x.id} yet. Run ${x.flow} with the sample file."`, Q([`BootcampEdiOrder ${x.id}`]))} :
  $count($l) != 2 ? ${fail(`"Order ${x.id} has " & $string($count($l)) & " line(s), not 2."`)} :
  $count($bad) > 0 ? ${fail(`"Order ${x.id}: " & $join($bad, "; ") & "."`)} :
  ${x.description ? `$d2 != ${Q(x.description)} ? ${fail(`"Line 2 is described as " & $string($d2) & ", not ${x.description}: the release character ? was not applied."`)} :` : ''}
  $round($o.totalAmount, 2) != ${x.total} ? ${fail(`"Order ${x.id} totals " & $string($o.totalAmount) & ", not ${x.total}."`)} :
  $type($o.ack) != "string" ? ${fail(`"Order ${x.id} is stored but has no acknowledgement. Check the Acknowledge node and bootcampEdiAck."`)} :
  $count($missAck) > 0 ? ${fail(`"The acknowledgement of ${x.id} lacks " & $join($missAck, ", ") & "."`)} :
  ${pass(`"PO ${x.po}: 2 lines (" & $join($l.($string(quantity) & " " & uom & " " & partNumber), ", ") & "), total " & $string($o.totalAmount) & ", ${x.ackType} sent for ${x.ackOf}."`)}
)`;
const EDI_MODELS = [cfg.models.ediOrder, cfg.models.ediOrderLine].map(n => n[0].toLowerCase() + n.slice(1));
def('edi.models', { title: 'EDI order models deployed', fix: 'Install the latest Bootcamp 301 package (0.2.0 or later): it creates and deploys BootcampEdiOrder and BootcampEdiOrderLine.',
  expr: `( $have := f.ediModels[deployed = true].id; $miss := ${Q(EDI_MODELS)}[$not($ in $have)];
  $count($miss) = 0 ? ${pass('"BootcampEdiOrder and BootcampEdiOrderLine are deployed."')} : ${fail('$join($miss, " and ") & ($count($miss) > 1 ? " are" : " is") & " not deployed."', '$miss')} )` });
def('edi.x12Mapping', { title: 'Mapping bootcampEdiX12850ToOrder', fix: 'Create bootcampEdiX12850ToOrder with the schemas and nodes of the step, add the test case acmeSample, run it, then deploy.', expr: mappingExpr('bootcampEdiX12850ToOrder') });
def('edi.ackMapping', { title: 'Mapping bootcampEdiOrderToAck', fix: 'Create bootcampEdiOrderToAck with the schemas and nodes of the step, add the test case acmeOrderAck, run it, then deploy.', expr: mappingExpr('bootcampEdiOrderToAck') });
def('edi.ackFlow', { title: 'Flow bootcampEdiAck', fix: 'Create the System flow bootcampEdiAck as the step says, save and deploy it.', expr: flowExpr('bootcampEdiAck', 'System') });
def('edi.x12Flow', { title: 'Flow bootcampEdiX12Inbound', fix: 'Create the System flow bootcampEdiX12Inbound as the step says, save and deploy it.', expr: flowExpr('bootcampEdiX12Inbound', 'System') });
def('edi.x12Order', { title: 'The 850 is stored and acknowledged', fix: 'Run bootcampEdiX12Inbound in the debugger with the sample payload of the step.', expr: ediOrderExpr(EDI.x12) });
def('edi.edifactMapping', { title: 'Mapping bootcampEdiOrdersToOrder', fix: 'Create bootcampEdiOrdersToOrder with the fields of the step, add the test case acmeSample, run it, then deploy.', expr: mappingExpr('bootcampEdiOrdersToOrder') });
def('edi.edifactFlow', { title: 'Flow bootcampEdiEdifactInbound', fix: 'Copy bootcampEdiX12Inbound as the System flow bootcampEdiEdifactInbound, point its Data Mapping node at bootcampEdiOrdersToOrder, save and deploy.', expr: flowExpr('bootcampEdiEdifactInbound', 'System') });
def('edi.edifactOrder', { title: 'The ORDERS is stored and acknowledged', fix: 'Run bootcampEdiEdifactInbound in the debugger with the sample payload of the step.', expr: ediOrderExpr(EDI.edifact) });
def('edi.prereqs', { kind: 'all', title: 'Prerequisites: EDI mapping', members: ['edi.models'], fix: 'Fix each item that does not pass.' });
def('edi.all', { kind: 'all', title: 'EDI mapping: everything works', members: ['edi.x12Mapping', 'edi.ackMapping', 'edi.ackFlow', 'edi.x12Flow', 'edi.x12Order', 'edi.edifactMapping', 'edi.edifactFlow', 'edi.edifactOrder'], fix: 'Go back to the step of each item that does not pass.' });
export const EDI_ORDER_IDS = [EDI.x12.id, EDI.edifact.id];

export const CHECKS = D;

/* the probes each check needs (by the probe ids it reads as p.<id>) */
for (const c of Object.values(CHECKS)) {
  c.probes = c.expr ? [...new Set([...c.expr.matchAll(/\bp\.([A-Za-z0-9]+)/g)].map(m => m[1]))] : [];
  for (const id of c.probes) { if (!cfg.probes.some(p => p.id === id)) { throw new Error(`check ${c.id}: unknown probe ${id}`); } }
  for (const m of c.members || []) { if (!CHECKS[m]) { throw new Error(`check ${c.id}: unknown member ${m}`); } }
}

/* the landing page's prerequisite panel: shared checks first, then per course */
export const LANDING_PREREQS = ['gateway.registered', 'gateway.online',
  ...cfg.simPackages.flatMap(pk => [`pkg.${pk.key}`, ...(pk.devices || []).map(() => `device.${pk.key}`)]),
  'labels.driver', 'erp.reachable', 'historian.reachable', 'controller.reachable'];

/* ---------------------------------------------------------------------------------------------- facts */

const learnerFlows = [...new Set(Object.values(CHECKS).flatMap(c => [...(c.expr || '').matchAll(/f\.flows\[id = "([A-Za-z0-9]+)"/g)].map(m => m[1])))];
export const FACT_IDS = {
  gateways: cfg.gateways,
  devices: [...new Set([...cfg.simPackages.flatMap(p => p.devices || []), P.id, REST.device])],
  deviceNames: [P.name, REST.deviceName],
  flows: [...new Set([...cfg.simPackages.flatMap(p => p.flows || []), ...learnerFlows])],
  screens: [...new Set(cfg.simPackages.flatMap(p => p.screens || []))],
  subscriptions: [CORD_SUB],
  subscriptionNames: ['bootcampMesTimeBuffered'],
  packages: cfg.simPackages.map(p => p.name),
  drivers: ['tcpPrinter', 'HTTPClient', 'opcuaClient', 'ethernetIpPlc', 'mqttClient'],
  channels: ['bootcampCheeseAlarms', 'Bootcamp Cheese Plant Alarms'],
  connections: ['bootcampOpenMeteo'],
  mappings: [MAP, 'bootcampEdiX12850ToOrder', 'bootcampEdiOrderToAck', 'bootcampEdiOrdersToOrder'],
  models: FLOOR_MODELS,
  transforms: [TIMES],
  ediOrders: EDI_ORDER_IDS,
  ediModels: EDI_MODELS
};

export const FACTS_QUERY = `query BootcampFacts($gw: [String!], $dev: [String!], $devn: [String!], $fl: [String!], $sc: [String!], $sub: [String!], $subn: [String!], $pk: [String!], $drv: [String!], $ch: [String!], $cn: [String!], $mp: [String!], $md: [String!], $st: [String!], $edi: [String!], $edm: [String!]) {
  gateways: deviceGateway(where: { id: { _in: $gw } }, first: 20) { edges { node { id name statusOk statusMessage statusLastUpdatedAt statusSyncIntervalSeconds socketActive applicationVersion } } }
  devices: device(where: { _or: [{ id: { _in: $dev } }, { name: { _in: $devn } }] }, first: 100) { edges { node { id name active deviceDriverId configuration statusOk statusMessage deviceGatewayDevices { edges { node { deviceGatewayId statusOk statusMessage statusLastUpdatedAt } } } } } }
  subscriptions: deviceSubscription(where: { _or: [{ id: { _in: $sub } }, { name: { _in: $subn } }] }, first: 20) { edges { node { id name configuration updateFrequencySeconds deviceSubscriptionTypeId deviceGatewayDevice { deviceId deviceGatewayId } } } }
  flows: dataFlow(where: { _or: [{ id: { _in: $fl } }, { name: { _in: $fl } }] }, first: 200) { edges { node { id name active dataFlowTypeId effectiveDeploymentId schedules { edges { node { id name active } } } } } }
  screens: screen(where: { id: { _in: $sc } }, first: 50) { edges { node { id } } }
  packages: installedPackage(where: { name: { _in: $pk } }, first: 50) { edges { node { id name version } } }
  drivers: deviceDriver(where: { id: { _in: $drv } }, first: 50) { edges { node { id } } }
  channels: notificationChannel(where: { _or: [{ id: { _in: $ch } }, { name: { _in: $ch } }] }, first: 20) { edges { node { id name recipients { edges { node { id } } } } } }
  connections: connection(where: { _or: [{ id: { _in: $cn } }, { name: { _in: $cn } }] }, first: 20) { edges { node { id name url active } } }
  mappings: dataMapping(where: { _or: [{ id: { _in: $mp } }, { name: { _in: $mp } }] }, first: 20) { edges { node { id name active effectiveDeploymentId testCases { edges { node { id } } } } } }
  models: dataModel(where: { _or: [{ id: { _in: $md } }, { name: { _in: $md } }] }, first: 20) { edges { node { id name moduleId currentDataModelDeploymentId } } }
  transforms: savedTransform(where: { _or: [{ id: { _in: $st } }, { name: { _in: $st } }] }, first: 20) { edges { node { id name active effectiveDeploymentId } } }
  designs: documentDesign(where: { id: { _startsWith: "zplLabel_" } }, first: 50) { edges { node { id active effectiveDeployment { design } } } }
  renders: documentRender(where: { documentDesignId: { _startsWith: "zplLabel_" } }, first: 50, orderBy: [{ field: createdAt, direction: desc }]) { edges { node { id documentDesignId metadata createdAt } } }
  ediModels: dataModel(where: { id: { _in: $edm } }, first: 10) { edges { node { id currentDataModelDeploymentId } } }
  ediOrders: bootcampEdiOrder(where: { id: { _in: $edi } }, first: 20) { edges { node { id standard poNumber lineCount totalAmount status ack ackSentAt } } }
  ediLines: bootcampEdiOrderLine(where: { orderId: { _in: $edi } }, first: 100) { edges { node { id orderId lineNo partNumber description quantity uom unitPrice amount } } }
  evidence: bootcampEvidence(where: { _not: { kind: { _eq: "tick" } } }, first: 1000, orderBy: [{ field: receivedAt, direction: desc }]) { edges { node { id course kind key ok data sourceTime receivedAt } } }
  ticks: bootcampEvidence(where: { kind: { _eq: "tick" } }, first: 1500, orderBy: [{ field: receivedAt, direction: desc }]) { edges { node { id course kind key ok data sourceTime receivedAt } } }
}`;

export const FACTS_VARIABLES = { gw: FACT_IDS.gateways, dev: FACT_IDS.devices, devn: FACT_IDS.deviceNames, fl: FACT_IDS.flows, sc: FACT_IDS.screens, sub: FACT_IDS.subscriptions,
  subn: FACT_IDS.subscriptionNames, pk: FACT_IDS.packages, drv: FACT_IDS.drivers, ch: FACT_IDS.channels, cn: FACT_IDS.connections, mp: FACT_IDS.mappings, md: FACT_IDS.models, st: FACT_IDS.transforms,
  edi: FACT_IDS.ediOrders, edm: FACT_IDS.ediModels };

/* the query answer -> f (flat arrays, design JSON parsed, times in epoch ms) */
export const FACTS_TRANSFORM = `(
  $ms := function($t) { $type($t) = "number" ? $t : ($type($t) = "string" and $contains($t, /^\\d{4}-\\d{2}-\\d{2}T/) ? $toMillis($t) : undefined) };
  $obj := function($x) { $type($x) = "string" and $substring($trim($x), 0, 1) = "{" ? $eval($x) : $x };
  { "f": {
    "gateways": [gateways.edges.node.{ "id": id, "name": name, "statusOk": statusOk, "statusMessage": statusMessage, "statusLastUpdatedAt": statusLastUpdatedAt,
      "statusSyncIntervalSeconds": statusSyncIntervalSeconds, "socketActive": socketActive, "version": applicationVersion }],
    "devices": [devices.edges.node.{ "id": id, "name": name, "active": active, "deviceDriverId": deviceDriverId, "configuration": $obj(configuration),
      "statusOk": statusOk, "statusMessage": statusMessage,
      "links": [deviceGatewayDevices.edges.node.{ "gateway": deviceGatewayId, "statusOk": statusOk, "statusMessage": statusMessage }] }],
    "subscriptions": [subscriptions.edges.node.{ "id": id, "name": name, "configuration": $obj(configuration), "updateFrequencySeconds": updateFrequencySeconds,
      "type": deviceSubscriptionTypeId, "device": deviceGatewayDevice.deviceId, "gateway": deviceGatewayDevice.deviceGatewayId }],
    "flows": [flows.edges.node.{ "id": id, "name": name, "active": active, "type": dataFlowTypeId, "deployed": $type(effectiveDeploymentId) = "string",
      "schedules": [schedules.edges.node.{ "name": name, "active": active }] }],
    "screens": [screens.edges.node.id],
    "packages": [packages.edges.node.{ "name": name, "version": version }],
    "drivers": [drivers.edges.node.id],
    "channels": [channels.edges.node.{ "id": id, "name": name, "recipients": $count(recipients.edges) }],
    "connections": [connections.edges.node.{ "id": id, "name": name, "url": url, "active": active }],
    "mappings": [mappings.edges.node.{ "id": id, "name": name, "active": active, "deployed": $type(effectiveDeploymentId) = "string", "testCases": $count(testCases.edges) }],
    "models": [models.edges.node.{ "id": id, "name": name, "moduleId": moduleId, "deployed": $type(currentDataModelDeploymentId) = "string" }],
    "transforms": [transforms.edges.node.{ "id": id, "name": name, "active": active, "deployed": $type(effectiveDeploymentId) = "string" }],
    "designs": [designs.edges.node.( $d := $obj(effectiveDeployment.design); { "id": id, "active": active, "printerDeviceId": $d.printerDeviceId } )],
    "renders": [renders.edges.node.( $m := $obj(metadata); { "id": id, "designId": documentDesignId, "createdAt": createdAt, "printed": $m.printed = true,
      "printError": $m.printError, "printerDeviceId": $m.printerDeviceId, "source": $m.source } )],
    "ediModels": [ediModels.edges.node.{ "id": id, "deployed": $type(currentDataModelDeploymentId) = "string" }],
    "ediOrders": [ediOrders.edges.node.{ "id": id, "standard": standard, "poNumber": poNumber, "lineCount": lineCount, "totalAmount": totalAmount, "status": status, "ack": ack, "ackSentAt": ackSentAt }],
    "ediLines": [ediLines.edges.node.{ "id": id, "orderId": orderId, "lineNo": lineNo, "partNumber": partNumber, "description": description, "quantity": quantity, "uom": uom, "unitPrice": unitPrice, "amount": amount }],
    "evidence": [$append([evidence.edges.node], [ticks.edges.node]).{ "course": course, "kind": kind, "key": key, "ok": $not(ok = false), "data": $obj(data), "sourceTime": $ms(sourceTime), "receivedAt": $ms(receivedAt) }]
  } }
)`;
