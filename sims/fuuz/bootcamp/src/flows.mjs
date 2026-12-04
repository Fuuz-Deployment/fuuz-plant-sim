/*
 * flows.mjs: the Bootcamp 301 data flows (node shapes as in sims/fuuz/labels and sims/fuuz/native).
 *
 *   bootcampCheck   System  { ids?: [checkId], attested?: [checkId] } -> { ok, checkedAt, results: [{ id, title, kind, status,
 *                           detail, missing?, members?, fix }] }. One GraphQL query of the tenant (the facts), the device
 *                           functions the checks need (probes), then each check's JSONata ($eval) over them. No ids: the
 *                           landing page's prerequisite list.
 *   bootcampRecord  System  { course, kind, key?, ok?, data?, sourceTime? } -> { ok, id }: one BootcampEvidence row. The
 *                           learner's flows call it last (Execute Flow), so the checks can see what they did.
 *   bootcampSeed    System  writes the courses and steps (content built from paths/) into BootcampCourse / BootcampStep:
 *                           creates the missing rows, updates the others. Safe to run again.
 *   bootcampSlideSeed  System  writes the theory deck (slides/, exported from deck/) into BootcampSlide. Safe to run again.
 *   bootcampApi     Screen  the screens' only server: home, prereqs, course, check, attest, mark, evidence, seed, and for
 *                           the Slides screen slides, slide, slideSeed, session, present, stopPresenting.
 *
 * JavaScript nodes: ES5, no Map / Set / Date, $state.context in, the return value out (no $state.payload).
 */
import { CHECKS, LANDING_PREREQS, FACTS_QUERY, FACTS_VARIABLES, FACTS_TRANSFORM, cfg } from './checks.mjs';

const M = cfg.module;
export const ID = cfg.flows;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
const n = (id, name, type, data, note) => ({ id, name, type, logging: LOG, data, ...(note ? { note } : {}) });
const header = (name, type, description) => ({ name, dataFlowTypeId: type, moduleId: M, active: true, logLevelId: 'Info', description });
const Q = JSON.stringify;
export const MARKS = ['cutStart', 'cutEnd'];

/* the checks as the flow carries them */
export const DEFS = Object.fromEntries(Object.values(CHECKS).map(c => [c.id, {
  id: c.id, kind: c.kind, title: c.title, fix: c.fix, ...(c.attest ? { attest: c.attest } : {}), ...(c.members ? { members: c.members } : {}),
  ...(c.optional ? { optional: c.optional } : {}), ...(c.expr ? { expr: c.expr } : {}), probes: c.probes }]));

/* ---------------------------------------------------------------------------------------------------- bootcampCheck */

export const PLAN_JS = `
var D = ${Q(DEFS)};
var PROBES = ${Q(cfg.probes)};
var LANDING = ${Q(LANDING_PREREQS)};
var ctx = $state.context, input = ctx.input || {};
var ids = input.ids;
if (typeof ids === 'string') { ids = [ids]; }
if (Object.prototype.toString.call(ids) !== '[object Array]' || ids.length === 0) { ids = LANDING; }
var known = [], unknown = [], evalIds = [], probeIds = [], defs = {}, i, j;
function addOnce(a, v) { if (a.indexOf(v) < 0) { a.push(v); } }
for (i = 0; i < ids.length; i++) { if (D.hasOwnProperty(ids[i])) { addOnce(known, ids[i]); } else { addOnce(unknown, String(ids[i])); } }
for (i = 0; i < known.length; i++) {
  var d = D[known[i]];
  defs[d.id] = d;
  if (d.kind === 'all') { for (j = 0; j < d.members.length; j++) { addOnce(evalIds, d.members[j]); defs[d.members[j]] = D[d.members[j]]; } }
  else { addOnce(evalIds, d.id); }
}
for (i = 0; i < evalIds.length; i++) { var ps = D[evalIds[i]].probes || []; for (j = 0; j < ps.length; j++) { addOnce(probeIds, ps[j]); } }
var probes = [];
for (i = 0; i < PROBES.length; i++) { if (probeIds.indexOf(PROBES[i].id) >= 0) { probes.push(PROBES[i]); } }
var att = [];
if (Object.prototype.toString.call(input.attested) === '[object Array]') { for (i = 0; i < input.attested.length; i++) { if (typeof input.attested[i] === 'string') { att.push(input.attested[i]); } } }
return { ids: known, unknown: unknown, evalIds: evalIds, defs: defs, probes: probes, attested: att };
`;

/* each probe: the device function through the gateway, normalized to { ran, ok, status?, body?, error? } (no null fields:
   $exists(null) is true in JSONata, so an absent error must be absent) */
export const PROBE_TRANSFORM = `(
  $c := $state.context;
  $devs := $c.f.devices;
  { "p": $merge($append([{}], [$c.probes.(
    $pr := $;
    /* by id, else by name (a device made in the New Device form has a generated id) */
    $dev := $devs[id = $pr.device][0];
    $dev := $exists($dev) ? $dev : $devs[$exists($pr.deviceName) and name = $pr.deviceName][0];
    { $pr.id: $exists($dev) ? (
        $x := $executeDeviceFunction({ "deviceId": $dev.id, "functionId": $pr.functionId, "request": $pr.request, "functionTimeoutSeconds": 8 });
        $err := $x.error ? ($type($x.error) = "string" ? $x.error : ($type($x.error.message) = "string" ? $x.error.message : $string($x.error))) : undefined;
        $res := $x.response;
        $st := $res.statusCode;
        $merge([
          { "ran": true, "ok": $not($exists($err)) and ($type($st) = "number" ? $st < 400 : true) },
          $exists($err) ? { "error": $err } : {},
          $type($st) = "number" ? { "status": $st } : {},
          $exists($res.body) ? { "body": $res.body } : {}
        ])
      ) : { "ran": false, "ok": false } }
  )])) }
)`;

export const EVAL_TRANSFORM = `(
  $c := $state.context;
  $D := $c.defs;
  $focus := { "f": $c.f, "p": $exists($c.p) ? $c.p : {}, "now": $millis(), "cfg": ${Q({ gateways: cfg.gateways, maxAge: cfg.maxGatewayStatusAgeSeconds })} };
  $one := function($id) { (
    $d := $lookup($D, $id);
    $d.kind = "attest" ? ($id in $c.attested ? { "status": "pass", "detail": "You marked this as done." } : { "status": "attest", "detail": $d.attest }) :
    $eval($d.expr, $focus)
  ) };
  $base := $merge($append([{}], [$c.evalIds.( $id := $; { $id: $one($id) } )]));
  $rank := function($s) { $s = "fail" ? 3 : ($s = "attest" ? 2 : ($s = "warn" ? 1 : 0)) };
  $all := function($id) { (
    $d := $lookup($D, $id);
    $ms := [$d.members.( $m := $; $r := $lookup($base, $m);
      { "id": $m, "title": $lookup($D, $m).title, "status": $r.status, "detail": $r.detail, "optional": $m in $d.optional } )];
    $req := [$ms[optional != true]];
    $worst := $max($append([0], [$req.($rank(status))]));
    $st := $worst = 3 ? "fail" : ($worst = 2 ? "attest" : ($worst = 1 ? "warn" : "pass"));
    $todo := [$req[status != "pass"].title];
    { "status": $st, "detail": $st = "pass" ? "All " & $string($count($req)) & " checks pass." : "Not yet: " & $join($todo, "; ") & ".", "members": $ms }
  ) };
  {
    "ok": true, "checkedAt": $now(), "unknown": $c.unknown, "probeError": $c.probeError,
    "results": [$c.ids.(
      $id := $; $d := $lookup($D, $id);
      $r := $d.kind = "all" ? $all($id) : $lookup($base, $id);
      { "id": $id, "title": $d.title, "kind": $d.kind, "status": $r.status, "detail": $r.detail, "missing": $r.missing, "members": $r.members,
        "fix": $r.status = "pass" ? null : $d.fix }
    )]
  }
)`;

export function bootcampCheck() {
  const nodes = [
    n('req', 'Request', 'request', { nextNodes: ['ctx'] }),
    n('ctx', 'Keep the request', 'setContext', { transform: '{ "input": $ }', nextNodes: ['plan'] }),
    n('plan', 'Which checks, which probes', 'javascriptTransform', { transform: PLAN_JS, nextNodes: ['planK'] },
      'Expands "all" checks into their members and lists the device functions (probes) the checks read.'),
    n('planK', 'Keep the plan', 'mergeContext', { transform: '$', nextNodes: ['q'] }),
    n('q', 'Read the tenant (facts)', 'query', { api: 'application', query: FACTS_QUERY, variablesTransform: Q(FACTS_VARIABLES), nextNodes: ['fk'] },
      'Gateways, devices and their gateway links, subscriptions, flows and schedules, installed packages, drivers, notification channels, connections, data mappings, label designs and printed labels, and the evidence the learner flows recorded.'),
    n('fk', 'Flatten the facts', 'mergeContext', { transform: FACTS_TRANSFORM, nextNodes: ['anyP'] }),
    n('anyP', 'Any probes?', 'ifElse', { transform: '$count($state.context.probes) > 0', onTrueNextNodes: ['tryP'], onFalseNextNodes: ['noP'] }),
    n('noP', 'No probes', 'mergeContext', { transform: '{ "p": {} }', nextNodes: ['eval'] }),
    n('tryP', 'Try the probes', 'tryCatch', { tryNextNodes: ['probe'], catchNextNodes: ['probeErr'] }),
    n('probe', 'Ask the gateway (device functions)', 'transform', { transform: PROBE_TRANSFORM, nextNodes: ['probeK'] },
      'printerStatus, plcStatus, HTTPRequest on the historian, SAP and the MES REST device, only for devices that exist.'),
    n('probeK', 'Keep the probes', 'mergeContext', { transform: '$', nextNodes: ['eval'] }),
    n('probeErr', 'Probes failed', 'mergeContext', { transform: '{ "p": {}, "probeError": $state.lastError.message }', nextNodes: ['eval'] }),
    n('eval', 'Evaluate the checks', 'response', { responseTransform: EVAL_TRANSFORM, nextNodes: [] })
  ];
  return { id: ID.check, header: header(ID.check, 'System', `Bootcamp 301: runs checks by id (src/checks.mjs, ${Object.keys(CHECKS).length} checks). Input { ids?: [checkId], attested?: [checkId] }; no ids = the landing page prerequisites. Answers { ok, checkedAt, results: [{ id, title, kind, status: pass|fail|warn|attest, detail, missing?, members?, fix }] }.`), nodes };
}

/* ---------------------------------------------------------------------------------------------------- bootcampRecord */

export const EVIDENCE_CREATE = `mutation BootcampEvidence($p: [${cfg.models.evidence}CreatePayloadInput!]!) { createBootcampEvidence(payload: $p) { id } }`;
export const RECORD_VARIABLES = `(
  $i := $state.context.input;
  $ms := $millis();
  $st := $i.sourceTime;
  $stm := $type($st) = "number" ? $st : ($type($st) = "string" and $contains($st, /^\\d{4}-\\d{2}-\\d{2}T/) ? $toMillis($st) : undefined);
  { "p": [ { "create": {
    "id": $string($i.course) & "_" & $string($i.kind) & "_" & $string($ms) & "_" & $substring($string($floor($random() * 1000000) + 1000000), 1),
    "course": $string($i.course), "kind": $string($i.kind),
    "key": $exists($i.key) ? $string($i.key) : null,
    "ok": $not($i.ok = false),
    "data": $type($i.data) = "object" ? $i.data : ($exists($i.data) ? { "value": $i.data } : {}),
    "sourceTime": $type($stm) = "number" ? $fromMillis($stm) : null,
    "receivedAt": $fromMillis($ms)
  } } ] }
)`;
export function bootcampRecord(courseIds) {
  const nodes = [
    n('req', 'Request', 'request', { nextNodes: ['ctx'] }),
    n('ctx', 'Keep the request', 'setContext', { transform: '{ "input": $ }', nextNodes: ['valid'] }),
    n('valid', 'Course and kind given?', 'ifElse', { transform: `$state.context.input.course in ${Q(courseIds)} and $type($state.context.input.kind) = "string" and $state.context.input.kind != ""`,
      onTrueNextNodes: ['mk'], onFalseNextNodes: ['bad'] }),
    n('bad', 'Respond: bad input', 'response', { responseTransform: `{ "ok": false, "error": "Send { course, kind, data }. course is one of ${courseIds.join(', ')}; kind names what happened (e.g. oeeResult)." }`, nextNodes: [] }),
    n('mk', 'Write the evidence', 'mutate', { api: 'Application', mutation: EVIDENCE_CREATE, variablesTransform: RECORD_VARIABLES, nextNodes: ['done'] }),
    n('done', 'Respond', 'response', { responseTransform: '{ "ok": true, "id": createBootcampEvidence[0].id }', nextNodes: [] })
  ];
  return { id: ID.record, header: header(ID.record, 'System', `Bootcamp 301: the last node of every learner flow. Input { course (${courseIds.join(' | ')}), kind, key?, ok?, data?, sourceTime? } -> one BootcampEvidence row, which Check my work reads. Answers { ok, id }.`), nodes };
}

/* ---------------------------------------------------------------------------------------------------- bootcampSeed */

export const SEED_QUERY = 'query BootcampSeedState($c: [String!], $s: [String!]) { courses: bootcampCourse(where: { id: { _in: $c } }, first: 100) { edges { node { id } } } steps: bootcampStep(where: { id: { _in: $s } }, first: 1000) { edges { node { id } } } }';
const mutation = (verb, model) => `mutation Bootcamp${verb}${model}($p: [${model}${verb}PayloadInput!]!) { ${verb.toLowerCase()}${model}(payload: $p) { id } }`;
export function bootcampSeed(content) {
  const upd = list => `{ "p": [$state.context.${list}.{ "where": { "id": id }, "update": $sift($, function($v, $k) { $k != "id" }) }] }`;
  const nodes = [
    n('req', 'Request', 'request', { nextNodes: ['ctx'] }),
    n('ctx', 'The course content', 'setContext', { transform: `{ "input": $, "version": ${Q(content.version)}, "courses": ${Q(content.courseRows)}, "steps": ${Q(content.stepRows)} }`, nextNodes: ['q'] },
      'Built from sims/fuuz/bootcamp/paths by build.mjs. Edit the Markdown there, rebuild, redeploy this flow.'),
    n('q', 'What exists', 'query', { api: 'application', query: SEED_QUERY, variablesTransform: '{ "c": [$state.context.courses.id], "s": [$state.context.steps.id] }', nextNodes: ['plan'] }),
    n('plan', 'Plan', 'mergeContext', { nextNodes: ['c1'], transform: `(
  $hc := [courses.edges.node.id]; $hs := [steps.edges.node.id];
  { "newC": [$state.context.courses[$not(id in $hc)]], "oldC": [$state.context.courses[id in $hc]],
    "newS": [$state.context.steps[$not(id in $hs)]], "oldS": [$state.context.steps[id in $hs]] }
)` }),
    n('c1', 'New courses?', 'ifElse', { transform: '$count($state.context.newC) > 0', onTrueNextNodes: ['mkC'], onFalseNextNodes: ['c2'] }),
    n('mkC', 'Create courses', 'mutate', { api: 'Application', mutation: mutation('Create', cfg.models.course), variablesTransform: '{ "p": [$state.context.newC.{ "create": $ }] }', nextNodes: ['c2'] }),
    n('c2', 'Existing courses?', 'ifElse', { transform: '$count($state.context.oldC) > 0', onTrueNextNodes: ['upC'], onFalseNextNodes: ['s1'] }),
    n('upC', 'Update courses', 'mutate', { api: 'Application', mutation: mutation('Update', cfg.models.course), variablesTransform: upd('oldC'), nextNodes: ['s1'] }),
    n('s1', 'New steps?', 'ifElse', { transform: '$count($state.context.newS) > 0', onTrueNextNodes: ['mkS'], onFalseNextNodes: ['s2'] }),
    n('mkS', 'Create steps', 'mutate', { api: 'Application', mutation: mutation('Create', cfg.models.step), variablesTransform: '{ "p": [$state.context.newS.{ "create": $ }] }', nextNodes: ['s2'] }),
    n('s2', 'Existing steps?', 'ifElse', { transform: '$count($state.context.oldS) > 0', onTrueNextNodes: ['upS'], onFalseNextNodes: ['done'] }),
    n('upS', 'Update steps', 'mutate', { api: 'Application', mutation: mutation('Update', cfg.models.step), variablesTransform: upd('oldS'), nextNodes: ['done'] }),
    n('done', 'Respond', 'response', { nextNodes: [], responseTransform: `( $c := $state.context; { "ok": true, "contentVersion": $c.version,
  "created": { "courses": $count($c.newC), "steps": $count($c.newS) }, "updated": { "courses": $count($c.oldC), "steps": $count($c.oldS) } } )` })
  ];
  return { id: ID.seed, header: header(ID.seed, 'System', `Bootcamp 301: writes the ${content.courseRows.length} courses and ${content.stepRows.length} steps (content ${content.version}) into ${cfg.models.course} and ${cfg.models.step}. Creates what is missing, updates the rest. Input {}. Safe to run again.`), nodes };
}

/* ---------------------------------------------------------------------------------------------------- bootcampSlideSeed */

export const SLIDE_SEED_QUERY = 'query BootcampSlideSeedState($s: [String!]) { slides: bootcampSlide(where: { id: { _in: $s } }, first: 500) { edges { node { id } } } }';
export function bootcampSlideSeed(deck) {
  const nodes = [
    n('req', 'Request', 'request', { nextNodes: ['ctx'] }),
    n('ctx', 'The deck', 'setContext', { transform: `{ "version": ${Q(deck.version)}, "slides": ${Q(deck.rows)} }`, nextNodes: ['q'] },
      'Built from sims/fuuz/bootcamp/slides (exported from the deck in sims/fuuz/bootcamp/deck) by build.mjs.'),
    n('q', 'What exists', 'query', { api: 'application', query: SLIDE_SEED_QUERY, variablesTransform: '{ "s": [$state.context.slides.id] }', nextNodes: ['plan'] }),
    n('plan', 'Plan', 'mergeContext', { nextNodes: ['s1'], transform: '( $h := [slides.edges.node.id]; { "newS": [$state.context.slides[$not(id in $h)]], "oldS": [$state.context.slides[id in $h]] } )' }),
    n('s1', 'New slides?', 'ifElse', { transform: '$count($state.context.newS) > 0', onTrueNextNodes: ['mk'], onFalseNextNodes: ['s2'] }),
    n('mk', 'Create slides', 'mutate', { api: 'Application', mutation: mutation('Create', cfg.models.slide), variablesTransform: '{ "p": [$state.context.newS.{ "create": $ }] }', nextNodes: ['s2'] }),
    n('s2', 'Existing slides?', 'ifElse', { transform: '$count($state.context.oldS) > 0', onTrueNextNodes: ['up'], onFalseNextNodes: ['done'] }),
    n('up', 'Update slides', 'mutate', { api: 'Application', mutation: mutation('Update', cfg.models.slide),
      variablesTransform: '{ "p": [$state.context.oldS.{ "where": { "id": id }, "update": $sift($, function($v, $k) { $k != "id" }) }] }', nextNodes: ['done'] }),
    n('done', 'Respond', 'response', { nextNodes: [], responseTransform: '( $c := $state.context; { "ok": true, "deckVersion": $c.version, "created": $count($c.newS), "updated": $count($c.oldS) } )' })
  ];
  return { id: ID.slideSeed, header: header(ID.slideSeed, 'System', `Bootcamp 301: writes the ${deck.rows.length} slides of the theory deck (deck ${deck.version}) into ${cfg.models.slide}. Creates what is missing, updates the rest. Input {}. Safe to run again.`), nodes };
}

/* ---------------------------------------------------------------------------------------------------- bootcampApi */

export const SLIDES_QUERY = 'query BootcampSlides($v: String!, $sid: String!) { slides: bootcampSlide(where: { deckVersion: { _eq: $v } }, first: 500, orderBy: [{ field: number, direction: asc }]) { edges { node { id number sectionId sectionNumber sectionTitle kind title notes trainer } } } session: bootcampSlideSession(where: { id: { _eq: $sid } }, first: 1) { edges { node { id presenterId slide active startedAt movedAt } } } }';
export const SLIDE_QUERY = 'query BootcampSlideImage($id: String!) { slide: bootcampSlide(where: { id: { _eq: $id } }, first: 1) { edges { node { id number image } } } }';
export const SESSION_QUERY = 'query BootcampSlideSessionRow($sid: String!) { session: bootcampSlideSession(where: { id: { _eq: $sid } }, first: 1) { edges { node { id presenterId slide active startedAt movedAt } } } }';
/* the session as the page sees it: who presents (mine = the asking user), which slide, and how long since the last move */
const SESSION_VIEW = `( $s := session.edges[0].node; $exists($s.id) ? $merge([$s, { "mine": $s.presenterId = $state.context.user,
  "idleSeconds": $exists($s.movedAt) ? $round(($millis() - $toMillis($s.movedAt)) / 1000) : null }]) : null )`;

export const SLIDE_ACTIONS = ['slides', 'slide', 'slideSeed', 'session', 'present', 'stopPresenting'];

/* the Slides screen's actions:
     slides           the deck (no images) and the live session; needsSeed when this deck version is not stored yet
     slide {number}   one slide's image (data URI), loaded as the learner reaches it
     slideSeed        runs bootcampSlideSeed
     session          the live session: presenter, slide, mine, idleSeconds (Follow trainer polls it)
     present {slide, takeOver?}   become the presenter and show a slide. Refused (busy) while someone else presented in
                      the last takeOverMinutes, unless takeOver is true
     stopPresenting   end the session if you are the presenter */
function slideNodes(deck) {
  const SID = cfg.slideSession.id, HOLD = cfg.slideSession.takeOverMinutes * 60;
  const sessionVars = `{ "sid": ${Q(SID)} }`;
  return [
    n('slides', 'Load the deck and the session', 'query', { api: 'application', query: SLIDES_QUERY, variablesTransform: `{ "v": ${Q(deck.version)}, "sid": ${Q(SID)} }`, nextNodes: ['slidesR'] }),
    n('slidesR', 'Respond: slides', 'response', { nextNodes: [], responseTransform: `( $sl := [slides.edges.node];
  { "ok": true, "user": $state.context.user, "deckVersion": ${Q(deck.version)}, "needsSeed": $count($sl) != ${deck.rows.length},
    "followSeconds": ${cfg.slideSession.followSeconds}, "slides": $sl, "session": ${SESSION_VIEW} } )` }),

    n('slide', 'Load the slide image', 'query', { api: 'application', query: SLIDE_QUERY, nextNodes: ['slideR'],
      variablesTransform: '( $k := $number($state.context.input.number); { "id": "s" & ($k < 10 ? "0" : "") & $string($k) } )' }),
    n('slideR', 'Respond: slide', 'response', { nextNodes: [], responseTransform: `( $s := slide.edges[0].node;
  $exists($s.id) ? { "ok": true, "number": $s.number, "image": $s.image } : { "ok": false, "error": "No slide " & $string($state.context.input.number) & "." } )` }),

    n('slideSeed', 'Load the deck (bootcampSlideSeed)', 'executeFlow', { flowId: ID.slideSeed, payloadTransform: '{}', nextNodes: ['passR'] }),

    n('session', 'Load the session', 'query', { api: 'application', query: SESSION_QUERY, variablesTransform: sessionVars, nextNodes: ['sessionR'] }),
    n('sessionR', 'Respond: session', 'response', { nextNodes: [], responseTransform: `{ "ok": true, "session": ${SESSION_VIEW} }` }),

    n('present', 'Load the session', 'query', { api: 'application', query: SESSION_QUERY, variablesTransform: sessionVars, nextNodes: ['presentK'] }),
    n('presentK', 'Who presents?', 'mergeContext', { nextNodes: ['presentOk'], transform: `( $s := session.edges[0].node; $i := $state.context.input; $u := $state.context.user;
  $idle := $exists($s.movedAt) ? ($millis() - $toMillis($s.movedAt)) / 1000 : 999999;
  $other := $s.active = true and $s.presenterId != $u and $idle < ${HOLD};
  $k := $number($i.slide);
  { "current": ${SESSION_VIEW}, "exists": $exists($s.id), "busy": $other and $not($i.takeOver = true),
    "row": { "id": ${Q(SID)}, "presenterId": $u, "slide": ($k >= 1 and $k <= ${deck.rows.length}) ? $k : 1, "active": true, "movedAt": $now(),
      "startedAt": ($s.active = true and $s.presenterId = $u and $exists($s.startedAt)) ? $s.startedAt : $now() } } )` }),
    n('presentOk', 'Someone else presenting?', 'ifElse', { transform: '$state.context.busy', onTrueNextNodes: ['presentBusy'], onFalseNextNodes: ['presentHas'] }),
    n('presentBusy', 'Respond: busy', 'response', { nextNodes: [], responseTransform: '{ "ok": false, "busy": true, "session": $state.context.current, "error": "Someone else is presenting. Take over to present from here." }' }),
    n('presentHas', 'Session row exists?', 'ifElse', { transform: '$state.context.exists', onTrueNextNodes: ['presentUpd'], onFalseNextNodes: ['presentNew'] }),
    n('presentNew', 'Create the session', 'mutate', { api: 'Application', mutation: mutation('Create', cfg.models.slideSession), variablesTransform: '{ "p": [ { "create": $state.context.row } ] }', nextNodes: ['presentR'] }),
    n('presentUpd', 'Update the session', 'mutate', { api: 'Application', mutation: mutation('Update', cfg.models.slideSession),
      variablesTransform: '{ "p": [ { "where": { "id": $state.context.row.id }, "update": $sift($state.context.row, function($v, $k) { $k != "id" }) } ] }', nextNodes: ['presentR'] }),
    n('presentR', 'Respond: presenting', 'response', { nextNodes: [], responseTransform: '{ "ok": true, "session": $merge([$state.context.row, { "mine": true, "idleSeconds": 0 }]) }' }),

    n('stopPresenting', 'Load the session', 'query', { api: 'application', query: SESSION_QUERY, variablesTransform: sessionVars, nextNodes: ['stopMine'] }),
    n('stopMine', 'Am I presenting?', 'ifElse', { transform: '( $s := session.edges[0].node; $s.active = true and $s.presenterId = $state.context.user )', onTrueNextNodes: ['stopUpd'], onFalseNextNodes: ['stopR'] }),
    n('stopUpd', 'End the session', 'mutate', { api: 'Application', mutation: mutation('Update', cfg.models.slideSession),
      variablesTransform: `{ "p": [ { "where": { "id": ${Q(SID)} }, "update": { "active": false, "movedAt": $now() } } ] }`, nextNodes: ['stopR'] }),
    n('stopR', 'Respond: stopped', 'response', { nextNodes: [], responseTransform: '{ "ok": true }' })
  ];
}

/* who is asking: the platform's user if the flow sees one, else the id the screen sends (to confirm on the tenant) */
export const USER_EXPR = '( $u := [$state.metadata.userId, $state.metadata.user.id, $state.request.userId, $state.request.user.id, $.userId][$type($) = "string" and $ != ""][0]; $exists($u) ? $u : "anonymous" )';

export const HOME_QUERY = 'query BootcampHome($u: String!) { courses: bootcampCourse(where: {}, first: 100, orderBy: [{ field: number, direction: asc }]) { edges { node { id number title summary minutes sims packages prereqs stepCount contentVersion } } } progress: bootcampProgress(where: { userId: { _eq: $u } }, first: 2000) { edges { node { id courseId stepId checkId status checkedAt } } } }';
export const ATTESTED_QUERY = 'query BootcampAttested($u: String!) { progress: bootcampProgress(where: { userId: { _eq: $u }, status: { _eq: "attested" } }, first: 1000) { edges { node { checkId } } } }';
export const COURSE_QUERY = 'query BootcampCourse($c: String!, $cs: String!, $u: String!) { course: bootcampCourse(where: { id: { _eq: $c } }, first: 1) { edges { node { id number title summary minutes sims packages prereqs stepCount contentVersion } } } steps: bootcampStep(where: { courseId: { _eq: $cs } }, first: 100, orderBy: [{ field: number, direction: asc }]) { edges { node { id courseId key number title minutes page deepLink routeConfirmed screenshot image shot checkId checkKind actions nameIt html } } } progress: bootcampProgress(where: { userId: { _eq: $u }, courseId: { _eq: $cs } }, first: 200) { edges { node { id stepId checkId status detail checkedAt } } } }';
export const STEP_QUERY = 'query BootcampStepForCheck($s: String!, $u: String!) { step: bootcampStep(where: { id: { _eq: $s } }, first: 1) { edges { node { id courseId key checkId } } } progress: bootcampProgress(where: { userId: { _eq: $u }, status: { _eq: "attested" } }, first: 1000) { edges { node { checkId } } } }';
export const PROGRESS_QUERY = 'query BootcampProgressRow($id: String!) { row: bootcampProgress(where: { id: { _eq: $id } }, first: 1) { edges { node { id } } } }';
export const EVIDENCE_QUERY = 'query BootcampEvidenceList($c: String!) { evidence: bootcampEvidence(where: { course: { _eq: $c } }, first: 25, orderBy: [{ field: receivedAt, direction: desc }]) { edges { node { id kind key ok data sourceTime receivedAt } } } }';

export function bootcampApi(content, deck) {
  const a = action => `$state.context.input.action = "${action}"`;
  const PREREQS = { landing: LANDING_PREREQS, courses: Object.fromEntries(content.courses.map(c => [c.id, `${c.id}.prereqs`])) };
  const landingIds = [...LANDING_PREREQS, ...Object.values(PREREQS.courses)];
  const ROW = status => `{ "id": $state.context.user & "__" & $s.courseId & "__" & $s.key, "userId": $state.context.user, "courseId": $s.courseId, "stepId": $s.id, "checkId": $s.checkId, "status": ${status}, "checkedAt": $now() }`;
  const nodes = [
    n('req', 'Request', 'request', { nextNodes: ['ctx'] }),
    n('ctx', 'Keep the request and the user', 'setContext', { transform: `{ "input": $, "user": ${USER_EXPR} }`, nextNodes: ['route'] },
      'The user id keys the progress rows (<userId>__<course>__<step>).'),
    n('route', 'Action', 'switch', { branches: [
      ...['home', 'prereqs', 'course', 'check', 'attest', 'mark', 'evidence', 'seed', ...SLIDE_ACTIONS].map(x => ({ name: x, transform: a(x), nextNodes: [x] })),
      { name: 'unknown', transform: 'true', nextNodes: ['bad'] }] }),
    n('bad', 'Respond: unknown action', 'response', { responseTransform: `{ "ok": false, "error": "Unknown action " & $string($state.context.input.action) & ". Send home, prereqs, course, check, attest, mark, evidence, seed, ${SLIDE_ACTIONS.join(', ')}." }`, nextNodes: [] }),

    /* home: courses with this learner's progress; needsSeed when the content is missing or older than this flow's */
    n('home', 'Load courses and progress', 'query', { api: 'application', query: HOME_QUERY, variablesTransform: '{ "u": $state.context.user }', nextNodes: ['homeR'] }),
    n('homeR', 'Respond: home', 'response', { nextNodes: [], responseTransform: `(
  $c := [courses.edges.node]; $p := [progress.edges.node];
  { "ok": true, "user": $state.context.user, "contentVersion": ${Q(content.version)},
    "needsSeed": $count($c) = 0 or $count($c[contentVersion != ${Q(content.version)}]) > 0,
    "prereqs": ${Q(PREREQS)},
    "courses": [$c.( $id := id; $merge([$, { "done": $count($p[courseId = $id and (status = "pass" or status = "attested")]) }]) )] }
)` }),

    /* prereqs: the landing panel (shared checks and each course's prerequisites) */
    n('prereqs', 'Load what the learner marked done', 'query', { api: 'application', query: ATTESTED_QUERY, variablesTransform: '{ "u": $state.context.user }', nextNodes: ['prereqsRun'] }),
    n('prereqsRun', 'Run the prerequisite checks', 'executeFlow', { flowId: ID.check, payloadTransform: `{ "ids": ${Q(landingIds)}, "attested": [progress.edges.node.checkId] }`, nextNodes: ['passR'] }),

    /* course: the course, its steps, this learner's progress */
    n('course', 'Load the course', 'query', { api: 'application', query: COURSE_QUERY, nextNodes: ['courseR'],
      variablesTransform: '( $c := $string($state.context.input.courseId); { "c": $c, "cs": $c, "u": $state.context.user } )' }),
    n('courseR', 'Respond: course', 'response', { nextNodes: [], responseTransform: `(
  $co := course.edges[0].node;
  $exists($co.id) ? { "ok": true, "user": $state.context.user, "course": $co, "steps": [steps.edges.node], "progress": [progress.edges.node] }
  : { "ok": false, "error": "No course " & $string($state.context.input.courseId) & ". Open the landing page to load the courses." }
)` }),

    /* check: the step's check, then its progress row */
    n('check', 'Load the step', 'query', { api: 'application', query: STEP_QUERY, nextNodes: ['checkK'],
      variablesTransform: '{ "s": $string($state.context.input.stepId), "u": $state.context.user }' }),
    n('checkK', 'Keep the step', 'mergeContext', { transform: '{ "step": step.edges[0].node, "attested": [progress.edges.node.checkId] }', nextNodes: ['checkHas'] }),
    n('checkHas', 'Step with a check?', 'ifElse', { transform: '$type($state.context.step.checkId) = "string"', onTrueNextNodes: ['checkRun'], onFalseNextNodes: ['noStep'] }),
    n('noStep', 'Respond: no such step', 'response', { responseTransform: '{ "ok": false, "error": "No step " & $string($state.context.input.stepId) & " with a check." }', nextNodes: [] }),
    n('checkRun', 'Run the check', 'executeFlow', { flowId: ID.check, payloadTransform: '{ "ids": [$state.context.step.checkId], "attested": $state.context.attested }', nextNodes: ['checkRow'] }),
    n('checkRow', 'Progress row', 'mergeContext', { nextNodes: ['upQ'], transform: `( $s := $state.context.step; $r := results[0];
  { "result": $r, "row": $merge([${ROW('$exists($r.status) ? $r.status : "fail"')}, { "detail": $r }]) } )` }),

    /* attest: "Mark as done" (or undo) */
    n('attest', 'Load the step', 'query', { api: 'application', query: STEP_QUERY, nextNodes: ['attestRow'],
      variablesTransform: '{ "s": $string($state.context.input.stepId), "u": $state.context.user }' }),
    n('attestRow', 'Progress row', 'mergeContext', { nextNodes: ['attestHas'], transform: `( $s := step.edges[0].node; $st := $state.context.input.done = false ? "open" : "attested";
  { "step": $s, "result": { "id": $s.checkId, "status": $st = "attested" ? "pass" : "attest", "detail": $st = "attested" ? "You marked this as done." : "Not marked as done." },
    "row": $merge([${ROW('$st')}, { "detail": { "attested": $st = "attested" } }]) } )` }),
    n('attestHas', 'Step found?', 'ifElse', { transform: '$type($state.context.step.id) = "string"', onTrueNextNodes: ['upQ'], onFalseNextNodes: ['noStep'] }),

    /* shared: create or update the progress row */
    n('upQ', 'Progress row exists?', 'query', { api: 'application', query: PROGRESS_QUERY, variablesTransform: '{ "id": $state.context.row.id }', nextNodes: ['upHas'] }),
    n('upHas', 'Update or create', 'ifElse', { transform: '$count(row.edges) > 0', onTrueNextNodes: ['upUpd'], onFalseNextNodes: ['upNew'] }),
    n('upNew', 'Create the progress row', 'mutate', { api: 'Application', mutation: mutation('Create', cfg.models.progress), variablesTransform: '{ "p": [ { "create": $state.context.row } ] }', nextNodes: ['upR'] }),
    n('upUpd', 'Update the progress row', 'mutate', { api: 'Application', mutation: mutation('Update', cfg.models.progress),
      variablesTransform: '{ "p": [ { "where": { "id": $state.context.row.id }, "update": $sift($state.context.row, function($v, $k) { $k != "id" }) } ] }', nextNodes: ['upR'] }),
    n('upR', 'Respond: progress', 'response', { responseTransform: '{ "ok": true, "result": $state.context.result, "progress": $state.context.row }', nextNodes: [] }),

    /* mark: the cut-the-cord buttons write evidence the checks read */
    n('mark', 'A known mark?', 'ifElse', { transform: `$state.context.input.kind in ${Q(MARKS)}`, onTrueNextNodes: ['markRun'], onFalseNextNodes: ['markBad'] }),
    n('markBad', 'Respond: unknown mark', 'response', { responseTransform: `{ "ok": false, "error": "kind must be one of ${MARKS.join(', ')}." }`, nextNodes: [] }),
    n('markRun', 'Record the mark (bootcampRecord)', 'executeFlow', { flowId: ID.record, nextNodes: ['passR'],
      payloadTransform: '{ "course": $string($state.context.input.courseId), "kind": $state.context.input.kind, "data": { "by": $state.context.user } }' }),

    /* evidence: what the learner's flows recorded for a course */
    n('evidence', 'Load the evidence', 'query', { api: 'application', query: EVIDENCE_QUERY, variablesTransform: '{ "c": $string($state.context.input.courseId) }', nextNodes: ['evidenceR'] }),
    n('evidenceR', 'Respond: evidence', 'response', { responseTransform: '{ "ok": true, "rows": [evidence.edges.node] }', nextNodes: [] }),

    ...slideNodes(deck),

    n('seed', 'Load the course content (bootcampSeed)', 'executeFlow', { flowId: ID.seed, payloadTransform: '{}', nextNodes: ['passR'] }),
    n('passR', 'Respond', 'response', { responseTransform: '$', nextNodes: [] })
  ];
  return { id: ID.api, header: header(ID.api, 'Screen', 'Bootcamp 301: the API of the landing, course and slides screens. { action: home | prereqs | course { courseId } | check { stepId } | attest { stepId, done } | mark { courseId, kind } | evidence { courseId } | seed | slides | slide { number } | slideSeed | session | present { slide, takeOver? } | stopPresenting, userId? }.'), nodes };
}

export function allFlows(content, deck) {
  return [bootcampCheck(), bootcampRecord(content.courses.map(c => c.id)), bootcampSeed(content), bootcampSlideSeed(deck), bootcampApi(content, deck)];
}
