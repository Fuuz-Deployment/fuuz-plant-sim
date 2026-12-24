# i3x-packaging: CESMII i3X simulator (packaging line)

A **CESMII i3X 1.0** server (Industrial Information Interoperability eXchange, release tag `1.0.0`,
2026-06-09; [github.com/cesmii/i3X](https://github.com/cesmii/i3X),
[spec/IMPLEMENTATION_GUIDE.md](https://github.com/cesmii/i3X/blob/1.0/spec/IMPLEMENTATION_GUIDE.md)) over a
simulated bottling and packaging line, so an i3X client (Fuuz, the CESMII conformance tester, i3X Explorer,
the Python i3X client) reads contextualized plant data the way it would from a real i3X platform: namespaces,
object types with JSON Schemas, an ISA-95 hierarchy, equipment compositions, graph relationships, live values,
history and subscriptions. How the spec maps to the sim, with every decision and source: [PROTOCOL.md](PROTOCOL.md).
Hand checks: [ACCEPTANCE.md](ACCEPTANCE.md).

| | |
|---|---|
| i3X API | `http://localhost:8071/v1` under the fuuz-sim app (`PROTOCOL_PORT`, default 8000 from source); the gateway reaches it at `http://host.docker.internal:8071/v1` |
| Config UI + control API | host `http://localhost:7071` |
| Preset | `packaging-line-3`: 18 objects + 70 leaf data points, 19 object types, 3 namespaces |

## The plant (fictional)

```
Riverbend Beverage Co. (Enterprise)
└─ Columbus Plant (Site)
   └─ Packaging Hall B (Area)
      ├─ Compressed Air Header B ── SuppliesTo ──▶ Line 3
      └─ Line 3 – PET 500 mL (ProductionLine, composition: state, SKU, order, rates, A/P/Q, OEE, counts)
         ├─ Filling Cell (WorkCell)
         │  ├─ Filler FL-301  (composition: speed, set point*, counts, bowl level, product temp, fill volume,
         │  │                  mainDrive → current, temperature, vibration, running)
         │  └─ Capper CP-301  (speed, counts, cap torque, cap chute low, mainDrive)
         ├─ Inspection & Labeling Cell
         │  ├─ Inspector IN-301 (fill height, low-fill / cap-missing rejects) ── Monitors ──▶ filler, capper
         │  └─ Labeler LB-301   (label roll remaining, glue temp, mainDrive)
         └─ End-of-Line Cell
            ├─ Case Packer CS-301 (case rate, cases, hot-melt temp, mainDrive)
            └─ Palletizer PZ-301  (pallets, layer, stretch film remaining)
   Filler ─SuppliesTo▶ Capper ─▶ Inspector ─▶ Labeler ─▶ Case Packer ─▶ Palletizer        (* writable)
```

The line runs a state model (Running, MinorStop, Starved, Blocked, Fault, Changeover, Idle). Each machine
reports a PackML-style state (`Execute`, `Held`, `Suspended`, `Aborted` …); speeds follow the filler with
lag, counters count while running, motor currents, temperatures and vibrations wander, label and film rolls
run down, and the line KPIs (performance, quality, OEE) are computed from the machines. Faults, alarms and
six scenarios (filler valve fault, capper torque drift, drive bearing wear, E-stop, line PLC offline, slow
server) come from the shared core.

## The API in one minute

```powershell
curl.exe http://localhost:8071/v1/info
curl.exe "http://localhost:8071/v1/objects?root=true"
curl.exe -X POST http://localhost:8071/v1/objects/value -H "Content-Type: application/json" -d '{\"elementIds\":[\"cbus-l3\",\"cbus-l3-filler\"],\"maxDepth\":0}'
```

| Endpoint | What it gives |
|---|---|
| `GET /info` | `specVersion: "1.0"`, capabilities (history query, current-value update, SSE stream) |
| `GET /namespaces`, `/objecttypes`, `/relationshiptypes` (+ `POST …/query`) | the type system; equipment types inherit `packaging-machine-type` (`related.InheritsFrom`) |
| `GET /objects[?root&typeElementId&includeMetadata]`, `POST /objects/list`, `/objects/related` | objects; metadata carries `relationships` (HasParent / HasChildren / HasComponent / ComponentOf / SuppliesTo / SuppliedBy / Monitors / MonitoredBy) |
| `POST /objects/value` | VQT; a composition's value is `{ attribute: value }`; `maxDepth` 0 / N adds `components` |
| `POST /objects/history` | newest first, last 120 min in memory (from simulator start) |
| `PUT /objects/value` | writes any leaf or composition (`writeMode: override`): the set point `cbus-l3-filler-speed-setpoint` keeps the value, simulated values take it as an override and move on; `writeMode: writable` allows only writable leaves |
| `PUT /objects/history` | creates or replaces records in the server's in-memory history, inside the last 120 min (older, or in the future → 400 for that item; `historyWrites: off` → 501) |
| `POST /subscriptions`, `/register`, `/sync`, `/stream`, `/list`, `/unregister`, `/delete` | clientId-scoped subscriptions, sequence-numbered sync with acknowledgement, SSE stream |

Element ids are readable and stable: `cbus-l3` (the line), `cbus-l3-filler`, `cbus-l3-filler-speed`,
`cbus-l3-filler-drive-vibration`, `cbus-l3-oee` …

## CESMII conformance

The official CESMII conformance suite (`conformance-tests` in github.com/cesmii/i3X, branch `1.0`) grades this
server **Full 1.0 Compliance** (2026-11-29, against the simulator):
- **No auth:** 55 passed, 0 failed, 3 skipped, 2 warnings (CORE-05 plain HTTP, CORE-06 no auth).
- **With `I3X_LINE3_TOKEN` set and `--token`:** 56 passed, 0 failed, 3 skipped, 1 warning (CORE-05).

The skips are SUB-12 and UPD-05, which only apply to servers without streaming or updates, and SUB-13. SUB-13
saw no pending updates between two immediate syncs, which is expected: this server queues updates only when a
value changes.

## Faults as an i3X client sees them

| Core fault | i3X effect |
|---|---|
| powerOff | port closed |
| refuse | new connections reset |
| commLoss / flap | the server keeps answering; every leaf `Bad` / `null` (its line PLC is gone); compositions `Bad`; subscribers get the change |
| tag quality fault | that leaf `Bad` (null) or `Uncertain`; its compositions `Uncertain` |
| latency | replies delayed |
| protocolError | HTTP 500 `{ success:false, responseDetail }` |
| stop / notRunning | values freeze |
| tag added / removed / settings changed | the address space is rebuilt at once |

## Settings (Device page → Protocol settings)
`port` (8000), `basePath` (`/v1`), `writeMode` (`override` / `writable`), `historyWrites` (`on` / `off`), `authToken` (empty = no auth; `I3X_AUTH_TOKEN` env overrides; `/info` is
always open), `stream` (`allow` / `refuse` → 501), `historyMinutes`, `historyMaxPoints`, `queueLimit`
(subscription overflow → 206), `subscriptionTtlS` (300). The model itself (`namespaces`, `objectTypes`,
`relationshipTypes`, `objects`) is edited as JSON there; leaf data points are ordinary tags whose address is
`{ elementId, parentId, attribute, typeElementId }`. The preset is generated by
[tools/make-presets.mjs](tools/make-presets.mjs) (`npm run make-presets`).

## Run

```powershell
node src/main.ts                       # UI http://localhost:8080, i3X http://localhost:8000/v1
npm test                               # 38 tests: 29 over HTTP (discovery, values, history, writes, faults, auth, subscriptions, SSE), 9 on the schemas
```

## How Fuuz can consume it

Fuuz has no i3X driver; the gateway's **HTTP Client** driver reaches it, the same way the MTConnect CNCs are
read (see `../mtconnect-cnc/fuuz/README.md` for the full working pattern: devices, edge poll flow, HTTP
Server ingest, package). The Fuuz package is [fuuz/](https://github.com/Fuuz-Deployment/fuuz-plant-sim/tree/main/sims/apps/i3x-packaging/fuuz/README.md) (`simsI3x`): the snapshot poll below.

1. **Device:** an HTTP Client device on the `sims-gateway` gateway with base URL `http://host.docker.internal:8071/v1`
   (the gateway runs in Docker; the simulator listens on the host), plus an `Authorization: Bearer …` header if a token is set.
2. **Discovery, once:** an edge or backend flow calls `GET /objects?includeMetadata=true` and
   `GET /objecttypes` and maps them to Fuuz records (the ISA-95 `enterprise/site/area/production-line/work-cell`
   types map straight to MES locations and work centers; equipment types to asset classes; `SuppliesTo` gives
   the line's material flow).
3. **Live values, two ways:**
   - *Snapshot poll* (simplest, what `mtconnect-cnc` does): an edge flow on a schedule runs
     `executeDeviceFunction` → `HTTPRequest` with `{ type: 'POST', path: '/objects/value', data: { elementIds: ['cbus-l3'], maxDepth: 0 } }`.
     One call returns the whole line, every machine and drive, as one nested JSON document with quality and
     timestamps; transform and post it into the tenant (HTTP Server ingest or a topic) as the CNC flow does.
   - *Change-based* (fewer bytes, nothing missed): create a subscription once
     (`POST /subscriptions` with a fixed `clientId` such as the gateway id), `register` the elements, then poll
     `POST /subscriptions/sync` with the last `sequenceNumber` you processed. Each answer holds only the values
     that changed since, in order; store the sequence number in the flow's state. A 404 means the subscription
     expired (TTL 300 s): create and register again. A 206 means updates were dropped: take one snapshot.
     The SSE `/subscriptions/stream` is for long-lived clients; the HTTP Client driver is request / response,
     so sync is the fit.
4. **History backfill:** `POST /objects/history` with `startTime` / `endTime` after a gateway outage.
5. **Write-back:** `PUT /objects/value` with `{ updates: [{ elementId: 'cbus-l3-filler-speed-setpoint', value: { value: 540 } }] }`
   from a Fuuz screen or flow sets the filler speed.
