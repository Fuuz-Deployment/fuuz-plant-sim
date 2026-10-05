# Phase 1: the connect tool's writes on mesIsa95, for Craig to approve

Written for: Craig, to approve or decline. Plan: [../GATEWAY-DEMO.md](../GATEWAY-DEMO.md) § A. Probe
results: [PHASE0-PROBES.md](PHASE0-PROBES.md).

**What the tool does:** `tools/fuuz-connect.mjs`.
1. Finds `plant-sim-gateway` and checks it is healthy.
2. Reads the sim's tag list (`GET :4851/tags`).
3. Creates the device, its gateway link, and **one subscription per data point**.

It is a dry run by default. `--apply` writes. `--teardown` removes exactly what it created, by its
deterministic ids. Subscriptions are only ever **created**, never upserted (P1). Every topic is checked
in the response, and a row without a topic is deleted in the same run.

## Writes (steel-processing, size S, the default demo plant)
| # | Model | Rows | Values |
|---|---|---|---|
| C1 | `Device` | 1 | `plantSimOpcua`: opcuaClient, `opc.tcp://plant-sim:4850/UA/PlantSim`, security None, **active** |
| C2 | `DeviceGatewayDevice` | 1 | `plant-sim-gateway.plantSimOpcua` |
| C3 | `DeviceSubscription` (nodeValues) | **207** | one per tag with subscription A or B. id `ps.<workunit>[.<module>].<signal>`, name = the tag path, nodes = [that nodeId], `publishLocalOnly: false`. Process tags 1 s (5 s signals at 5), on change. `PLC/Facts/*`: `storeAndForward: true`, 1 s. |
| C4 (optional) | `Device` + `DeviceGatewayDevice` | 2 | `plantSimQuestdb` (questdb driver: server `questdb`, ilp 9000, pg 8812). Needed later by the edge flows; it can wait for Phase 2. |

**Not in Phase 1:** no models (edgeTelemetry is Phase 2), no flows, no Equipment, no coil-module
changes.

## How it runs (safety)
1. **Batch 1 = RF01 only** (about 50 subscriptions). Check every topic. Watch for 2 minutes: gateway
   `statusOk`, values on the bus, and the gateway logs (the coordinating session).
2. Then the other WorkUnits, in batches of 25, with the same checks between batches.
3. **Stop rule:** any null topic → delete that row and stop. Any gateway crash → `--teardown` and stop.
4. **Rollback:** `--teardown` deletes C3, C2, C1 (and C4) by id. Nothing else is touched.

## Before applying (open from Phase 0)
- **Values have not yet been seen on the cloud bus** (P1b and P1c both received 0). The tool can
  create everything correctly today, but the demo needs publishes to land. Confirm with the gateway
  logs for 13:13:52–13:16 UTC before batch 2.
- "No authentication token provided" at gateway start on the `plant-sim-gateway` session is still
  open.
