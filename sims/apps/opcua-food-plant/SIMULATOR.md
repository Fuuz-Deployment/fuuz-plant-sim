# OPC UA food plant simulator

A fluid-milk dairy on OPC UA: receiving and silos, an HTST pasteurizer (a food-safety CCP with
flow diversion), separator, homogenizer, batch tanks, a CIP skid, a PackML filling line (filler,
capper, case packer, palletizer), checkweigher, metal detector, cold storage, ammonia
refrigeration, boiler and utilities. 189 tags in the `dairy-plant` preset. Research behind it:
[PROTOCOL.md](PROTOCOL.md). Checklist for real clients: [ACCEPTANCE.md](ACCEPTANCE.md).

## Connect
| From | Endpoint |
|---|---|
| Fuuz gateway (in Docker) | `opc.tcp://host.docker.internal:4841/UA/FoodPlant` |
| this PC, under the fuuz-sim app | `opc.tcp://localhost:4841/UA/FoodPlant` |
| from source, default `PROTOCOL_PORT` | `opc.tcp://localhost:4840/UA/FoodPlant` |

Security **None + anonymous** by default (what the Fuuz gateway uses). Settings → *Security* adds
Basic256Sha256 Sign / SignAndEncrypt and an optional user name and password; the server's
certificate is in `pki/` next to the `STATE_FILE` and client certificates are accepted automatically.
Config UI: http://localhost:7011 under the fuuz-sim app, or the `UI_PORT` of a run from source (default 8080).

## Address space
| Where | What |
|---|---|
| `Objects/ENT-ACME/SITE-DETROIT/<area>/<line>/<unit>/<signal>` | every tag, node id `ns=1;s=<same path>`. Enterprise and site folders come from Settings |
| `…/SITE-DETROIT/Alarms/<name>/` | each alarm as variables: `Active`, `Acked`, `Severity`, `Message`, `Code`, `LastChange`, writable `Acknowledge` |
| `…/Alarms/<name>/Condition` | the same alarm as an OPC UA **AlarmConditionType** (events on the Server object, i=2253) |
| `Objects/PackMLObjects/<machine>` | OPC 30050 PackML objects, `ns=1;s=PackML/<machine>`: nested state machines with methods, Status, Admin |
| `…/<machine unit>/Mirror/` | the flat PackML mirror: `StateCurrent` (TR88 number), `StateCurrentText`, `UnitModeCurrent`, `MachSpeed` (writable), `CurMachSpeed`, `ProdProcessedCount`, `ProdDefectiveCount`, `StopReasonId`, `StopReasonMessage`, `CommandRequest` (writable), `AlarmActive`, `EquipmentBlocked`, `EquipmentStarved` |

Namespace 1 is the server's application URI (`urn:plant-sims:opcua-food-plant`), namespace 2 is
PackML; the order is fixed. Numeric tags with a unit or range are AnalogItems (EURange,
EngineeringUnits). StatusCode follows the tag quality; SourceTimestamp is when the value changed.

**MES interface** (`…/LINE-FILL1/FILLER01/Mes/` and `…/CAPPER01/Mes/`): what a plant's line standard asks a machine to
expose to its MES on top of PackML. The MES writes `OrderNumber`, `OrderProduct` and `OrderIdealCycleTime` (seconds
per unit), then sets `OrderReq`; the machine answers on `OrderAck`, true while `OrderReq` is set and the order has a
number (within one update, 1 s), and drops it when the MES drops `OrderReq`. The MES writes `AndonLight` (`OFF`,
`RED`, `AMBER`, `BLUE` or `WHITE`, with `_FLASH` once acknowledged). `GoodCount` is `ProdProcessedCount` minus
`ProdDefectiveCount`. `Heartbeat` counts up once a second while the controller runs. A simulator installed before these tags existed gets them from **Reset to preset**.

**PackML commands:** call the methods (`Start` takes `Parameter`, an empty PackMLDescriptorDataType
array is fine), or write `CommandRequest`: 1 Reset, 2 Start, 3 Stop, 4 Hold, 5 Unhold, 6 Suspend,
7 Unsuspend, 8 Abort, 9 Clear, 10 Complete. A command not allowed in the current state returns
`BadInvalidState` (methods) or is logged and ignored (CommandRequest). Machines Stop when the plant
goes to CIP and, with `packml.autoRun`, Reset and Start again in Production. The plant cleans on its own only
every 7 to 14 days, so a class or demo doesn't find the line stopped; press **CIP** on the Live View to clean now
(**Reset to preset** picks this up on an existing install). Catalog alarms listed
in a machine's `holdAlarms` / `abortAlarms` (Settings → Edit as JSON) Hold or Abort it with a stop
reason, and Start / Unhold are refused while one is active.

## How the core's controls show up on the wire
| UI / API | What an OPC UA client sees |
|---|---|
| Rename the device, edit identity or settings | the server restarts (about a second); ApplicationName, BuildInfo.ProductName and the endpoints carry the new name. node-opcua cannot change ApplicationName live |
| Add / edit / delete a tag | nodes appear or disappear at once (no restart); no GeneralModelChangeEvent is sent |
| Tag faults | the value (stuck, drift…) or the StatusCode (Uncertain / Bad) changes |
| Power off | the endpoint is shut down (connection refused); power on starts it again |
| Comm loss / flap down | listener suspended and every secure channel cut |
| Refuse connections | new connections refused, existing sessions keep working |
| Latency | every service request is answered late |
| Protocol errors | reads return `BadCommunicationError` at the given rate |
| Controller not running / STOP | values freeze; writes still accepted |
| Sessions | listed under Clients (one per OPC UA session), with requests per second; Disconnect closes the session |

## Run
```
npm ci                                  # Node.js 22.18 or newer (runs the TypeScript in src/ directly)
node src/main.ts                        # or `npm start`: UI http://localhost:8080, OPC UA on 4840
npm test                                # 9 end-to-end tests with node-opcua's client (~15 s)
npm run make-preset                     # regenerate presets/dairy-plant.json from scripts/make-preset.mjs
```
Environment: `PROTOCOL_PORT` (4840), `OPCUA_PATH` (/UA/FoodPlant), `OPCUA_ALT_HOSTS`,
`OPCUA_ADVERTISED_ENDPOINTS`, `ADVERTISE_HOST` / `ADVERTISE_PORT` (shown on the Device page),
`PKI_DIR`, plus the core's `PRESET`, `STATE_FILE`, `UI_PORT`, `DEVICE_NAME`, `SEED`, `TIME_FACTOR`. The fuuz-sim app
starts it with the environment in [install/sim.json](install/sim.json): UI on 7011, OPC UA on 4841.

Counters and totals are not saved: they start again when the simulator restarts. Only the configuration is kept.

## Scenarios in the preset
Pasteurizer divert (CCP) · CIP conductivity low · Filler jam (Held, stop reason, unhold) ·
Metal detector failed test (case packer held) · Network flap · Cooler door left open ·
Packaging E-stop (all machines Abort, then Clear).

## Not done (yet)
- **ExclusiveLimitAlarmType / OffNormalAlarmType**: alarms are plain AlarmConditionType, because the
  core decides activation (deadband, delay); a client reading `LimitState` will not find it.
- **Model-change events** on live tag edits; clients that cache the browse tree must re-browse.
- **Weihenstephan (OPC 40600) face** for the filler: not built (PLAN § 8 question 5).
- Not yet run against the Fuuz gateway, UaExpert, Kepware or Ignition: see ACCEPTANCE.md.
