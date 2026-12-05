/*
 * flows.mjs: Open Protocol (torque controllers) on Fuuz's standard TCP Socket driver (driver id tcpSocket, catalog package
 * TCPClient), with no custom gateway code. The controller keeps speaking Open Protocol; three flows do the client's part.
 *
 *   simsTorqueOpenProtocol  Edge, bound to the gateway, named by the device as its dataFlowId (writeOnConnect true).
 *                           The driver hands it every received chunk as { data: { value: <base64> } } and writes its
 *                           answer back to the socket; on every connect and reconnect it calls it with no value.
 *                             connect                     -> MID 0001 Communication start
 *                             MID 0002 start acknowledge  -> MID 0060 subscribe to last tightening result
 *                             MID 0061 tightening result  -> MID 0062 acknowledge
 *                             anything else               -> nothing (null: the driver writes nothing back)
 *   simsTorqueKeepAlive     Edge, bound to the gateway: MID 9999 every 10 s through the device's tcpWrite function, so
 *                           an idle station (tool disabled, line stopped) does not drop the session after 15 s.
 *   simsTorqueCommand       System: sends a command to the controller through tcpWrite. Payload, one of
 *                             { "command": "disableTool" }                  MID 0042
 *                             { "command": "enableTool" }                   MID 0043
 *                             { "command": "selectPset", "pset": 7 }        MID 0018
 *                             { "command": "batchSize", "pset": 7, "size": 4 } MID 0019
 *                             { "mid": "0019", "data": "00704" }            any MID with its data field
 *                           It returns the driver's reply ("Data was written."). The controller's answer (MID 0005 accepted, MID 0004 error) arrives on the socket like any
 *                           other chunk: the device subscription publishes it and the dashboards skip it.
 *
 * The results reach Fuuz through the device's tcpSocketReceiveData subscription as base64 chunks; the dashboards decode
 * MID 0061 from them (native/decode.js and dashboards/page.js, opResult).
 *
 * Device configuration: { "host": "<controller>", "port": 4545, "dataFlowId": "simsTorqueOpenProtocol", "writeOnConnect": true }
 */
export const OP_HANDSHAKE_FLOW = 'simsTorqueOpenProtocol';
export const OP_KEEPALIVE_FLOW = 'simsTorqueKeepAlive';
export const OP_COMMAND_FLOW = 'simsTorqueCommand';
export const OP_DEVICE = 'simsTorqueSt10';

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
const q = s => JSON.stringify(s);

/* a frame: 4-digit length, 4-digit MID, revision 001, 9 header characters (no-ack flag, station, spindle, 4 spare), the
   data field, NUL. The length counts everything but the NUL. */
const FRAME_FN = `$frame := function($mid, $data) { (
    $d := $exists($data) ? $string($data) : "";
    $substring("0000" & $string(20 + $length($d)), -4) & $mid & "001" & "0" & "01" & "01" & "    " & $d & "\\u0000"
  ) }`;

/* the session (response node of simsTorqueOpenProtocol). On the gateway the connect call's value arrives missing (the
   driver passes null), so missing, null and empty are all a connect. */
export const HANDSHAKE_JSONATA = `(
  ${FRAME_FN};
  $v := data.value;
  ($not($exists($v)) or $v = null or $v = "") ? $frame("0001") : (
    $frames := $filter($split($base64decode($v), "\\u0000"), function($f) { $length($replace($f, /^[\\r\\n]+/, "")) >= 20 });
    $mids := $frames.$substring($replace($, /^[\\r\\n]+/, ""), 4, 4);
    $out := $join($map($mids, function($m) { $m = "0002" ? $frame("0060") : $m = "0061" ? $frame("0062") : "" }));
    $out = "" ? null : $out
  )
)`;

/* the command (simsTorqueCommand): payload -> { mid, frame } */
export const COMMAND_JSONATA = `(
  ${FRAME_FN};
  $pad := function($n, $w) { $substring("000000" & $string($n), -$w) };
  $c := command;
  $mid := $c = "disableTool" ? "0042" : $c = "enableTool" ? "0043" : $c = "selectPset" ? "0018" : $c = "batchSize" ? "0019"
    : $exists(mid) ? $pad($number(mid), 4) : $error("command must be disableTool, enableTool, selectPset or batchSize, or give mid (and data)");
  $data := $c = "selectPset" ? $pad(pset, 3) : $c = "batchSize" ? $pad(pset, 3) & $pad(size, 2) : $c ? "" : data;
  { "mid": $mid, "frame": $frame($mid, $data) }
)`;

const writeNode = (id, name, deviceId, frameExpr, next = []) => ({ id, name, type: 'executeDeviceFunction V2', logging: LOG, data: {
  deviceIdTransform: q(deviceId), functionIdTransform: q('tcpWrite'), functionTimeoutSecondsTransform: '5',
  requestTransform: { data: frameExpr }, nextNodes: next } });

/* the flows, in the builders' flow shape ({ id, header, nodes, bindToGateway }) */
export function handshakeFlow({ moduleId = 'simsTorque', trace = false } = {}) {
  const log = { ...LOG, enableTraceLogging: trace };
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

export function keepAliveFlow({ moduleId = 'simsTorque', deviceId = OP_DEVICE, everyS = 10 } = {}) {
  const extra = Math.floor(60 / everyS) - 1;
  const nodes = [{ id: 'sched', name: 'Every minute', type: 'cronSchedule', logging: LOG, data: { schedule: '* * * * *', payload: {}, nextNodes: extra > 0 ? ['try', 'wait1'] : ['try'] } }];
  for (let k = 1; k <= extra; k++) { nodes.push({ id: `wait${k}`, name: `+${k * everyS} s`, type: 'delay', logging: LOG, data: { delay: everyS * 1000, nextNodes: k < extra ? ['try', `wait${k + 1}`] : ['try'] } }); }
  nodes.push(
    /* while the socket is down tcpWrite fails; the driver reconnects on its own */
    { id: 'try', name: 'Try', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['write'], catchNextNodes: [] } },
    writeNode('write', 'MID 9999 keep alive', deviceId, `(${FRAME_FN}; $frame("9999"))`)
  );
  return {
    id: OP_KEEPALIVE_FLOW,
    header: { name: OP_KEEPALIVE_FLOW, dataFlowTypeId: 'Edge', moduleId, active: true, logLevelId: 'Info',
      description: `Open Protocol keep-alive: MID 9999 every ${everyS} s to ${deviceId} through tcpWrite, so an idle torque controller keeps the session. Bound to the gateway.` },
    nodes,
    bindToGateway: true
  };
}

export function commandFlow({ moduleId = 'simsTorque', deviceId = OP_DEVICE } = {}) {
  return {
    id: OP_COMMAND_FLOW,
    header: { name: OP_COMMAND_FLOW, dataFlowTypeId: 'System', moduleId, active: true, logLevelId: 'Info',
      description: `Sends an Open Protocol command to ${deviceId} through tcpWrite: { command: disableTool | enableTool | selectPset (pset) | batchSize (pset, size) } or { mid, data }. Returns the driver's reply; the controller's answer (MID 0005 / 0004) arrives on the device subscription.` },
    nodes: [
      { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['build'] } },
      { id: 'build', name: 'Build the frame', type: 'transform', logging: LOG, data: { transform: COMMAND_JSONATA, nextNodes: ['write'] } },
      writeNode('write', 'Write to the controller', deviceId, 'frame', ['resp']),
      { id: 'resp', name: 'Reply', type: 'response', logging: LOG, data: { responseTransform: '$', nextNodes: [] } }
    ],
    bindToGateway: false
  };
}

/* the device configuration for a controller at host:port */
export const handshakeDeviceConfig = (host, port = 4545) => ({ host, port, dataFlowId: OP_HANDSHAKE_FLOW, writeOnConnect: true });
