# OPC UA MES simulator (`opcua-mes`)

An on-premise MES that a client reaches over OPC UA, the way an ERP, a cloud MES or the Fuuz
gateway would reach a real one. It runs jobs on four work centers and exposes them three ways:

1. **ISA-95 Job Control (OPC 10031-4 V2)** in the **Machinery Job Management** layout (OPC 40001-3):
   methods that take and return ISA-95 structures, a UInt64 ReturnStatus, the job state machine and
   job status events. The faithful path.
2. **Plain variables** (work centers, 20 job-order slots, shift, info): for gateways that only read
   and subscribe scalars.
3. **A variable dispatch path** (`MES/Dispatch/*`): JSON or id writes for clients that cannot call
   methods with structure arguments. Also how the config UI creates, releases and cancels jobs.

Protocol research and sources: [PROTOCOL.md](PROTOCOL.md). Acceptance against real clients:
[ACCEPTANCE.md](ACCEPTANCE.md).

## Run
```
npm ci                               # Node.js 22.18 or later (runs the TypeScript in src/ directly)
node src/main.ts                     # OPC UA opc.tcp://localhost:4840/UA/MES, UI http://localhost:8080
npm test                             # node-opcua client end to end (asyncua too, if Python has it)
npm run preset                       # regenerate presets/mes-plant.json from tools/make-preset.mjs
```
In the fuuz-sim app it runs with `install/sim.json`'s environment (`PRESET=mes-plant`, `OPCUA_PORT=4842`,
`UI_PORT=7012`) → UI http://localhost:7012, OPC UA `opc.tcp://localhost:4842/UA/MES` from the PC. The Fuuz
gateway runs in Docker and reaches it at `opc.tcp://host.docker.internal:4842/UA/MES`.

| Env | Default | |
|---|---|---|
| `OPCUA_PORT` | 4840 | OPC UA port |
| `ADVERTISE_HOST` / `ADVERTISE_PORT` | localhost / OPCUA_PORT | the URL shown in the UI; when the port differs (a forwarded port), it is also advertised as an extra endpoint |
| `OPCUA_ALT_HOSTS` | | extra host names / IPs for the endpoint and certificate (`opcua-mes`, `localhost`, `127.0.0.1`, `host.docker.internal` are built in) |
| `OPCUA_ADVERTISED_URLS` | | extra endpoint URLs (comma list) |
| `OPCUA_APPLICATION_URI` | `urn:plant-sims:opcua-mes` | namespace 1; keep it stable |
| core | | `UI_PORT`, `PRESET`, `STATE_FILE`, `DEVICE_NAME`, `SEED`, `TIME_FACTOR` |

The server certificate is generated on first start in `<data>/pki` (matching the applicationUri and
host names), and unknown client certificates are accepted automatically.

## Address space
Namespaces are always: 0 base · **1 own** (`urn:plant-sims:opcua-mes`) · **2 ISA-95 Job Control
V2** · **3 Machinery Jobs** (checked at start).

| Node | What |
|---|---|
| `ns=1;s=JobManagement` | `JobManagementType` |
| `…-JobOrderControl` | `ISA95JobOrderReceiverObjectType`: `Store`, `StoreAndStart`, `Update`, `Start`, `RevokeStart`, `Stop`, `Pause`, `Resume`, `Abort`, `Cancel`, `Clear` (method ids `ns=1;s=JobManagement-JobOrderControl-<Name>`); `JobOrderList`, `MaxDownloadableJobOrders` (20), `WorkMaster`, `EquipmentID`, `MaterialDefinitionID`, `MaterialClassID`, `PersonnelID`, `PhysicalAssetID`, `CurrentState` |
| `…-JobOrderResults` | `ISA95JobResponseProviderObjectType`: `RequestJobResponseByJobOrderID`, `RequestJobResponseByJobOrderState`, `JobOrderResponseList`; raises `ns=1` **MesJobOrderStatusEventType** (a concrete subtype of the abstract `ISA95JobOrderStatusEventType`) on every job state change, notified up to the Server object |
| `ns=1;s=MES/WorkCenters/<WC>/…` | `State`, `Running`, `CurrentJobOrderID`, `CurrentItem`, `CurrentLot`, `CurrentOperator`, `QtyPlanned/Good/Scrap`, `IdealRate`, `RunTime`, `DownTime`, `Availability`, `Performance`, `Quality`, `OEE` (current shift) |
| `ns=1;s=MES/JobOrders/SlotNN/…` | one job per slot (a job keeps its slot until it is cleared, canceled or archived): `JobOrderID`, `ItemID`, `Description`, `WorkCenter`, `State` (`Running`, `Interrupted.Held`, `Ended.Closed` …), `StateNumber`, `Priority`, `QtyPlanned/Good/Scrap`, `Progress`, `ScheduledStart/End`, `ActualStart/End`, `LotID` |
| `ns=1;s=MES/Dispatch/…` | `Request`, `StartJobOrderID`, `StopJobOrderID`, `CancelJobOrderID` (writable), `ReturnStatus` (UInt64), `ResultText`, `LastJobOrderID`, `Seq` |
| `ns=1;s=MES/Shift/…`, `MES/Info/…` | shift name, crew, start; system name (= device name), `DatabaseOnline`, `MesTime`, job counts |

### Job states
NotAllowedToStart 1 → (Start) AllowedToStart 2 → **(the server, when the work center is free, by
priority)** Running 3 → Interrupted 4 (`Held` = material shortage, `Suspended` = Pause) → Ended 5
(`Completed`, then `Closed` 5 simulated minutes later) or Aborted 6. Cancel removes a job that has
not started; Clear removes an ended or aborted one.

### ReturnStatus (UInt64 bitmap)
| Value | Bit | Meaning |
|---|---|---|
| 1 | 0 | OK |
| 2 | 1 | Unknown Job Order ID |
| 8 | 3 | Invalid Job Order Status (the method is not allowed in the job's state) |
| 16 | 4 | Unable to accept (duplicate id, list full at MaxDownloadableJobOrders, database offline) |
| 2^32 | 32 | Invalid request (no id, bad quantity, bad JSON, empty state list) |
| 2^33 | 33 | *simulator:* unknown work center or material |
| 2^34 | 34 | *simulator:* material shortage (Resume refused while the work center is short) |
| 2^35 | 35 | *simulator:* database offline (with bit 4) |

Malformed calls (wrong argument types or count) get the normal OPC UA call status
(`BadInvalidArgument`, `BadArgumentsMissing`) from the stack; business errors always come back as
`Good` + ReturnStatus.

### Dispatch path (and the UI)
Write a string to `MES/Dispatch/Request` (OPC UA write, or **Tags → Dispatch_Request → Write** in the UI):
```json
{"command":"StoreAndStart","jobOrder":{"jobOrderID":"WO-1","item":"JAR-TOM-500G","quantity":600,"workCenter":"WC-FILL01","priority":5,"description":"..."}}
{"command":"Abort","jobOrderID":"WO-1"}
{"jobOrderID":"WO-2","item":"GIFT-DUO","quantity":40}            ← a bare job order means StoreAndStart
```
Commands: Store, StoreAndStart, Update, Start, RevokeStart, Stop, Pause, Resume, Abort, Cancel,
Clear. Or write a job order id to `StartJobOrderID` (release), `StopJobOrderID`, `CancelJobOrderID`.
The result lands in `ReturnStatus` / `ResultText` / `LastJobOrderID`, and `Seq` counts handled writes.

## Behavior
- **Work centers** (`settings.workCenters`): WC-MIX01 (batch, 40 L/min), WC-FILL01 (line, 120/min),
  WC-PACK01 (case packing, 20/min), WC-ASSY01 (gift boxes, 8/min); each with a scrap rate and random
  breakdowns (MTBF / MTTR, which also raise the `WC_DOWN_<wc>` alarm).
- **Rolling schedule** (`autoSchedule`): the MES keeps one planned and two released jobs per work
  center and archives the oldest closed or aborted jobs to stay under MaxDownloadableJobOrders.
  Turn it off to drive the MES only from a client.
- **Running jobs** count good and scrap, build an output lot (`LOT-<wc>-YYMMDD-NNNN`) and consumed
  material lots from the bill of materials (`settings.materials`), and get quality results (net
  weight, seal strength, visual defects) when they end. Job responses carry all of it.
- **Operators and shifts**: three shifts (Day 06:00, Swing 14:00, Night 22:00 UTC, MES clock), an
  operator per work center per shift, OEE inputs reset per shift.
- **MES clock**: job datetimes use start time + simulated time, so durations stay consistent under
  time acceleration (equal to real time at factor 1). Variable source timestamps are real time.
- **STOP** (Device → Run control) freezes the MES: no progress; methods still answer.
- Jobs are saved to `<data>/opcua-mes-jobs.json` every 10 s and restored on restart. "Reset to
  preset" starts a fresh schedule.

## Faults and alarms
| | What a client sees |
|---|---|
| Power off | port closed; power on rebuilds the server (same node ids) |
| Refuse connections | the listener is suspended (existing sessions keep working) |
| Comm loss / flapping link | every secure channel is dropped abruptly |
| Latency | every service request (not Publish) answered that much later |
| Protocol errors | Read / Write / Call / Browse answered with a ServiceFault `BadInternalError` |
| Alarm `DB_OFFLINE` (scenario *database-outage*) | every MES variable and JobOrderList read `BadResourceUnavailable`; methods and dispatch answer 16 + 2^35; `MES/Info/*` and `MES/Dispatch/*` stay readable |
| Alarm `MATERIAL_SHORTAGE_<wc>` (scenario *material-shortage-fill*) | the running job goes Interrupted.Held, released jobs wait, Resume answers 8 + 2^34 |
| `methodDelayMs` setting | slow method responses |
| Rename (Device page) | `ApplicationName` on new GetEndpoints and `MES/Info/SystemName` at once; identity changes (BuildInfo) restart the server |

## Settings (Device page → Protocol settings)
`resourcePath`, `security` (`none` or `all` = None + Basic256Sha256 Sign / SignAndEncrypt),
`allowAnonymous`, `username` / `password`, `maxJobOrders`, `autoStart`, `autoSchedule`,
`methodDelayMs`; and as JSON: `workCenters`, `items`, `materials`, `operators`, `shifts`.
Endpoint and security changes restart the OPC UA server; master data changes restart the MES
engine with a fresh schedule.

Finished jobs (Ended.Closed, Aborted) stay until the list comes within two of `maxJobOrders`; then the rolling
schedule's own go first and a client's last. With the preset (20 jobs, about 16 of them open) the last one or two of a
client's finished jobs stay readable: read the result when the job ends, or set `autoSchedule` to false to keep more.
