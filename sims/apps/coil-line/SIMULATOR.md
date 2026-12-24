# coil-line — coil processing lines on OPC UA (plant-sim)

The original **plant-sim** simulator (`../../../sim`), ported onto the shared core so it runs and is
configured like every other app here. A steel service center, **ACME, site Detroit**: roll-forming lines
with flying shears (RF01 also carries the roofing / roll-former HMI interface: job download, checksum,
permissive, bundles, tag printer, Fuuz watchdog), a cut-to-length line and a slitting line, each a
WorkUnit with equipment modules (payoff, leveler, stands, shear, recoiler …). The plant-sim engine runs
the process: coils (units of work), jobs and cut lines, line coupling and buffers, shifts and planned
breaks, failure modes on P-F curves, sensor faults, PLC command and fact mailboxes, event rings.

| | |
|---|---|
| Endpoint (from the PC) | `opc.tcp://localhost:4862/UA/PlantSim` |
| Endpoint (Fuuz gateway, in Docker) | `opc.tcp://host.docker.internal:4862/UA/PlantSim`; the server also answers as `plant-sim` and `coil-line` when a client resolves those names to it |
| Config UI + core API | http://localhost:7131 |
| plant-sim control API | http://localhost:4863 (and `/api/plant-sim/*` on the UI port) |
| Security | None, anonymous |
| Namespace | ns=1 = `urn:plant-sim`; every node is `ns=1;s=<path from the enterprise>` |
| Presets | `steel-processing-S` (default, 245 tags), `steel-processing-M` (366), `steel-processing-L` (385) |

The fuuz-sim app starts it with the environment in [install/sim.json](install/sim.json). Run from source
(Node.js 22.18 or later: it runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it):

```
npm ci
UI_PORT=7131 npm start            # node src/main.ts: UI :7131 (default 8080), OPC UA :4862, control :4863
npm test
```

## The plant

| Size | Machines |
|---|---|
| S | RF01 (roll former, roofing interface), RF02 (roll former), CTL01 (cut-to-length), SL01 (slitter). The plant the Fuuz MES (`mesIsa95`) is wired to. |
| M | S + BL01 (coil-fed blanking press), COMP-01 / COMP-02 (air compressors), PWR-MAIN (power meter) |
| L | M + DC-01 (dust collector) |

Other plant types of the catalogue (`plant/profiles/`: aerospace, food-beverage, metal-fab,
plastics-molding, steel-mill) run too: `POST /api/plant-sim/plant { type, size, seed }` (or `:4863/plant`).
Machines start autonomous; the MES switches the ones it drives with `POST /machines/<code>/mode { mode: "mesDriven" }`.

## OPC UA address space

Identical to plant-sim's (proved by `test/parity.test.mjs` against a snapshot of the original server):

```
Objects/ENT-ACME                                  FolderType    ns=1;s=ENT-ACME
  SITE-DETROIT                                    FolderType    ns=1;s=ENT-ACME/SITE-DETROIT
    AREA-ROLLFORM / LINE-RF / WC-RF01             FolderType    (Area, ProductionLine, WorkCenter …)
      RF01                                        BaseObjectType, description = archetype name
        LineSpeed …                               profile signals (AnalogItemType when PROCESS / SETPOINT / COUNTER)
        Status/State|StateName|Reason|Mode|UowId|JobId|CutLineSeq|Speed|GoodCount|ScrapCount|RunHours
        Events/Seq, Events/Ring                   JSON array of the last 128 events
        PLC/Facts/Seq, PLC/Facts/Ring             JSON array of the last 64 facts
        PLC/Cmd/Request                           String, writable: one JSON { seq, code, type, payload }; seq 1..4294967295, above LastSeq
        PLC/Cmd/LastSeq, PLC/Cmd/LastResult       the mailbox acknowledgement (JSON)
        Roof/… Bundle/… Coil/… Permissive/… Pause/… Job/… Status/PackState|PackMode, PLC/Heartbeat   (RF01, roofing)
        PLC/Cmd/MesWatchdog                       UInt32, writable (RF01, roofing)
        RF01-TAGPRN/PrinterStatus …               equipment modules (BaseObjectType) with their signals
```

Data types Double, Int32, UInt32, Boolean, String. AnalogItemType nodes carry EngineeringUnits (the
literal unit string) and EURange (the signal's lo / hi). Values are read on demand; SourceTimestamp is
the engine's sample time (simulated time), StatusCode the engine's quality (Good, Uncertain,
UncertainLastUsableValue, BadNotConnected, BadOutOfRange from its sensor faults). No methods. Server
limits: 2000 sessions, 1000 connections per endpoint, 1000 subscriptions per session, 20000 in all (the
Fuuz gateway opens one session per DeviceSubscription).

Writes: `PLC/Cmd/Request` takes a String (anything else: BadTypeMismatch; malformed JSON:
BadInvalidArgument; a NACK is reported in `PLC/Cmd/LastResult`, the write itself is Good).
`PLC/Cmd/MesWatchdog` takes a number (UInt32). Everything else is read-only.

## On the core

Every OPC UA variable is a core tag: id `<WorkUnit or module>_<signal>` (`RF01_PLC_Cmd_Request`,
`RF01_TAGPRN_PrinterStatus`), `address.path` = the node path, unit and range from the signal. The
engine drives them (manual generators fed from the engine, `src/bridge.ts`), so in the config UI:

- **Tags** shows every signal live. A write to `…_PLC_Cmd_Request` / `…_PLC_Cmd_MesWatchdog` reaches the
  engine like an OPC UA write; writes to engine-driven tags are overwritten at the next sample. Do not
  edit `address.path` of plant tags (it joins them to the engine). A tag you add with your own path
  becomes an extra OPC UA variable.
- **Tag faults** (stuck, drift, spikes, bad quality …) apply on top of the engine's value and show on OPC UA.
- **Device**: run / stop freezes the whole plant (sim time stops, as plant-sim's `paused`); the time
  factor is plant-sim's `timeFactor`; power off closes the OPC UA port, comm loss drops sessions, refuse,
  latency and protocol errors work as in the other OPC UA apps. A device rename restarts the server.
- **Clients and log**: OPC UA sessions, decoded requests, write results.
- **Presets / reset** bring the plant back to steel-processing S, M or L; changing the device seed
  re-seeds the plant (unless `POST /plant` set an explicit seed).

Machine-level control stays in the plant-sim control API (below): failure-mode scenarios, sensor faults,
machine modes, mailbox commands, roofing machine-side actions, plant swap, backfill.

## plant-sim control API

On `CONTROL_PORT` (4863) with the original paths, and on the UI port under `/api/plant-sim`:
`GET / | /health | /host | /plant-types | /plant-types/:id/preview | /plant-types/:id/tags | /plant | /state |
/machines/:code | /tree | /tags (?subscription, ?workunit, ?format=csv) | /events | /facts | /commands |
/params | /scenarios | /backfill/:jobId`, `POST /plant | /params | /scenarios/inject | /scenarios/clear |
/sensor-fault | /machines/:code/mode | /machines/:code/command | /machines/:code/roof | /backfill`, and the
SSE `GET /stream` (port 4863 only). Shapes: `contracts/control-api.md` in the repository root.

## Environment

| Variable | Default | |
|---|---|---|
| `PROTOCOL_PORT` (`OPCUA_PORT`) | 4862 | OPC UA port |
| `OPCUA_PATH` | /UA/PlantSim | endpoint path |
| `OPCUA_ALT_HOSTS` | (coil-line, plant-sim, localhost, 127.0.0.1, host.docker.internal, hostname) | extra names in the endpoints / certificate |
| `OPCUA_ADVERTISED_ENDPOINTS` | | extra endpoint URLs (e.g. behind a port forward) |
| `CONTROL_PORT` | 4863 | plant-sim control API; `0` / `off` = not served |
| `DEFAULT_PLANT`, `DEFAULT_SIZE` | steel-processing, S | plant on first boot (a shipped preset when there is one) |
| `SEED`, `TIME_FACTOR` | 20261004, 1 | first boot (core device seed and time factor) |
| `QDB_HTTP` | | QuestDB HTTP: live `sim_truth` / `plc_command` and `POST /backfill`; unset = no QuestDB |
| `AUTO_MES` | | `1` = MES-driven machines take jobs from the built-in MES stand-in |
| `PLANT_ROOT` | `<app>/plant` | profiles/, profiles/_archetypes/, hierarchy/bindings/ |
| `PLANT_STATE_FILE` | `<dir of STATE_FILE>/plant.json` | engine resume state (sim time, seqs, modes) |
| `PKI_DIR` | `<dir of STATE_FILE>/pki` | OPC UA certificates |
| `SIM_HOST_LABEL`, `SIM_HOST_DESCRIPTION`, `SIM_DOCKER_HOST`, `SIM_DOCKER_VERSION` | | `GET /host` banner |

Plus the core's `PRESET`, `STATE_FILE`, `UI_PORT`, `DEVICE_NAME`.

## Compatibility with plant-sim

- Same endpoint (`plant-sim:4862/UA/PlantSim` through the network alias), namespace URI and index, node
  ids, browse names, types, descriptions, EU / EURange, access levels; same control API paths on 4863.
  The Fuuz device `plantSimOpcua`, the MES command dispatch (`PLC/Cmd/Request`, `MesWatchdog`), the
  collector (`/plant`, `/tags`, rings) and the console need no change.
- Differences: `ApplicationName` / `ProductName` follow the device name (preset: `plant-sim`); the
  server certificate lives in `/data/pki`; the persisted state is `/data/config.json` (core) plus
  `/data/plant.json` (was `STATE_FILE=/data/plant.json`); `paused` / `timeFactor` are the core's run state
  and time factor (a restart resumes the plant only when `settings.plant` still names the same plant).

## Files

| | |
|---|---|
| `src/main.ts` | startSim, the OPC UA server, the control API on 4863 |
| `src/schemas.ts` | Effect Schemas: env, settings.plant, tag addresses, control API bodies, the command envelope, the plant state file |
| `src/bridge.ts` | engine ↔ core: device model, publishing, writes, plant selection |
| `src/tags.ts` | engine tags → core tags; plant-sim's node descriptions |
| `src/server/` | OPC UA server (core link, clients, faults) and the address space |
| `src/engine/` | the plant-sim engine (from `sim/src`; `live.ts` and `api.ts` adapted; `types.ts` types the profiles and the resolved plant) and `contracts/` (resolver, expressions) |
| `plant/` | the plant catalogue (profiles, archetypes, bindings) and `contracts/questdb.sql` |
| `presets/` | `steel-processing-{S,M,L}` (`npm run make-presets`) |
| `scripts/snapshot-original.mjs` | snapshots the original server's address space into `test/fixtures/` |
| `test/` | engine unit tests (from plant-sim), parity, end to end, plant selection |
