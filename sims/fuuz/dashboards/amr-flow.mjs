/*
 * amr-flow.mjs: the System flow behind the AMR dashboard's "Send mission request" panel.
 *
 *   screen: native request form -- Flow Button --> inline web flow -- Execute Flow { flowId: simsAmrMissionRequest, payload } --> flow
 *   (the form's options load with $executeFlow(simsAmrMissionRequest, { action: 'options' }); the dashboard page makes no API calls)
 *   flow -- $executeDeviceFunction(simsAmrFleetRest, HTTPRequest) through plant-sim-gateway --> fleet manager REST (:8090)
 *
 *   payload { action: 'options' }                                   -> { ok, options: { types, stations, robots, priorities, loads } }
 *   payload { action: 'request', type, from, to, robot, priority, load, requestId }
 *                                                                   -> { ok, accepted, missionId, mission } | { ok, accepted: false, reason }
 * The whitelist node keeps only those fields, as trimmed strings of bounded length; the fleet manager validates the values
 * (types, stations, robots, priorities). An HTTP Client device is how an MES talks to a fleet manager's REST API; the
 * gateway's mqttClient publish has no reply, so it could not show the accepted id or the rejection reason.
 */
export const REQUEST_FLOW = 'simsAmrMissionRequest';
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
    : ( $o := $call({ "type": "POST", "path": "/api/v1/mission-requests", "data": $c.request, "responseType": "json" });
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

/* the flows the dashboards add besides the shared render flow (push.mjs --only flows) */
export const AMR_FLOWS = [{ id: REQUEST_FLOW, moduleId: 'simsAmr',
  description: 'AMR fleet dashboard: mission request pick lists and submission. Request {action: options|request, type, from, to, robot, priority, load, requestId}; calls the fleet manager REST API through the HTTP Client device ' + REST_DEVICE + ' and returns its answer.',
  flow: requestFlow }];
