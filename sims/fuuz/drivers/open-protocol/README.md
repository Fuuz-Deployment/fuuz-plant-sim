# Open Protocol for torque controllers

## The standard way: the official TCP Socket driver and a handshake flow

No custom gateway code. Use this one.

1. On the gateway's Drivers page (http://localhost:5990, plug icon), install **TCPClient**. It is the TCP Socket driver
   (id `tcpSocket`); a gateway cannot auto-install it because the names differ.
2. Create the Edge flow from `handshake.mjs` (`handshakeFlow()`), deploy it and bind it to the gateway. It answers the
   session: MID 0001 on connect, MID 0060 after the start acknowledge, MID 0062 after each result.
3. Give the TCP Socket device the configuration `handshakeDeviceConfig(host)`:

   ```json
   { "host": "172.30.0.101", "port": 4545, "dataFlowId": "simsTorqueOpenProtocol", "writeOnConnect": true }
   ```

4. Restart the gateway (or wait for its sync) so it loads the flow and the new configuration.

The device's `tcpSocketReceiveData` subscription then publishes every received chunk as base64. The dashboards decode
MID 0061 out of it (`opResult` in `fuuz/native/decode.js` and `fuuz/dashboards/page.js`) and skip the other MIDs.

Trade-off: the flow only runs when data arrives, so there is no keep-alive. While the station tightens, each MID 0062
keeps the session open. A station idle for 15 s drops the socket; the driver reconnects after 5 s and starts again.

Tests: `node --test fuuz/drivers/open-protocol/test/handshake.test.mjs` (set `OP_PORT=4545` for the live test).

## The experiment: a custom driver bundle

A gateway driver bundle that adds Open Protocol (torque controllers) to the Fuuz Device Gateway's TCP Socket driver.
Tested against `sims/apps/openprotocol-torque` on `plant-sim-gateway` (tenant MES ISA 95).

## What it does

A TCP Socket device whose configuration has `"protocol": "openProtocol"` gets the Open Protocol client:

- **Session:** connect, MID 0001 start, then MID 0060 subscribe to last tightening.
- **Keep-alive:** MID 9999 every `keepAliveSeconds` (10). Controllers drop a client that is silent for 15 s.
- **Results:** each MID 0061 (rev 1) is parsed and published as JSON to every `tcpSocketReceiveData` subscription of the device. The driver then sends the MID 0062 acknowledge.
- **Reconnect:** after `reconnectSeconds` (5) when the socket drops.
- **Commands (`tcpWrite`):**
  - `"0042"` disables the tool and `"0043"` enables it.
  - `"0018:007"` selects parameter set 7.
  - `{ "mid": "0019", "data": "00104" }` sends any MID with a data field.
  - Anything else is written as raw text.
- **`tcpStatus`:** connected, started and subscribed flags, result count and the last result.

Every other TCP Socket device runs the official driver unchanged.

Example device configuration:

```json
{ "host": "172.30.0.101", "port": 4545, "writeOnConnect": false, "protocol": "openProtocol", "keepAliveSeconds": 10, "reconnectSeconds": 5 }
```

## How it loads, and why it is built this way

- **How the gateway finds it.** The gateway loads every folder in its `drivers` directory (and in `FUUZ_DRIVER_PATHS`) that has a `manifest.json`. It registers the bundle's `default` export under its static `DRIVER_ID`.
- **Why it registers as `tcpSocket`.** A Fuuz device can only name a driver id from the tenant catalog, and tenants cannot add ids. The TCP Socket driver's id is `tcpSocket`. The official package for it is named `TCPClient` in the download catalog.
  - That naming mismatch is why a gateway without the package cannot auto-install it ("Driver unavailable", seen on isa88).
  - Installing `TCPClient` from the gateway's Drivers page fixes that.
- **Load order.** When two bundles register the same id, the last one loaded wins. The gateway loads bundles newest version first, so this bundle carries the oldest version (`2024.1.1.…`) to load last.
- **The base class.** The driver contains no Fuuz code. At device construction it finds the official `tcpSocket` class on the gateway and extends it.
  - It takes `Device` from that same class chain. Each official bundle compiles its own copy of `Device` with its own private fields, so `Device` must come from the chain being extended.
  - Without the official TCP driver it extends the `Device` class of any installed official driver.

## Install

```sh
mkdir <gateway drivers dir>/tcpSocket-2024.1.1.00000001
cp index.js manifest.json <that folder>
# restart the gateway
```

On `plant-sim-gateway` the drivers directory is `~/.fuuz-agents/plant-sim/docker/gateway/.gatewaydata/drivers`.

## Caveats

- **Unsupported.** It depends on the gateway's internal loader and base class. A gateway update can break it.
- **It may be overwritten.** A gateway with auto-update on may replace it.
- **Not packageable.** It cannot ship in a Fuuz package; it has to be copied onto each gateway.
- **Tests:** `node --test sims/fuuz/drivers/open-protocol/test/driver.test.mjs` runs it against the simulator with a stand-in base class, in both modes.
