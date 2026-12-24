# Open Protocol torque controller simulator

A fastening station on a vehicle final-assembly line, **station ST-10**: a DC nutrunner on a torque controller
that speaks **Open Protocol** (the open, ASCII-over-TCP protocol that most torque tool vendors publish) on TCP 4545.
It tightens 4 wheel-hub bolts per vehicle at 20 Nm ± 2 and pushes each tightening result (**MID 0061**) to every
client that subscribed, the way a real controller feeds an MES or a traceability system.

**Why use it.** Torque results are the classic traceability record in assembly: every bolt, its torque and
angle, OK or NOK, tied to the VIN. Real controllers are expensive and sit on the line. This one lets you build and
demo that integration on a laptop: Fuuz keeps an Open Protocol session through the gateway, subscribes, records
every rundown, and can send the controller commands (parameter set, batch size, tool enable / disable). You can
also force NOKs, tool faults and a worn socket on demand to show how Fuuz reacts to them.

## Connect

| From | Endpoint |
|---|---|
| the Fuuz gateway (in Docker) | `tcp://host.docker.internal:4545` |
| this computer | `tcp://localhost:4545`; config UI and control API on http://localhost:7101 |

Fuuz package: **Plant Sim Torque Station (Open Protocol)** (`simsTorque`, the `.fuuz` file at the repo root). It adds
the `simsTorqueSt10` TCP socket device, the Edge flows that hold the session (`simsTorqueOpenProtocol`,
`simsTorqueKeepAlive`), the command flow `simsTorqueCommand` and a live dashboard.

## What the controller answers

| MID | Does |
|---|---|
| 0001 / 0003 | Communication start (answered with 0002: cell, channel, controller name) / stop |
| 0060 / 0063 | Subscribe / unsubscribe to the last tightening result |
| 0061 | Last tightening result (revision 1, 23 parameters), pushed after every rundown; the client acks with 0062 |
| 0018 / 0019 | Select a parameter set (3 digits) / set the batch size (3-digit parameter set, 2-digit size) |
| 0042 / 0043 | Disable / enable the tool (no rundowns while disabled) |
| 9999 | Keep alive. With no message for 15 s the controller closes the socket |

Anything else gets **0004** with the spec's error code (99 unknown MID, 96 already connected, 9 / 10 subscription
exists / missing, 1 invalid data such as a wrong length header, 97 revision not supported or communication not started). Framing and the result layout are in
[src/server/openprotocol.ts](src/server/openprotocol.ts).

## Preset `fastening-station`

- **Tags:** station state, tool enabled, parameter set, job, VIN, batch size and counter, torque and angle limits
  and targets, and the last result (tightening id, status, torque, angle, their statuses, timestamp), plus OK / NOK
  counters. The process tags (cycle time, NOK rate, torque spread) are writable so you can shape the run.
- **States:** Running, Idle, Starved and ToolFault (with alarm `TOOL_FAULT`). Alarms `TRANSDUCER` and `CABLE` can
  be injected from the UI.
- **Scenarios:** `worn-socket` (one rundown in three ends NOK for two minutes, then the socket is changed),
  `tool-fault` (no rundowns for 90 s, E301 raised), `fast-line` (3 s per rundown for five minutes).

While the station is Running and the tool is enabled, a rundown happens every `CycleTimeS` (simulated time, ± 20 %).
Torque and angle are drawn around their targets, and `NokRate` of them land outside the limits.

The tightening id continues after a restart: the last one is kept in `openprotocol-torque-id.txt` next to the saved
configuration (delete it to start from 1). The OK / NOK and batch counters start over.

## Run it

Install: the fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator; pick
Torque controller (Open Protocol) in the setup wizard and turn it on in the dashboard. It starts with
`install/sim.json`'s environment: UI http://localhost:7101, Open Protocol on 4545.

From source (Node.js 22.18 or later; it runs the TypeScript in `src/` directly and `npm test` type-checks first):

```
npm ci
PRESET=fastening-station UI_PORT=7101 npm start     # Open Protocol on 4545 (PROTOCOL_PORT)
npm test                                            # end to end over TCP
```

Without `UI_PORT` the UI is on 8080. Other variables: `PROTOCOL_PORT` (4545), `ADVERTISE_HOST` (localhost, what the
page shows clients), and the core's `PRESET`, `STATE_FILE`, `DEVICE_NAME`.
