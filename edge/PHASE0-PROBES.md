# Phase 0 probes on mesIsa95: the writes for Craig to approve

Written for: Craig, to approve or decline. Plan: [../GATEWAY-DEMO.md](../GATEWAY-DEMO.md) § Unknowns.
Nothing below has been written. Every probe is small, reversible and listed row by row.

## State of mesIsa95 (read-only check, 2026-10-05)
| | |
|---|---|
| DeviceGateway | **none, so the PC gateway is not paired yet.** Every probe needs it. |
| Device / DeviceGatewayDevice / DeviceSubscription / DeviceGatewayDataFlow | none |
| Drivers present | `opcuaClient`, `questdb`, `HTTPServer`, `HTTPClient` |
| Subscription type | `nodeValues` exists |
| Flow type | `Edge` exists |
| Equipment levels | all 15 (Enterprise … EquipmentModule, ControlModule, Other) |
| RF01 | exists (WorkUnit), with RF01-DECOILER; RF01-STANDS does not exist |
| Module `edgeTelemetry` | does not exist (`coilProcessing` does) |

## Prerequisite (Craig, in the gateway UI)
**W0. Pair the PC gateway** to the self-hosted reactinfuuz instance (https://react-in-fuuz.tail6b370b.ts.net) / mesIsa95 as `plant-sim-gateway` (docker/HOST-RUNBOOK.md §4).
This creates the DeviceGateway row. Also set its config sync to 60 s, as the PC deploy already does.

## P1: can a subscription created over the API get its topic and run?
This is the risk ACE hit: an API-created row had a null topic and crash-looped the OPC UA driver. The
probe keeps the device **inactive** until the topic is confirmed, so the gateway never runs a bad row.

| # | Write | Values |
|---|---|---|
| W1 | create `Device` | name `plantSimOpcua`, driver `opcuaClient`, **active false**, configuration `{endpoint: "opc.tcp://plant-sim:4850/UA/PlantSim", applicationName: "FuuzDeviceGateway", securityMode: "None", securityPolicy: "None"}` |
| W2 | create `DeviceGatewayDevice` | gateway `plant-sim-gateway` ↔ device W1 |
| W3 | create `DeviceSubscription` | name `RF01.probe`, type `nodeValues`, on W2, `updateFrequencySeconds 1`, `publishLocalOnly false`, configuration `{nodes: [RF01 Status/State, Status/Speed, PLC/Facts/Seq], storeAndForward: false, continuousValues: false}` |
| — | read back | `fullyQualifiedTopicName`. **If null: delete W3 at once (P1 failed; fallback = create subscriptions in the UI from a printed list), and stop.** |
| W4 | update `Device` W1 | active **true** (only if the topic is set) |

Pass: within about 2 min the gateway stays `statusOk && socketActive`, and values arrive on the topic (P3a).
Rollback: W1 active false, then delete W3, W2, W1.

### P1 result (2026-10-05, run with Craig's go-ahead)
| Time (UTC) | What | Result |
|---|---|---|
| 11:31:49 | W1 Device `plantSimOpcua` **active false**, W2 link, W3 `upsertDeviceSubscription` | W3 `fullyQualifiedTopicName` **null**, still null a minute later |
| ~11:33 | delete W3 | deleted. The first delete call used the wrong shape: it takes `payload:[{where:{id}}]`. |
| ~11:33:30 | W3 again, same row, through **`createDeviceSubscription`** (`payload:[{create:{…}}]`) | **topic derived at once, in the mutation response**: `mfgx.tenant.mesIsa95.deviceSubscription.opcua.opcuaClient.plantSimOpcua.plant-sim-gateway.nodeValues.RF01.probe` |
| 11:34 | Craig reports gateway crashes: `unhandledRejection … reading 'length'` in `emitFlowEvent` ← `OpcuaClient.publishToDeviceSubscription` (opcuaClient-2026.9.1.30060550), 15 in 30 min | every probe subscription deleted (none remain). The device stays **inactive**; W2 is kept. |

**What it proves:**
- **`upsert` does not derive the topic; `create` does.** ACE's "API-created subscriptions get no topic"
  was really "upserted subscriptions get no topic". So the connect tool must use
  `createDeviceSubscription`, check the topic in the response, and delete within seconds if it is
  null.
- **An inactive device does not protect the gateway.** The null-topic row crashed the opcuaClient
  publish path although W1 was `active: false`, so the safety gate in this probe design was wrong.
- Still open, for the coordinating session to check in `docker logs`: did the crashes stop after the
  null-topic row was deleted (about 11:33), and did the **topic-carrying** row (about 11:33:30–11:34)
  cause any? Only if it caused none is the API create path safe to adopt.
- `socketActive` on the DeviceGateway is still null. This matches the "Subscription service socket
  error … No authentication token provided" at gateway start. Whether values reach the cloud is
  untested (P3a), because the device was never activated.

### P1b result (11:49:13–11:50:45 UTC): the create path, device active
| Check | Result |
|---|---|
| `createDevice` (active) + `createDeviceGatewayDevice` + `createDeviceSubscription` | topic derived **in 0.3 s**, in the response |
| gateway health over 90 s | `statusOk` true, heartbeat every 30 s; no crash visible from the tenant (gateway logs still to confirm) |
| **P3a**: values on the Socket.IO bus for that topic (user token, direct to the API) | **0 messages in 90 s** |
| `socketActive` | null throughout |
| `updateDeviceSubscription` (`{where:{id}, update:{configuration}}`) adding a node | **topic kept** |
| cleanup | subscription, link and device deleted |

**Reading:**
- The create path is safe to build on: topic, update and gateway health are all fine. That makes
  the connect tool's per-data-point create workable, and no UI fallback is needed.
- **Values do not reach the cloud.** The likely cause is the gateway's own subscription-service socket:
  "No authentication token provided" on the `plant-sim-gateway` session, "operation has timed out" on
  the `mfgx-device-gateway` session, and `socketActive` never set.
- Direct to the API host, the bus works for a normal client (`tools/sio-check.mjs`), and the app host
  does not serve it at all. So the next check is the same script **through fuuz-proxy** on the PC, plus
  the gateway logs for 11:49–11:51: OPC UA connect, subscription start, publish errors.

### Gateway logs for P1b (from the coordinating session) and the proxy fix
- 11:49–11:51: the OPC UA device connected and RF01.probe subscribed and synced every 1 s. Then
  **every publish failed** with "Failed to publish device subscription data: operation has timed out",
  alongside "Devices Client Subscription service socket error (mfgx-device-gateway): operation has
  timed out". There were no driver crashes.
- Cause: the internal app host `react-in-fuuz.mfgx.localhost` did not serve `/subscription`. Fixed in
  the fuuz-proxy Caddyfile: `/subscription*` on the internal host now goes to the API (commit
  df8155c82). After a restart, the gateway holds an established socket and has logged no timeouts.
  "No authentication token provided" still appears once at start on the `plant-sim-gateway` session.

### P1c (13:13:52–13:16 UTC, after the proxy fix)
Same as P1b with a 2-minute watch. The topic was derived in 0.2 s, kept on update, the gateway stayed
`statusOk`, and cleanup ran. **The bus still received 0 messages in 120 s, and `socketActive` stayed
null.** Open: the gateway logs for 13:13:52–13:16. Either the publishes now succeed and my listener
misses them, or they still fail (the start-up auth error).

## P3a: do subscription values reach the Socket.IO bus? (no write)
A read-only Node client subscribes to W3's topic on `/subscription`, using the existing MCP bearer
token, and counts messages for 60 s.

P3b (can a sandbox screen get a token) is deferred to the dashboard phase. Its fallback is
polling, so it does not block anything.

## P2 + P4: may an edge flow write Equipment, and does `periodic` fire? (one flow tests both)
| # | Write | Values |
|---|---|---|
| W5 | create `Module` | `edgeTelemetry` ("Edge Telemetry"), in the same module group as coilProcessing. It is needed in Phase 2 anyway. |
| W6 | create, version and deploy `DataFlow` | `psProbeHierarchy`, type **Edge**, module edgeTelemetry. Nodes: `periodic` every 60 s → query Equipment `code = RF01-STANDS` → if missing, create it → log the result. |
| W7 | create `DeviceGatewayDataFlow` | bind W6 to `plant-sim-gateway` |
| W8 | **written by the flow**: create `Equipment` | code `RF01-STANDS`, level `EquipmentModule`, parent `RF01`. This is a real node from the steel binding (the forming stands), not a throwaway. |

Pass:
- **P4:** the flow logs a run about every 60 s.
- **P2:** RF01-STANDS exists exactly once after several runs (idempotent).

Fallbacks:
- `periodic` never fires within 5 min: switch to a `request` source. That needs one more listed write,
  an `HTTPServer` device on port 5701, which I would ask for separately.
- The Equipment write is refused: the flow publishes to a topic and a cloud flow writes (plan § E).

Rollback: delete W7 (unbind), deactivate and delete W6. RF01-STANDS is kept, since it is planned, or
deleted if you prefer. W5 is kept for Phase 2.

## Summary for approval
**W0** (Craig pairs), **W1–W4** (P1), **W5–W8** (P2/P4). That is 8 rows plus the pairing. All are in
mesIsa95 only. There are no coil-module or core changes. Each probe is run by me with a dry-run printout
first, then `--apply`, then the read-back, and the result goes to Craig before the next phase.
