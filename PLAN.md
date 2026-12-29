# Plant Simulator: build plan

**Status:** plan v2, 2026-10-04. Nothing is built yet and nothing touches Fuuz until Phase F.
**Branch:** `worktree-plant-sim` · **Home:** `external/plant-sim/` · **Compose project:** `plant-sim` (new)
**Fuuz target:** the **isa95-pure-mes** app on tenant **`mesIsa95`** (reactinfuuz, self-hosted Fuuz (a build environment) reached over the tailnet; see docker/HOST-RUNBOOK.md §4)

## 0. Decisions (confirmed 2026-10-04)

| | |
|---|---|
| Target | the mesIsa95 MES app. Not meridianMotors. |
| Compose | a new `plant-sim` project with its own ports, networks and volumes. It runs beside the ACE stack. |
| Plant | **one active plant at a time**, bound to the app's **enterprise hierarchy** (Equipment codes) |
| Device protocol | **OPC UA** for every device connection |
| Push cadence | **5 min for most data.** A small, named set goes in **real time**. |
| Buffering | **store-and-forward ON.** The headline demo is cutting the cloud link and watching data buffer and then drain with no gaps and no duplicates. |

## 1. What we are building

We need a local plant simulator that produces realistic data for a plant type the user picks.
It exposes that data over OPC UA, using the **same Equipment codes as the MES app's hierarchy**.
A new Fuuz gateway collects the data and stores every sample in QuestDB at the edge. It sends a
small set of facts to the MES in real time through store-and-forward, and pushes the rest every
5 minutes from QuestDB.

```
                                   ┌────────────── Fuuz gateway (new, :5700) ──────────────┐
 plant-sim (OPC UA :4850)          │                                                        │        mesIsa95 (cloud)
  hierarchy = app Equipment codes  │  Sub A  raw signals   publishLocalOnly ─▶ edge flow ──┼─▶ QuestDB (every sample)
  coil lines act as Online PLCs ◀──┼─ opcuaWrite  (coilCommandDispatch: LoadJob, CoilOn…)  │
  fact mailbox per WorkUnit        │  Sub B  PLC facts     STORE & FORWARD ────────────────┼─▶ cloud flow → coilLineRouter 320/321/323/314/328
  failure modes + ground truth     │                                                        │      (real time; buffered while the link is down)
                                   │  edge flow (5 min) ── query QuestDB ─▶ JSONata ───────┼─▶ OperationalSignal, aggregates, usage counters
                                   │      watermark per stream; backfill = catching up      │      (5 min; QuestDB is the buffer)
                                   └─── netctl sidecar: cut / restore the WAN only ─────────┘
```

**Two buffers, both shown in the demo.** Real-time facts buffer in the **gateway's
store-and-forward**. The 5-min data buffers in **QuestDB**: its watermark stops advancing while
the link is down. Local collection never stops, because edge flows run on the gateway.

### Facts verified on 2026-10-04 (read-only, nothing written)

| | |
|---|---|
| **mesIsa95 hierarchy** | `ENT-ACME` › `SITE-DETROIT` › `AREA-ROLLFORM` › `LINE-RF` › `WC-RF01`/`WC-RF02` › **`RF01`/`RF02`** (WorkUnit) › `RFxx-DECOILER` (StorageUnit). `LINE-CTL` › `WC-CTL01` › **`CTL01`**. Plus `COIL-STORE`, `RF-FG`. Other areas: `AREA-MACHINING` (MILL-01 with SPINDLE/COOLANT/PLC modules, LATHE-01, GRINDER-01), `AREA-ASSEMBLY` (PRESS-01, TORQUE-STN-01), `SITE-MONTERREY/AREA-PAINT`. Everything is one `Equipment` model with an `equipmentLevelId` (Enterprise … WorkUnit, EquipmentModule, ControlModule). |
| **Coil Processing module** | It is deployed. RF01, RF02 and CTL01 are configured **`interfaceMode: Manual`, `deviceId: null`**. The module already designs **Online** lines: `CoilLineConfiguration.deviceId` plus `commandTemplates`, and `coilCommandDispatch` sends commands to a **gateway device function**. Command types: SelectTooling, CoilOn, CoilOff, LoadJob, LoadCutLine, CompleteJob, Pause, Resume, LoadPackingRun, RestoreJob. PLC facts enter through `coilLineRouter`: **320** count (has `postingKey`), **321** stop, **323** resume, **314** tooling change, **328** command ack. Its own design doc lists *"the gateway device call (Online lines)"* as **still to verify**. This simulator is how we verify it. |
| **Core maintenance and OEE** | `OperationalSignal` is the "detector output" record: signalType, equipmentId, severity 1–5, confidence, `payload` JSON, Open→Resolved state. The core also has `SignalType`/`SignalCategory` (Maintenance), `FailureMode`, `CharacteristicBaseline`, usage counters on `Equipment` and `EquipmentStateHistory`. OEE (`EquipmentEfficiency`) is computed by the core from state history and counts, so **we do not push OEE.** |
| **QuestDB driver** | `questdb` (type `timeseries`). Functions: `write` `{points:[{measurement, tags, fields, timestamp}]}` · `writeRaw` (ILP) · `query` `{query, parameters:[{value}]}` with `$1..$n` · `status` · `flush`. Config: `server`, `ilpPort` 9000, `pgPort` 8812, `user`, `password`, `tls`. |
| QuestDB | **10.0.1**. A bundled-runtime Linux tarball exists, so agents can test natively. This container has no docker. |
| ACE lessons | The DeviceSubscription is created **in the Fuuz UI** (the API path leaves `fullyQualifiedTopicName` null and crash-loops the driver). With **`storeAndForward:true` publishing runs on a timer** (`setInterval(…, 1000*updateFrequencySeconds)`), so **`updateFrequencySeconds` must be ≥1**, because 0 is a hot loop. Edge flows must be **bound** to the gateway. A `subscribe` node is the one that can bind a device-subscription topic. |

## 2. Port map

| Service | Host port | Notes |
|---|---|---|
| plant-sim OPC UA / control API | 4850 / 4851 | ACE sim owns 4840-4842 |
| collector (local stand-in for Sub A, profile `local-collect`) | 4852 | |
| analytics harness | 4853 | |
| netctl (WAN cut/restore) | 4860 | published on the gateway service, on this computer only (it shares the gateway's netns) |
| QuestDB HTTP+ILP / PG / health | `${QDB_HTTP_PORT:-9000}` / 8812 / 9003 | |
| Console UI | **8085** | ACE UI 8081, SigNoz 8080 |
| **Fuuz gateway** | **5700-5750** | profile `gateway`. Port set in `.gatewaydata/appData/config.json`. ACE is 5500, parity-lab 5600. |

**Networks:** `plant` is the compose default and holds QuestDB, the UI and the gateway. The engine runs on the
host (the fuuz-sim app, or `sim/` from source), and the gateway reaches it at `host.docker.internal:4850`;
it reaches `questdb:9000` by name.

## 3. Layout

```
external/plant-sim/
  PLAN.md  README.md  DEMO.md (the disconnect demo script)
  contracts/          ← wave 0, written first
    profile.schema.json   hierarchy.schema.json   namespace.md   control-api.md
    plc-interface.md      (command mailbox + fact mailbox: the coil-module contract)
    questdb.sql           data-classes.md
  hierarchy/
    mesIsa95.equipment.json    read-only snapshot of the app's Equipment tree (tools/pull-hierarchy.mjs)
    bindings/<plantType>.json  profile line/machine → Equipment code (existing | proposed)
  sim/        engine · opcua · api · plc (command + fact mailboxes) · backfill · truth
  profiles/   _archetypes · steel-processing (deep) · steel-mill · metal-fab · plastics-molding · food-beverage · aerospace
  collector/  OPC UA → ILP, mirrors edge flow A so local runs work with no gateway
  analytics/  sql · jsonata · harness · score
  edge/       flows (generated) · cloud-flows · models (new-module drafts) · DEPLOY.md
  netctl/     WAN cut/restore sidecar
  ui/         React + Vite console, vendored ECharts
  docker/     docker-compose.yml, Dockerfiles, nginx.conf, .env.example
  tools/      pull-hierarchy.mjs (read-only), tag-list export, reconcile.mjs (Phase F gap audit)
  test/
```

## 4. Hierarchy alignment (one active plant)

- **Namespace = ISA-95 path of app Equipment codes.** For example
  `ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/<EquipmentModule>/<Signal>`, with node id
  `ns=1;s=<same path>`. A sim **machine** is a `WorkUnit`. Its **components** (uncoiler, leveler,
  forming stands, shear, HPU) are `EquipmentModule` children, the level the app already uses for
  `SPINDLE-MILL-01` and `COOLANT-MILL-01`.
- **Source of truth is the app.** `tools/pull-hierarchy.mjs` takes a **read-only** snapshot of
  mesIsa95's Equipment tree into `hierarchy/mesIsa95.equipment.json`. The sim never calls Fuuz at
  runtime.
- **Binding per plant type** (`hierarchy/bindings/*.json`) maps every profile node to an Equipment
  code and marks it `existing` or `proposed`. The picker shows the binding: what already exists in
  the app, and what Phase F would seed (only with your approval).
- **Steel processing** binds to **SITE-DETROIT / AREA-ROLLFORM**:
  - existing: `RF01`, `RF02` (roll formers) and `CTL01` (cut-to-length), with their decoilers;
  - existing (added to the app on 2026-10-04): `LINE-SLIT` › `WC-SL01` › `SL01` (slitter) with `SL01-DECOILER`;
  - proposed: `LINE-BL`/`BL01` (blanking press), plus EquipmentModules
    under every line and a utilities area (`AREA-UTIL`: compressors, HPU, main power meter).
- **Other types** bind to existing areas where they fit: metal fab/machining → `AREA-MACHINING`,
  assembly press/torque → `AREA-ASSEMBLY`, paint → `SITE-MONTERREY/AREA-PAINT`. Otherwise they
  get a **proposed** site under `ENT-ACME`, for example `SITE-MOLDING`, `SITE-FOODS`, `SITE-AERO` or
  `SITE-MILL`.
- **Apply** swaps the active plant and rebuilds the OPC UA address space. The UI says plainly that
  gateway subscriptions must be re-pointed. It also exports the tag list (node ids, units, data
  class, subscription A or B) for creating the subscriptions.

## 5. The simulator engine

| Layer | What it does |
|---|---|
| **Clock** | Simulated time = wall time × factor (1x by default, 10x/60x for demos). Backfill runs the same engine headless from T0 to now. |
| **State machine** | Idle, Starting, Running, Slow, Starved, Blocked, Changeover, PlannedDown, Fault, Maintenance, with reason codes that **match the app's `DowntimeReason` codes** for coil lines: coil change, roll adjustment, jam, tooling change, waiting for coil, sheet quality. |
| **Line coupling** | The bottleneck sets the speed. Faults starve downstream machines and block upstream ones, with buffers (looping pit, accumulator). |
| **Work/material** | The unit of work comes from the profile. Steel: coils (grade, BMT, width, coating/colour, weight, lot no.) that mirror the app's `CoilSpecification` fields. They produce mults, blanks or pieces, so genealogy events fall out naturally. |
| **Two run modes per line** | **Autonomous**: the sim schedules its own jobs, for data volume and for non-MES plants. **MES-driven** (coil lines): the line waits for `LoadJob`/`LoadCutLine` over OPC UA, runs to the cut list and posts facts back. |
| **Behaviour primitives** | `setpoint`, `followLineSpeed`, `firstOrderLag`, `thermal`, `counter(gated)`, `perCycle` (peak tonnage per hit), `depletion`/`buildup` (coil OD), `boundedWalk`, noise, quantisation. Profiles are data, not code. |
| **Failure modes** | P-F curves (onset → P detectable → F failure → Fault). Bearing wear, knife wear vs cut-km, hydraulic pump wear, filter loading, press brake fade, shear blade wear, die-wear tonnage imbalance. Names line up with the app's `FailureMode` rows where they exist. |
| **Sensor faults** | Comms loss (Bad), stale (Uncertain), flatline, drift, a spike that is still marked Good, counter reset. Quality goes on every sample. |
| **Ground truth** | Every injected failure → `sim_truth`. **Only the scorer reads it.** |

### 5.1 PLC interface (the coil-module contract), per WorkUnit
- **Command mailbox** (written by the gateway's `opcuaWrite`, driven by `coilCommandDispatch` and
  `commandTemplates`): `Cmd/Seq`, `Cmd/Code` (commandCode, for the ack), `Cmd/Type`, `Cmd/Payload`
  (JSON), `Cmd/Ack`. The sim validates each command, acts on it (load job, set cut length × qty,
  coil on/off, pause/resume, select tooling…) and emits an ack fact.
- **Fact mailbox** (read by **subscription B**, store-and-forward): `Facts/Seq` (monotonic) and
  `Facts/Ring` (JSON: the last 64 facts `{seq, id, type, occurredAt, payload}`). Fact types: `Count`
  (pieces/length per cut-line batch, sent every N pieces or 30 s), `Stop`, `Resume` (with reason),
  `ToolingChanged`, `CommandAck`/`CommandFailed`, `CriticalAlarm`. **`id` is deterministic**
  (`<WorkUnit>:<seq>`), so the cloud side dedupes, and S&F's repeated timer snapshots of the ring are
  harmless.

### 5.2 Steel processing (deep). These signals are representative.
- **Roll formers RF01/RF02**: decoiler (mandrel pressure, coil OD ↓, remaining kg, back-tension), entry
  guide, pre-punch (hits, tonnage), **forming stands ×N** (stand torque, gearbox temperature,
  vibration), line speed, **flying cutoff shear** (target vs actual length, cut error, cycles, blade
  cycles since change), laser profile check, lube flow. Tooling `T-TRIM`/`T-CORR…` matches the app.
- **CTL01**: decoiler, leveler (roll gap, leveling force), servo feed (length, feed error, torque), shear,
  stacker (count, height, weight).
- **SL01 slitter** (exists in the app): payoff, leveler, slitter head (arbor speed/load, knife clearance, knife cut-km,
  mults), edge-trim winders, looping pit, tension stand (kN), recoiler (tension, OD ↑, gearbox
  vibration and bearing temperature), thickness/width gauges. Multi-job master-coil slitting, in line
  with the coil module direction.
- **BL01 blanking** (proposed): servo feeder, press (SPM, strokes, **4-corner tonnage**, shut height, die ID,
  clutch/brake air, **brake stopping time**, crown bearing temperatures), stacker, die change (SMED).
- **Utilities**: compressors, HPU (pressure, oil temperature, filter dP, case drain), main power meter.

Default size M is these 5 lines plus utilities, about 600 tags. Size S is the 3 existing lines only
(about 300 tags), so the first gateway test stays small.

### 5.3 Other plant types (profile depth)
| Type | Signature machines and signals |
|---|---|
| Steel mill | EAF (arc MW, tap temperature), ladle furnace, caster (mould level, cast speed), reheat furnace zones, hot strip mill (roll force, strip temperature) |
| Metal fab / machining | CNC (spindle load, tool life, coolant), laser, press brakes, weld cells, powder coat. Binds onto `AREA-MACHINING`. |
| Plastics molding | barrel zones, injection pressure, cushion, cycle time, mould temperature, clamp tonnage, dryer dew point |
| Food & beverage | HTST temperature and divert valve, oven zones, filler weights, CIP, metal detector, checkweigher |
| Aerospace | 5-axis CNC, autoclave cure cycle (T/P/vacuum), cleanroom T/RH/particles, CMM deviations |

Each type gets a state machine, a unit of work, at least 3 failure modes with truth, utilities and a binding file.

## 6. Data classes: what goes where (the real-time list)

| Class | Examples | Path | Lands in mesIsa95 |
|---|---|---|---|
| **Real time, store & forward** | line **stop / resume** with reason · **production counts** per cut-line batch · **command acks/failures** · PLC-reported **tooling change** · **critical alarms** (e-stop, overload, brake-time trip) | Sub B (S&F) → cloud flow `psPlcFactIngest` → `coilLineRouter` | 321 / 323 → `EquipmentStateHistory` (drives Work Center Board, OEE, downtime) · 320 → production posting · 328 · 314 · critical alarm → `OperationalSignal` severity 5 (and Andon breakdown, optional) |
| **5 min** | condition-monitoring detections (health, RUL, anomaly) · usage counters (strokes, knife cut-km, shear cycles, run hours) · 5-min stats of the key process signals per line · per-coil quality summary (gauge thickness/width vs spec) | edge flow `psPush5m` from QuestDB, by watermark | `OperationalSignal` (open/update/resolve with hysteresis, payload = RUL, slope, zone, evidence) · `Equipment` usage counters · **new module** `edgeTelemetry`: `EquipmentSignalAggregate`, `EquipmentHealthSnapshot` |
| **Local only** | raw samples, 1-min rollups, per-stroke tonnage, per-piece cut data | Sub A → edge flow → QuestDB | — (queried on demand) |
| **Never pushed** | OEE | — | the core computes it from state history and counts |

Why these go real time: they change what someone on the floor or in the MES sees **now**. Line state
drives the board and downtime prompts, counts drive job progress and the next cut line, and acks
close the command loop. Everything else is analysis, and 5 minutes is fine for it.

New models go in their **own Fuuz module** (`modules/edgeTelemetry`). They have FKs into core and
never patch core, in line with the isolation rule. Changes needed in the coil module are listed in §9.

## 7. QuestDB (edge store)

All tables are WAL tables with **DEDUP UPSERT KEYS**, so replays, S&F redelivery and backfill
re-runs are idempotent. Tags are SYMBOLs holding Equipment codes.

| Table | Contents | Retention |
|---|---|---|
| `signal_raw` | `ts`, `site`, `area`, `line`, `workunit`, `module`, `signal`, `v`, `vs`, `q` (OPC status), `src` (live/backfill), `rt` | 14 d |
| `plc_fact` | every fact as the sim emitted it (`id`, seq, type, occurredAt, payload). The reconciliation source. | forever |
| `machine_state`, `production_event`, `alarm_event`, `quality_measure` | events | forever |
| `signal_1m`, `signal_5m`, `signal_1h` | **materialized views** (`SAMPLE BY`) | 30 d / 180 d / forever |
| `asset_health` | algorithm outputs per run | forever |
| `sync_state` | per-stream watermark (`LATEST ON`) | forever |
| `sim_truth` | injected failures. Only the scorer reads it. | forever |

## 8. Algorithms (5-min edge flow, no external workers)

QuestDB SQL does the heavy work and JSONata the light logic:
1. vibration RMS → ISO 10816-style zone;
2. **load-normalised baseline**: Running samples only, binned by speed and load, then a z-score;
3. EWMA plus 24 h/7 d slope → **RUL**, reported only when R² passes, otherwise null;
4. thermal rise over ambient per unit of load;
5. hydraulic filter dP slope, case drain, oil temperature;
6. usage-based PM %;
7. press brake stopping-time trend and corner-tonnage imbalance;
8. health index with **hysteresis and minimum dwell** → opens, updates or resolves `OperationalSignal`.

**Score** against `sim_truth`: detect at least 80% of failures at least 24 sim-hours before F, with
fewer than 1 false alert per asset-week.

## 9. Store-and-forward and the cloud-cut demo

**Mechanism.**
- **Sub B**: `storeAndForward: true`, `publishLocalOnly: false`, `updateFrequencySeconds: 1` (never 0).
  It holds only the `Facts/Seq` + `Facts/Ring` nodes per WorkUnit. While the WAN is down, the gateway
  queues the snapshots and replays them on reconnect. The cloud flow dedupes by fact `id`, so
  repeated snapshots post once.
- **5-min stream**: every run processes `[watermark, min(now − 2 min, watermark + maxChunk))`, pushes
  with deterministic ids (`workunit|metric|windowStart`), and advances the watermark **only after a
  successful push**. While the link is down, runs fail cleanly and the lag grows. On reconnect the
  same flow catches up in bounded chunks. Backfill is this same mechanism, not a separate code path.

**Cutting the link: the `netctl` sidecar.** It runs `network_mode: service:gateway` with `NET_ADMIN`
and applies iptables/ip6tables rules in the gateway's own network namespace. These **drop all
egress except private ranges**, so the WAN to Fuuz dies while OPC UA to the sim, the QuestDB writes
and the gateway UI all keep working, which is what a real WAN outage looks like. There are two
modes: `drop` (silent: TCP timeouts, the realistic cable cut) and `reject` (fast failure). The console
has **Cut WAN / Restore** buttons. As a fallback without the sidecar: `docker network disconnect`.

**Demo script (DEMO.md):**
1. Steady state: board shows the lines, and counts and states land within seconds.
2. **Cut WAN.** Local collection keeps running (QuestDB rows/s flat), the sim keeps producing, a stop
   and resume happen on RF02, and a knife-wear signal crosses Alert.
3. The console shows the backlog growing: facts emitted since the cut (sim seq minus the last seq Fuuz
   confirmed), 5-min watermark lag, and S&F queue size if the gateway exposes it (checked in Phase F).
4. **Restore.** S&F drains and the 5-min stream catches up chunk by chunk.
5. **Reconcile** (`tools/reconcile.mjs`): every fact in `plc_fact` during the outage is present in
   mesIsa95 **exactly once with its source timestamp**, every 5-min window is present, and there are
   zero duplicates and zero gaps. That report is the proof.

**What this needs from the coil module** (our own module; done in Phase F with your approval):
- **source timestamps:** 320, 321 and 323 must accept `occurredAt`. Otherwise a stop replayed after a
  30-minute outage is recorded at replay time and downtime history is wrong. This is the most
  important change.
- **idempotency on 321/323** (320 already takes `postingKey`): a fact id key so a redelivered stop
  does not open a second downtime row;
- **ordering:** facts are applied in `seq` order per WorkUnit. The cloud flow sorts each snapshot and
  skips ids it has already seen.
- set RF01, RF02 and CTL01 to `interfaceMode: Online`, `deviceId: plantSimOpcua`, and
  `commandTemplates` → opcuaWrite into the command mailbox.

## 10. Console UI (`:8085`)
Built like the ACE console: a tab registry and same-origin `/api/*`. Charts are vendored ECharts in
light and dark. The layout is exception-first.

| Tab | |
|---|---|
| **Plant** | picker cards → **hierarchy binding view** (existing vs proposed codes) → Apply; tag-list export |
| **Floor** | Area › Line › WorkUnit tiles: state band, speed, current coil/job, mode (Autonomous / MES-driven) |
| **WorkUnit** | trends from QuestDB, state timeline, facts, commands received, health sub-scores |
| **Scenarios** | inject failure modes and sensor faults, pin or clear |
| **Historian** | raw vs 1m/5m/1h; Bad samples ringed, never dropped |
| **Analytics** | health table, RUL, last score vs truth |
| **Link & buffer** | **Cut WAN / Restore**, outage timer, local ingest rate, fact backlog, watermark lag per stream, drain/catch-up chart, last reconcile result |
| **Gateway** | (Phase F) device and subscription status |

## 11. Build waves and agent dispatch

Each agent works in its **own worktree** branched from `worktree-plant-sim` after wave 0 is committed.
Directory ownership is disjoint, and I merge after each wave. There is no docker here: agents verify
with Node 22 and the QuestDB tarball, and you run compose on the host.

**Wave 0 (me):** scaffold, `contracts/*` (profile, hierarchy binding, namespace, control API, **PLC
interface**, QuestDB DDL, data classes), the read-only hierarchy snapshot, and the compose skeleton.

| Wave | Agent | Owns | Done when |
|---|---|---|---|
| **1** | **A: Sim engine** | `sim/` | Any schema-valid profile and binding serves over OPC UA on the hierarchy path (verified with a node-opcua client). Command and fact mailboxes pass the contract tests. Backfill writes 7 sim-days. Deterministic per seed. |
| 1 | **B: QuestDB, collector, netctl** | `collector/`, `netctl/`, compose | DDL clean on 10.0.1. Dedup proven by a double replay. MVs refresh. Collector uses the driver's `write` shape. The netctl rule set is unit-tested. Host test steps are written down. |
| 1 | **C: Console** | `ui/` | Shell, Plant picker with binding view, and Floor running against a mock API. Light and dark screenshot-checked. |
| 1 | **D: Archetypes + other types** | `profiles/_archetypes`, 5 non-steel types + bindings | All validate. 3+ failure modes each. Bindings reuse existing app areas where they fit. |
| **2** | **E: Steel processing (deep)** | `profiles/steel-processing`, steel binding, MES-driven line behaviour | RF01, RF02, CTL01, SL01, BL01 and utilities. A scripted "MES" (node-opcua client playing `coilCommandDispatch`) runs LoadJob → LoadCutLine → counts → CompleteJob on RF02 end to end. 7+ failure modes. A 7-day backfill passes a steel-person sanity read. |
| 2 | **F: Analytics** | `analytics/` | Algorithms 1–8 as `$1` SQL plus JSONata in the harness. The score report on a 14-day backfill is honest about what it hits and misses. |
| 2 | **C (continued)** | `ui/` | Real APIs. WorkUnit, Scenarios, Historian, Analytics and Link & buffer tabs. |
| **3** | **G: Edge and cloud flow authoring** | `edge/`, `tools/reconcile.mjs` | Edge flows A and 5m, plus cloud flow `psPlcFactIngest`, generated from `analytics/` and the contracts. A local test feeds recorded ring snapshots, including duplicated and out-of-order ones, through the ingest logic and gets exactly-once results. `edgeTelemetry` model drafts. DEPLOY.md runbook. Coil-module change list written as a spec. **No pushes.** |
| 3 | **H: Integration QA** | `test/`, README, DEMO.md | Clean `compose up` on the host. Each plant type for 1 h at 60x. Harness and score. A simulated outage against the local collector proves the 5-min catch-up logic. Screenshots. |

## 12. Phase F: Fuuz (after you sign off the local build; each step authorised)
0. **Probe** with one tiny edge flow: can it write to mesIsa95 (mutation or executeFlow) directly? If
   not, the fallback for the 5-min push is to publish to a topic and have a cloud flow write.
1. Start and pair the gateway (`plant-sim` compose, profile `gateway`) to **mesIsa95**. Confirm
   its driver bundle includes `questdb`.
2. Create devices `plantSimOpcua` (opcuaClient) and `plantSimQuestdb` (questdb). Run `status`.
3. **In the Fuuz UI**, create Sub A (raw, publishLocalOnly) and Sub B (facts, S&F, 1 s).
4. Seed the proposed Equipment (BL01, modules, utilities) only if you approve it. Add
   SignalType rows for our detectors. Deploy the `edgeTelemetry` module.
5. Apply the coil-module changes (§9) and switch RF01, RF02 and CTL01 to Online.
6. Push and bind the edge flows. Push the cloud ingest flow.
7. Verify end to end, reading the flow logs on every failed pass. Run the **cloud-cut demo** and
   `reconcile.mjs`. Also run a gateway restart while offline, to see whether the S&F queue
   survives on disk.

Note: the coil module lives on branch `worktree-account-a`, not on `main`. Its Phase F changes are
made there, or after the merge.

## 13. Risks
| Risk | How it gets resolved |
|---|---|
| Edge flow → cloud write path | Phase F step 0, with the topic + cloud-flow fallback |
| S&F semantics (does it queue timer snapshots while offline, does it survive a restart, does it replay in order) | Ring plus deterministic ids make this order- and duplicate-tolerant. The demo measures the rest. |
| Replayed facts timestamped at replay time | The coil-module `occurredAt` change (§9). This blocks the honesty of the demo. |
| Gateway opcua throughput at about 600 nodes | Size S first. Sub B is tiny by design. |
| netctl needs NET_ADMIN and iptables on the host's docker | Fallback: `docker network disconnect`. Documented. |
| QuestDB 10 MV/TTL syntax, driver `query` result shape | Agent B checks against 10.0.1. Phase F checks the result shape and adapts in one file. |
