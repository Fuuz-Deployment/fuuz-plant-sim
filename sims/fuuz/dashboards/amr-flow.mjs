/*
 * amr-flow.mjs: the flows between the AMR dashboard, Fuuz and the fleet manager: the request a user sends, and the
 * acknowledgment of every step the mission then takes.
 *
 * simsAmrMissionRequest, the System flow behind the dashboard's "Send mission request" panel:
 *
 *   screen: native request form -- Flow Button --> inline web flow -- Execute Flow { flowId: simsAmrMissionRequest, payload } --> flow
 *   (the form's options load with $executeFlow(simsAmrMissionRequest, { action: 'options' }); the dashboard page makes no API calls)
 *   flow -- $executeDeviceFunction(simsAmrFleetRest, HTTPRequest) through sims-gateway --> fleet manager REST (:8090)
 *
 *   payload { action: 'options' }                                   -> { ok, options: { types, stations, robots, priorities, loads } }
 *   payload { action: 'request', type, from, to, robot, priority, load, requestId }
 *                                                                   -> { ok, accepted, missionId, mission } | { ok, accepted: false, reason }
 * The whitelist node keeps only those fields, as trimmed strings of bounded length; the fleet manager validates the values
 * (types, stations, robots, priorities). sentAt lets the simulator time the request's way from Fuuz. An HTTP Client device is how an MES talks to a fleet manager's REST API; the
 * gateway's mqttClient publish has no reply, so it could not show the accepted id or the rejection reason.
 *
 * simsAmrMissionAck, an Integration flow the device subscription sims.simsAmrFleetMqtt.steps starts:
 *   <fleetTopic>-steps { missionId, seq, phase, ... } --> flow --> POST /api/v1/mission-acks { missionId, seq, startedAt, answeredAt, ok }
 * MQTT carries no reply, so the flow posts its result back; the simulator times the round trip (its page, "Fuuz response time").
 */
export const REQUEST_FLOW = 'simsAmrMissionRequest';
export const ACK_FLOW = 'simsAmrMissionAck';
export const ACK_SUBSCRIPTION = 'sims.simsAmrFleetMqtt.steps';
export const REST_DEVICE = 'simsAmrFleetRest';

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };

const WHITELIST = `(
  $s := function($v, $n) { $type($v) = "string" ? $substring($trim($v), 0, $n) : ($type($v) = "number" ? $string($v) : "") };
  {
    "action": $.action = "options" ? "options" : "request",
    "request": {
      "type": $s($.type, 24), "from": $s($.from, 16), "to": $s($.to, 16), "robot": $s($.robot, 16),
      "priority": $s($.priority, 2), "load": $s($.load, 40), "requestId": $s($.requestId, 48),
      "source": "Fuuz dashboard"
    }
  }
)`;

const CALL = `(
  $c := $state.context;
  $call := function($req) { (
    $x := $executeDeviceFunction({ "deviceId": "${REST_DEVICE}", "functionId": "HTTPRequest", "request": $req, "functionTimeoutSeconds": 8 });
    $x.error ? { "error": $string($x.error) } : (
      $r := $x.response;
      $raw := $exists($r.body) ? $r.body : ($exists($r.data) ? $r.data : $r);
      { "body": $type($raw) = "string" ? $eval($raw) : $raw }
    )
  ) };
  $c.action = "options"
    ? ( $o := $call({ "type": "GET", "path": "/api/v1/mission-options", "responseType": "json" });
        $o.error ? { "ok": false, "reason": "Fleet manager unreachable: " & $o.error } : { "ok": true, "options": $o.body } )
    : ( $o := $call({ "type": "POST", "path": "/api/v1/mission-requests", "data": $merge([$c.request, { "sentAt": $now() }]), "responseType": "json" });
        $o.error ? { "ok": false, "accepted": false, "reason": "Fleet manager unreachable: " & $o.error } : $merge([{ "ok": true }, $o.body]) )
)`;

export function requestFlow() {
  return { nodes: [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['ctx'] } },
    { id: 'ctx', name: 'Whitelist Inputs', type: 'setContext', logging: LOG, data: { nextNodes: ['try'], transform: WHITELIST } },
    { id: 'try', name: 'Try Fleet Manager', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['call'], catchNextNodes: ['fail'] } },
    { id: 'call', name: 'Call Fleet Manager REST (HTTP Client)', type: 'transform', logging: LOG, data: { nextNodes: ['resp'], transform: CALL } },
    { id: 'fail', name: 'Device Function Failed', type: 'transform', logging: LOG, data: { nextNodes: ['resp'], transform: '{ "ok": false, "accepted": false, "reason": "Device function failed: " & $string($) }' } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
  ] };
}

/* The step from the subscription's message { topic, value: { topic, message (base64), parsedValue } }, with the time the
   flow started. A message that is no step ends at the next node. */
const STEP = `(
  $m := value.parsedValue;
  { "startedAt": $now(), "missionId": $m.missionId, "seq": $m.seq, "phase": $m.phase }
)`;
/* answeredAt is read in this node, after the others ran: the difference is the time in the flow */
const ACK = `(
  $c := $state.context;
  $x := $executeDeviceFunction({ "deviceId": "${REST_DEVICE}", "functionId": "HTTPRequest", "functionTimeoutSeconds": 8, "request": {
    "type": "POST", "path": "/api/v1/mission-acks", "responseType": "json",
    "data": { "missionId": $c.missionId, "seq": $c.seq, "startedAt": $c.startedAt, "answeredAt": $now(), "ok": true } } });
  $x.error ? $error("Acknowledgment of " & $c.missionId & " " & $c.phase & " failed: " & $string($x.error)) : $x.response
)`;
const picked = (id, name = id) => ({ id, name, label: name });

export function ackFlow() {
  return { nodes: [
    { id: 'ds', name: 'Mission Step from the Fleet Manager', type: 'deviceSubscription', logging: LOG, data: { deviceDriverType: picked('mqtt'), driver: picked('mqttClient'), device: picked('simsAmrFleetMqtt'),
      deviceGateway: picked('sims-gateway'), deviceSubscriptionType: { id: 'mqttTopics', label: 'mqttTopics' }, deviceSubscription: picked(ACK_SUBSCRIPTION), nextNodes: ['step'] } },
    { id: 'step', name: 'Read the Step', type: 'setContext', logging: LOG, data: { transform: STEP, nextNodes: ['is'] } },
    { id: 'is', name: 'A Mission Step?', type: 'when', logging: LOG, data: { transform: '$exists($state.context.missionId) and $type($state.context.seq) = "number"', nextNodes: ['ack'] } },
    { id: 'ack', name: 'Acknowledge to the Fleet Manager (HTTP Client)', type: 'transform', logging: LOG, data: { transform: ACK, nextNodes: [] } }
  ] };
}

/* the flows the dashboards add besides the shared render flow (push.mjs --only flows) */
export const AMR_FLOWS = [{ id: REQUEST_FLOW, moduleId: 'simsAmr', typeId: 'System',
  description: 'AMR fleet dashboard: mission request pick lists and submission. Request {action: options|request, type, from, to, robot, priority, load, requestId}; calls the fleet manager REST API through the HTTP Client device ' + REST_DEVICE + ' and returns its answer.',
  flow: requestFlow },
{ id: ACK_FLOW, moduleId: 'simsAmr', typeId: 'Integration',
  description: 'AMR fleet: acknowledges every step of a requested mission. Started by the fleet manager\'s fleet-steps topic; posts its result to the fleet manager REST API through the HTTP Client device ' + REST_DEVICE + ', which times the round trip.',
  flow: ackFlow }];
