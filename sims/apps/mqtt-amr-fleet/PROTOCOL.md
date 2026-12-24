# AMR fleet: protocol research and design

What a real AMR fleet exposes to an MES / ERP / WMS, and how this simulator reproduces it so the Fuuz device
gateway can read it with the drivers it has.

## 1. What real fleets expose

### 1.1 Robot level: VDA 5050 (version 2.0)

VDA 5050 ("Interface for the communication between automated guided vehicles (AGV) and a master control", VDA / VDMA,
2.0.0 January 2022; 2.1 adds maps and zones) is the vendor-neutral standard for driverless transport systems in
Europe and increasingly in the US. Robots and the master control (fleet manager) exchange JSON over **MQTT 3.1.1**
(MQTT 5 allowed), one topic tree per robot:

```
<interfaceName>/<majorVersion>/<manufacturer>/<serialNumber>/<topic>
e.g.  uagv/v2/ACME-Robotics/PM-01/state
```

| Topic | Direction | QoS / retain | Content |
|---|---|---|---|
| `order` | master → robot | 0 | `orderId`, `orderUpdateId`, `nodes[]` (`nodeId`, `sequenceId` even, `released`, `nodePosition`, `actions[]`), `edges[]` (`edgeId`, `sequenceId` odd, `startNodeId`, `endNodeId`, `maxSpeed`, `actions[]`). Released nodes are the *base* (may be driven), unreleased ones the *horizon*. An update keeps the `orderId`, increments `orderUpdateId` and starts at the last base node. |
| `instantActions` | master → robot | 0 | `actions[]`: `startPause`, `stopPause`, `cancelOrder`, `initPosition`, `startCharging`, `stopCharging`, `stateRequest`, `factsheetRequest`, `logReport`, … (`actionId`, `actionType`, `blockingType`, `actionParameters`) |
| `state` | robot → master | 0 | on every relevant event and at least every 30 s (see 1.1.1) |
| `visualization` | robot → master | 0 | `agvPosition` + `velocity` at a higher rate, for display only |
| `connection` | robot → master | 1, **retained** | `connectionState` `ONLINE` / `OFFLINE` (clean), `CONNECTIONBROKEN` as the MQTT **Last Will** |
| `factsheet` | robot → master | 0 (retained in practice) | 2.0: `typeSpecification` (series, `agvClass` FORKLIFT / CONVEYOR / TUGGER / CARRIER, `agvKinematic` DIFF / OMNI / THREEWHEEL, `maxLoadMass`, `localizationTypes`, `navigationTypes`), `physicalParameters` (speed / accel / size), `protocolLimits`, `protocolFeatures` (supported actions), `agvGeometry`, `loadSpecification` |

Every message starts with the header `headerId` (per topic, +1 per message), `timestamp` (ISO 8601 UTC), `version`
(`2.0.0`), `manufacturer`, `serialNumber`.

#### 1.1.1 The state message (what an MES cares about)

| Field | Meaning |
|---|---|
| `orderId`, `orderUpdateId`, `lastNodeId`, `lastNodeSequenceId` | which order the robot executes and how far it got |
| `nodeStates[]`, `edgeStates[]` | the order's nodes / edges still to traverse (`released` = base) |
| `driving`, `paused`, `newBaseRequest`, `distanceSinceLastNode` | motion |
| `operatingMode` | `AUTOMATIC`, `SEMIAUTOMATIC`, `MANUAL`, `SERVICE`, `TEACHIN` |
| `agvPosition` | `x`, `y`, `theta`, `mapId`, `positionInitialized` (false = localization lost), `localizationScore`, `deviationRange` |
| `velocity` | `vx`, `vy`, `omega` |
| `loads[]` | `loadId`, `loadType`, `loadPosition`, `weight` |
| `actionStates[]` | `actionId`, `actionType`, `actionStatus` (`WAITING`, `INITIALIZING`, `RUNNING`, `PAUSED`, `FINISHED`, `FAILED`), `resultDescription` |
| `batteryState` | `batteryCharge` %, `batteryVoltage`, `batteryHealth` (SOH %), `charging`, `reach` (m) |
| `errors[]` | `errorType` (vendor-defined), `errorLevel` `WARNING` / `FATAL`, `errorDescription`, `errorReferences[]` |
| `information[]` | free-form `infoType` / `infoLevel` / `infoDescription` (debug and status text) |
| `safetyState` | `eStop` (`AUTOACK`, `MANUAL`, `REMOTE`, `NONE`), `fieldViolation` (protective field) |

### 1.2 Fleet-manager level (what the WMS / MES integrates with)

The MES rarely talks to robots one by one. It talks to the **fleet manager** (VDA 5050 "master control", or the
vendor's own: MiR Fleet / MiR Fleet Enterprise REST API, OTTO Fleet Manager API, Locus LocusServer, Geek+, Zebra
(Fetch) FetchCore, BlueBotics ANT server, …). Common to all of them:

- **Missions / jobs / tasks**: a queue of transport requests (from → to, priority, due time), their state
  (queued / assigned / executing / done / failed / canceled), the robot doing each, an API to create and cancel them
  (MiR: `POST /api/v2.0.0/mission_queue`; OTTO: `POST /api/fleet/v2/jobs`).
- **Robots**: list with state, battery, position, current mission, errors (MiR `GET /robots`, OTTO `GET /robots`).
- **Map**: nodes / positions / zones, often exported for the WMS.
- **Traffic management**: intersection / zone reservations, waits, re-routing, blocked areas.
- **Charging**: charger assignment, charge thresholds, opportunity charging between missions.
- **KPIs / analytics**: missions per hour, on-time %, average mission and queue time, utilization, availability,
  distance, energy, battery health, error counts. MiR Insights, OTTO Analytics and similar products report exactly these.

## 2. How the Fuuz gateway can read it

The gateway has no VDA 5050 or fleet-manager driver. It has `mqttClient` (MQTT, JSON payloads, subscription type
`mqttTopics`), `HTTPClient` / `HTTPServer`, `opcuaClient`, `modbusTCP` and `ethernetIpPlc`. VDA 5050 is MQTT + JSON,
so the **mqttClient driver reads it natively**: a subscription with `topics: ['uagv/v2/ACME-Robotics/+/state', …]`,
`payloadEncoding: 'json'` delivers every robot's state with its topic. The fleet manager's own summary is published
on MQTT too (one more subscription), and its REST API is there for an `HTTPClient` + edge-flow poll if wanted.

**Choice:** VDA 5050 `state`, `visualization`, `connection` and `factsheet` per robot + a fleet-manager topic tree
`acme/columbus-dc/fleet/{status,kpi,missions,events}` (JSON), all on the shared MQTT broker (`mqtt-broker:1883`
from the Fuuz gateway, `localhost:1883` from the simulator), plus a small read/write REST API (port 8053 under the fuuz-sim app). The interfaceName is the default `uagv`; the
mqtt-factory AGVs also publish `uagv/v2/ACME-AGV/…` on the same broker, so the Fuuz subscriptions name this fleet's two
manufacturers (`ACME-Robotics`, `VectorMotion`) instead of `uagv/#`.

| Fuuz subscription | Topics | Rate |
|---|---|---|
| `state` | `uagv/v2/ACME-Robotics/+/state`, `uagv/v2/VectorMotion/+/state` | 10 robots, each on every event (≥ 250 ms apart) and every 5 s |
| `visualization` | `…/+/visualization` | 10 robots × 1 Hz |
| `connection` | `…/+/connection` | on connect / disconnect (retained) |
| `factsheet` | `…/+/factsheet` | on connect (retained) |
| `fleet` | `acme/columbus-dc/fleet/#` | KPIs and missions every 5 s (and on change), events as they happen |
| `steps` | `acme/columbus-dc/fleet-steps` | each step of a requested mission (QoS 1, not retained); outside `fleet/#`, because the gateway gives a message only to the first subscription it matches |
| `needs` | `acme/columbus-dc/fleet-needs` | a robot asks for its next mission (QoS 1, not retained) |

### 2.1 Missions from Fuuz

A user builds a mission on the dashboard from lists; it waits in Fuuz as a `SimsAmrMission` until a robot asks for one
([SIMULATOR.md](SIMULATOR.md#robots-ask-fuuz-for-missions)). Both directions are MQTT, through the one gateway device
`simsAmrFleetMqtt`; the simulator needs no Fuuz address or key. All of it is JSON and not retained:

| Topic | Direction | Content |
|---|---|---|
| `<fleetTopic>-needs` | robot → Fuuz | `{needId, robot, type, …, sentAt}`: a robot asks |
| `<fleetTopic>-orders` | Fuuz → robot | `{needId, mission}`: the mission, or `null` and the `reason` |
| `<fleetTopic>-steps` | robot → Fuuz | `{missionId, fuuzId, seq, phase, …, sentAt}`: each step; or phase `REFUSED` with `{needId, retry, reason}` |
| `<fleetTopic>-acks` | Fuuz → robot | `{missionId, seq, startedAt, answeredAt, ok}`: Fuuz has recorded that step |
| `<fleetTopic>-news` | Fuuz → robots | `{robot, type}`: missions wait, so free robots ask now |

The gateway subscribes to `-needs` and `-steps`, the simulator to the other three. They are next to `<fleetTopic>/`, not
under it, because the gateway gives a message only to the first subscription it matches.

Flows publish with `$executeDeviceFunction` and the function id `mqttPublish` (the driver calls it `publish`), with
`request: [{topic, payload, encoding: "UTF8"}]`. Leave `qualityOfService` out: Fuuz's schema asks for a number from a list
of texts, which no value satisfies. The gateway then publishes with QoS 0, so nothing relies on a single message:

- a step is sent again until it is acknowledged, and recording it twice changes nothing;
- a mission belongs to the robot it was sent to: if the message was lost, only that robot gets it again, when it asks
  again. The fleet manager never runs a mission twice: if it had the mission, it repeats the last step instead;
- a request without an answer ends after 20 s, and the robot asks again later.

A refusal with `retry` (that robot or that moment does not suit) puts the mission back to waiting; one without closes it
as rejected. A refusal counts only for the offer it names (`needId`).

To create a mission: the screen's **native** request form → its inline web flow → Execute Flow `simsAmrMissionRequest`
(System flow, inputs whitelisted to bounded strings), which saves the mission and publishes on `-news`. The dashboard page
itself makes no API calls. `POST /api/v1/mission-requests` and the MQTT topics `<fleetTopic>/missions/request` and
`…/missions/reply` give a mission to the fleet manager directly, past Fuuz's records.

Request: `{ type, from, to, robot, priority, load, requestId }`. `type` is `transport` (pick at `from`, drop at `to`),
`charge` / `park` (a `robot`; `to` optional: the nearest free charger / spot), or a WMS template (`putaway`, `outbound`,
`replenish`, `milkrun`, `empties`: the WMS picks the stations). `robot` is `any` or a serial: the mission then waits for
that robot. The fleet manager rejects unknown types, stations or robots, a source equal to the destination, stations
that can't pick or drop (chargers, parking), a robot of the wrong type, a faulted / e-stopped / lost robot, a low
battery (except for `charge`), a bad priority or load, a full queue, or no robot of the type available.

Lifecycle (`phase`, with an ISO time per phase in `times`, in `fleet/missions` and `GET /api/v1/missions/<id>`):
`QUEUED → ASSIGNED → TO_SOURCE → LOADING → TO_DESTINATION → UNLOADING → DONE` (charge: `→ TO_CHARGER → DONE`,
park: `→ TO_PARKING → DONE`; or `FAILED`, `CANCELLED`; a mission whose robot faults before loading goes back to
`QUEUED`). The requested `load` becomes the robot's VDA 5050 `loads[].loadId`.

Fuuz acknowledges each of these phases on `-acks`. The two times in it come from Fuuz's clock and only their difference
is used; the round trip is measured on the simulator's clock.

## 3. The simulated site and fleet

**ACME Columbus Distribution Center** (fictional), 120 × 64 m, map `COL-DC-L1`
([src/site.ts](src/site.ts), drawn on the dashboard):

- three cross aisles (south y 8, middle y 32, north y 56) with nodes every 10 m, vertical aisles at x 10, 30 … 110;
  aisles are two lanes (robots pass each other, 0.6 m right of the center line); intersections are locked one robot
  at a time;
- 31 stations, each a dead-end spur off an aisle node: receiving docks RCV-1..3, shipping docks SHP-1..3, 8 rack
  P&D points RK-01..08, pack stations PACK-1..2, kitting supermarket KIT-1 (out) / KIT-2 (empties in), assembly
  line-side LINE-1..3, parking PARK-1..6, chargers CHG-1..4 (3.6 kW).

| Robots | Type (manufacturer, series) | Missions | Speed empty / loaded | Battery |
|---|---|---|---|---|
| PM-01..04 | pallet mover, `ACME-Robotics` PM-1500, CARRIER, 1500 kg | putaway RCV → RK, outbound PACK → SHP | 1.5 / 1.1 m/s, 0.5 m/s² | 9.6 kWh, 48 V |
| CB-01..03 | cart / shelf robot, `ACME-Robotics` CB-600, CARRIER, 600 kg | replenishment RK → PACK, empty cart return | 1.8 / 1.4 m/s, 0.8 m/s² | 4.8 kWh, 48 V |
| TUG-01..03 | tugger, `VectorMotion` VM-T3, TUGGER, 3 carts / 2000 kg | milk run KIT-1 → LINE-1 → LINE-2 → LINE-3, empty cart return | 1.6 / 1.2 m/s, 0.4 m/s² | 12 kWh, 24 V |

**Fleet manager** ([src/fleet.ts](src/fleet.ts)):

- **Demand**: five mission templates (Poisson arrivals, ~114 missions/h at 100 %; `Sim_DemandPct` scales it), each
  with an SLA (10-25 min) and a priority. Up to 40 requested missions wait in the queue.
- **Dispatch**: priority, then age (30 min of waiting counts as one priority level, so nothing waits forever); the nearest available robot of a compatible type with battery above the low
  threshold (a charging robot is taken once above 50 %).
- **Routing**: Dijkstra on the graph; closed aisles excluded, intersections held by a stopped robot penalised.
  Every leg is a VDA 5050 order (`M-<n>-<leg>`, nodes with even, edges with odd sequence ids; `pick` / `drop` /
  `startCharging` on the last node); the next 2 nodes are released (base), re-routes bump `orderUpdateId`.
- **Traffic**: one robot per intersection (lock taken within braking distance, released 1.5 m past it), car
  following 2.6 m behind the robot ahead, a station claimed by the one robot heading for it (others wait in a holding
  spot or the WMS re-slots the stop to a free alternative). Blocked by a stopped robot for 6 s → turn back and
  re-route; a robot with a fault or lost localization is pushed clear by service after 90 s; waits over 80 s raise
  `TRAFFIC_DEADLOCK`.
- **Motion**: acceleration / deceleration per type, slowing for corners, stopping exactly at the station.
- **Battery**: drain by speed and load (idle 2-2.5 %/h, driving 16-24 %/h, +30-60 % loaded, / SOH), charging
  ~1-1.6 %/min tapering above 80 %; below 25 % the robot charges after its mission, idle robots under 55 %
  opportunity-charge, robots leave a charger at 90 % (or above 50 % when work is waiting); a robot with nowhere to
  charge bumps a full one off a charger.
- **Faults** (exponential clocks per robot, scenario controls, or MQTT): e-stop (FATAL `emergencyStop`,
  `safetyState.eStop` MANUAL, reset after 40-150 s), protective-field obstacle (WARNING `obstacleDetected`,
  `fieldViolation`, clears in 3-35 s or the robot turns back), localization loss (`positionInitialized` false,
  FATAL `localizationError`, MANUAL until `initPosition` or 1-4 min), drive fault (FATAL `driveFault`, SERVICE mode
  10-25 min, an unloaded mission is re-queued), battery low (WARNING `batteryLow`) / depleted, aisle closures
  (5-15 min), charger faults (10-30 min), orders rejected (`validationError`, `orderError`).
- **KPIs** (`…/fleet/kpi`): availability, utilization (rolling 30 min), missions/h (rolling 1 h), completed / failed
  this shift, on-time %, average mission and queue time, queue length, battery average / minimum / health, traffic
  waits per hour, distance and energy this shift, chargers in use / faulted, robots by state and type, closed aisles.
  Shifts: 3 × 8 h from 06:00 plant time (UTC−5); counters reset at the shift change and are seeded as if the shift
  had run when the simulator starts. Robots, missions and counters are not saved: a restart begins a new run.

Robot states (`information[infoType=robotState]`, the fleet KPI robots list and the dashboard):
`IDLE, MOVING, WAITING, PICKING, DROPPING, TO_CHARGER, CHARGING, PARKING, PAUSED, OBSTACLE, ESTOP, LOST, FAULT`.

## 4. Sources

- VDA 5050 2.0.0, "Interface for the communication between automated guided vehicles (AGV) and a master control",
  VDA / VDMA, 2022 (github.com/VDA5050/VDA5050, JSON schemas in `json_schemas/`).
- MiR Fleet REST API 2.x reference (missions, mission_queue, robots, positions); OTTO Fleet Manager API (jobs,
  robots, maps); the VDA 5050 implementations of BlueBotics ANT, KUKA, SAFELOG and open-source masters
  (e.g. OpenTCS, vda5050_connector).
