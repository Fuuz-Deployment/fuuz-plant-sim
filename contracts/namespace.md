# Namespace

## OPC UA
- Endpoint: `opc.tcp://localhost:4850/UA/PlantSim` on this computer; a Fuuz gateway in Docker uses
  `opc.tcp://host.docker.internal:4850/UA/PlantSim`.
  Alternate hostnames: `plant-sim, localhost, 127.0.0.1, host.docker.internal` (`OPCUA_ALT_HOSTS`).
- Security: None/None, anonymous. It is a lab simulator on this computer, and the point
  is to exercise the gateway's OPC UA client, not certificates. This matches the ACE sim.
- Namespace URI `urn:plant-sim`, which is index **1** on this server.
- **Browse path** = the MES app's Equipment codes, from the Enterprise down:
  ```
  Objects/ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/RF01-STANDS/GearboxVibration
          └ enterprise └ site      └ area        └ line  └ cell  └ WorkUnit └ EquipmentModule └ signal
  ```
- **Node id** = `ns=1;s=<path from the enterprise>`, e.g.
  `ns=1;s=ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/RF01-STANDS/GearboxVibration`.
  String node ids are stable across restarts and plant re-applies. A gateway subscription created
  once keeps working as long as the same plant is active, and across a re-apply for every NodeId the
  new plant also has (§ Re-applying a plant).
- Folders are `FolderType` objects. WorkUnits and modules are `BaseObjectType` with their
  description set to the archetype name. Numeric signals are `AnalogItemType` with
  `EngineeringUnits` and `EURange`, which is where browse-based classification looks. Booleans,
  strings and enums are plain variables. ENUM descriptions carry `[state0|state1|…]`.
- **Quality and timestamps**: every value carries an OPC UA StatusCode and a `sourceTimestamp` in
  **sim time**. At a time factor above 1 the source timestamps run ahead of the wall clock. The
  gateway and QuestDB record source time, and `rt` records the wall clock. The full rules (pause,
  speed changes, which sensor faults freeze the timestamp) are in **timestamps.md**.
- **Non-finite values**: a numeric node whose engine value is NaN, ±Infinity or not a number reads
  **BadOutOfRange with a null value** (OPC UA Part 4 § 7.11: with a Bad StatusCode the value is to be
  ignored), never a Good 0. A null/undefined engine value (nothing to report) still reads 0.

## Re-applying a plant (`POST /plant`)
The address space is **incremental** (`sim/src/opcua.mjs` `build()`): the server keeps a NodeId → node
map and, on every apply, syncs it to the new plant instead of rebuilding it.
- A NodeId in both plants **stays the same node**. Its value getter is re-pointed at the new engine
  (one shared reference), and its description, `EngineeringUnits` and `EURange` are updated in place.
  Monitored items on it keep streaming Good values with no interruption. A re-apply of the same
  type/size/seed changes nothing in the address space.
- A NodeId only in the new plant is **added**.
- A NodeId that is gone is **deleted** (deepest first; a folder left empty goes too). Its monitored
  items get one `BadNodeIdInvalid` notification, and reads/new items get `BadNodeIdUnknown`.
- A NodeId whose kind changed (folder ↔ WorkUnit object, data type, analog ↔ plain) is replaced with
  its subtree.
- Guard: `sim/test/opcua.reapply.test.mjs` (a real client, steel-processing M → M → S).

## Writes
Writable nodes: `PLC/Cmd/Request` (String) and, on roofing lines, `PLC/Cmd/MesWatchdog` (UInt32). One
validator (`validateWrite` in `sim/src/opcua.mjs`) checks every client write **before** the engine sees
it, so a refused write changes nothing (the mailbox keeps its last accepted request, LastSeq does not move).

| Reason | StatusCode | When |
|---|---|---|
| not-writable | BadNotWritable | any other node (node-opcua answers this itself for read-only nodes) |
| type-mismatch | BadTypeMismatch | wrong scalar type (a Double into the mailbox, a String into the watchdog), an array |
| out-of-range | BadOutOfRange | NaN / ±Infinity, a watchdog value that is not a UInt32 integer, a request over 65 535 characters |
| invalid-argument | BadInvalidArgument | a mailbox String that is not a JSON object with a whole number `seq` from 1 to 4294967295 |
| unknown | BadNodeIdUnknown | the node has no mailbox / watchdog in the active plant |

A well-formed request is always accepted (Good): the command's own result (Acknowledged / Failed, a
repeated seq ignored) is in `PLC/Cmd/LastResult` and the fact ring, as before. Rejections are counted
per reason on `GET /opcua` (control-api.md).

## Code style for proposed equipment
New codes follow **the convention of the area they join**, because the app is not uniform:
- `AREA-MACHINING` names modules part-first: `SPINDLE-MILL-01`, `COOLANT-MILL-01`, `PLC-MILL-01`.
  New modules there follow it (`SPINDLE-MILL-02`).
- The coil areas name them machine-first: `RF01-DECOILER`, `SL01-DECOILER`. New modules there and
  in brand-new areas are machine-first (`RF01-STANDS`, `BRAKE-01-HPU`).
- Utility codes on a site shared by several plant types are identical across those types' bindings
  (`COMP-01`, `PWR-MAIN` on SITE-DETROIT), because they are the same physical equipment.

## Standard nodes on every WorkUnit
Generated by `standardTags()` in `lib/resolve.mjs`. Relative to the WorkUnit path:

| Node | Type | Meaning |
|---|---|---|
| `Status/State` | Int32 | index into `STATES` (Idle, Starting, Running, Slow, Starved, Blocked, Changeover, PlannedDown, Fault, Maintenance) |
| `Status/StateName`, `Status/Reason` | String | state name, reason code (app DowntimeReason code when one applies) |
| `Status/Mode` | String | `Autonomous` or `MesDriven` |
| `Status/UowId`, `Status/JobId`, `Status/CutLineSeq` | String/String/Int32 | current coil/heat/batch, work order, cut-line sequence |
| `Status/Speed` | Double | process speed (m/min, cpm or rate/min) |
| `Status/GoodCount`, `Status/ScrapCount` | UInt32 | pieces/parts. Monotonic. They never reset. |
| `Status/RunHours` | Double | running hours (usage-based PM) |
| `Status/Phase` | String | batch machines only |
| `Events/Seq`, `Events/Ring` | UInt32, String | event mailbox: state changes, production, alarms, quality (data-classes.md § Event ring). Subscription A, local only. |
| `PLC/Facts/Seq`, `PLC/Facts/Ring` | UInt32, String | fact mailbox: **subscription B** (see plc-interface.md) |
| `PLC/Cmd/Request` | String, **writable** | command mailbox (MES-driven machines) |
| `PLC/Cmd/LastSeq`, `PLC/Cmd/LastResult` | UInt32, String | last command processed and its result |

## Subscriptions (what the gateway subscribes to)
| | Tags | Settings (Phase F, created in the Fuuz UI) |
|---|---|---|
| **A: raw** | every tag with `subscription: 'A'` (all signals and Status) | `publishLocalOnly: true`, `storeAndForward: false` → edge flow → QuestDB |
| **B: facts** | `PLC/Facts/Seq` + `PLC/Facts/Ring` per WorkUnit | `publishLocalOnly: false`, **`storeAndForward: true`**, `updateFrequencySeconds: 1` (**never 0**, which is a hot loop) |
| **R: roofing** (v1.4) | the roofing control points of a `plc.roofing` WorkUnit (roll-former-hmi.md) | as B: store-and-forward, at the point's sample rate |

`GET /tags?format=csv&subscription=A|B|R` on the control API exports exactly these lists.

**One OPC UA session per subscription (found 2026-10-07).**
- **The behaviour:** the Fuuz gateway's `opcuaClient` driver (2026.9.1.x) opens **one OPC UA session, and one connection, for every DeviceSubscription** (its subscriptionSetup calls `createSession` each time), and every data point is its own DeviceSubscription.
- **What it means:** the sim must therefore accept at least as many sessions and connections as there are subscribed data points:
  - 240 on mesIsa95 today (steel-processing S with RF01 roofing);
  - 346+ for steel-processing L;
  - 808 for the largest profile (plastics-molding L).
- **What went wrong:** at 50 sessions only the first 49 subscriptions (all CTL01) ever connected. RF01, RF02 and SL01 never delivered, with no error in Fuuz.
- **Limits now:** `sim/src/opcua.mjs` `OPCUA_LIMITS` sets maxSessions 2000 (as `serverCapabilities.maxSessions`; the top-level `maxAllowedSessionNumber` is deprecated in node-opcua, warning W21), maxConnectionsPerEndpoint 1000, maxSubscriptions 20000.
- **Guard:** `sim/test/unit.opcuaLimits.test.mjs` fails if any plant type at any size exceeds them, with 50 sessions of headroom.

## QuestDB columns
`site, area, line, workunit, module` are these same codes, `path` is the browse path below
`Objects/`, and `signal` is the leaf (`GearboxVibration` or `Status/Speed`). See `questdb.sql`.
