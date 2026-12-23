# Control API: plant-sim `:4851`

HTTP/JSON beside the OPC UA server. There is **no login**. A web page may use it only from the same computer name
(any port); another site's page cannot read it and gets 403 for changes. In Fuuz Kōjō it listens on this computer
only (127.0.0.1 and ::1); the engine started from source listens on every address, for the `docker/` stack. The console reaches it as `/api/sim/*` (through
fuuz-sim's own server, or nginx in the `docker/` stack, which proxies to `host.docker.internal:4851`).

Errors: `{ "error": "message" }` with 400 (bad input), 403 (a page on another site), 404 (unknown machine/type), 409 (conflict).
Times are ISO-8601 UTC strings. `simTime` is the engine clock, which runs ahead of the wall
clock at a time factor above 1.

## Health and plant selection
| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/` and `/health` | | `{ok, service:'plant-sim', opcuaEndpoint, plant:{type,size,seed}\|null, simTime, timeFactor, paused}`. The gateway health-probes `/`. |
| GET | `/host` | | **Host identity, for the console's LIVE SIMULATOR banner.** Returns `{simulator:true, notice, hostLabel, hostDescription, dockerHost, dockerEngine, container:{hostname, os:{type,platform,arch,release,distro}, cpu:{model,cores}, memory:{totalBytes,freeBytes,limitBytes}, loadAvg, uptimeSec, note}, process:{node,pid,startedAt,uptimeSec}, sim:{version, plant}}`. `hostLabel`, `hostDescription`, `dockerHost` and `dockerEngine` come from compose env (`SIM_HOST_LABEL`, `SIM_HOST_DESCRIPTION`, `SIM_DOCKER_HOST`, `SIM_DOCKER_VERSION`), because the container cannot see the PC. `hostLabel` falls back to `dockerHost`, then to the container hostname. `container.*` is measured inside the container; on Docker Desktop that is the VM. |
| GET | `/plant-types` | | `[{id, name, description, card, unitOfWork:{kind,label}, bound, custom, sizes:{S:counts, M:counts, L?:counts}}]` (counts = resolver `counts`) |
| GET | `/plant-types/:id/preview` | `?size=M&tags=0` | `{plantType, size, enterprise, site, counts, nodes:[{key,code,status,level,name,path,parentCode}], machines:[{code,name,archetype,archetypeName,mode,process:{type},modules:[{code,name,archetype}],failureModes:[{id,name,category,moduleCode}]}], tags?}` |
| GET | `/plant` | | the active plant: `{type, size, seed, appliedAt, startSimTime, counts, nodes, machines}` (same shapes as preview) or `null` |
| POST | `/plant` | `{type, size, seed?, timeFactor?, faultRate?, noise?, modes?:{<code>:'autonomous'\|'mesDriven'}}` | `202 {type,size,seed,counts}`. Swaps the active plant: stops the engine, syncs the OPC UA address space (only the NodeIds that differ change; subscriptions on the rest keep streaming), and persists the selection to `/data/plant.json` so a restart resumes it. |

## OPC UA server
| Method | Path | Returns |
|---|---|---|
| GET | `/opcua` | `{endpoint, listening, port, sessions, subscriptions, monitoredItems, nodes, lastBuild:{at, plant, nodes, added, kept, replaced, removed}, limits, rejectedWrites:{total, byReason:{'not-writable','out-of-range','type-mismatch','unknown','invalid-argument'}, nodes, last}}` |

`sessions` / `subscriptions` / `monitoredItems` are live counts from the OPC UA server. `lastBuild` is the last
address-space sync (a `POST /plant` changes only the NodeIds that differ, namespace.md § Re-applying a plant).
`rejectedWrites` counts the client writes our validator refused, by reason (namespace.md § Writes). Writes that
node-opcua refuses before our code runs (a read-only node, a Variant of the wrong built-in type) are answered with
BadNotWritable / BadTypeMismatch but not counted here. The server log shows the first refusal per node at once and
at most one summary line per 10 s after that.

## Live state
| Method | Path | Returns |
|---|---|---|
| GET | `/state` | `{plant:{type,size,seed}\|null, simTime, timeFactor, paused, machines:[MachineSummary]}` |
| GET | `/machines/:code` | `MachineSummary` + `signals:[{path,name,module,value,quality,qualityName,sourceTimestamp,unit,class}]` + `events` (last 50) + `facts` (last 20) + `commands` (last 20) |
| GET | `/tree` | hierarchy with values: `{enterprise, site, nodes:[{code,level,status,children:[…],tags?:[…]}]}` |
| GET | `/tags` | `?format=json\|csv&subscription=A\|B\|none&workunit=` → the active plant's resolver tag list (the gateway subscription setup lists) |
| GET | `/plant-types/:id/tags` | `?size=&format=&subscription=` → the same list for a plant that has **not** been applied (so subscriptions can be prepared before a swap) |
| GET | `/events` | `?machine=&sinceSeq=&limit=200` (max 2000) → event-ring records (data-classes.md) |
| GET | `/facts` | `?machine=&sinceSeq=&limit=200` (max 2000) → fact records (plc-interface.md) |
| GET | `/commands` | `?machine=&limit=50` (max 2000) → `[{workUnit,seq,code,type,payload,receivedAt,status,message}]` |
| GET | `/stream` | SSE. `event: state` carries **exactly the `GET /state` body**, every wall second. Also `event: event`, `event: fact`, `event: command` (each record), and `event: plant` (`{type,size,seed}`), sent once a `POST /plant` swap has completed. |

**CSV column order** for `/tags`: `nodeId,path,site,area,line,workunit,module,signal,dataType,unit,class,lo,hi,sampleMs,deadband,push,subscription,writable,standard`.

**In-memory retention** per machine: the last 2000 events, 2000 facts and 500 commands. QuestDB is
the long-term record. Every event, fact and command record carries `workUnit`.

`MachineSummary`:
```json
{ "code": "RF02", "name": "Roll former 2", "path": "ENT-ACME/…/RF02", "areaCode": "AREA-ROLLFORM", "lineCode": "LINE-RF",
  "archetype": "rollFormer", "mode": "mesDriven", "state": "Running", "stateIndex": 2, "reason": null, "stateSince": "…",
  "speed": 58.4, "nominalSpeed": 60, "speedUnit": "m/min", "phase": null,
  "uow": { "id": "C-2610-00042", "materialCode": "COIL-048-PM-CHAR", "remainingPct": 63 },
  "job": { "workOrderNumber": "TEST-WO-2101", "cutLineSeq": 1, "lengthM": 3.6, "quantity": 120, "done": 70 },
  "goodCount": 18342, "scrapCount": 211, "runHours": 1630.4,
  "activeFailures": [{ "truthId": "…", "id": "gearboxBearingWear", "name": "…", "moduleCode": "RF02-STANDS", "p": 0.41, "phase": "detectable" }],
  "alarms": [{ "code": "LUBE_LOW", "severity": 4, "since": "…", "text": "Lube flow low", "moduleCode": "" }],
  "sensorFaults": [{ "path": "…", "fault": "STALE", "until": "…" }],
  "factsSeq": 1187, "eventsSeq": 5531, "cmdLastSeq": 42 }
```
`phase` of a failure is `incipient` (before P), `detectable` (P→F) or `failed`. **This is ground
truth.** The console shows it only on the Scenarios tab, labelled as such. It is never on the
OPC UA wire.

## Control
| Method | Path | Body | Effect |
|---|---|---|---|
| GET/POST | `/params` | `{timeFactor (0.1–600), paused, faultRate (0–5, × base rates), noise (0–5)}` | clamped, not rejected |
| GET | `/scenarios` | | `[{machine, moduleCode, failureMode, name, category, usageDriven, active, p, phase, truthId}]` |
| POST | `/scenarios/inject` | `{machine, failureMode, startP?:0..1, pfHours?:number, hold?:bool}` | starts the failure mode now (manual), writes `sim_truth`. `hold` freezes progress (a demo pin). → `{truthId}` |
| POST | `/scenarios/clear` | `{machine, failureMode?}` | repair: clears one or all, fires `repair:<id>` |
| POST | `/sensor-fault` | `{path?\|machine?, fault, holdSec, params?, add?}` or `{path?\|machine?, effects:[{fault, holdSec?, params?}], add?}` | `fault` ∈ COMMS, STALE, FLATLINE, DRIFT, SPIKE, COUNTER_RESET, STUCK, NOISE, OUTLIER, QUANTIZE, DEADBAND, GAP, NONE (profile.md § Sensor faults and effects). Replaces the tag's injected effects unless `add: true` (then they compose, worst quality wins). Numeric effects skip String/Boolean signals. A bad `params` value is a 400 and changes nothing. NONE clears every injected effect. → `{paths}` |
| POST | `/machines/:code/mode` | `{mode}` | autonomous ↔ mesDriven at runtime |
| POST | `/nodes/:code/enabled` | `{enabled: bool}` | **Machinery on demand (v1.3).** `:code` is any machine or ancestor node (area, line, cell); the setting applies to every machine below it. A disabled machine finishes its current piece, emits a `Stop` fact, then sits in **PlannedDown** with reason role **DISABLED**, with `running` = 0, so behaviours cool and coast. Its OPC UA nodes **stay**, so gateway subscriptions remain valid. Enabling resumes it as Idle → Starting. **Instant, with no address-space rebuild.** Persisted per plant type in STATE_FILE, so switching type and back restores the set. → `{code, enabled, machines:[codes]}` |

**Enabled state everywhere:**
- `MachineSummary.enabled` (bool);
- `/plant` and `/plant-types/:id/preview` nodes carry `enabled`;
- `POST /plant` accepts `enabled: {<code>: bool}`.

**Plant swap** must complete in **≤ 2 s** for size M, including the OPC UA rebuild. Each plant type
remembers its last size, seed, modes and enabled set.

**One active plant at a time** (decided 2026-10-05): plant types share a site and its utility equipment
(steel-processing and metal-fab both bind SITE-DETROIT and COMP-01/PWR-MAIN). Running two at once would
make two simulators drive the same physical asset. To get "machinery from several industries", enable
or disable lines inside the active plant, or switch type: both are instant and persisted.
| POST | `/machines/:code/command` | `{type, payload, code?}` | test helper: exactly as if `PLC/Cmd/Request` had been written with the next seq. → the result. Lets the console and tests drive an MES-driven line with no gateway. |
| POST | `/machines/:code/roof` | `{action, value?}` | roofing lines only (v1.4, roll-former-hmi.md §6): the machine side Fuuz never controls. `start`, `stop`, `estop`, `reset`, `rollset`, `coilTag`, `printer`, `manual`, `maintenance`, `autostart`, `bundleReset` → `{code, ok, message, roof}` (409 when the line is not a roofing line). |

## Backfill (history into QuestDB)
| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/backfill` | `{days?:7, from?, to?, truth?:true, chunkHours?:6, scenarios?:[{machine, failureMode, at (ISO, sim time), startP?, pfHours?}]}` (scenarios are injected with `injected_by=scenario`) | `202 {jobId}`. Runs a **separate headless engine** of the active plant (same seed) over `[from, to)`. The default `to` is the live start time. It writes every table over ILP with `src=backfill`. The live engine is unaffected. |
| GET | `/backfill/:jobId` | | `{status: running\|done\|failed, simFrom, simTo, simCursor, progress:0..1, rows:{signal_raw,…}, rowsPerSec, error?}` |

Backfill applies the **same deadband** the collector does (from the tag list), so backfilled and
live data look alike in the historian.

## Persistence
`/data/plant.json` holds the active selection, tunables and runtime modes. The plant itself
is reproducible from type + size + seed, so it is never serialised wholesale.
