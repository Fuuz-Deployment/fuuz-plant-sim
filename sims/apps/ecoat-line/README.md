# ecoat-line — e-coat paint line simulator (OPC UA)

The e-coat line of the plant sim, **ACME Detroit, area Coating, line MOCK-LN-ECOAT**: a nine-tank
pretreatment and electrocoat dip line for truck frames with two overhead hoists, and a four-zone cure oven,
published as one OPC UA server. It is the original e-coat module (`ecoat/` in the plant-sim repo) ported
onto `@plant-sim/sim-core`, so it has the config UI, control API, faults, alarms, scenarios, clients and
protocol log of every other simulator here, and it serves **the same address space** the MES app's device
`ecoatSimOpcua` and its edge mapping rules read.

| | |
|---|---|
| Endpoint (plant-floor network) | `opc.tcp://ecoat-line:4870/UA/PlantSim` (172.30.0.132:4870); alias `ecoat-sim`, so the MES device endpoint `opc.tcp://ecoat-sim:4870/UA/PlantSim` works unchanged |
| Endpoint (from the PC) | `opc.tcp://localhost:4870/UA/PlantSim` |
| Config UI + control API | http://localhost:7132 |
| Security | None, anonymous (what the Fuuz gateway uses; Basic256Sha256 and a user name optional in Settings) |
| Namespace | ns=1 = `urn:plant-sims:ecoat-line`; every node is `ns=1;s=<path>` |
| Preset | `ecoat-line` (133 tags, 6 limit alarms, 3 scenarios) |

```
docker compose -p plant-sims -f apps/ecoat-line/docker-compose.yml up -d --build   # from sims/
npm test -w @plant-sim/ecoat-line                                                   # from sims/
node apps/ecoat-line/src/main.mjs                                                   # native: UI :8080, OPC UA :4870
```

## What it simulates

The choreography is the hoist plan of the MES app's Process Configuration screen: fourteen carriers
(F-150, Super Duty and Ranger frames) released ten minutes apart are planned once on the line definition
`MOCK-ECOAT-DIP` (9 tanks, 2 cranes, dwell windows per recipe), then the cycle repeats every 280 simulated
minutes. From the plan come tank occupancy, carrier ids, dwell seconds, and each hoist's position, motion
state (Idle, Lifting, Travelling, Lowering), load and move count. On top of that:

- per tank: temperature, level, pH, conductivity; phosphate free / total acid and accelerator points;
  cleaner alkalinity;
- the e-coat tank (T7): rectifier voltage ramping to 250 V on entry, current that depends on the frame's
  surface area and decays as the film builds, film build in microns (asymptote 21.4 um), solids, anode-cell
  flow, bath turnovers;
- the oven (FLASH, BAKE-1, BAKE-2, COOL): setpoint, temperature with the dip when a carrier enters, burner
  and fan, carrier ids; conveyor speed and carriers in the oven;
- the line: carriers in line, completed (counting on across cycles), throughput per hour, cycle minutes.

Every value is a pure function of the line's simulated clock (deterministic noise, no timers), as in the
original. Control nodes under `.../Sim`:

| Node | |
|---|---|
| `SimSpeed` | writable; simulated speed, 0.1 to 600 (60 = one real minute per simulated hour). **It is the device time factor**: a write from a client, the UI or a scenario sets the Device page's time factor, and setting the time factor there changes the node. |
| `ScenarioFilmLow` | writable; the "paint drum B" story: solids drop about 1.4 points and film build tops out near 17.4 um |
| `SimClock` | 2026-11-11T11:00Z plus the simulated time since the line started |

## Address space (unchanged from the original)

```
Objects
└─ ENT-ACME / SITE-DETROIT / AREA-COATING / MOCK-LN-ECOAT          (Objects, BaseObjectType, Organizes)
   ├─ MOCK-ECOAT-DIP
   │  ├─ MOCK-ECOAT-DIP-T1-ALKALINE-CLEAN … MOCK-ECOAT-DIP-T9-UF-RINSE-2   State, Occupied, CarrierId, DwellSeconds, Temperature, …
   │  ├─ MOCK-ECOAT-HOIST1, MOCK-ECOAT-HOIST2                               State, MotionState, Position, CarrierId, LoadKg, MovesCompleted
   │  └─ State, CarriersInLine, CarriersCompleted, ThroughputPerHour, CycleMinutes
   ├─ MOCK-ECOAT-OVEN
   │  ├─ MOCK-ECOAT-OVEN-FLASH, -BAKE-1, -BAKE-2, -COOL                     State, Occupied, CarrierId, Setpoint, Temperature, BurnerOn, FanSpeedPct
   │  └─ State, ConveyorSpeed, CarriersInOven
   └─ Sim                                                                   SimSpeed, ScenarioFilmLow, SimClock
```

Node id `ns=1;s=ENT-ACME/SITE-DETROIT/AREA-COATING/MOCK-LN-ECOAT/<unit>/<module>/<Signal>` (module left out
for unit signals), browse name = the last segment, variables are HasComponent of their object, data types
Double / Int32 / Boolean / String, MinimumSamplingInterval 500 ms, CurrentRead (plus CurrentWrite on the two
writable nodes). [`tags.json`](tags.json) is the spec the MES wiring (device subscriptions
`ps.<unit>.<module>.<Signal>`) was generated from, byte for byte the original's `--spec` output;
`GET /api/ecoat/spec` returns the same shape from the live config.

In the core each signal is a tag: `T7_RectifierCurrent`, `HOIST1_Position`, `DIP_State`,
`OVEN_BAKE1_Temperature`, `SimSpeed` … with its unit, range, and `address.path` (= the node id) and
`address.signalType` (the platform signal type in tags.json). A tag whose path is a process signal's path is
driven by the line; any other tag (added in the UI) is published at its path with its own core generator.
A tag without a path is published at `…/MOCK-LN-ECOAT/Tags/<id>`.

## How the process sits on the core

- `src/engine/world.mjs` is the original process, unchanged except for its two imports;
  `src/engine/line.mjs` is the original's tag list (META, paths, order).
- `src/engine/runtime.mjs` owns the line clock: it advances by the core's simulated time (so the time factor
  applies) only while the device runs. Every 250 ms it takes one snapshot and writes the changed values
  with `sim.write(id, v, 'model')`, the pattern of the other model-driven apps. Run / stop, the
  `notRunning` and `powerOff` faults freeze the line. A tag under a tag fault is fed through its
  generator instead, so stuck / drift / offset / quality apply without flickering back to the truth.
- `src/server/` is the OPC UA server: values through `sim.get`, writes through `sim.write(…, 'client')`,
  sessions as core clients, the protocol log, and the device faults (power off closes the port, comm loss and
  flapping drop the sockets, refuse, latency, protocol errors answer BadCommunicationError). Renaming the
  device, identity or settings changes and a config reset restart the server (about a second).
- `GET /api/ecoat/line` shows the process state (sim clock, cycle minute, which carrier is in which tank,
  hoists).

The original's server limits are kept (the Fuuz gateway opens one subscription per device subscription, and
node-opcua's default of 100 subscriptions per server would stall the 101st).

## Environment

Core: `PRESET`, `STATE_FILE`, `UI_PORT`, `DEVICE_NAME`, `SEED`, `TIME_FACTOR` (first boot; the original's
`--speed`). App: `PROTOCOL_PORT` (4870), `OPCUA_PATH` (`/UA/PlantSim`), `OPCUA_ALT_HOSTS`,
`OPCUA_ADVERTISED_ENDPOINTS`, `ADVERTISE_HOST` / `ADVERTISE_PORT` (the endpoint on the Device page),
`PKI_DIR` (default `/data/pki`). Compose variables: `ECOAT_LINE_PRESET`, `ECOAT_LINE_DEVICE_NAME`,
`ECOAT_LINE_TIME_FACTOR`, `ECOAT_LINE_UI_PORT` (7132), `ECOAT_LINE_PROTOCOL_PORT` (4870),
`ECOAT_LINE_ADVERTISE_HOST`, `ECOAT_LINE_ALT_HOSTS`.

## Preset `ecoat-line`

133 tags (one per signal, in the original's order), device `MOCK-LN-ECOAT`, BuildInfo product
`EcoatPlantSim`, update 500 ms. Limit alarms: e-coat solids low, e-coat pH high / low, phosphate free acid
high, bake 1 and bake 2 under temperature. Scenarios: `paint-drum-b` (low film for two simulated hours,
trips the solids alarm), `gateway-comm-loss` (5 min), `oven-bake1-sensor-stuck` (30 min).
`POST /api/config/reset { "preset": "ecoat-line" }` restores it and restarts the line at time zero.
Generated by `npm run make-preset -w @plant-sim/ecoat-line`; a test checks it is up to date.

## Where the schedule comes from

The hoist planner (`plan.ts`) and the line definition (`model.ts`, preset `MOCK-ECOAT-DIP`) belong to the
MES app, `csFuuz/fuuz-isa95-mes`, under
`fuuz/accelerators/isa95-pure-mes/screens/processConfiguration/src/`. The original module bundled them at
build time from a sibling checkout (an extra Docker build context). This app carries a generated copy in
`src/engine/vendor/plan.mjs` and `model.mjs` (esbuild, types stripped, otherwise unchanged; each file names
the source commit), so it builds without that repo. To refresh after the MES source changes:

```
PROCESS_CONFIG_SRC=<fuuz-isa95-mes>/fuuz/accelerators/isa95-pure-mes/screens/processConfiguration/src \
  npm run vendor-planner -w @plant-sim/ecoat-line
npm test -w @plant-sim/ecoat-line      # pins the cycle (14 carriers, 280 min); a changed plan shows up here
```

## Parity

`test/opcua.test.mjs` reads every node of `tags.json` and checks node class, browse name, DataType,
AccessLevel, UserAccessLevel, MinimumSamplingInterval, value rank, the value's variant type, and the object
chain (BaseObjectType, organized by the parent, up to Objects). When porting, a full walk of both address
spaces (the original `ecoat-sim.mjs` and this app, every node under `ENT-ACME` with all references and
attributes) found 155 nodes on each and 0 differences. The one intended difference is the namespace URI at
index 1: the original used node-opcua's host-dependent default (`urn:<hostname>:NodeOPCUA-Server`), this
app uses `urn:plant-sims:ecoat-line` (Identity, editable). Clients address nodes by index (`ns=1`), so this
does not change them.

## Not ported

- `wire-tenant.cjs` (creates the device, gateway link and subscriptions in a Fuuz tenant) and
  `client-check.mjs` stay with the original; `GET /api/ecoat/spec` gives what the wiring needs, and the
  tests cover what the check did.
- No OPC UA Alarms & Conditions: the core's limit alarms show in the UI and API, not as OPC UA events
  (the original had none either).
