# opcua-aerospace — OPC UA aerostructures plant simulator

A simulated AS9100 aerostructures plant, **ACME Aerostructures, site Wichita**, published as one OPC UA
server: a composite cleanroom (AFP cell and hand layup), prepreg out-time control, two autoclaves running
real cure recipes, two 5-axis trim-and-drill machining centers (OPC 40501 Machine Tools vocabulary), an
ultrasonic C-scan, a CMM with AS9102 first-article inspection and key-characteristic Cpk, two assembly
jigs, and serialized traceability (work order, part number, serials moving through the operations,
NCRs, MRB hold). Built on `@plant-sim/sim-core` (config UI, control API, faults, alarms, scenarios).

| | |
|---|---|
| Endpoint (from the PC) | `opc.tcp://localhost:4891/UA/Aerospace` |
| Endpoint (from the Fuuz gateway in Docker) | `opc.tcp://host.docker.internal:4891/UA/Aerospace` |
| Config UI + control API | http://localhost:7091 |
| Security | None, anonymous (Basic256Sha256 and a user name optional in Settings) |
| Namespace | ns=1 = `urn:plant-sims:opcua-aerospace`; every tag is `ns=1;s=<browse path>` |
| Preset | `aerostructures-plant` (234 tags, 17 catalog alarms, 23 limit alarms, 8 scenarios) |

## Run from source

Node.js 22.18 or later (it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it). From the repo root:

```
npm ci
npm test
PRESET=aerostructures-plant PROTOCOL_PORT=4891 ADVERTISE_PORT=4891 UI_PORT=7091 npm start
```

`npm start` runs `node src/main.ts`. Without `UI_PORT` and `PROTOCOL_PORT` the core's UI port and OPC UA port 4840
are used. The environment it reads: `PROTOCOL_PORT` (OPC UA port), `OPCUA_PATH` (default `/UA/Aerospace`),
`OPCUA_ALT_HOSTS` (extra host names clients may use), `OPCUA_ADVERTISED_ENDPOINTS` (extra endpoint URLs),
`ADVERTISE_HOST` / `ADVERTISE_PORT` (the endpoint on the Device page), `PKI_DIR` (default `pki` next to
`STATE_FILE`), plus the core's `PRESET`, `STATE_FILE`, `UI_PORT`, `DEVICE_NAME`, `SEED` and `TIME_FACTOR`. The
fuuz-sim app starts it with the environment in [install/sim.json](install/sim.json).

## The plant

Parts are serialized (`ACW26-0417`, …) and carry their work order (`WO-26-0114`, 40 parts) and part
number. Work orders alternate between two part numbers, and each work order's first serial is an
**AS9102 first article**. The parts follow the router:

| Op | Area / units | What happens (simulated time) |
|---|---|---|
| 10 Layup | `AREA-COMPOSITES/LINE-LAYUP/LAY01` AFP, `LAY02` hand layup | Kitting, ply-by-ply layup (AFP 90 s per ply, hand 220 s per ply plus a 15 min vacuum debulk every 4 plies), bagging. The cells hold while the cleanroom is out of limits or the prepreg lot is past its out-life. |
| 20 Cure | `AREA-COMPOSITES/LINE-CURE/AC01`, `AC02` | Loads of up to 4 parts of one recipe. Loading, bag leak check (≤ 2 inHg / 5 min, else rebag), pressurize (100 or 85 psig), 2 °C/min ramp, intermediate hold (8552: 110 °C for 60 min), cure dwell (180 °C or 177 °C for 120 min, timed on the lagging TC in band), 3 °C/min cooldown, vent below 60 °C, unload. Out-of-spec conditions latch a cure deviation, and the load gets NCRs. |
| 30 Machining | `AREA-MACHINING/LINE-5AXIS/CNC01`, `CNC02` | Setup and probing, perimeter trim (PCD router at 16,000 rpm), drilling (6,000 rpm), in-process probing, unload; router life and tool changes, feed override, fixture offset, OEE. |
| 40 NDT | `AREA-QUALITY/LINE-NDT/UT01` | Through-transmission ultrasonic C-scan: load, calibrate on the reference standard, scan, evaluate (accept or reject). Parts with a cure deviation reject far more often. |
| 50 CMM | `AREA-QUALITY/LINE-CMM/CMM01` | Sampling program (all features for FAI parts), out-of-tolerance count, KC-07 trim-edge deviation and its Cpk over 30 parts. |
| 60 Assembly | `AREA-ASSEMBLY/LINE-JIGS/JIG01`, `JIG02` | Load, drill, install fasteners with an install-torque window, inspect, release, ship. |
| — | `AREA-OPS/LINE-TRACE/MES01` | Work order, part number, serials, FAI status, NCRs, MRB hold, scrap, shipped, WIP, queue depths, first-pass yield, last event. |
| — | `AREA-OPS/LINE-SCADA/ALM01`, `…/Alarms` | Highest-severity active alarm (code, text, severity, count), plus one mirror folder per alarm. |
| — | `AREA-UTILITIES/LINE-UTIL` | Liquid N₂ (the autoclave pressurant), compressed air, chilled water, dust collector, plant power. |

Unit state for every unit: `<unit>/State` (0 Stopped, 1 Idle, 2 Running, 3 Blocked, 4 Held, 5 Down) and
`StateText` (with the reason, e.g. `Held: AC01: heater bank fault, cycle held`). An NCR (cure deviation, UT
reject, CMM failure, prepreg used past its out-life) puts the part on MRB hold for 4 h, after which MRB
dispositions it: use-as-is or rework (back into the router), or scrap.

Breakdowns happen at random (exponential MTBF per unit while it runs, for example a CNC tool break every
16 h on average and an AFP tow jam every 10 h): the unit's catalog alarm is raised, the unit goes Down
and the alarm clears after the repair time. `settings.plant.breakdowns` / `mtbfScale` control this.

### Scenarios (one click on the Scenarios page)

| Scenario | What you see |
|---|---|
| Autoclave 1 heater fault | AC01 Held, air and part temperatures fall; in a dwell `OutOfSpec`, `AC1_CURE_OOS`, `CureDeviation`, then NCRs and MRB hold at unload |
| Autoclave 2 bag leak | Leak check fails, rebag (before cure), or bag vacuum below the spec minimum (during cure, a cure deviation) |
| Lagging thermocouple reads low | AC02 lagging TC 9 °C low for 20 min: out of the cure band in a dwell, so the dwell timer stops |
| CNC01 fixture shift | Parts trimmed on CNC01 fail KC-07 at the CMM, NCRs open, Cpk falls below 1.33 |
| Prepreg out-life expiring | Out-time crosses 720 h: layup held, the part on the cell goes to MRB, a new lot is issued 30 min later |
| CNC02 tool break | ChannelState Interrupted, program Interrupted, unit Down for 30 min |
| Cleanroom excursion | RH and particles above limits for 30 min: both layup cells Held |
| Network flap | OPC UA sessions drop and reconnect for 2 minutes |

Work orders, serials, NCRs and counters are not saved: they start again when the simulator restarts. Only the
configuration is kept.

## Fuuz subscriptions

The curated points for the Fuuz device gateway (`opcuaClient` driver). Each subscription is one OPC UA
session with config `{ nodes: ['<node id>'] }`, and the node id is exactly the string below
(`ns=1;s=` plus the browse path from `Objects`). The test suite reads every row of this table with a
node-opcua client and checks the data type.

| Key | Address (node id) | Data type | Unit | Typical range | Meaning |
|---|---|---|---|---|---|
| cr_temp | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-COMPOSITES/LINE-CLEANROOM/CR01/Temp` | Float | °C | 20.3–22.8 (alarm < 18 or > 24) | Layup cleanroom temperature |
| afp_ply_count | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-COMPOSITES/LINE-LAYUP/LAY01/PlyCount` | Int16 | plies | 0–32 | Plies laid on the AFP cell's current part (climbs while running, back to 0 at transfer) |
| ac1_phase | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-COMPOSITES/LINE-CURE/AC01/Phase` | Int16 | code | 0–11 | Autoclave 1 cure phase: 0 Idle, 1 Loading, 2 LeakCheck, 3 Rebag, 4 Pressurize, 5 Ramp1, 6 IntermediateHold, 7 Ramp2, 8 CureDwell, 9 Cooldown, 10 Vent, 11 Unload |
| ac1_phase_text | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-COMPOSITES/LINE-CURE/AC01/PhaseText` | String | | e.g. `CureDwell` | The phase as text |
| ac1_lag_tc | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-COMPOSITES/LINE-CURE/AC01/LagTC` | Float | °C | 24–182 | Lagging part thermocouple (the dwell is timed on it; spec 180 ± 5 or 177 ± 5.5) |
| ac1_load_id | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-COMPOSITES/LINE-CURE/AC01/LoadId` | String | | `CL-10331`, empty when idle | Cure load (lot) id on the cure record |
| cnc1_program_state | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-MACHINING/LINE-5AXIS/CNC01/Production/ActiveProgram/State` | Int32 | code | 0–4 | OPC 40501 program state: 0 Initializing, 1 Running, 2 Ended, 3 Interrupted, 4 Aborted |
| cnc1_spindle_load | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-MACHINING/LINE-5AXIS/CNC01/Monitoring/Spindle1/Load` | Float | % | 0 idle, 30–70 cutting (alarm > 90) | CNC01 spindle load (rises with router wear) |
| cnc1_parts_produced | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-MACHINING/LINE-5AXIS/CNC01/Production/PartsProduced` | Int32 | parts | counts up | Parts trimmed and drilled on CNC01 |
| ut1_indications | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-QUALITY/LINE-NDT/UT01/Indications` | Int16 | count | 0 usually, 1–5 on a reject | C-scan indications on the part being scanned |
| cmm_kc_cpk | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-QUALITY/LINE-CMM/CMM01/KC07/Cpk` | Float | | 1.4–2.0 (alarm < 1.33) | Cpk of key characteristic KC-07 (trim edge) over the last 30 parts |
| jig1_fasteners | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-ASSEMBLY/LINE-JIGS/JIG01/FastenersInstalled` | Int32 | fasteners | 0–380 | Fasteners installed on the part in assembly jig 1 |
| work_order | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-OPS/LINE-TRACE/MES01/WorkOrder` | String | | `WO-26-0114` | Work order being released to layup |
| serial_started | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-OPS/LINE-TRACE/MES01/LastSerialStarted` | String | | `ACW26-0425` | Last serial number released to op 10 |
| ncr_open | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-OPS/LINE-TRACE/MES01/NCROpen` | Int32 | NCRs | 0–5 | Open nonconformance reports |
| fpy | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-OPS/LINE-TRACE/MES01/FirstPassYield` | Float | % | 85–100 | First-pass yield: parts through final inspection with no NCR |
| alarm_code | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-OPS/LINE-SCADA/ALM01/ActiveAlarmCode` | String | | e.g. `AC1_CURE_OOS`, empty when none | Code of the highest-severity active alarm |
| alarm_text | `ns=1;s=ENT-ACME/SITE-WICHITA/AREA-OPS/LINE-SCADA/ALM01/ActiveAlarmText` | String | | e.g. `AC01 cure out of specification` | Text of that alarm |

Gateway device settings: endpoint `opc.tcp://host.docker.internal:4891/UA/Aerospace` from the Fuuz gateway
(it runs in Docker and reaches the simulator on the host's port); `opc.tcp://<PC>:4891/UA/Aerospace` from
another computer. Security policy None, mode None, anonymous.
The `MRBHold` count sits next to `NCROpen` (`…/MES01/MRBHold`) if you want it too.

## Files

| | |
|---|---|
| `src/main.ts` | entry, meta (address, identity and settings fields), `validateAddress`, `validateSettings` |
| `src/plant.ts` | the plant runtime: serialized parts, queues, one state machine per unit, cure physics and spec checks, breakdowns, NCR / MRB, alarm summary |
| `src/server/index.ts` | OPC UA server lifecycle, link faults, sessions as core clients (adapted from opcua-food-plant) |
| `src/server/nodes.ts`, `alarms.ts` | tags as variables, alarm mirrors and Alarms & Conditions (copied from opcua-food-plant) |
| `scripts/make-preset.mjs` | writes `presets/aerostructures-plant.json` |
| `PROTOCOL.md` | the design, the research behind every number (confirmed or assumed) |
| `ACCEPTANCE.md` | manual checks against real clients and the Fuuz gateway |
