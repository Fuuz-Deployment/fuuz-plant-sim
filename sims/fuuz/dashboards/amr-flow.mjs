/*
 * amr-flow.mjs: the flows between Fuuz and the simulated AMR fleet. Missions are records in Fuuz (amr-missions.mjs).
 * Everything goes over MQTT, through the gateway's device simsAmrFleetMqtt: subscriptions start the flows, and the flows
 * answer with the Execute Device Function node, function mqttPublish. It publishes with QoS 0 (Fuuz's schema for its qualityOfService accepts no
 * value), so nothing relies on one message: steps are sent until acknowledged, and a robot whose mission got lost asks again.
 *
 * simsAmrMissionNeed, an Integration flow. A robot that needs a mission starts it:
 *   <fleetTopic>-needs { needId, robot, type, runId, sentAt } --> flow: read the next mission for this robot, assign it
 *     --> <fleetTopic>-orders { needId, mission | null }
 *   Next: the earliest queueAt (when it was created, plus half an hour per priority level), so an urgent one goes first and
 *   nothing waits forever. A mission belongs to the robot it was sent to:
 *   if the message was lost, only that robot gets it again, when it asks again. If the assignment was lost after the claim,
 *   the mission is free again at the robot's next request, or for another robot after a minute.
 *
 * simsAmrMissionAck, an Integration flow. Every step of a mission starts it:
 *   <fleetTopic>-steps { missionId, fuuzId, seq, phase, ... } --> flow: record the step --> <fleetTopic>-acks { missionId, seq, ... }
 *   The simulator times the round trip, and sends a step again until it is acknowledged. A mission requested past Fuuz
 *   (REST, MQTT) has no fuuzId and is only acknowledged. The phase REFUSED (with needId, retry, reason) says that the robot
 *   did not take the mission: it waits again, or is closed as rejected.
 *
 * simsAmrMissionRequest, the System flow behind the screen's forms { action, ... }:
 *   options                                              -> { ok, options: { types, stations, robots, priorities, loads } }
 *   request { type, from, to, robot, priority, load }    -> { ok, accepted, missionId, mission, note } | { ok, accepted: false, reason }
 *   samples { count }                                    -> { ok, note }    adds that many waiting missions
 *   cancelWaiting                                        -> { ok, note }
 *   A new mission waits in Fuuz until a robot asks; the flow says so on <fleetTopic>-news, so free robots ask at once.
 *
 * simsAmrMissionHistory, the System flow behind the Missions tab: { page: true, theme } -> the page, otherwise its data.
 */
import fs from 'node:fs';
import { CAN, CLOSED, LIFE, LISTS, OPEN } from './amr-missions.mjs';

export const REQUEST_FLOW = 'simsAmrMissionRequest';
export const ACK_FLOW = 'simsAmrMissionAck';
export const NEED_FLOW = 'simsAmrMissionNeed';
export const HISTORY_FLOW = 'simsAmrMissionHistory';
export const NEED_SUBSCRIPTION = 'sims.simsAmrFleetMqtt.needs';
export const ACK_SUBSCRIPTION = 'sims.simsAmrFleetMqtt.steps';
const DEVICE = 'simsAmrFleetMqtt', FLEET_TOPIC = 'acme/columbus-dc/fleet';

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
/* Fuuz keeps the time of every node of these flows; the Missions tab shows them */
const timed = flow => ({ nodes: flow.nodes.map(n => ({ ...n, logging: { ...LOG, executionMetrics: true } })) });

/* needId and status say whether the change was made: the model's trigger refuses one that comes too late */
const UPDATE = 'mutation($p: [SimsAmrMissionUpdatePayloadInput!]!) { updateSimsAmrMission(payload: $p) { id status needId } }';

/* publish through the gateway: topic and body are JSONata. The request of mqttPublish is a list, so it is one expression
   (an object of expressions, one per field, is for functions that take fields). An error when the gateway or the broker does not take it. */
const publish = (id, name, topic, body, nextNodes = []) => ({ id, name, type: 'executeDeviceFunction V2', logging: LOG, data: { deviceIdTransform: JSON.stringify(DEVICE), functionIdTransform: '"mqttPublish"',
  functionTimeoutSecondsTransform: '8', requestTransform: `[{ "topic": ${topic}, "payload": $string(${body}), "encoding": "UTF8" }]`, nextNodes } });

/* the place of a mission in the queue */
const QUEUE_AT = (at, priority) => `$fromMillis(${at} + ${priority} * 1800000)`;

const WHITELIST = `(
  $s := function($v, $n) { $type($v) = "string" ? $substring($trim($v), 0, $n) : ($type($v) = "number" ? $string($v) : "") };
  $n := $type($.count) = "string" and $match($.count, /^[0-9]{1,3}$/) ? $number($.count) : $type($.count) = "number" ? $floor($.count) : 100;
  {
    "action": $.action in ["options", "samples", "cancelWaiting"] ? $.action : "request",
    "count": $n < 1 ? 1 : $n > 300 ? 300 : $n,
    "request": {
      "type": $s($.type, 24), "from": $uppercase($s($.from, 16)), "to": $uppercase($s($.to, 16)), "robot": $uppercase($s($.robot, 16)),
      "priority": $s($.priority, 2), "load": $s($.load, 40)
    }
  }
)`;

const OPTIONS = JSON.stringify({ ok: true, options: LISTS });

/* the mission to create, or the reason why not */
const CHECK = `(
  $r := $state.context.request; $l := ${JSON.stringify({ types: LISTS.types, stations: LISTS.stations.map(({ id, kind, pickDrop }) => ({ id, kind, pickDrop })), robots: LISTS.robots })};
  $t := $l.types[id = $r.type]; $a := $l.stations[id = $r.from]; $b := $l.stations[id = $r.to];
  $any := $r.robot in ["", "ANY"]; $bot := $l.robots[serial = $r.robot]; $spot := $r.type in ["charge", "park"];
  $reason := $not($exists($t)) ? "Choose a mission type"
    : $not($any) and $not($exists($bot)) ? "Unknown robot " & $r.robot
    : $spot and $any ? "Choose a robot to " & $r.type
    : $not($any) and $not($bot.type in $t.robotTypes) ? $bot.serial & " is a " & $bot.type & " robot; a " & $t.name & " needs a " & $join($t.robotTypes, " or ") & " robot"
    : $r.priority != "" and $not($r.priority in ["1", "2", "3"]) ? "Priority must be 1, 2 or 3"
    : $r.load != "" and $not($contains($r.load, /^[A-Za-z0-9 ._\\/()-]+$/)) ? "Load: letters, digits, spaces and . _ / ( ) -"
    : $r.type = "transport" and $not($exists($a) and $a.pickDrop) ? "Choose a source station"
    : $r.type = "transport" and $not($exists($b) and $b.pickDrop) ? "Choose a destination station"
    : $r.type = "transport" and $a.id = $b.id ? "Source and destination are the same station"
    : $spot and $r.to != "" and $not($b.kind = ($r.type = "charge" ? "charger" : "park")) ? $r.to & " is not a " & ($r.type = "charge" ? "charger" : "parking spot") : null;
  $now := $millis(); $p := $r.priority = "" ? $t.priority : $number($r.priority);
  $reason ? { "reason": $reason } : { "name": $t.name, "create": [{ "create": {
    "status": "WAITING", "missionType": $t.id, "priority": $p, "queueAt": ${QUEUE_AT('$now', '$p')}, "requestedRobot": $any ? "ANY" : $r.robot,
    "requestedAt": $fromMillis($now), "dueAt": $fromMillis($now + $t.slaS * 1000), "source": "Fuuz dashboard", "attempt": 0, "lastSeq": 0,
    "fromStation": $r.type = "transport" ? $r.from : null, "toStation": $t.template or $r.to = "" ? null : $r.to, "load": $r.load = "" ? null : $r.load } }] }
)`;

/* A mix like the warehouse's own work, half of it plain transports; each robot type gets some. Due one after the other,
   as if they had been planned over the coming hours. */
const TRIPS = { pallet: [['RCV-1', 'RCV-2', 'RCV-3'], ['RK-01', 'RK-02', 'RK-03', 'RK-04', 'RK-05', 'RK-06', 'RK-07', 'RK-08']], cart: [['RK-01', 'RK-03', 'RK-05', 'RK-07'], ['PACK-1', 'PACK-2']], tugger: [['KIT-1', 'KIT-2'], ['LINE-1', 'LINE-2', 'LINE-3']] };
const SAMPLES = `(
  $t := ${JSON.stringify(LISTS.types.filter(t => t.template))}; $trips := ${JSON.stringify(Object.values(TRIPS))}; $loads := ${JSON.stringify(LISTS.loads)};
  $one := function($l) { ( $i := $floor($random() * $count($l)); $l[$i] ) };
  $now := $millis();
  { "create": [$map([1..$state.context.count], function($i) { (
    $move := $i % 2 = 0; $x := $one($t); $trip := $trips[$floor($i / 2) % 3]; $p := $random() < 0.15 ? 1 : $random() < 0.7 ? 2 : 3;
    { "create": { "status": "WAITING", "missionType": $move ? "transport" : $x.id, "requestedRobot": "ANY",
      "priority": $p, "queueAt": ${QUEUE_AT('$now', '$p')}, "requestedAt": $fromMillis($now), "dueAt": $fromMillis($now + 900000 + $i * 30000),
      "source": "Sample", "attempt": 0, "lastSeq": 0, "fromStation": $move ? $one($trip[0]) : null, "toStation": $move ? $one($trip[1]) : null, "load": $one($loads) } }
  ) })] }
)`;
const CREATE = 'mutation($p: [SimsAmrMissionCreatePayloadInput!]!) { createSimsAmrMission(payload: $p) { id number missionType priority requestedRobot fromStation toStation load } }';

/* how many waiting missions are cancelled at a time */
const PAGE = 1000;

/* tell the robots that work is waiting; the mission waits in Fuuz whether or not they hear it */
const NEWS = `( $m := $state.context.made[0]; $state.context.action = "request" ? { "type": $m.missionType, "robot": $m.requestedRobot } : { "robot": "ANY" } )`;
const REPLY = `(
  $c := $state.context; $made := $append([], $c.made); $m := $made[0]; $one := $c.action = "request";
  $next := $c.told ? "waiting in Fuuz until a robot asks for a mission" : "waiting in Fuuz; the gateway is not reachable, so robots are not told yet";
  $one ? { "ok": true, "accepted": true, "missionId": $m.number, "note": $next, "mission": {
      "id": $m.number, "type": $m.missionType, "name": $c.name, "phase": "QUEUED", "priority": $m.priority, "pinned": $m.requestedRobot = "ANY" ? null : $m.requestedRobot,
      "stops": [$m.fromStation, $m.toStation][$ != null], "load": $m.load } }
    : { "ok": true, "note": $string($count($made)) & " sample missions added, " & $next }
)`;

export function requestFlow() {
  return { nodes: [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
    { id: 'ctx', name: 'Whitelist Inputs', type: 'setContext', logging: LOG, data: { nextNodes: ['what'], transform: WHITELIST } },
    { id: 'what', name: 'Which Action?', type: 'switch', logging: LOG, data: { branches: [
      { name: 'Pick lists', transform: '$state.context.action = "options"', nextNodes: ['options'] },
      { name: 'New mission', transform: '$state.context.action = "request"', nextNodes: ['check'] },
      { name: 'Sample missions', transform: '$state.context.action = "samples"', nextNodes: ['samples'] },
      { name: 'Cancel waiting ones', transform: '$state.context.action = "cancelWaiting"', nextNodes: ['waiting'] }] } },
    { id: 'options', name: 'Pick Lists of the Site', type: 'transform', logging: LOG, data: { transform: OPTIONS, nextNodes: ['resp'] } },
    { id: 'check', name: 'Check the Mission', type: 'transform', logging: LOG, data: { transform: CHECK, nextNodes: ['ok'] } },
    { id: 'ok', name: 'Valid?', type: 'ifElse', logging: LOG, data: { transform: '$exists(create)', onTrueNextNodes: ['named'], onFalseNextNodes: ['bad'] } },
    { id: 'bad', name: 'Reason', type: 'transform', logging: LOG, data: { transform: '{ "ok": true, "accepted": false, "reason": reason }', nextNodes: ['resp'] } },
    { id: 'named', name: 'Keep the Mission', type: 'mergeContext', logging: LOG, data: { transform: '{ "name": name, "create": create }', nextNodes: ['create'] } },
    { id: 'samples', name: 'Make Sample Missions', type: 'mergeContext', logging: LOG, data: { transform: SAMPLES, nextNodes: ['create'] } },
    { id: 'create', name: 'Create the Missions', type: 'mutate', logging: LOG, data: { api: 'Application', mutation: CREATE, variablesTransform: '{ "p": [$state.context.create] }', nextNodes: ['created'] } },
    { id: 'created', name: 'Keep the Result', type: 'mergeContext', logging: LOG, data: { transform: '{ "made": [createSimsAmrMission] }', nextNodes: ['tryNews'] } },
    { id: 'tryNews', name: 'Try the Gateway', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['news'], catchNextNodes: ['noNews'] } },
    publish('news', 'Tell the Robots (MQTT)', `"${FLEET_TOPIC}-news"`, NEWS, ['told']),
    { id: 'told', name: 'Robots Told', type: 'mergeContext', logging: LOG, data: { transform: '{ "told": true }', nextNodes: ['reply'] } },
    { id: 'noNews', name: 'Gateway Not Reached', type: 'mergeContext', logging: LOG, data: { transform: '{ "told": false }', nextNodes: ['reply'] } },
    { id: 'reply', name: 'What the Form Shows', type: 'transform', logging: LOG, data: { transform: REPLY, nextNodes: ['resp'] } },
    { id: 'waiting', name: 'Waiting Missions', type: 'query', logging: LOG, data: { api: 'Application', query: `query { simsAmrMission(where: { status: { _eq: "WAITING" } }, first: ${PAGE}) { edges { node { id } } } }`, variablesTransform: '{}', nextNodes: ['some'] } },
    { id: 'some', name: 'Any?', type: 'ifElse', logging: LOG, data: { transform: '$count(simsAmrMission.edges) > 0', onTrueNextNodes: ['cancel'], onFalseNextNodes: ['none'] } },
    { id: 'cancel', name: 'Cancel Them', type: 'mutate', logging: LOG, data: { api: 'Application', mutation: UPDATE, variablesTransform: '( $at := $now(); { "p": [simsAmrMission.edges.node.{ "where": { "id": id }, "update": { "status": "CANCELLED", "completedAt": $at, "result": "Cancelled while waiting" } }] } )', nextNodes: ['cancelled'] } },
    { id: 'cancelled', name: 'Count Them', type: 'mergeContext', logging: LOG, note: 'Not the ones a robot got in the meantime: those keep running.', data: {
      transform: `( $n := $count([updateSimsAmrMission][status = "CANCELLED"]); { "cancelled": $sum([$state.context.cancelled, $n]), "more": $n > 0 and $count([updateSimsAmrMission]) = ${PAGE} } )`, nextNodes: ['more'] } },
    { id: 'more', name: 'Another Page?', type: 'ifElse', logging: LOG, data: { transform: '$state.context.more', onTrueNextNodes: ['waiting'], onFalseNextNodes: ['none'] } },
    { id: 'none', name: 'How Many', type: 'transform', logging: LOG, data: { transform: '( $n := $state.context.cancelled; { "ok": true, "note": $n > 0 ? $string($n) & " waiting missions cancelled" : "No mission is waiting" } )', nextNodes: ['resp'] } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
  ] };
}

/* The step from the subscription's message { topic, value: { topic, message (base64), parsedValue } }, with the time the
   flow started. A message that is no step ends at the next node.
   Every node adds about 50 ms to the answer, so there are as few as possible between a message and its answer. */
const STEP = `(
  $m := value.parsedValue;
  { "startedAt": $now(), "replyTo": $replace(value.topic, /-steps$/, "-acks"), "needId": $m.needId, "retry": $m.retry, "reason": $m.reason, "missionId": $m.missionId, "seq": $m.seq, "phase": $m.phase, "fuuzId": $m.fuuzId, "robot": $m.robot, "route": $m.route, "at": $m.sentAt }
)`;
const RECORD = `(
  $c := $state.context; $life := $lookup(${JSON.stringify(LIFE)}, $c.phase);
  { "e": [{ "where": { "id": $c.fuuzId & "-" & $string($c.seq) }, "update": { "recordedAt": $now() },
      "create": { "id": $c.fuuzId & "-" & $string($c.seq), "simsAmrMissionId": $c.fuuzId, "phase": $c.phase, "occurredAt": $c.at, "recordedAt": $now(), "robot": $c.robot } }],
    "p": [{ "where": { "id": $c.fuuzId }, "update": $merge([{ "status": $life[0], "phase": $c.phase, "lastSeq": $c.seq }, { $life[1]: $c.at },
      $c.robot ? { "robot": $c.robot } : {}, $c.route ? { "route": $c.route } : {}]) }] }
)`;
const RECORD_GQL = 'mutation($e: [SimsAmrMissionEventUpsertPayloadInput!]!, $p: [SimsAmrMissionUpdatePayloadInput!]!) { upsertSimsAmrMissionEvent(payload: $e) { id } updateSimsAmrMission(payload: $p) { id status } }';
/* answeredAt is read in this node, after the others ran: the difference is the time in the flow */
const ACK = '( $c := $state.context; { "missionId": $c.missionId, "seq": $c.seq, "startedAt": $c.startedAt, "answeredAt": $now(), "ok": true } )';
/* refused: back to waiting when another robot or another time can do it */
const BACK = `( $c := $state.context; $m := simsAmrMission.edges[0].node; $retry := $c.retry = true;
  { "p": [{ "where": { "id": $m.id }, "update": $merge([{ "status": $retry ? "WAITING" : "REJECTED", "result": $m.robot & ": " & $string($c.reason) }, $retry ? { "robot": null } : { "completedAt": $now() }]) }] } )`;
const picked = (id, name = id) => ({ id, name, label: name });

export function ackFlow() {
  return timed({ nodes: [
    { id: 'ds', name: 'Mission Step from the Fleet Manager', type: 'deviceSubscription', logging: LOG, data: { deviceDriverType: picked('mqtt'), driver: picked('mqttClient'), device: picked('simsAmrFleetMqtt'),
      deviceGateway: picked('sims-gateway'), deviceSubscriptionType: { id: 'mqttTopics', label: 'mqttTopics' }, deviceSubscription: picked(ACK_SUBSCRIPTION), nextNodes: ['step'] } },
    { id: 'step', name: 'Read the Step', type: 'setContext', logging: LOG, data: { transform: STEP, nextNodes: ['what'] } },
    { id: 'what', name: 'Which Step?', type: 'switch', logging: LOG, data: { branches: [
      { name: 'Of a mission from Fuuz', transform: `$type($state.context.missionId) = "string" and $type($state.context.seq) = "number" and $type($state.context.fuuzId) = "string" and $state.context.phase in ${JSON.stringify(Object.keys(LIFE))}`, nextNodes: ['record'] },
      { name: 'Refused by the robot', transform: '$state.context.phase = "REFUSED"', nextNodes: ['offered'] },
      { name: 'Of another mission', transform: '$type($state.context.missionId) = "string" and $type($state.context.seq) = "number"', nextNodes: ['ack'] }] } },
    { id: 'offered', name: 'The Mission as Offered', type: 'query', logging: LOG, note: 'Only while it is still the same offer: it may have gone to another robot since.', data: { api: 'Application',
      query: 'query($id: String!, $need: String!) { simsAmrMission(where: { id: { _eq: $id }, needId: { _eq: $need }, status: { _eq: "SENT" } }, first: 1) { edges { node { id robot } } } }',
      variablesTransform: '{ "id": $string($state.context.fuuzId), "need": $string($state.context.needId) }', nextNodes: ['same'] } },
    { id: 'same', name: 'Still That Offer?', type: 'when', logging: LOG, data: { transform: '$count(simsAmrMission.edges) > 0', nextNodes: ['back'] } },
    { id: 'back', name: 'Back to Waiting, or Rejected', type: 'mutate', logging: LOG, data: { api: 'Application', mutation: UPDATE, variablesTransform: BACK, nextNodes: [] } },
    { id: 'record', name: 'Record the Step', type: 'mutate', logging: LOG, data: { api: 'Application', mutation: RECORD_GQL, variablesTransform: RECORD, nextNodes: ['ack'] } },
    publish('ack', 'Acknowledge to the Fleet Manager (MQTT)', '$state.context.replyTo', ACK)
  ] });
}

/* ---------- a robot needs a mission ---------- */
const NEED = `(
  $m := value.parsedValue;
  { "startedAt": $now(), "replyTo": $replace(value.topic, /-needs$/, "-orders"), "need": { "needId": $m.needId, "robot": $m.robot, "type": $m.type, "runId": $m.runId, "at": $m.sentAt } }
)`;
const MISSION = 'id number missionType priority fromStation toStation load attempt';
/* a robot asks when it is free, so a mission sent to it that it never confirmed did not arrive.
   One mission at most from each, by an index (amr-missions.mjs); nothing is counted. open: what the robot still has. */
const FIND_GQL = `query($types: [String!], $robots: [String!], $robot: String!) {
  next: simsAmrMission(where: { status: { _eq: "WAITING" }, missionType: { _in: $types }, requestedRobot: { _in: $robots } }, orderBy: [{ field: queueAt, direction: asc }], first: 1) { edges { node { ${MISSION} } } }
  unanswered: simsAmrMission(where: { robot: { _eq: $robot }, status: { _eq: "SENT" } }, first: 1) { edges { node { ${MISSION} } } }
  open: simsAmrMission(where: { robot: { _eq: $robot }, status: { _in: ${JSON.stringify(OPEN.filter(s => s !== 'SENT'))} } }, first: 50) { edges { node { id runId } } }
}`;
/* lost: missions this robot had in an earlier run of the simulator; nobody drives them any more */
const PICK = `( $m := [unanswered.edges.node, next.edges.node][0]; $run := $state.context.need.runId;
  { "mission": $exists($m) ? $m : null, "lost": [open.edges.node[$not(runId = $run)].id] } )`;
const CLAIM_GQL = 'mutation($e: [SimsAmrMissionEventCreatePayloadInput!]!) { createSimsAmrMissionEvent(payload: $e) { id } }';
const CLAIM = `( $m := $state.context.mission; $at := $now();
  { "e": [{ "create": { "id": $m.id & "-sent-" & $string($m.attempt + 1), "simsAmrMissionId": $m.id, "phase": "SENT", "occurredAt": $at, "recordedAt": $at, "robot": $state.context.need.robot } }] } )`;
const ASSIGN = `( $c := $state.context;
  { "p": [{ "where": { "id": $c.mission.id }, "update": { "status": "SENT", "robot": $c.need.robot, "needId": $c.need.needId, "runId": $c.need.runId, "neededAt": $c.need.at, "sentAt": $now(), "attempt": $c.mission.attempt + 1, "lastSeq": 0, "result": null } }] } )`;
/* Whose claim it is, and whether it was used. A claim that led nowhere is given up by raising the number of attempts, which
   makes the next claim another event: at once by the robot that made it, by another robot only when it is a minute old,
   because until then the assignment may still be under way. */
const CLAIMED_GQL = `query($event: String!, $id: String!) {
  claim: simsAmrMissionEvent(where: { id: { _eq: $event } }, first: 1) { edges { node { id robot recordedAt } } }
  simsAmrMission(where: { id: { _eq: $id } }, first: 1) { edges { node { id status } } }
}`;
const UNUSED = `( $e := claim.edges[0].node;
  $exists($e) and simsAmrMission.edges[0].node.status = "WAITING" and ($e.robot = $state.context.need.robot or $toMillis($e.recordedAt) < $millis() - 60000) )`;
const OFFER = `( $c := $state.context; $m := $c.mission;
  { "needId": $c.need.needId, "startedAt": $c.startedAt, "answeredAt": $now(), "reason": $c.reason,
    "mission": $m ? { "id": $m.number, "fuuzId": $m.id, "type": $m.missionType, "from": $m.fromStation, "to": $m.toStation, "priority": $m.priority, "load": $m.load } : null } )`;

export function needFlow() {
  return timed({ nodes: [
    { id: 'ds', name: 'A Robot Needs a Mission', type: 'deviceSubscription', logging: LOG, data: { deviceDriverType: picked('mqtt'), driver: picked('mqttClient'), device: picked('simsAmrFleetMqtt'),
      deviceGateway: picked('sims-gateway'), deviceSubscriptionType: { id: 'mqttTopics', label: 'mqttTopics' }, deviceSubscription: picked(NEED_SUBSCRIPTION), nextNodes: ['need'] } },
    { id: 'need', name: 'Read the Request', type: 'setContext', logging: LOG, data: { transform: NEED, nextNodes: ['is'] } },
    { id: 'is', name: 'A Robot of This Fleet?', type: 'when', logging: LOG, data: { transform: `$type($state.context.need.needId) = "string" and $state.context.need.robot in ${JSON.stringify(LISTS.robots.map(r => r.serial))} and $state.context.need.type in ${JSON.stringify(Object.keys(CAN))}`, nextNodes: ['find'] } },
    { id: 'find', name: 'The Next Mission for It', type: 'query', logging: LOG, data: { api: 'Application', query: FIND_GQL,
      variablesTransform: `( $n := $state.context.need; { "types": $lookup(${JSON.stringify(CAN)}, $n.type), "robots": ["ANY", $n.robot], "robot": $n.robot } )`, nextNodes: ['pick'] } },
    { id: 'pick', name: 'Keep the Mission', type: 'mergeContext', logging: LOG, data: { transform: PICK, nextNodes: ['any', 'lost'] } },
    { id: 'lost', name: 'Lost Missions?', type: 'when', logging: LOG, data: { transform: '$count($state.context.lost) > 0', nextNodes: ['close'] } },
    { id: 'close', name: 'Close the Lost Ones', type: 'mutate', logging: LOG, data: { api: 'Application', mutation: UPDATE,
      variablesTransform: '( $at := $now(); { "p": [$state.context.lost.{ "where": { "id": $ }, "update": { "status": "FAILED", "completedAt": $at, "result": "The simulator restarted while it was running" } }] } )', nextNodes: [] } },
    { id: 'any', name: 'Is There One?', type: 'ifElse', logging: LOG, data: { transform: '$type($state.context.mission) = "object"', onTrueNextNodes: ['try'], onFalseNextNodes: ['offer'] } },
    { id: 'try', name: 'Only for One Robot', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['claim'], catchNextNodes: ['claimed'] } },
    { id: 'claim', name: 'Claim It', type: 'mutate', logging: LOG, note: 'A second event with this id is refused, so two robots never get the same mission.', data: { api: 'Application', mutation: CLAIM_GQL, variablesTransform: CLAIM, nextNodes: ['assign'] } },
    { id: 'assign', name: 'Assign It to the Robot', type: 'mutate', logging: LOG, data: { api: 'Application', mutation: UPDATE, variablesTransform: ASSIGN, nextNodes: ['got'] } },
    { id: 'got', name: 'Did It Get It?', type: 'ifElse', logging: LOG, data: { transform: '( $m := [updateSimsAmrMission][0]; $m.status = "SENT" and $m.needId = $state.context.need.needId )', onTrueNextNodes: ['offer'], onFalseNextNodes: ['nothing'] } },
    { id: 'claimed', name: 'The Claim on It', type: 'query', logging: LOG, data: { api: 'Application', query: CLAIMED_GQL,
      variablesTransform: '( $m := $state.context.mission; { "id": $m.id, "event": $m.id & "-sent-" & $string($m.attempt + 1) } )', nextNodes: ['unused'] } },
    { id: 'unused', name: 'Was It Given Up?', type: 'ifElse', logging: LOG, data: { transform: UNUSED, onTrueNextNodes: ['taken'], onFalseNextNodes: ['nothing'] } },
    { id: 'taken', name: 'Free It for the Next Request', type: 'mutate', logging: LOG, data: { api: 'Application', mutation: UPDATE, variablesTransform: '{ "p": [{ "where": { "id": $state.context.mission.id }, "update": { "attempt": $state.context.mission.attempt + 1 } }] }', nextNodes: ['nothing'] } },
    { id: 'nothing', name: 'No Mission for Now', type: 'mergeContext', logging: LOG, data: { transform: '{ "mission": null, "reason": "The mission went to another robot, or could not be sent" }', nextNodes: ['offer'] } },
    publish('offer', 'Send It to the Robot (MQTT)', '$state.context.replyTo', OFFER)
  ] });
}

/* ---------- the Missions tab ---------- */
const HISTORY_FIELDS = 'id number status missionType priority requestedRobot robot route fromStation toStation load source attempt result phase requestedAt dueAt neededAt sentAt receivedAt acknowledgedAt startedAt inProcessAt completedAt';
/* no "not equal" in Fuuz's filters: every status but WAITING */
const HISTORY_GQL = `query {
  sent: simsAmrMission(where: { status: { _in: ${JSON.stringify([...OPEN, ...CLOSED])} } }, orderBy: [{ field: requestedAt, direction: desc }, { field: sentAt, direction: desc }], first: 300) { edges { node { ${HISTORY_FIELDS} } } }
  waiting: simsAmrMission(where: { status: { _eq: "WAITING" } }, orderBy: [{ field: queueAt, direction: asc }], first: 50) { total edges { node { ${HISTORY_FIELDS} } } }
  simsAmrMissionEvent(orderBy: [{ field: occurredAt, direction: desc }], first: 1000) { edges { node { simsAmrMissionId phase occurredAt robot } } }
}`;
const TIMES_GQL = `query($since: DateTime!) { dataFlowExecutionMetric(where: { dataFlowId: { _in: ["${NEED_FLOW}", "${ACK_FLOW}"] }, createdAt: { _gte: $since } }, orderBy: [{ field: createdAt, direction: desc }], first: 1000) { edges { node { dataFlowId nodeId errored executionTimeMs } } } }`;
/* rows as lists, times as numbers: a third of the size. JavaScript (ES5): JSONata is slow on this many rows. */
const ROWS = `
function t(x) { return x ? Date.parse(x) : 0; }
function s(x) { return x || ""; }
function nodes(c) { return ((c && c.edges) || []).map(function (e) { return e.node; }); }
var times = {}, order = ${JSON.stringify([[NEED_FLOW, needFlow()], [ACK_FLOW, ackFlow()]].map(([id, f]) => [id, f.nodes.map(n => [n.id, n.name])]))};
($state.context.times || []).forEach(function (x) { if (x.errored) { return; } var k = x.dataFlowId + " " + x.nodeId; (times[k] = times[k] || []).push(x.executionTimeMs); });
var flows = order.map(function (f) {
  return { id: f[0], nodes: f[1].map(function (n) {
    var l = (times[f[0] + " " + n[0]] || []).sort(function (a, b) { return a - b; });
    return { name: n[1], runs: l.length, median: l[Math.floor(l.length / 2)], p90: l[Math.floor(0.9 * (l.length - 1))] };
  }).filter(function (n) { return n.runs; }) };
});
return { history: JSON.stringify({ at: Date.now(), flows: flows, waiting: $.waiting.total,
  rows: nodes($.waiting).concat(nodes($.sent)).map(function (m) {
    return { r: [m.id, m.number, m.status, m.missionType, m.priority, s(m.robot), m.route || [m.fromStation, m.toStation].filter(Boolean).join(" \u2192 "), s(m.load), s(m.source), s(m.result),
      m.requestedRobot, t(m.dueAt), t(m.requestedAt), t(m.neededAt), t(m.sentAt), t(m.receivedAt), t(m.acknowledgedAt), t(m.startedAt), t(m.inProcessAt), t(m.completedAt)] };
  }),
  events: nodes($.simsAmrMissionEvent).map(function (e) { return { e: [e.simsAmrMissionId, e.phase, t(e.occurredAt), s(e.robot)] }; }) }) };`;
const HERE = new URL('./', import.meta.url), rd = f => fs.readFileSync(new URL(f, HERE), 'utf8');
const slim = t => t.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(l => l.trim()).filter(Boolean).join('\n');
export const historyHtml = () => '<!doctype html><html><head><meta charset="utf-8"><title>Missions</title><style>' + rd('kit.css').split('\n').map(l => l.trim()).join('') + slim(rd('amr-history.css')) + '</style></head><body><div class="wrap" id="root"></div>'
  + '<script>window.__THEME__="@THEME@";</script><script>' + slim(rd('kit.js') + '\n' + rd('amr-history.js')).replace(/<\/script>/gi, '<\\/script>') + '</script></body></html>';
/* the render node runs in Fuuz's ES5 sandbox (build.mjs) */
const renderer = () => ['var HTML = ' + JSON.stringify(historyHtml()) + ';', 'var Q = String.fromCharCode(34);',
  'var html = HTML.split("@THEME@").join(String($state.context.theme || "").replace(/[^A-Za-z]/g, ""));',
  'var esc = html.split("&").join("&amp;").split(Q).join("&quot;");',
  'return { markdown: "<iframe title=" + Q + "Missions" + Q + " sandbox=" + Q + "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" + Q + " style=" + Q + "width:100%;height:900px;border:0;display:block;background:transparent" + Q + " srcdoc=" + Q + esc + Q + "></iframe>" };'].join('\n');

export function historyFlow() {
  return { nodes: [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
    { id: 'ctx', name: 'Page or Data', type: 'setContext', logging: LOG, data: { transform: '{ "page": $.page = true, "theme": $exists($.theme) ? $string($.theme) : "" }', nextNodes: ['which'] } },
    { id: 'which', name: 'The Page?', type: 'ifElse', logging: LOG, data: { transform: '$state.context.page', onTrueNextNodes: ['render'], onFalseNextNodes: ['try'] } },
    { id: 'render', name: 'Render the Page', type: 'javascriptTransform', logging: LOG, data: { transform: renderer(), nextNodes: ['resp'] } },
    { id: 'try', name: 'If the User May See Them', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['times'], catchNextNodes: ['read'] } },
    { id: 'times', name: 'Node Times', type: 'query', logging: LOG, data: { api: 'Application', query: TIMES_GQL, variablesTransform: '{ "since": $fromMillis($millis() - 3600000) }', nextNodes: ['keep'] } },
    { id: 'keep', name: 'Keep the Times', type: 'mergeContext', logging: LOG, data: { transform: '{ "times": [dataFlowExecutionMetric.edges.node] }', nextNodes: ['read'] } },
    { id: 'read', name: 'Missions and Their Events', type: 'query', logging: LOG, data: { api: 'Application', query: HISTORY_GQL, variablesTransform: '{}', nextNodes: ['rows'] } },
    { id: 'rows', name: 'Rows for the Page', type: 'javascriptTransform', logging: LOG, data: { transform: ROWS, nextNodes: ['resp'] } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
  ] };
}

/* the flows the dashboards add besides the shared render flow (push.mjs --only flows) */
export const AMR_FLOWS = [
  { id: REQUEST_FLOW, moduleId: 'simsAmr', typeId: 'System', description: 'AMR fleet: the missions a user creates in Fuuz. Request { action: options | request | samples | cancelWaiting, ... }. A new mission waits until a robot asks for one.', flow: requestFlow },
  { id: NEED_FLOW, moduleId: 'simsAmr', typeId: 'Integration', description: 'AMR fleet: a robot needs a mission. Finds the best waiting one for it, assigns it and publishes it for the robot.', flow: needFlow },
  { id: ACK_FLOW, moduleId: 'simsAmr', typeId: 'Integration', description: 'AMR fleet: records every step of a mission and acknowledges it to the fleet manager, which times the round trip.', flow: ackFlow },
  { id: HISTORY_FLOW, moduleId: 'simsAmr', typeId: 'System', description: 'AMR fleet: the Missions tab, its page and its data.', flow: historyFlow }];
