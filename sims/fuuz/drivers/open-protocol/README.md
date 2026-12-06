# Open Protocol torque controllers on the standard TCP Socket driver

The torque simulator (`sims/apps/openprotocol-torque`) speaks Open Protocol, like a real controller. Fuuz talks to it
with its own **TCP Socket** driver (driver id `tcpSocket`, catalog package `TCPClient`) and three flows. There is no
custom gateway code.

| Flow | Type | What it does |
|---|---|---|
| `simsTorqueOpenProtocol` | Edge, bound to the gateway | The session. The device names it as its `dataFlowId`. On every connect it sends MID 0001 (start), after the start acknowledge MID 0060 (subscribe to tightening results), and after each result MID 0062 (acknowledge). |
| `simsTorqueKeepAlive` | Edge, bound to the gateway | Writes every 10 s through the device's `tcpWrite` function, so an idle station keeps the session (the controller closes a client silent for 15 s): MID 0060 on the minute, MID 9999 in between. A live session answers the 0060 with "subscription exists"; a session that never started answers "not started", and the session flow then starts it. |
| `simsTorqueCommand` | System | Sends a command through `tcpWrite`. Out-of-range values are refused, never truncated. |

All three are built by [`flows.mjs`](flows.mjs).

## Set it up

1. On the gateway's Drivers page (http://localhost:5990, plug icon), install **TCPClient**. The gateway cannot install
   it on its own, because the package name differs from the driver id.
2. Create the TCP Socket device with the configuration `handshakeDeviceConfig(host)`:

   ```json
   { "host": "172.30.0.101", "port": 4545, "dataFlowId": "simsTorqueOpenProtocol", "writeOnConnect": true }
   ```

   and a `tcpSocketReceiveData` subscription on it.
3. Create the three flows, deploy them, and bind the two Edge flows to the gateway. `keepAliveFlow` and `commandFlow`
   take the device id (`deviceId`, default `simsTorqueSt10`).
4. Restart the gateway (or wait for its sync) so it loads the flows and the device configuration.

## Results

The subscription publishes every received chunk as base64. The dashboards decode MID 0061 from it and skip every other
MID (`opResult` in `fuuz/native/decode.js` and `fuuz/dashboards/page.js`).

## Commands

Run `simsTorqueCommand` with one of these payloads:

| Payload | MID |
|---|---|
| `{ "command": "disableTool" }` | 0042 |
| `{ "command": "enableTool" }` | 0043 |
| `{ "command": "selectPset", "pset": 7 }` | 0018 |
| `{ "command": "batchSize", "pset": 7, "size": 4 }` | 0019 |
| `{ "mid": "0019", "data": "00704" }` | any MID, with its data field |

The flow returns the driver's reply ("Data was written."). The controller answers on the socket, MID 0005 for accepted
or MID 0004 with an error code; that answer arrives on the device subscription like any other chunk.

## Tests

- `node --test sims/fuuz/drivers/open-protocol/test/flows.test.mjs` checks every frame the flows build against the
  simulator's own codec. Set `OP_PORT=4545` to also run a client that behaves like the driver against a running
  simulator: it is started, subscribed, kept alive and commanded, and receives a tightening.
- `sims/conformance/openprotocol` checks the flows' frames and the dashboards' MID 0061 decoder against the spec table.
