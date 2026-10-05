# Plan: plant-sim → Fuuz gateway → cloud historian → live Edge Data dashboard (Agent A)

From Craig, via the coordinating session, 2026-10-05. **This replaces "DeviceSubscriptions are created in the Fuuz UI"
in HANDOFF.md / PLAN §12.** Goal: the whole chain set up by one command for a demo, on tenant **mesIsa95**
(reactinfuuz: **self-hosted Fuuz, identifying as a build environment**, app https://react-in-fuuz.tail6b370b.ts.net, API https://api-react-in-fuuz.tail6b370b.ts.net, reached over the tailnet; gateway image `public.ecr.aws/fuuz/build/native-app-device-gateway-server`, 2026.9.1.987), app isa95-pure-mes. Keep credit lean: one agent at a time; if you run short, update
HANDOFF.md and Agent C takes over.

## Corrections (2026-10-05, from the coordinating session; these override the text below)
- **Fuuz is self-hosted production, not the build cloud.**
  - The connect tool uses `FUUZ_API_URL=https://api-react-in-fuuz.tail6b370b.ts.net`.
  - The gateway image is the **build** one (`public.ecr.aws/fuuz/build/…`, 2026.9.1.987). React-in-Fuuz identifies as a build environment, and the production image refused to connect. Paired as `plant-sim-gateway`.
- **The gateway config sync is 60 s** (`configSyncIntervalSeconds` in config.json).
- **Ports:**
  - gateway UI: open it directly at **http://craighomepc.tail6b370b.ts.net:5700** (plain HTTP on the tailnet; locally http://localhost:5700). Never use a Tailscale Serve HTTPS port: the UI opens its IPC websocket on `WS_IPC_PORT` 5700 at the same host, so behind https://…:10000 it cannot connect and looks unauthenticated. The :10000 serve has been removed;
  - :4860 is the **netctl API**, not the gateway UI;
  - console: tailnet :8443; QuestDB: tailnet :9443.
- **netctl shares the gateway's network namespace.** Recreate the two together. Compose restarts
  netctl with the gateway (`restart: true`); otherwise run
  `up -d --force-recreate gateway netctl`.
- **fuuz-proxy** (Caddy, profile `gateway`) answers as the host names the gateway builds:
  - `api.` + the paired host;
  - the tenant's internal `react-in-fuuz.mfgx.localhost` and `api.` + it.

  It forwards them to the box's real API and app hosts, using a local CA the gateway trusts.
  Everything is configured by four `.env` values: `FUUZ_PAIR_HOST`, `FUUZ_UPSTREAM_API`,
  `FUUZ_UPSTREAM_APP`, `FUUZ_INTERNAL_HOST`. Certs come from `docker/fuuz-proxy/make-certs.sh`.
- **The WAN cut blocks the Fuuz path explicitly.** That is the proxy's address (a private compose IP)
  and the real tailnet hosts, derived from the same `.env` values, plus `FUUZ_CLOUD_HOSTS_EXTRA`.
  Without it, the demo's "offline" would leave the cloud link up. Model-tested in netctl/test (12/12).
- **The connect tool's own API calls** go to `FUUZ_API_URL` from this container or the PC directly,
  not through the proxy.

## Craig's asks (his words, condensed)
1. The sim checks for a running Fuuz gateway (at least one), connects to it, **creates the device on the gateway and
   starts the subscriptions for every data point**.
2. An **edge flow reads all devices and data points and creates the hierarchy** in the tenant (check the models exist,
   then upsert).
3. A **cloud historian** and a way to view the data: a **React dashboard in the ISA-95 app** that subscribes to the
   device data-change topics and shows real-time values, **sample rate, change from the prior value, and a link to
   history**.
4. That page is **the primary way to view gateway devices, data points, data and config**, with a **basic chart per
   data point by type** (like the sim console), plus **QuestDB metrics**: collected volumes, frequency, disk use,
   memory use, etc.
5. **Some data points are bound to real Fuuz flows**, for example **status and mode changes** (they must drive the
   MES, not just be charted).
6. **As easy to set up as possible for a demo.**

## Facts already established (survey of the repo; cite these, do not re-research)
- Model chain: `DeviceGateway` ← `DeviceGatewayDevice {deviceGatewayId, deviceId}` → `Device {deviceDriverId}`;
  `DeviceSubscription {deviceGatewayDeviceId}`. Idempotent reference: `external/ace-engine/platform/wire-gateway.js`
  (`upsertDevice` / `upsertDeviceGatewayDevice` / `upsertDeviceSubscription`, `{where, create, update}`; FKs and id are
  create-only; update allow-lists: Device name/description/configuration/active/statusSyncIntervalSeconds,
  Subscription name/description/configuration/updateFrequencySeconds/publishLocalOnly). Also
  `external/parity-lab/tools/build-fixtures.cjs` and proveit `internetOfThings` flows ("Create Device Subscription From
  Iot Tags", "Update Iot Tag by Device Subscriptions", screen "Gateway Device Tag Browser").
- opcuaClient device config `{endpoint, applicationName:'FuuzDeviceGateway', securityMode:'None', securityPolicy:'None'}`;
  subscription type `nodeValues`, `configuration:{nodes:[...], storeAndForward, continuousValues}`. With
  `storeAndForward:true` publishing is a timer, so `updateFrequencySeconds` must be ≥ 1; with false it publishes on change.
- Topic = `DeviceSubscription.fullyQualifiedTopicName` (derived server-side; always read it, never build it). Payload
  `$.value` = `{nodeId, value, ...}`.
- Gateway health fields: `statusOk`, `statusMessage`, `statusLastUpdatedAt`, `socketActive`,
  `socketActiveLastUpdatedAt`, `applicationVersion`, `hostname`. "Running and paired" = `statusOk && socketActive` and
  a recent `statusLastUpdatedAt` (inference). Pairing is done in the gateway UI and creates the DeviceGateway row.
- The gateway re-reads config every `configSyncIntervalSeconds` (900 s default). The PC deploy now uses 60 s.
- OPC UA browse: device function `opcuaBrowse` (`{nodeId}`), but **we do not need it**: the sim's `GET :4851/tags`
  (json/csv) already lists every point with nodeId, path, site/area/line/workunit/module, signal, dataType, unit,
  class, lo/hi, sampleMs, deadband, subscription, writable.
- QuestDB device: driver `questdb`, `{server:'questdb', ilpPort:9000, pgPort:8812, user, password, tls:false}`, function
  ids `timeseriesQuery`, `timeseriesWriteRaw` (use writeRaw/ILP, not write).
- Edge flows: `createDataFlow {dataFlowTypeId:'Edge'}` → version → `deployDataFlowVersion` → **bind with
  `createDeviceGatewayDataFlow`** (`external/ace-engine/platform/push-flow.js`). JSONata on the gateway (not JS).
  Edge sources: `request`, `periodic` (may not fire on some builds), `subscribe {topicBinding:<FQN>}`.
- Equipment: `createEquipment(payload:[{create:{code, equipmentLevelId, parentEquipmentId, ...}}])`; levels in use incl.
  Enterprise, Site, Area, ProductionLine, WorkCell, WorkCenter, WorkUnit, EquipmentModule, ControlModule; legal pairs in
  `isa95-pure-mes/screens/equipmentHierarchyManager/flows/levelModel.js`; per-plant bindings mark existing vs
  proposed nodes in `external/plant-sim/hierarchy/bindings/*.json`.
- Live values in a React screen: `physicalTwinDesigner/src/lib/motion/live.ts` (`createDataChangeWatcher`,
  `watchKeys(fqns)` over Socket.IO `/subscription`, token from `session.ts sharedSession()`, polling fallback when no
  token). Screen conventions: coil module (`screens/<id>/{src, harness, tools/pushScreen.mjs}`, inline web flows only,
  `_tools/files.mjs`, `pushScreens.mjs --offline → dry run → --apply → --deploy`), ECharts 5.5.1 vendored
  (`coilScrapReport/src/EChart.tsx` wrapper).
- QuestDB metrics already exist: collector `GET :4852/stats` (rowsPerSec, buffer, totals by table), harness
  `GET :4853/ingest` (version, tablesBytes, volume total/free/usedPct, WAL queue, rows/s, points/s, latency p50/p95,
  per-table rows/bytes/byDay, forward watermarks) and `/offline-budget`. Memory is not exposed yet:
  set `QDB_METRICS_ENABLED=true` and read `/metrics` on :9003 (JVM / native memory) in the harness.
- Existing historian shapes to borrow from: ACE `AceTagRollup` (5-min rollup fields), proveit `IotTag` +
  `IotTagHistoricalValue`, proveit-scada `DataPoint` + `TelemetryRaw*`.

## Unknowns: probe first (Phase 0, small, each needs Craig's OK before the tenant write)
| # | Probe | Fallback if it fails |
|---|---|---|
| P1 | API-created opcuaClient `nodeValues` subscription on a **live** paired gateway gets its topic name and runs. **Result 2026-10-05:** upsert gives null (and crashed the driver); `createDeviceSubscription` derives the topic. Whether a topic-carrying API row runs cleanly and publishes is still open. | Create subscriptions once in the UI from a printed list; the tool then adopts them by name |
| P2 | An edge flow may create/update Equipment on mesIsa95 (only "upsert refused" is on record) | Edge flow publishes the hierarchy to a topic; a cloud flow does the upsert |
| P3 | A DeviceSubscription publish reaches the browser Socket.IO bus, and the sandbox screen can get a token | Dashboard polls an inline flow that reads the cloud current values every 1–2 s |
| P4 | `periodic` fires on this gateway build | Trigger the edge flow by `request` from the setup tool (HTTPServer device) |

## Design

### A. `tools/fuuz-connect.mjs` — one command (and a "Connect to Fuuz" panel in the console)
Reads `FUUZ_API_URL=https://api-react-in-fuuz.tail6b370b.ts.net`, `FUUZ_TENANT=mesIsa95`, `FUUZ_API_KEY` from `docker/.env` (gitignored; never print the key).
**Dry run by default**; `--apply` writes; `--teardown` removes everything it created (by its deterministic ids).
1. **Find gateways:** `deviceGateway{ id name statusOk socketActive statusLastUpdatedAt applicationVersion hostname }`.
   Prefer `plant-sim-gateway`, else the first healthy one. None healthy → print the pairing steps and the gateway UI link
   (http://craighomepc.tail6b370b.ts.net:5700, plain HTTP, never through a Tailscale Serve HTTPS port) and exit 2.
2. **Device** `plantSimOpcua` (opcuaClient, `opc.tcp://plant-sim:4850/UA/PlantSim`, security None) and, optionally,
   `plantSimQuestdb` (questdb). Upsert `DeviceGatewayDevice` for each.
3. **One subscription per data point** (Craig, 2026-10-05; the proveit one-subscription-per-IotTag
   pattern), from `GET :4851/tags`:
   - **Which tags:** every tag with `subscription` A or B. `PLC/Cmd/Request` is written, not subscribed.
   - **id** = `ps.<workunit>[.<module>].<signal with / → .>`, e.g. `ps.RF01.Status.State`,
     `ps.SL01.SL01-HPU.PumpVibration`. These are unique per plant, ≤ 40 chars, and dot-separated so
     they read cleanly as the last level of the topic.
   - **name** = the tag path; `configuration.nodes = [that nodeId]`.
   - **Timing and buffering:**
     - process tags `updateFrequencySeconds` 1 (5 for 5 s signals), `storeAndForward: false`;
     - Status/State, Mode, counts and alarms publish on change;
     - the facts ring (`PLC/Facts/*`): `storeAndForward: true`, 1 s (PLAN §9).
   - **Counts:**

     | Plant | S | M | L |
     |---|---|---|---|
     | steel-processing | **207** | 327 | 346 |
     | metal-fab | 169 | 437 | 518 |
     | plastics | 191 | 468 | 808 |
     | food | 180 | 265 | 417 |
     | steel-mill | 127 | 278 | 409 |
     | aerospace | 134 | 244 | 331 |

   - **Create, never upsert** (Phase 0 P1, edge/PHASE0-PROBES.md):
     - `upsertDeviceSubscription` leaves `fullyQualifiedTopicName` null, which **crashes the gateway's
       opcuaClient publish path**, even with the device inactive;
     - `createDeviceSubscription` (`payload:[{create:{…}}]`) returns the derived topic in its response;
     - so the tool creates in batches, checks every topic in the response, and **deletes any null-topic
       row in the same run, within seconds**;
     - changes go through `updateDeviceSubscription` with the allow-list. Before relying on it, verify
       that an update of `configuration.nodes` keeps the topic.
   - Writes back each `fullyQualifiedTopicName` (onto `EdgeDataPoint.topic`) for the dashboard.
   - **UI fallback,** only if the create path also fails on a live gateway: one manual create per data
     point, 207 for steel S, which is not practical. Before resorting to it, check for a bulk path (a
     UI import, or a platform flow such as proveit's "Create Device Subscription From Iot Tags").
4. **Machinery on demand stays in sync:** when a WorkUnit / plant type is disabled in the sim (`POST
   /nodes/:code/enabled`), the tool (or the console) sets that WorkUnit's subscriptions inactive, and vice versa; a
   plant-type swap re-runs step 3 for the new tag set.
5. **Deploys the module** (B) and the flows (C, D) through a dry-run-default `deploy.mjs`, binds the edge flow
   (`createDeviceGatewayDataFlow`), runs the hierarchy sync once, prints the dashboard URL.
6. Idempotent: re-running changes nothing; prints a diff of what it would do.

### B. Module `edgeTelemetry` (own Fuuz module in isa95-pure-mes; FKs into core, never patches core)
- `EdgeDataPoint`: id (deterministic from nodeId), `equipmentId`, `deviceId`, `deviceSubscriptionId`, `topic`,
  `nodeId`, `signal`, `dataType` (number / boolean / string / enum / counter), `unit`, `class`, `lo`, `hi`,
  `deadband`, `sampleMs`, `historize`, **`bindingRole`** (none / state / mode / count / alarm / commandAck / fact),
  **`bindingEnabled`**, current value (`numberValue` / `booleanValue` / `stringValue`, `quality`, `recordedAt`),
  `previousValue`, `previousRecordedAt`, `observedSampleMs` (rolling), `active` (mirrors machinery enable).
- `EdgeDataPointValue` (raw cloud history): `edgeDataPointId`, values, `quality`, `recordedAt` (source time),
  `receivedAt`; retention (e.g. 7 d) via a cleanup flow. Only points with `historize` (defaults: state, mode, counts,
  alarms, key process signals; deadband applied) — so 200+ tags at 1 s never hammer the tenant.
- `EdgeDataPointRollup` 5 min (borrow `AceTagRollup` fields: min/max/avg/first/last/count/quality counts, transitions
  for discrete), fed by the planned `psPush5m` from QuestDB — longer history without raw volume.
- Keep the planned `EquipmentSignalAggregate`, `EquipmentHealthSnapshot`, `EdgeFactCursor` (PLAN §6) in the same module.

### C. Cloud historian ingest flow `edgeValueIngest`
`deviceSubscription` source (one per subscription, or a topic wildcard if supported) → map `nodeId` →
`EdgeDataPoint` → update current / previous / observedSampleMs → append `EdgeDataPointValue` when `historize` →
hand bound points to D. Batch writes; dedupe by `(edgeDataPointId, recordedAt)`.

### D. Bindings: data points that drive real Fuuz flows (`edgeBindingRouter`)
On a value change of a point with `bindingEnabled`:
| bindingRole | Calls | Effect |
|---|---|---|
| `state` (Status) | coil router 321 / 323 (stop / resume, with reason) | `EquipmentStateHistory` → Work Center Board, OEE, downtime prompts |
| `mode` (Mode: Auto / Manual / Setup / Maintenance) | the core equipment mode / state flow (find the right one; 207 sets work-unit state) | line mode on the board |
| `count` | 320 production posting (`postingKey`) | job progress, next cut line (skip facts with `slitRunCode`, per HANDOFF) |
| `alarm` | `OperationalSignal` severity by class; optional Andon | alarms in the MES |
| `commandAck` | 328 | closes the command loop |
| `fact` | `psPlcFactIngest` (PLAN §9, S&F, exactly-once by fact id) | everything that must survive a WAN cut |
- Always pass **`occurredAt`** (source timestamp) and an **idempotency key**; this needs the coil-module changes
  already listed in plc-interface.md (occurredAt on 320/321/323, idempotency on 321/323). The coil module is on branch
  `worktree-account-a`; message the session that owns it before changing it.
- Defaults: bindings **off**, except Status and Mode on the demo lines, which the setup tool turns on. Each binding is
  visible and switchable per point in the dashboard (config tab), with the last call result and error.
- Reconcile the command path: coil `coilCommandDispatch` uses function id `coilLineCommand`; the sim contract
  expects `opcuaWrite` of JSON into `PLC/Cmd/Request`. Pick one and fix the other.

### E. Hierarchy sync edge flow `edgeHierarchySync` (bound to the gateway)
Reads the gateway's devices and the data points (from `EdgeDataPoint`, or the sim tag list through an HTTPClient
device) → builds Enterprise › Site › Area › ProductionLine / WorkCell › WorkCenter › WorkUnit › EquipmentModule from
the node paths and the plant binding file → **checks the models / levels exist** (`Equipment`, the
`EquipmentLevel` ids, legal pairs from levelModel.js) → upserts by `code`: **never re-parents or renames an existing
node**, creates only missing ones, and links each `EdgeDataPoint.equipmentId`. Dry-run report first (counts of
existing / to create / conflicts). If P2 fails: edge flow publishes the tree to a topic and the cloud flow
`edgeHierarchyUpsert` writes it.

### F. React screen **Edge Data Explorer** (`edgeDataExplorer`, the primary view)
Coil-module conventions: separate sandbox React screen, inline web flows only, harness with mocks + journeys,
ECharts, Fuuz styling standard, dark-first, dense scrolling tables (10k+ rows), touch targets OK.
- **Left:** Gateway(s) › Device(s) › Equipment hierarchy › data points (search, filter by class / binding / stale).
  Gateway card: statusOk, socketActive, last status, version, host; device status.
- **Centre:** live data-point table: name, equipment, value + unit, **change from prior** (Δ and arrow), **sample
  rate** (observed vs configured), quality, age (stale highlight), binding badge, sparkline. Live via `watchKeys` on the
  subscription topics (P3), polling fallback.
- **Right / detail:** chart by type: number → line with lo/hi band and deadband; boolean → step / state timeline;
  enum / string (status, mode) → state timeline with durations; counter → rate. Tabs: **Live**, **History** (range
  picker: cloud raw values, 5-min rollups, and edge QuestDB raw through the questdb device `timeseriesQuery` —
  "history" link from every row), **Config** (subscription, nodeId, topic, unit, limits, deadband, historize,
  binding role + enable switch + last binding result).
- **Edge store panel (QuestDB):** rows/s and points/s, volumes per table and per day, disk used / free, memory (from
  :9003 `/metrics`), WAL queue, write latency, store-and-forward backlog and oldest unsent age, WAN link state, the
  offline budget (from harness `/ingest` and `/offline-budget`, read through an HTTPClient device on the gateway, so
  the tenant never needs to reach the PC directly).
- Add a route and a menu entry (module access files), and link from Equipment / Work Center screens.

#### F2. Integration monitoring in the cloud: Floor, WorkUnit and Connectivity (Craig, 2026-10-05)
The sim console's monitoring must also live **in the isa95 app on mesIsa95**, so that what our machine
integrations are doing can be seen outside the operational screens. These are views of the Edge Data
Explorer, or companion screens linked from it. **Agent D designs the UX** (the spec is relayed by the
coordinating session). Same rules as all screens: inline web flows only, harness and tests, and the
tenant write list to Craig before deploy.

**Floor** (cloud twin of the console's Floor tab):
- Area › Line › WorkUnit tiles: live state and reason, key signals (speed, counts, the worst health
  indicator), and **data freshness**: the age of the newest value against the point's expected rate.
- Which device and subscription feed each tile.
- Exceptions first: stale feeds, faulted lines, open alarms.
- Source: `EdgeDataPoint` current values, keyed to Equipment by the hierarchy sync.

**WorkUnit** (cloud twin of the console's WorkUnit tab):
- per point: value, Δ from prior, observed vs configured sample rate, quality, age, the feeding
  subscription and topic, and the binding role and result;
- a state timeline;
- history from the cloud historian (`EdgeDataPointValue`, 5-min rollups), with a link to edge
  QuestDB history.

**Connectivity** (edge → cloud):
- **Gateway status**, derived from the DeviceGateway fields:

  | Status | Rule |
  |---|---|
  | **Online** | `statusOk` and `now − statusLastUpdatedAt ≤ 2 × statusSyncIntervalSeconds` |
  | **Offline** | the heartbeat is older than that. Show the **last-seen time**. |
  | **Reconnecting / catching up** | the heartbeat is fresh again, but a backlog remains (below) |

  - The heartbeat was measured every **30 s** on 2026-10-05, so offline shows within **about 60 s**
    by default. For the demo, set `statusSyncIntervalSeconds` lower (e.g. 10 → offline within
    ~20 s). That is a tenant write on the DeviceGateway row and goes on the write list.
  - `socketActive` is **null on this build** (the subscription-service socket issue,
    PHASE0-PROBES.md). Show it when it is present, but never rely on it for the online/offline rule.
- **Device status:** `Device.active`, plus the gateway's last device status where the driver reports it.
- **Per subscription:**
  - last data received (the newest `EdgeDataPoint.recordedAt` among its points);
  - receive lag, meaning `receivedAt − recordedAt`. It is large during a store-and-forward replay,
    which is what makes the drain visible;
  - a stale flag.
- **Backlog draining after a reconnect:**
  - real-time facts: sim `factsSeq` vs `EdgeFactCursor.lastSeq` per WorkUnit (PLAN §9);
  - 5-minute streams: watermark lag (harness `/streams`, or the Phase F `sync_state`);
  - a chart of backlog and receive lag over time, showing the drain;
  - the reconcile result once it has caught up.
- **Acceptance:**
  - **Cut WAN** (netctl) or **stop the gateway container** → the screen shows Offline, with
    last-seen, within about a minute (default interval);
  - restore → Reconnecting while the backlog drains, then Online with the backlog at 0, and per-point
    freshness recovering;
  - all of this is tested in the harness with mocked status sequences, and once live on the PC stack.

### G. Demo in four steps (DEMO.md)
1. `docker compose --profile gateway up -d` (already running on the PC).
2. Pair the gateway in its UI once (Craig).
3. `node tools/fuuz-connect.mjs` (dry run) → `--apply`.
4. Open Edge Data Explorer. Script: values move live; disable a machine in the sim → its points go inactive / stale;
   a stop on RF02 shows in the Work Center Board via the Status binding; Cut WAN → backlog and budget grow →
   Restore → catch-up and reconcile.

## Order (one at a time)
0. **Probes P1–P4** (list the exact tenant writes; Craig approves).
1. A (connect tool: gateway, devices, subscriptions) + the gateway check.
2. B + C (module, historian ingest).
3. E (hierarchy sync).
4. F (dashboard) — ask Agent D (GPT-6-Astra, UI/UX lead) for a layout review using the `ui` pipeline; Agent D
   reviews, you build.
5. D (bindings) with the coil-module changes, coordinated with the coil session.
6. G (DEMO.md, teardown, QA on the PC stack; the coordinating session rebuilds and runs it).

## Rules
- **Tenant writes on mesIsa95 need Craig's approval:** group them into one dry-run list per phase, ask once per phase.
- Never print or commit keys or the gateway credentials (`gateway/.gatewaydata` is gitignored).
- Commit each phase with tests on `worktree-plant-sim` (module and screen under isa95-pure-mes on the same branch, or
  tell me where you put them). Tell the coordinating session when to rebuild the PC stack.
