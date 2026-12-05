/*
 * handshake.mjs: Open Protocol on Fuuz's standard TCP Socket driver (driver id tcpSocket, catalog package TCPClient), with
 * no custom gateway code. The standard driver connects to host:port and, when the device configuration names a data flow
 * (dataFlowId), hands every received chunk to that flow as { data: { value: <base64> } } and writes the flow's answer back
 * to the socket. With writeOnConnect it also calls the flow on every connect and reconnect, with value null; on the
 * gateway that value arrives missing, so the flow treats missing, null and empty alike as a connect.
 *
 * This Edge flow is that data flow: one JSONata response, so it runs on any gateway.
 *   connect (value null)       -> MID 0001 Communication start
 *   MID 0002 start acknowledge -> MID 0060 subscribe to last tightening result
 *   MID 0061 tightening result -> MID 0062 acknowledge
 *   anything else              -> nothing (null: the driver writes nothing back)
 * The results reach Fuuz through the device's tcpSocketReceiveData subscription as base64 chunks; the dashboards decode
 * MID 0061 from them (native/decode.js and dashboards/page.js, opResult).
 *
 * No keep-alive: the flow only runs when data arrives. While the station tightens (one result every CycleTimeS, 8 s by
 * default) each MID 0062 keeps the session open. A station idle for 15 s closes the socket, and the driver reconnects 5 s
 * later and starts again. The custom driver in this folder (index.js) sends MID 9999 instead, where it can be installed.
 *
 * Device configuration: { "host": "<controller>", "port": 4545, "dataFlowId": "simsTorqueOpenProtocol", "writeOnConnect": true }
 */
export const OP_HANDSHAKE_FLOW = 'simsTorqueOpenProtocol';

/* the JSONata of the response node: frames are 4-digit length, 4-digit MID, 3-digit revision, 9 spare header
   characters, data, NUL */
export const HANDSHAKE_JSONATA = `(
  $frame := function($mid) { "0020" & $mid & "001" & "0" & "01" & "01" & "    " & "\\u0000" };
  $v := data.value;
  ($not($exists($v)) or $v = null or $v = "") ? $frame("0001") : (
    $frames := $filter($split($base64decode($v), "\\u0000"), function($f) { $length($replace($f, /^[\\r\\n]+/, "")) >= 20 });
    $mids := $frames.$substring($replace($, /^[\\r\\n]+/, ""), 4, 4);
    $out := $join($map($mids, function($m) { $m = "0002" ? $frame("0060") : $m = "0061" ? $frame("0062") : "" }));
    $out = "" ? null : $out
  )
)`;

/* the flow, in the builders' flow shape ({ id, header, nodes, bindToGateway }): an Edge flow bound to the gateway */
export function handshakeFlow({ moduleId = 'simsTorque', trace = false } = {}) {
  const log = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: trace };
  return {
    id: OP_HANDSHAKE_FLOW,
    header: { name: OP_HANDSHAKE_FLOW, dataFlowTypeId: 'Edge', moduleId, active: true, logLevelId: 'Info',
      description: 'Open Protocol session for a torque controller on the standard TCP Socket driver: MID 0001 on connect, MID 0060 after the start acknowledge, MID 0062 after each result. The device names this flow as its dataFlowId (writeOnConnect true); bound to the gateway.' },
    nodes: [
      { id: 'req', name: 'Request', type: 'request', logging: log, data: { nextNodes: ['resp'] } },
      { id: 'resp', name: 'Reply', type: 'response', logging: log, data: { responseTransform: HANDSHAKE_JSONATA, nextNodes: [] } }
    ],
    bindToGateway: true
  };
}

/* the device configuration for a controller at host:port */
export const handshakeDeviceConfig = (host, port = 4545) => ({ host, port, dataFlowId: OP_HANDSHAKE_FLOW, writeOnConnect: true });
