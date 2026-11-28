# mtconnect-cnc: MTConnect protocol research (client point of view)

Research for PLAN.md §4.3. No simulator code here. Every claim carries a tag:

- **[C: Sn]** confirmed from source Sn (list below), read in November 2026.
- **[U]** unconfirmed: from general knowledge of MTConnect / cppagent, or reported only by a third party.
  Verify it before relying on it. Where the confirmation route is obvious, it is given.

### What changed in this pass (second research pass, 2026-11-28; sources S27–S39)

1. **Real Haas NGC probe found** (VF-4, control software REL-100.21.000.1101, captured 2020, attached to MTConnect.NET
   discussion #43) **[C: S27]**. It is far from the "standard" shape we assumed: schema **1.2**, `sender="NGC"`,
   `bufferSize="333"`, header `version="1.2.0.1.2"`, device `id="dev1" name="VF-4" uuid="000"`, **no Path, no
   Linear/Rotary X/Y/Z axis components, no Door, no Systems**, home-made component element names (`Contourcontrol`,
   `Linearrotary`, `Pathposition`…), lots of configuration published as `MESSAGE` events. §4.2 rewritten.
2. MachineMetrics' Haas item names (`Xabs`, `Sload`, `PartCountAct`…) are **MachineMetrics' own normalized names**,
   not the Haas agent's ids. The real ids are `rstat`, `mode`, `ncprog`, `m30c1`, `sspeed`, `aalarms`, `mcond`…
   **[C: S27, S28, S29]**. The Haas preset must use the real ids.
3. Haas native ids confirmed again on newer software (REL-100.24.000) and five machines (VF-6/40, VF-4, UMC-400,
   UMC-750, ST-10) **[C: S29]**; no native spindle load, path feedrate or door state there; axis loads only on some.
4. DMG MORI MAPPS: official data-item sheet found (MAPPS 2–5, **MTConnect 1.3, native adapter 1.1**) **[C: S31]**,
   plus a matching MAPPS-style Devices.xml (`DMG…` ids, `x:` extension items) **[C: S30, provenance unclear]**. §4.3 and
   §5.3 rewritten. MAPPS has only `LOGIC_PROGRAM` and `MOTION_PROGRAM` conditions, no `SYSTEM`, no door/chuck, no
   `FEED_HOLD`.
5. FANUC: no on-control MTConnect agent found; FANUC MTConnect Server stays PC-hosted, and FANUC's newer products push
   OPC UA **[C: S14, S33]**. A third-party FANUC adapter (Silex FBR-100AN) gives a complete per-family alarm → condition
   mapping with the alarm number in `nativeCode` and URL-encoded text **[C: S32]**. §4.1, §5.1 updated.
6. Haas alarm 108 confirmed in NGC form `1.108 X AXIS SERVO OVERLOAD` (axis number before the dot) **[C: S34]**.
7. cppagent: unknown query parameters are **ignored** (closes §9.1); REST errors default to **400** (§9.2 partly) **[C: S35]**.
8. **Plan impact:** cppagent can serve a 1.2 schema but cannot reproduce Haas' `bufferSize 333`, header version string,
   `sender`, or (probably) the odd component element names exactly. A Haas-faithful preset likely needs a small
   **Node-native "Haas-style" agent** (or a rewriting proxy) instead of cppagent. See §6 and §9.

---

## 1. Sources

| # | Source | What it gave |
|---|---|---|
| S1 | https://github.com/mtconnect/cppagent (README) | Top-level config keys, Apache-2.0 licence, SHDR basic line |
| S2 | https://github.com/mtconnect/cppagent/wiki/Configuration-Parameters | Full config parameter table with defaults (top level, REST, adapter) |
| S3 | https://github.com/mtconnect/cppagent/wiki/Simple_Hiearchial_Data_Representation_(SHDR) | SHDR syntax: timestamps, conditions, messages, data sets, tables, assets, heartbeat, `*` commands |
| S4 | https://github.com/mtconnect/cppagent/wiki/SHDR-2.0 | SHDR quoting/escaping, feature versions |
| S5 | https://github.com/mtconnect/cppagent/wiki/Swagger-REST-API-Documentation | All REST paths and query parameters |
| S6 | https://raw.githubusercontent.com/mtconnect/cppagent/main/src/mtconnect/sink/rest_sink/rest_service.cpp | Real defaults (count 100, heartbeat 10000), range checks, error codes, instanceId origin |
| S7 | https://github.com/mtconnect/cppagent/wiki/MTConnect-REST-API-and-WebSockets | WebSocket request format |
| S8 | https://hub.docker.com/r/mtconnect/agent and `.../v2/repositories/mtconnect/agent/tags` | Image layout, run command, tags |
| S9 | https://model.mtconnect.org/Version2.5/Fundamentals/MTConnectProtocol/RESTProtocol/ | Normative REST rules: streaming, heartbeat, multipart |
| S10 | https://model.mtconnect.org/Version2.5/Fundamentals/MTConnectProtocol/MTConnectStreamsResponseDocument/Header/ | Header attribute definitions (instanceId, sequences) |
| S11 | https://demo.mtconnect.org/probe?format=json, `/Mazak/current?format=json`, `/assets?format=json` | Live cppagent 2.8.0.4 output: Agent device, Okuma + Mazak device models, JSON v2 shape, CuttingTool assets |
| S12 | https://raw.githubusercontent.com/mtconnect/adapter/master/fanuc/fanuc.xml | Reference FANUC (FOCAS) adapter device model |
| S13 | https://raw.githubusercontent.com/mtconnect/adapter/master/fanuc/fanuc_path.cpp and `fanuc_adapter.cpp` | FANUC alarm to condition mapping, execution / mode mapping, part count |
| S14 | https://www.fanucamerica.com/products/software/cnc/mt-connect-server | FANUC MTConnect Server: PC-hosted, supported CNCs, data items, alarm categories |
| S15 | https://github.com/TrakHound/MTConnect.NET/discussions/43 | Haas NGC field reports: device names, UUID "000", no streaming |
| S16 | Haas "Machine data collection - NGC" page (https://www.haascnc.com/service/troubleshooting-and-how-to/how-to/machine-data-collection---ngc.html; fetch returned 403, content seen via search snippets) | Port 8082 fixed, URL `http://<IP>:8082/<model>/probe` |
| S17 | https://docs.machinemetrics.com/docs/machine-connectivity/haas/next-gen-control/ | Haas menu path, port 8082, data item names used by MachineMetrics |
| S18 | https://thingconnect.io/integrations/machine-brands/haas | Haas software version note, Setting 143 conflict |
| S19 | https://docs.litmus.io/solutions/connecting-to-a-haas-cnc-controller-with-mtconnect-and-dprnt | Haas: read device name from probe |
| S20 | https://docs.machinemetrics.com/docs/machine-connectivity/dmg-mori-connectivity-guide | DMG MORI / Mori Seiki backends (MAPPS, CELOS), port 5000, FANUC backend uses FOCAS |
| S21 | https://raw.githubusercontent.com/TrakHound/MTConnect.NET/master/libraries/MTConnect.NET-HTTP/Clients/MTConnectHttpClient.cs | Real client algorithm (probe, current, sample, instanceId handling) |
| S22 | https://github.com/TrakHound/MTConnect.NET (README) | Client/adapter features, MIT licence, supports up to MTConnect 2.7 |
| S23 | https://raw.githubusercontent.com/mtconnect/cppagent/main/test_package/resources/asset1.xml | Example CuttingTool asset XML |
| S24 | https://forum.inductiveautomation.com/t/mtconnect-compatibility/16013 | Ignition has no native MTConnect; Kepware or third-party module |
| S25 | Kepware / TOP Server MTConnect Client driver docs (https://help.softwaretoolbox.com/hubfs/faq/files/documentation/topserver/mtconnect-manual.pdf, PDF not text-readable here; search snippets only) | Connects to agent, PROBE for tag generation, CURRENT reads |
| S26 | FANUC alarm list B-64305EN (https://manualmachine.com/fanuc/b64305en/24332684-alarm-list) via search snippet | PS0010 meaning |
| S27 | Haas VF-4 `/probe` capture attached to MTConnect.NET discussion #43: https://github.com/TrakHound/MTConnect.NET/files/10881135/probe_haas_vf4.txt | Full real Haas NGC probe (schema 1.2, ids, components, header) |
| S28 | https://github.com/UnperfektLab/Haas_CNC_Monitor (README) | Haas NGC ids used by a Home Assistant integration; polls `/current`; claims NGC does not emit Availability; requires 100.20.000.1200+ |
| S29 | https://github.com/serkankose77/HaasCNC-Dashboard (README) | Same ids on 5 Haas machines incl. REL-100.24.000; lathe tool ids; no native spindle load / path feedrate / door |
| S30 | https://docs.emqx.com/en/emqx-neuron/latest/configuration/south-devices/mtconnect/dmg-mori.html | MAPPS-style Devices.xml (ids `DMGXact`…, `x:` extensions, C5–C9 spindles), adapter 7878 → cppagent 5000 |
| S31 | https://www.mtcup.org/pdfs/DMG_Mori-MAPPS_MTConnect_Functionality.pdf (DMG MORI, 2015) | MAPPS 2–5: MTConnect 1.3, native adapter 1.1, included / excluded items |
| S32 | Silex FBR-100AN white paper https://www.silextechnology.com/hubfs/Resource%20PDF/AP2008FBR_01_FBR-CNClist(ENG).pdf | Third-party FANUC adapter: ids, alarm family → condition mapping, nativeCode = alarm number, text HTTP-encoded |
| S33 | https://www.fanuc.co.jp/en/product/new_product/2025/202507_fsbp.html | 2025 FANUC IoT product: MTConnect / OPC UA as *inputs*; no on-CNC agent mentioned |
| S34 | Haas NGC servo manual (https://haascnc.com/bg/service/online-manuals/next-gen-control-electrical---service-manual/ngc---servo-motors-and-axis-cables.html), search snippets | NGC alarm `1.108` X / `2.108` Y / `3.108` Z / `5.108` A… SERVO OVERLOAD |
| S35 | https://raw.githubusercontent.com/mtconnect/cppagent/main/src/mtconnect/sink/rest_sink/routing.hpp and `error.hpp` | Undeclared query parameters ignored; RestError default status 400 |
| S36 | Haas "Machine data collection – NGC" (zh/other-language copies), search snippets | Device names containing "/" need software 100.24.000.1200+; probe at `/<model>/probe` e.g. `/UMC/probe` |
| S37 | https://www.fabrico.io/blog/fanuc-alarm-codes-list/ (third party) | FANUC texts 401 SERVO ALARM VRDY OFF, 410/411 EXCESS ERROR, 500/501 OVER TRAVEL; prefix form SV0410, OT0500 |
| S38 | https://spall.cc/guides/dmg-mori-celos-mtconnect-setup/ (third party) | CELOS: port 5000, device path = CELOS "MTConnect Agent Machine ID" (e.g. `DMU50-A114`); Siemens backend needs paid IoT Connectivity |
| S39 | Mitsubishi 700/70 handbook (https://manualmachine.com/mitsubishi/70070/18246999-handbook), search snippets | Alarm families M01 (operation, 4-digit number), S01/S03/S04 servo, S51/S52, EMG |

Not readable here: the MTConnect Part 1 PDFs on docs.mtconnect.org (binary, could not extract) and
Kepware's manual body. The `model.mtconnect.org` HTML pages covered most of the same ground.

---

## 2. Protocol summary from the client side

### 2.1 Requests a client makes

All GET. Every path also exists under a device prefix: `/{device}/probe`, `/{device}/current`, `/{device}/sample`,
`/{device}/assets`. `{device}` is the device **name or UUID** **[C: S5]**.

| Request | Query parameters (cppagent) | Notes |
|---|---|---|
| `/probe` (also `/` and `/{device}`) | `deviceType` (`Device`/`Agent`), `format` (`xml`/`json`), `pretty` | Returns `MTConnectDevices` **[C: S5, S6]** |
| `/current` | `path` (XPath), `at` (sequence), `interval` (ms, turns it into a stream), `deviceType`, `format`, `pretty` | Snapshot of latest value of every data item **[C: S5, S6, S9]** |
| `/sample` | `path`, `from`, `to`, `count` (default **100**), `interval` (ms, stream), `heartbeat` (default **10000** ms), `deviceType`, `format`, `pretty` | Ordered observations from the buffer **[C: S5, S6]** |
| `/assets`, `/asset` | `type`, `removed` (default false), `count` (default 100), `device`, `format`, `pretty` | **[C: S5, S6]** |
| `/assets/{id1;id2}` | `format`, `pretty` | Semicolon-separated ids **[C: S5]** |
| `/cancel/id={id}` | | Cancels a WebSocket stream **[C: S5]** |
| PUT/POST `/{device}?time=` | | Only if `AllowPut = true` (default false) **[C: S2, S6]** |

Range rules enforced by cppagent **[C: S6]**:
- `from` must be within `firstSequence - 1 … nextSequence`; otherwise `OUT_OF_RANGE`.
- `at` (current) within `firstSequence - 1 … lastSequence`.
- `count` non-zero; magnitude up to bufferSize + 1. **Negative `count` is allowed** (reads backwards from `to`/end).
- Streaming `interval` must be >= 0 for sample (0 = as fast as possible **[C: S9]**), `heartbeat` >= 2.

Error responses: an `MTConnectError` document plus an HTTP error status **[C: S9]**. cppagent codes seen in
source: `NO_DEVICE` (404), `INVALID_XPATH`, `OUT_OF_RANGE`, `INVALID_REQUEST` (400), `ASSET_NOT_FOUND`
(404) **[C: S6]**. Full standard enum also includes `UNSUPPORTED`, `INVALID_URI`, `QUERY_ERROR`,
`TOO_MANY`, `INTERNAL_ERROR`, `UNAUTHORIZED` **[U]** (check `ErrorCodeEnum` page on model.mtconnect.org).
Status codes for INVALID_XPATH / OUT_OF_RANGE: `RestError` defaults to **400 Bad Request** unless the thrower passes
another status **[C: S35]**; that these two codes use the default is **[U, high confidence]**.

Format selection: `format=json|xml` query parameter or the `Accept` header **[C: S6]**. Note that
MTConnect.NET's client sends `documentFormat=json` instead **[C: S21]**; cppagent **ignores** query parameters a
route does not declare, so that request succeeds and returns the default format (XML unless `Accept` says JSON)
**[C: S35]**.

WebSocket: upgrade, then send `{"id": 3, "request": "sample", "interval": 1000, "format": "json", "from": 1632321}`;
`{"request":"cancel","id":3}` stops it **[C: S7]**. Few industrial clients use this **[U]**.

### 2.2 Response header and sequences

Streams header attributes **[C: S10, S11]**: `instanceId`, `bufferSize`, `firstSequence`, `lastSequence`,
`nextSequence`, `version` (e.g. `2.8.0.4` = standard 2.8, schema revision), `sender`, `creationTime`,
`deviceModelChangeTime` (since 1.7), `testIndicator`. Devices header adds `assetBufferSize`, `assetCount`
**[C: S11]**.

- `firstSequence` = oldest observation still in the buffer; `lastSequence` = newest; `nextSequence` = the
  next one not included; if the response reached the end of the buffer, `nextSequence = lastSequence + 1`
  **[C: S10]**.
- `instanceId` identifies one life of the agent's buffer and **must change** whenever the buffer is reset
  **[C: S10]**. cppagent sets it to the start time in epoch seconds (e.g. `1791887049`) **[C: S6, S11]**.
  So: restarting the agent container = new instanceId and sequences restart near 1 **[U for the restart value]**.
  Restarting only the adapter does **not** change instanceId **[U, high confidence]**.
- Buffer is a ring of 2^BufferSize observations (default 17 = 131072) **[C: S2, S11]**. A slow client whose
  `from` falls below `firstSequence` gets `OUT_OF_RANGE` **[C: S6]**.

### 2.3 Streaming

- A `sample` or `current` with `interval` streams forever over one HTTP response **[C: S9]**.
- Format: `multipart/x-mixed-replace` with MIME boundaries; whole-stream `Transfer-Encoding: chunked`, no
  `Content-length`; **each part has its own `Content-type` and `Content-length`**, then CRLF CRLF and one
  complete document **[C: S9]**. Boundary is a random token in the `Content-Type` header **[U]**.
- If nothing changes, an **empty** streams document is sent every `heartbeat` ms (default 10 s), separately
  per client, timed from the last publish **[C: S9]**.
- The agent streams until the client closes **[C: S9]**.

### 2.4 Observation semantics

- **UNAVAILABLE**: every data item value (event / sample) can be the literal `UNAVAILABLE`; conditions use
  an `<Unavailable/>` element. Live demo agent shows many `UNAVAILABLE` items on a running machine
  (coolant temp, chuck state, operator) **[C: S11]**. This is normal on real machines: clients must cope.
- When the adapter disconnects, the agent sets all data items of that device to UNAVAILABLE and the Agent
  device's `CONNECTION_STATUS` changes **[U, high confidence; Agent CONNECTION_STATUS item confirmed in S11]**.
- `Availability` (`AVAILABILITY`) is the item clients read to decide "machine online"; with `AutoAvailable`
  the agent sets it AVAILABLE on connect (default off, automatic if the device has no Availability item)
  **[C: S2]**.
- **Condition** is a list per data item, not a single value: several `Warning`/`Fault` entries can be active
  at once, each keyed by `nativeCode`; `Normal` with no code means "all clear" **[U, standard behaviour]**.
  XML: `<Fault dataItemId="…" sequence="…" timestamp="…" type="SYSTEM" nativeCode="500" nativeSeverity="…" qualifier="HIGH">text</Fault>` **[U]**.
  JSON v2 Normal example from demo: `{"value":"","dataItemId":"servo_cond","sequence":256,"timestamp":"…","type":"ACTUATOR"}` under `Condition.Normal` **[C: S11]**.
  Since 2.3 a `conditionId` can be supplied **[C: S3]**.
- **Message** items carry a `nativeCode` attribute **[C: S3]**.
- Controlled-vocabulary events: `EXECUTION` (ACTIVE, READY, STOPPED, INTERRUPTED, FEED_HOLD, OPTIONAL_STOP,
  PROGRAM_STOPPED, PROGRAM_COMPLETED, WAIT…), `CONTROLLER_MODE` (AUTOMATIC, MANUAL, MANUAL_DATA_INPUT,
  SEMI_AUTOMATIC, EDIT), `EMERGENCY_STOP` (ARMED, TRIGGERED), `DOOR_STATE` (OPEN, CLOSED, UNLATCHED),
  `CHUCK_STATE` (OPEN, CLOSED, UNLATCHED) **[U, standard vocabulary]**.

### 2.5 JSON output

- cppagent `JsonVersion` default **2** **[C: S2]**. v2 root: `{"MTConnectDevices":{"jsonVersion":2,"schemaVersion":"2.8","Header":{…},"Devices":{"Agent":[…],"Device":[…]}}}`.
  Components grouped by plural type (`Components.Axes`, `Components.Controller` …), data items in
  `DataItems.DataItem[]` **[C: S11]**.
- Streams: `MTConnectStreams.Streams.DeviceStream[].ComponentStream[]` each with `Samples`, `Events`,
  `Condition` objects keyed by type name; each observation `{value, dataItemId, sequence, timestamp, name?, subType?}` **[C: S11]**.
- Real vendor agents (Haas, FANUC server, MAPPS) almost certainly serve **XML only** **[U]**; most
  industrial clients consume XML **[U]**.

### 2.6 Version negotiation

- There is no request-time version negotiation in the standard. The agent serves one version, visible in
  the `xmlns` URN (`urn:mtconnect.org:MTConnectStreams:2.5`) and `Header@version` **[C: S6 for URN form]**.
- cppagent can be configured to serve an older `SchemaVersion` (e.g. `1.3`) **[C: S2]**; output then omits
  newer elements **[U: how complete the down-level is; verify by diffing /probe at 1.3 vs 2.x]**.
- The `Agent` device appears from 1.7 on and can be disabled with `DisableAgentDevice = true` **[C: S2]**.
  Real Haas/FANUC/MAPPS agents (older) will not have it **[U]**.

### 2.7 What a typical client does (algorithm)

Confirmed from MTConnect.NET `MTConnectHttpClient` **[C: S21]**:
1. `GET /probe` → rebuild device cache (by device uuid/name, data items by id).
2. If `Header.assetCount > 0`, `GET /assets`.
3. `GET /current` → remember `instanceId`; seed `from = nextSequence`.
4. `GET /sample?from=…&interval=500&heartbeat=1000&count=1000` streamed; stream timeout = 3 × heartbeat.
   `from` advances to max(received sequence)+1.
5. On `current`, if `instanceId` changed → reset `from`; if `from < firstSequence` or `> nextSequence` →
   reset `from` (omit it). On any error/stream end → wait `ReconnectionInterval` (10 s) and restart at probe.
6. Polling fallback (`UseStreaming = false`): repeated `/current` every `interval` ms, no sample.

Other clients:
- **Kepware / TOP Server MTConnect Client driver**: always connects to an *agent*, uses PROBE for automatic
  tag generation and CURRENT to read values **[C: S25 snippets]**; whether it ever uses sample, and how it
  handles instanceId, is not known **[U]**. Docs conflict on supported versions (1.1/1.2 vs newer) **[C: S25, conflict]**.
- **Ignition**: no native MTConnect module; Kepware via OPC UA or a third-party module (Innorobix) **[C: S24]**.
- **MachineMetrics, Litmus, ThingConnect, EMQX Neuron**: point at `http://IP:port`, read device name from
  probe, poll current and/or sample **[C: S17, S19]**.
- Generic pattern used everywhere: probe → current → poll/stream sample **[C: S24 forum post]**.
- **Implication for us:** the agent must survive clients that (a) only poll `/current` every 0.5–5 s,
  (b) hold long multipart streams, (c) use device-prefixed URLs `/{name}/current`, (d) filter with
  `path=//DataItem[@type="EXECUTION"]`. cppagent does all of this natively.

---

## 3. cppagent integration notes

### 3.1 Image, licence, layout

- Image `mtconnect/agent`, tags on 2026-11-28: `latest` = `2.8` = `2.8.0.6` (amd64, arm64); older `2.7.0.13`,
  `2.6.0.7` **[C: S8]**. Pin an exact tag (e.g. `2.8.0.6`), not `latest`.
- Licence: Apache-2.0 **[C: S1]** → embedding/copying the binary into our image is fine with NOTICE/licence kept.
- Binary `/usr/bin/mtcagent`, default command `/usr/bin/mtcagent run /mtconnect/config/agent.cfg`; config dir
  `/mtconnect/config` (agent.cfg + device XML), logs `/mtconnect/log`, styles and XSDs in `/mtconnect/data`;
  listens 5000/tcp; image ~44 MB **[C: S8]**. Base distro (for copying the binary plus shared libs into
  our Node image) not stated **[U]** → simpler to base our image *on* `mtconnect/agent` and add Node, or run
  two processes with a tiny supervisor.
- The demo agent's `sender` is the hostname **[C: S11]**; set `Sender` explicitly **[C: S2]**.

### 3.2 agent.cfg keys that matter for us **[C: S2]**

| Key | Default | Our use |
|---|---|---|
| `Devices` | `Devices.xml` | per-preset generated file |
| `Port` | 5000 | 5000 FANUC/Mori, **8082 Haas** |
| `ServerIp` | 0.0.0.0 | keep |
| `BufferSize` | 17 | 17 is realistic; small (e.g. 10) in tests to force OUT_OF_RANGE |
| `MaxAssets` | 1024 | fine |
| `SchemaVersion` | latest | per preset (see §4) |
| `JsonVersion` | 2 | keep |
| `DisableAgentDevice` | false | true for presets imitating pre-1.7 agents |
| `Sender` | host name | machine host name |
| `AgentDeviceUUID` | from IP/port | fixed per container (stable across restarts) |
| `Pretty` | false | keep |
| `AllowPut` | false | keep false (real machines are read-only) |
| `HttpHeaders` | none | CORS for our UI only, if needed |
| `MonitorConfigFiles` | false | could be used to hot-swap preset |
| `CorrectTimestamps` | false | true if adapter clock may jump |
| Adapter `Host`/`Port` | localhost / 7878 | 127.0.0.1:7878 inside container |
| Adapter `Device` | block name | device name |
| Adapter `ShdrVersion` | 1 | 2 if we send several complex items per line |
| Adapter `Heartbeat` | none | overrides PONG interval |
| Adapter `ReconnectInterval` | 10000 ms | lower (1000) so "adapter recovers" faults are quick |
| Adapter `LegacyTimeout` | 600 s | irrelevant if we answer PING |
| Adapter `AutoAvailable` | no | **no**: we drive AVAILABILITY ourselves |
| Adapter `FilterDuplicates` | no | yes, or filter in our adapter |
| Adapter `IgnoreTimestamps` | false | false: we send real timestamps |
| Adapter `UpcaseDataItemValue` | true | check effect on program comments / messages (§8) |
| Adapter `PreserveUUID` | conflicting defaults in doc | set explicitly `true` |
| Adapter `SuppressIPAddress` | false | true, to keep generated Agent-device ids stable |

### 3.3 SHDR our Node adapter must emit **[C: S3, S4 unless marked]**

- TCP server on 7878; the agent connects to the adapter (adapter is the server) **[C: S2 Host/Port semantics]**.
- Line: `<ISO8601 UTC Z>|key|value|key|value…` LF-terminated. Timestamp may be omitted (`|Xact|1.42`) → agent time.
  Keys are data item `name` or `id` **[U: both accepted, verify]**.
- Samples/events: `2026-11-28T10:00:00.123Z|Xact|12.345|execution|ACTIVE|line|412`
- Condition (alone on its line): `<ts>|system|FAULT|500|1|HIGH|OVER TRAVEL +X` (level NORMAL/WARNING/FAULT/UNAVAILABLE).
  Clearing one code: `<ts>|system|NORMAL|500||| ` ; clearing all: `<ts>|system|NORMAL||||` **[U: clearing forms, standard SHDR convention]**.
- Message: `<ts>|message|CHG_INSRT|Change Inserts`.
- Data set: `|vars|v1=10 v2=20`; table: `|wpo|G54={X=1 Y=2 Z=3}`; reset trigger `|pcount|0:DAY`.
- Escape `|` in a value: wrap in quotes, backslash the pipe.
- Assets: `<ts>|@ASSET@|T12.1|CuttingTool|--multiline--ABC\n<CuttingTool …>…</CuttingTool>\n--multiline--ABC`;
  `@UPDATE_ASSET@|T12.1|<element>|<value>…` (cutting tools only); `@REMOVE_ASSET@|id`; `@REMOVE_ALL_ASSETS@|CuttingTool`.
- Heartbeat: agent sends `* PING`, adapter replies `* PONG 10000`; either side drops after 2× interval silence.
- Commands: `* manufacturer: FANUC`, `* serialNumber: …`, `* station: …`, `* description: …`, `* device: <name|uuid>`,
  `* shdrVersion: 2`, `* adapterVersion: …`, `* mtconnectVersion: …`, `* conversionRequired: no`. No separate uuid command.
- **Unavailable**: send the literal `UNAVAILABLE` as the value **[U, standard]**; for the "machine powered off"
  fault simply close the socket and let the agent mark everything UNAVAILABLE.
- On (re)connect send a full snapshot of every item (the agent's view is otherwise UNAVAILABLE) **[U, standard adapter practice]**.

### 3.4 Device model file

- We write Devices.xml per preset, at the chosen schema version. Data item `id` unique per document, `name`
  is what most clients and SHDR keys use **[C: S11 shows both]**.
- cppagent `Validation=true` validates model and observations **[C: S2]**; worth enabling in tests.
- XSDs for test validation: in the image under `/mtconnect/data` **[C: S8]** and https://github.com/mtconnect/schema.

---

## 4. Per-vendor device models (what to expose per preset)

General shape of a real probe (from the demo Okuma/Mazak and FANUC reference) **[C: S11, S12]**:

```
Device (name, uuid, id; Description manufacturer/model/serialNumber)
  DataItems: AVAILABILITY, (2.x) ASSET_CHANGED, ASSET_REMOVED, ASSET_COUNT, FUNCTIONAL_MODE
  Axes
    Linear X / Y / Z : POSITION (ACTUAL; Okuma also MACHINE/WORK), LOAD, condition POSITION (travel), TEMPERATURE
    Rotary B / C     : ANGLE, LOAD, ROTARY_MODE (INDEX/CONTOUR/SPINDLE)
    Rotary C (spindle, nativeName S): ROTARY_VELOCITY ACTUAL (Srpm), ROTARY_VELOCITY OVERRIDE, LOAD,
                     TEMPERATURE, CHUCK_STATE (lathe), conditions LOAD/TEMPERATURE
  Controller
    EMERGENCY_STOP, MESSAGE, conditions COMMUNICATIONS / LOGIC_PROGRAM / MOTION_PROGRAM / SYSTEM, accumulated times
    Path: EXECUTION, CONTROLLER_MODE, PROGRAM, PROGRAM_COMMENT, BLOCK, LINE (or LINE_NUMBER), PART_COUNT,
          TOOL_NUMBER / TOOL_ID / TOOL_ASSET_ID, PATH_FEEDRATE (ACTUAL, COMMANDED, OVERRIDE, RAPID OVERRIDE),
          PATH_POSITION, ACTIVE_AXES, condition MOTION_PROGRAM
  Door: DOOR_STATE
  Systems: Coolant / Hydraulic / Lubrication / Pneumatic / Electric (each a condition; coolant level/concentration)
  Auxiliaries: BarFeeder, Loader (lathes)
```

Demo specifics worth copying: Mazak uses names `Xabs`, `Xpos`, `Srpm`, `Sload`, `Fovr`, `Frapidovr`, `Sovr`,
`PartCountAct`, `Tool_number`, `execution`, `mode`, `program`, `estop`, `avail`, `doorstate`, `pallet_num`,
`hd1chuckstate` **[C: S11]**.

### 4.1 FANUC presets (`fanuc-0i-tf-lathe`, `fanuc-robodrill-31i`)

Reality: FANUC CNCs have **no built-in agent**. Shops run a PC adapter + agent: FANUC's own "MTConnect
Server" (FASMTC; Windows PC, FOCAS over Ethernet, bundles adapter + standard agent; supports 30i/31i/32i-A/B
and 0i-D/F) **[C: S14]**, or the open-source FOCAS adapter from mtconnect/adapter **[C: S12]**, or Ladder99
fanuc-driver / MachineMetrics / others **[U]**. So a FANUC "MTConnect machine" is really "some agent on port 5000"
whose model depends on the integrator **[U, reasoned]**. This is good news: cppagent 2.x is a realistic choice.

Second pass: no FANUC **on-control** MTConnect agent exists in any public FANUC material found. FANUC MTConnect
Server "can be installed on an industrial PC, embedded PC or other PC at the machine tool" (supports 30i/31i/32i-A/B,
0i-D/F; page states no port, schema version or order number) **[C: S14]**. FANUC's 2025 IoT product treats MTConnect
and OPC UA as *inputs* from other machines and says nothing of an on-CNC agent **[C: S33]**. MT-LINK i is a collector
(it consumes MTConnect, it is not an agent) **[C: search snippets of FANUC brochures]**. A FANUC Europe page reportedly
says an option "is required on the CNC" to use MTConnect Server; option number not found **[U]**.

Third-party adapter model worth copying as a second FANUC flavour (Silex FBR-100AN, a box that speaks FOCAS and serves
MTConnect) **[C: S32]**: ids `n.estop-1`, `n.mode-1`, `n.partcnt-1` (PART_COUNT), `n.execution-1` (READY / STOPPED /
INTERRUPTED / ACTIVE only), `n.line-1`, `n.program-1`, `n.progcom-1`, `n.toolnumber-1`, `n.feedoverride-1`,
`n.rapidoverride-1` (both PATH_FEEDRATE_OVERRIDE), `n.spdloverride-1`, `n.block-1`, `n.spdlmode-S1_P1` (ROTARY_MODE),
`n.avail-`, `n.actaxes-1`, `n.act-X_P1` (POSITION), `n.load-X_P1`, `n.load-S1_P1`, `n.speed-S1_P1`, `n.pathfdrt-1`
(mm/sec), conditions listed in §5.1. Suffix `-1` = CNC path; `_P1` = path 1 axis. So FANUC-side naming varies a lot
by integrator: the reference adapter (`Xact`, `S1speed`) and Silex (`n.act-X_P1`) share nothing.

FANUC MTConnect Server publishes **[C: S14]**: CNC available, operator message, E-stop; per path: block,
controller mode, line number, main program and comment, execution, tool id, part count, path feedrate, active
axes, feedrate override; per axis: position, load, actuator, temperature, overtravel; spindle: rpm, load,
override; plus configurable PMC and macro variables. Alarms in four conditions: logic program (PMC),
communications, motion program (part program), system (everything else).

Reference adapter model (`fanuc.xml`, schema 1.1, device name `device`, uuid `device_with_fanuc`) **[C: S12]**:
- Device: `avail`.
- Linear X/Y/Z: `Xact` POSITION ACTUAL mm, `Xload` LOAD %, conditions `Xtravel` (POSITION), `Xoverheat`
  (TEMPERATURE), `Xservo` (LOAD).
- Rotary A: `Aact` ANGLE, `Aload`, `Atravel`, `Aoverheat`, `Aservo`, ROTARY_MODE INDEX.
- Rotary C (nativeName S): `S1speed` ROTARY_VELOCITY ACTUAL, `S1load`, `SspeedOvr` OVERRIDE, `S1servo`, ROTARY_MODE SPINDLE.
- Controller: `estop`, `message`, conditions `servo` (HARDWARE), `comms`, `logic`, `motion`, `system`.
- Path: `active_axes`, `tool_id`, `line`, `execution`, `mode`, `program`, `program_comment`, `block`,
  `part_count`, `path_position`, `path_feedrate`, `f_command`, `Fovr`.

Suggested preset contents **[U: design proposal]**:
- `fanuc-0i-tf-lathe`: Linear X, Z; Rotary C as spindle (S1) + optional C-axis contour; turret tool `tool_id`
  (T0101 style); CHUCK_STATE; Door; coolant; conditions as above plus `Xtravel`/`Ztravel`; Systems/Hydraulic
  (chuck pressure); Auxiliaries BarFeeder optional. Manufacturer `FANUC`, model `Series 0i-TF Plus`.
- `fanuc-robodrill-31i`: Linear X, Y, Z; Rotary A/B (optional 4th axis, ROTARY_MODE INDEX); spindle S1 (up to
  24000 rpm on Robodrill **[U]**); tool changer `tool_id` (21-tool turret **[U]**); Door; coolant. Manufacturer
  `FANUC`, model `ROBODRILL α-D21MiB5` style with control `31i-B` **[U]**.
- Schema: 2.x is realistic for a modern integrator install; offer 1.3/1.4 option **[U]**.
- Offer an id-naming option per FANUC preset: `reference` (mtconnect/adapter `fanuc.xml` names) or `silex`
  (`n.…-1` / `_P1` names) **[design proposal]**. Both are real-world shapes **[C: S12, S32]**.

### 4.2 Haas presets (`haas-vf2-ngc`, `haas-st20-ngc`)

Reality (built-in agent on the control):
- Port **8082, fixed** **[C: S16, S17, S18, S15]**. One blog claims 8080 — wrong, ignore.
- URL form `http://<IP>:8082/<model>/probe`, example model `VF-2SSYT` **[C: S16 snippet]**; `/current` at root works
  too **[C: S17]**.
- Enabled at SETTINGS → NETWORK → MTCONNECT (MTConnect ON, Port 8082, Adapter AGENT); usually on by default;
  NGC = 2017+ controls **[C: S17]**. Haas recommends software 100.20.000.1200+ for full data; older NGC software
  publishes fewer items **[C: S18, third party]**.
- Setting 143 (Machine Data Collect, the separate Q-command / serial-style TCP port, e.g. 4001) must not be
  8082 **[C: S17, S18]**.
- Device naming: device name = model string, observed `VF-4`, `VF-5/50`, `VF-10/50` (**contains a slash**) and
  **uuid `000` on every machine**; several machines can share identical id/name/uuid, differing only by serial
  number in Description **[C: S15]**.
- **Streaming: reported not supported** (connection opened then closed); MTConnect.NET had to add a polling mode
  **[C: S15, reported, maintainer "not confirmed"]**.
- ~~Data item names reported by MachineMetrics (`Xabs`, `Sload`, `PartCountAct`…)~~: **these are MachineMetrics'
  normalized names, not Haas ids.** The real probe has none of them **[C: S27 vs S17]**.
- Device names containing "/" (e.g. `VF-5/50`) need control software 100.24.000.1200+ **[C: S36 snippet]**.

**Real probe, VF-4, software REL-100.21.000.1101, 2020** **[C: S27]**:

```
<MTConnectDevices xmlns="urn:mtconnect.org:MTConnectDevices:1.2" xmlns:m="urn:mtconnect.org:MTConnectDevices:1.2" …
  schemaLocation="urn:mtconnect.org:MTConnectDevices:1.2 http://www.mtconnect.org/schemas/MTConnectDevices_1.2.xsd">
<Header creationTime="2020-01-22T10:39:36.596Z" sender="NGC" instanceId="1579340807" version="1.2.0.1.2"
        assetBufferSize="0" assetCount="0" bufferSize="333"/>
<Devices><Device id="dev1" name="VF-4" uuid="000" sampleInterval="1000">
  <Description manufacturer="Haas" model="VF-4" serialNumber="…" softwareVersion="REL-100.21.000.1101"
               netshareHostname="HaasCNC…" machineType="MILL"/>
  <DataItems><DataItem id="avail" category="EVENT" type="AVAILABILITY" name="Availability"/></DataItems>
  <Components><Controller id="cont1" name="MachineController"> …
```

- Schema **1.2**; no Agent device; `sender="NGC"`; `bufferSize="333"` (not a power of two, i.e. **not cppagent**);
  header `version="1.2.0.1.2"` (odd 5-part string); `instanceId` looks like epoch seconds; non-standard
  `Description` attributes `softwareVersion`, `netshareHostname`, `machineType` **[C: S27]**.
- Every DataItem carries a `<Source>` child with a human description (e.g. `Any Non Operational Condition`) **[C: S27]**.
- Component element names are **Haas inventions, title-cased oddly**: `Controller`, `Contourcontrol`, `Axes` >
  `Linearrotary`, `Acceleration` > `Rapidacceleration`, `Rotary` > `Axiscoupling`, `Mrzp`; `Settings` > `Setting` >
  `General`, `Miscellaneous`, `Compensation`, `Spindlecenterline`, `Program`; `Spindles`, `Toolchangeposition`,
  `Secondarysafetyposition`, `Userposition` > `Tailstock`, `Capability`, `Activeport`, `Numberofstationstools`,
  `Rotarymodel`, `Maxfeedvelocity`, `Maxfeedacceleration`, `Controloptionsfeatures`, `Auxiliaryequipment`, `Coolant`,
  `Workoffset` > `Gcodeoffset`, `Activecodes`, `Toolinformation` > `Tooloffsetmill`/`Tooloffsetlathe` > `Lengthandwear`,
  `Pathposition`, `Macrovariablestart` **[C: S27]**. **No `Path`, no `Linear`/`Rotary` axis per X/Y/Z, no `Door`,
  no `Systems`.**
- Operational data items (id / name / category / type) **[C: S27]**:

  | id | name | cat | type (subType, units) |
  |---|---|---|---|
  | `avail` | Availability | EVENT | AVAILABILITY (device level) |
  | `mcond` | MachineCondition | CONDITION | SYSTEM (the **only** condition) |
  | `aalarms` | ActiveAlarms | EVENT | MESSAGE ("List Of All Active Alarms") |
  | `elog` | EventLog | EVENT | MESSAGE ("Last 10 Events") |
  | `mode` | Mode | EVENT | CONTROLLER_MODE |
  | `rstat` | RunStatus | EVENT | EXECUTION |
  | `ncprog` | Program | EVENT | PROGRAM ("Active Program O-number and Filename") |
  | `estop` | EmergencyStop | EVENT | EMERGENCY_STOP |
  | `m30c1`, `m30c2` | M30Counter1/2 | EVENT | **MESSAGE** (part counters are not PART_COUNT) |
  | `lpremain` | LoopsRemaining | EVENT | MESSAGE |
  | `macdsp1`, `macdsp2` | MacroDispl1/2 | EVENT | MESSAGE |
  | `rovrd` | RapidOverride | SAMPLE | AXIS_FEEDRATE (OVERRIDE, PERCENT) |
  | `fdovrd` | FeedrateOverride | SAMPLE | PATH_FEEDRATE (OVERRIDE, PERCENT) |
  | `sspeed` | SpindleSpeed | SAMPLE | SPINDLE_SPEED (ACTUAL, REVOLUTION/MINUTE) — deprecated type, not ROTARY_VELOCITY |
  | `ssovrd` | SpindleSpeedOverride | SAMPLE | SPINDLE_SPEED (OVERRIDE, PERCENT) |
  | `tcycle`, `lcycle`, `cyremtim` | ThisCycle / LastCycle / CycleRemainingTime | SAMPLE | ACCUMULATED_TIME (SECOND) |
  | `xyzact` | XYZActual | SAMPLE | PATH_POSITION (ACTUAL, MILLIMETER) — the only live position |
  | `xyzabc` | XYZABC | EVENT | ACTIVE_AXES |
  | `toolid` / `toolidlathe` | TOOL_ASSET_ID | EVENT | MESSAGE (tool number lives here) |
  | `gcodes`, `addresscodes`, `dhmtcodes` | Gcodes… | EVENT | MESSAGE |
  | `g54`…`g59`, `g92`, `g154`, `g50`, `g52`, `comm` | | EVENT | WORK_OFFSET (MILLIMETER) |
  | `workmaterial` | WorkMaterial | EVENT | MATERIAL |

  Plus ~150 static configuration items (settings, limits, options, tool-offset table, spindle capabilities, macro
  ranges), almost all `EVENT MESSAGE`; e.g. `mfdrate` PATH_FEEDRATE (EVENT!), `smooth` PATH_FEEDRATE_OVERRIDE,
  `acpln`/`amrzpx` AXIS_COUPLING, `vdix` POSITION, `tsc` TscEnabled, `pockets` STATION, `dprint` DPRINT.
- Same ids on newer software REL-100.24.000 across VF-6/40, VF-4, UMC-400, UMC-750, ST-10, plus `machineruntime`,
  `spindletime` (cumulative) and some `*_axis_load` items (absent on the UMC-750); **no native spindle load, path
  feedrate or door state** **[C: S29]**. `machineruntime`/`spindletime` ids also used by S28 **[C: S28]**. Their
  category/type and the axis-load ids are unknown **[U]**.
- S28 says "NGC does not emit `Availability`" (probably value stays `UNAVAILABLE` or absent in `/current`) even though
  the probe declares `avail` **[C: S28 claim; U on actual value]**.
- Clients seen: all third-party integrations poll `/current` (5 s timeout in S29) **[C: S28, S29]**; none uses
  `sample?interval`. Streaming still reported unsupported **[C: S15, maintainer unconfirmed]**.
- Values in `/current` (format of `rstat`, `mode`, `aalarms` text, `mcond` nativeCode, `m30c1`) not seen; S28 says
  `aalarms` shows alarm text or `OK` **[C: S28, no raw sample]**.

Suggested preset contents (revised) **[design proposal, grounded in S27/S29]**:
- Device `id="dev1"`, name = model (`VF-2`, `ST-20`; variants `VF-2SS`, `VF-5/50`), `uuid="000"` by default, option for
  unique uuid; `Description` with `softwareVersion="REL-100.24.000.1200"`-style, `machineType="MILL"|"LATHE"`.
- Copy the S27 component tree and ids exactly (including `Source` children and odd element names), trimmed of most
  static settings but keeping a realistic number (~50+) so clients that auto-tag from probe see the clutter.
- Live items: `avail`, `estop`, `mode`, `rstat`, `ncprog`, `m30c1`, `m30c2`, `lpremain`, `sspeed`, `ssovrd`, `fdovrd`,
  `rovrd`, `tcycle`, `lcycle`, `cyremtim`, `xyzact`, `toolid` (`toolidlathe` on ST-20), `aalarms`, `elog`, `mcond`,
  `macdsp1/2`, `gcodes`, `machineruntime`, `spindletime`.
- **Not exposed** (because Haas does not): per-axis Linear components, spindle load, path feedrate, door, chuck, coolant
  level, CuttingTool assets, Agent device.
- Schema 1.2, port 8082, `sender="NGC"`, buffer 333, `sampleInterval="1000"`.
- Option "haas-strict": refuse/close `interval` streams.
- `haas-st20-ngc`: same controller items; tool via `toolidlathe`; `machineType="LATHE"`.

### 4.3 Mori Seiki / DMG MORI presets (`mori-nhx5000`, `mori-nlx2500`)

Reality:
- The protocol depends on the CNC *backend* under the MAPPS or CELOS front end: Mitsubishi backend → MTConnect
  (usually pre-installed), Siemens/CELOS → MTConnect paid option ("IoT connectivity", enabled in Connector
  Management), **FANUC backend → FOCAS on 8193, not MTConnect**, Heidenhain → own adapter **[C: S20]**.
- Port typically **5000** for MAPPS/Mitsubishi and CELOS **[C: S20]**.
- A 2013 trade item said new MAPPS machines ship with an MTConnect **1.1**-compliant adapter **[C: search snippet, dated]**.
- NHX 5000 and NLX 2500 (Mori Seiki era) ship with MAPPS IV on a Mitsubishi M730-series backend, NLX 2500 also
  with FANUC or CELOS variants **[U]**. So a "Mori Seiki on MTConnect" is realistically MAPPS + Mitsubishi.
- On FANUC-backend Mori machines, MTConnect is on a separate LAN NIC from the FOCAS NIC **[C: S20]**.

**DMG MORI's own MAPPS data-item sheet** (2015, "MAPPS2, MAPPS3, MAPPS4, MAPPS5 controls") **[C: S31]**:
- **MTConnect version 1.3, adapter version 1.1, adapter type "Native"** (the adapter runs on the MAPPS PC).
- Included: PATH_FEEDRATE, ROTARY_VELOCITY + override (spindle = "C axis"), EXECUTION (READY, ACTIVE, INTERRUPTED,
  STOPPED only), CONTROLLER_MODE (AUTOMATIC, MANUAL, MANUAL_DATA_INPUT, SEMI_AUTOMATIC), EMERGENCY_STOP, conditions
  **LOGIC_PROGRAM** (PLC) and **MOTION_PROGRAM** (NC), PART_COUNT, PROGRAM, TOOL_NUMBER, axis position (mm), axis load,
  rotary load, program block, program line.
- Custom schema (`x:`) elements: optional stop, block delete, dry run, cutting ON/OFF, operation mode (string), coolant
  ON/OFF, rapid override, jog override.
- **Not included:** axis feedrate, feedrate override(!), EXECUTION FEED_HOLD / OPTIONAL_STOP / PROGRAM_STOPPED /
  PROGRAM_COMPLETED, CONTROLLER_MODE SINGLE_BLOCK / EDIT, CHUCK_STATE, DOOR_STATE, FUNCTIONAL_MODE, **SYSTEM condition**.
- Port of the native adapter / agent not stated **[U]**.

**MAPPS-style Devices.xml example** (EMQX Neuron docs; "typically provided by the machine vendor"; provenance not
proven, but it matches S31 item-for-item) **[C: S30]**:
- `<Device id="d2" uuid="DMG_MORI" name="DMG_MORI">`, Description manufacturer `DMG MORI`, serial `NHC50171001`
  (looks like an NHC 5000), header mixes a 2013 creationTime with `version="2.0"`.
- Device: `DMGavail`, `DMGestop`, `DMGcoolant` (`x:COOLANT`), `DMGcutting1` (`x:CUTTING_STATUS`).
- Axes: Linear `X`/`Y`/`Z` → `DMGXact` (POSITION ACTUAL), `DMGXload`; Rotary `B` → `DMGBact` (ANGLE), `DMGBload`;
  Rotary `C5`…`C9` (spindles / turret drives) → `DMGC5speed` (ROTARY_VELOCITY), `DMGC5load`, `DMGC5mode` (ROTARY_MODE),
  `DMGspindleoverride5`, `DMGspindlerotating5` (`x:SPINDLE_ROTATING`).
- Controller: `DMGmode1`, `DMGoperationmode1` (`x:OPERATION_MODE`), `DMGexecution1`, `DMGprogram1`,
  `DMGmainprogram1` (PROGRAM/MAIN), `DMGpart_count1`, `DMGtoolnumber1`, `DMGreset1` (`x:RESET`), `DMGoptionalstop1`,
  `DMGdryrun1` (CONTROLLER_MODE_OVERRIDE), `DMGblockdelete1`, `DMGjogoverride1`, `DMGrapidoverride1`,
  **`DMGlogic1`…`DMGlogic4`** (LOGIC_PROGRAM) and **`DMGmotion1`…`DMGmotion4`** (MOTION_PROGRAM) conditions.
- Path: `DMGpath_feedrate1`, `DMGblock1`, `DMGline1` (LINE_LABEL).
- Deployment there: adapter on the machine at **7878 (SHDR)** → separate cppagent on **5000** **[C: S30]**.
  MachineMetrics says browse to 5000 on the machine **[C: S20]**, so both "agent on MAPPS" and "adapter only" exist **[U which is common]**.

**CELOS** (third party): port 5000; device path = the "MTConnect Agent Machine ID" set in CELOS Machine Data, e.g.
`DMU50-A114`; one agent can host several devices; Siemens backend needs the paid IoT Connectivity package **[C: S38]**.
Schema version and ids for CELOS still unknown **[U]**.

Suggested preset contents (revised) **[design proposal, grounded in S30/S31]**:
- `mori-nhx5000`: ids in the `DMG…` style, Linear X/Y/Z, Rotary B (index table), spindle `C5`, `DMGlogic1`,
  `DMGmotion1` conditions, `x:` extension items, PART_COUNT, TOOL_NUMBER. No door, no FEED_HOLD, no SYSTEM condition.
  Pallet number: not in S31, so leave it out or make optional **[U]**.
- `mori-nlx2500`: Linear X/Z (+Y optional), spindles `C5`/`C6`, turret drive, no chuck state (S31 excludes it).
- Schema 1.3 for "MAPPS" (S31); optional "adapter-only" mode that exposes SHDR on 7878 for clients that bring their
  own agent. Port 5000. 2.x for a "CELOS" option **[U on CELOS content]**.

---

## 5. Conditions and alarms (native codes)

### 5.1 FANUC

- FOCAS reference adapter: walks the `dyn.alarm` bitmask, reads `cnc_rdalmmsg2`, maps alarm type to condition
  **[C: S13]**:

  | FOCAS alarm type | Condition item |
  |---|---|
  | 0 parameter switch (SW) | `logic` |
  | 2 I/O, 7 data I/O | `comms` |
  | 3 foreground P/S, 8 macro, 12 background P/S | `motion` |
  | 4 overtravel (OT) | axis `travel` (else `system`) |
  | 5 overheat (OH) | axis `overheat` (else `system`) |
  | 6 servo (SV) | axis `servo` (else controller `servo`) |
  | 9 spindle (SP) | spindle `servo` |
  | 19 PMC | `logic` |
  | others | `system` |

  Native code = **bare decimal alarm number** (e.g. `500`, not `OT0500`), always FAULT, native severity unused,
  text = FOCAS alarm message **[C: S13]**. Other adapters may format `OT0500` **[U]**.
- Execution from `cnc_statinfo`: run 3/4 → ACTIVE; run 2 (hold) or motion 2 or mstb≠0 → INTERRUPTED (no
  FEED_HOLD); run 0 → STOPPED; else READY. Mode: aut 5/6 → MANUAL, aut 0/3 (MDI, EDIT) → MANUAL_DATA_INPUT,
  else AUTOMATIC. E-stop from path 1 only. Part count from parameter 6711 **[C: S13]**.
- Silex FBR-100AN (third-party FOCAS → MTConnect box) mapping **[C: S32]**; every condition "Store alert number in
  nativeCode, Store error message in HTTP encoding" (so the text is **URL-encoded**, e.g. `OVER%20TRAVEL`):

  | FANUC family | Condition id (path 1) | MTConnect type |
  |---|---|---|
  | operator message | `n.opmessage-` | SYSTEM (Normal / **Warning** / Fault) |
  | PW, DS, IE, SN, EX, non-axis OT, non-axis OH | `n.system-1` | SYSTEM |
  | SV (per axis / spindle) | `n.servo-X_P1`, `n.servo-S1_P1` | ACTUATOR |
  | SV non-axis | `n.servonoaxis-1` | ACTUATOR |
  | OH (per axis) | `n.overheat-X_P1` | TEMPERATURE |
  | OT (per axis) | `n.travel-X_P1` | POSITION |
  | SW, PC (PMC) | `n.logic-1` | LOGIC_PROGRAM |
  | IO, SR | `n.comms-1` | COMMUNICATIONS |
  | PS, MC, BG | `n.motion-1` | MOTION_PROGRAM |

  Alarms only go Unavailable / Normal / Fault; operator messages can be Warning **[C: S32]**. Whether nativeCode there
  is `500` or `OT0500` is not stated **[U]**. A machine-builder add-on (Muratec) shows prefixed codes such as
  `nativeCode=MMB2000` **[C: S32]**, so non-numeric nativeCodes do occur in the field.
- FANUC numbering: older 16i/18i/21i show bare numbers (`410`, `500`); 0i-D/F and 30i add a two-letter family prefix
  to the same number (`SV0410`, `OT0500`, `DS0306`) **[C: S37, third party]**.
- Typical FANUC 0i-F / 31i alarm texts (for realistic data) **[U unless marked]**:
  `PS0010 IMPROPER G-CODE` **[C: S26]**; `OT0500 OVER TRAVEL ( +n )`, `OT0501 OVER TRAVEL ( -n )` (base text
  "OVER TRAVEL" **[C: S37]**, the `( +n )` suffix **[U]**),
  `SV0401 IMPROPER V_READY OFF` (older text "SERVO ALARM VRDY OFF" **[C: S37]**), `SV0410 EXCESS ERROR (STOP)`,
  `SV0411 EXCESS ERROR (MOVING)` (base texts **[C: S37]**), `SV0436 SOFT THERMAL (OVC)` **[C: search snippet, third party]**,
  `SP9001 SSPA:01 MOTOR OVERHEAT` (meaning conflicts between sources), `SP9031`…, `EX1000` PMC external alarms
  (machine-builder: low coolant, low lube, door), `SR` (comms), `DS` (miscellaneous), `IO`. Operator messages
  (#2000–#2999 external) go to `message` **[U]**.

### 5.2 Haas NGC

- Alarm numbers: plain integers like `107 EMERGENCY OFF`; NGC also has dotted formats **[C: Haas alarm-search help snippet]**.
  NGC format rules (Haas alarm-search help, via search snippets): axis alarms put the **axis number before the dot**
  (`1.9930` = X-axis encoder comms); four-digit-plus-suffix such as `9100.018` (non-resettable software error);
  `20000`-series are informational, mostly at power-up, history only **[C: Haas alarm-search snippets]**.
- **`108 SERVO OVERLOAD` confirmed on NGC** as `1.108 X AXIS SERVO OVERLOAD`, `2.108` Y, `3.108` Z, `5.108` A, `6.108` B,
  `7.108` C, `11.108 TA AXIS SERVO OVERLOAD` (tool-changer arm); cause: motor load over 100 % for seconds to minutes
  **[C: S34]**. `107 EMERGENCY OFF` **[C: Haas alarm-search]**.
- Other realistic texts (unconfirmed wording) **[U]**: low lube / low coolant, spindle overheat, door-open-in-run messages,
  tool life expired.
- How Haas carries alarms (from the real probe) **[C: S27]**: one CONDITION `mcond` (SYSTEM, "Any Non Operational
  Condition") on the Controller, plus `aalarms` (EVENT MESSAGE, "List Of All Active Alarms") and `elog` (MESSAGE,
  "Last 10 Events"). Integrations treat `aalarms` as "alarm text or OK" **[C: S28]**. What `mcond` puts in
  `nativeCode` and whether several alarms appear as several Fault entries is unknown **[U — needs a `/current`
  capture during an alarm]**.
- Preset (revised): `mcond` Fault with `nativeCode` = Haas number (`1.108`) and text `X AXIS SERVO OVERLOAD`;
  `aalarms` = `"1.108 X AXIS SERVO OVERLOAD"` (or `OK` when clear) **[design proposal; formats U]**.

### 5.3 Mori Seiki / MAPPS (Mitsubishi)

- MAPPS carries alarms in **`LOGIC_PROGRAM`** (PLC errors) and **`MOTION_PROGRAM`** (NC errors) only; SYSTEM is
  explicitly *not* included **[C: S31]**; the example model has four of each (`DMGlogic1`…`4`, `DMGmotion1`…`4`)
  **[C: S30]**. nativeCode content not documented **[U]**.
- Mitsubishi M700/M70 families **[C: S39 snippets]**: `M01 Operation error` + four-digit number (e.g. `M01 Dog
  overrun 0001`, `Operation error 0035`), servo/spindle `S01`/`S03`/`S04`, parameter `S51`, servo warning `S52`,
  emergency-stop messages `EMG`. Other forms (`M00`, `Y51`, `Z70`, EMG causes `LINE`/`PLC`/`EXIN`) **[U]**. MAPPS/PLC
  operator messages with ladder-defined numbers **[U]**. Native code likely the Mitsubishi code string **[U]**.

### 5.4 Cross-vendor

- Model alarms as Conditions on the component they belong to (axis travel, spindle temperature, coolant system,
  door interlock on Door, tool life on Path or as asset status) plus controller-level `system`/`logic`/`motion`
  **[C: S12, S14 pattern]**.
- E-stop is an `EMERGENCY_STOP` event (`TRIGGERED`/`ARMED`), not a condition **[C: S12, S13]**.

---

## 6. Quirks and fidelity notes

1. **Haas uuid `000` and slash in device name** **[C: S15]**: cppagent routes `/{device}/probe`; a name
   `VF-5/50` cannot be addressed by path **[U]**. Duplicate uuids across containers are fine (separate agents).
2. **Haas no streaming** **[C: S15, reported]**: cppagent always streams. To mimic, place a thin HTTP filter in
   front (Node) that rejects or closes `interval=` requests; or leave cppagent behaviour and note the deviation.
3. **Haas port 8082** and URL with model prefix **[C: S16, S17]**.
4. **Older schema** on real machines vs 2.x cppagent **[U]**: pick `SchemaVersion` per preset; disable Agent
   device for "old agent" presets.
5. **Header `version`** will read `x.y.0.n` from cppagent's own build for 2.x; with `SchemaVersion 1.3` it should
   read 1.3.x **[U, verify]**. A client that branches on version (Kepware) cares **[U]**.
6. **UNAVAILABLE is common on real machines** **[C: S11]**: we should deliberately leave some items UNAVAILABLE
   (e.g. coolant temp, chuck state on a mill) rather than filling everything.
7. **instanceId** changes only on agent restart **[C: S10, S6]**: "agent down" fault = restart cppagent;
   "adapter disconnect" = close SHDR socket (instanceId stays, items go UNAVAILABLE).
8. **FANUC part count** comes from parameter 6711, increments on M02/M30 **[C: S13; M30 behaviour U]**;
   Mitsubishi/MAPPS count depends on M02/M30 count settings **[C: S20]**.
9. **FANUC hold maps to INTERRUPTED** in the reference adapter, not FEED_HOLD **[C: S13]**; newer adapters use
   FEED_HOLD **[U]**. Per-preset execution mapping is worth exposing.
10. `UpcaseDataItemValue` default true may upper-case program comments and messages **[C: S2 default; effect U]**.
11. cppagent emits an Agent device with adapter `CONNECTION_STATUS`, `ADAPTER_URI` (e.g. `shdr://okuma:7878`),
    update rates **[C: S11]**: this leaks "127.0.0.1:7878" to clients; `SuppressIPAddress` helps **[C: S2]**.
12. **The Haas agent is not cppagent** **[C: S27]**: `bufferSize="333"` (cppagent only does 2^n), header
    `version="1.2.0.1.2"`, `sender="NGC"`, extra Description attributes, `<Source>` text on every DataItem, and
    component element names outside the 1.2 schema (`Contourcontrol`, `Linearrotary`, `Pathposition`…). A real 1.2 XSD
    validation of that probe would fail **[U, reasoned]**. cppagent can load custom component names as generic
    components **[U]**, but will still print its own header version and power-of-two buffer. **Recommendation:** serve
    Haas presets from a small Node "Haas-style agent" (probe = static XML copied from S27 shape; current/sample from our
    own ring buffer of 333; no streaming in strict mode), and keep cppagent for FANUC and Mori presets.
13. **Tiny Haas buffer (333)** **[C: S27]**: a client polling `/sample?from=` slower than 333 observations falls out of
    range quickly; this is a realistic fault to keep.
14. **Haas part count and tool are MESSAGE events** (`m30c1`, `toolid`) and spindle speed is the deprecated
    `SPINDLE_SPEED` type **[C: S27]**: clients that look for `PART_COUNT` / `ROTARY_VELOCITY` / `TOOL_NUMBER` by type find
    nothing on a Haas. Good test of client mapping.
15. **MAPPS lacks FEED_HOLD, door, SYSTEM condition and feedrate override** **[C: S31]**; FANUC (reference adapter
    and Silex) reports hold as INTERRUPTED **[C: S13, S32]**.

---

## 7. Assets (CuttingTool)

- `CuttingTool` asset: attributes `assetId`, `toolId`, `serialNumber`, `timestamp`, `deviceUuid`, `manufacturers`;
  children `Description`, `CuttingToolDefinition` (ISO 13399, optional), `CuttingToolLifeCycle` **[C: S23, S11]**.
- `CuttingToolLifeCycle` **[C: S23, S11]**: `CutterStatus/Status` (NEW, AVAILABLE, USED, EXPIRED, BROKEN… **[values U beyond NEW/AVAILABLE/USED]**),
  `ToolLife type="PART_COUNT|MINUTES|WEAR" countDirection="UP|DOWN" limit initial warning` (value = current life),
  `Location type="POT"` (plus overlaps), `ProgramToolNumber`, `ProgramToolGroup`, `ReconditionCount`,
  `ProcessSpindleSpeed`, `ProcessFeedRate`, `ConnectionCodeMachineSide`, `Measurements` (OverallToolLength
  `code="OAL"`, CuttingDiameterMax `DC`, …), `CuttingItems/CuttingItem` with `ItemLife`.
- Example (cppagent test asset) **[C: S23]**:
  `<CuttingTool serialNumber="1" toolId="KSSP300R4SD43L240" assetId="KSSP300R4SD43L240.1" …><CuttingToolLifeCycle><CutterStatus><Status>NEW</Status></CutterStatus><ToolLife type="PART_COUNT" countDirection="DOWN" limit="300">200</ToolLife>…`
- Live demo: the Okuma device publishes 67 CuttingTool assets, e.g. `assetId "123456.2201"`, `deviceUuid "OKUMA.123456"`,
  `ToolLife MINUTES UP value 170` **[C: S11]**. So Okuma's adapter does publish tools.
- Haas: `assetBufferSize="0" assetCount="0"`, tool data only as MESSAGE items **[C: S27]** → no assets.
  FANUC MTConnect Server and MAPPS: no evidence of CuttingTool assets (MAPPS sheet lists only TOOL_NUMBER) **[C: S31; FANUC U, likely not]**.
  FANUC exposes tool id only **[C: S14]**. Recommendation: assets on by default only where realistic
  (configurable per preset), and keep TOOL_NUMBER / TOOL_ASSET_ID events as the main tool signal.
- Asset change notification: devices carry `ASSET_CHANGED`/`ASSET_REMOVED` events and the Agent `ASSET_COUNT` data set **[C: S11]**.

---

## 8. Test clients

- `curl http://host:5000/probe`, `/current`, `/sample?from=N&count=100`, streaming `curl -N "…/sample?interval=1000"` **[standard]**.
- cppagent's own browser view (XSL styles under `/mtconnect/data/styles`) and `/swagger` **[C: S5, S8]**.
- MTConnect.NET HTTP client (C#, MIT; streaming and polling modes) **[C: S21, S22]** — closest to real client behaviour; good conformance target.
- `pymtconnect` (PyPI, Apache-2.0, generated from SysML model, `stream_sample`) **[C: search result]**.
- Node: `@mx-interface/mtconnect-ts`, `mtconnect-ts` (processrobotics) — immature **[C: search result]**; our own test client is simpler.
- Kepware/TOP Server MTConnect Client (commercial; demo mode) — worth a manual test since it is common in plants **[U]**.
- XSD validation: `MTConnectDevices_<v>.xsd`, `MTConnectStreams_<v>.xsd`, `MTConnectAssets_<v>.xsd` from github.com/mtconnect/schema **[C: search result for 1.2 XSD]**.
- Reference comparison: https://demo.mtconnect.org (live cppagent 2.8 with Okuma and Mazak) **[C: S11]**.

---

## 9. Open questions

1. ~~Does cppagent reject unknown query parameters?~~ **Closed: ignored** **[C: S35]**.
2. Exact HTTP status for `OUT_OF_RANGE` / `INVALID_XPATH`: default 400 confirmed in `RestError` **[C: S35]**; the
   throw sites were not read, so a non-default status is still possible (low risk). Verify with curl once running.
3. With `SchemaVersion = 1.3` (or 1.2 for a Haas-on-cppagent fallback), how faithfully does cppagent 2.8 down-level
   probe/streams? Also: does cppagent accept non-standard component elements (`Contourcontrol`) from Devices.xml? Still open.
4. Haas NGC probe: **mostly closed** — full 2020 probe in hand **[C: S27]**, ids re-confirmed on 100.24 **[C: S29]**.
   Still open: (a) a **`/current` capture**, especially `rstat`/`mode` values, `aalarms` text format, `mcond`
   Fault `nativeCode`/text and whether several alarms give several entries, `m30c1` value, `xyzact` format
   (`x y z` space-separated?); (b) whether newer software (100.24+) changed the schema version / header / added a Path;
   (c) ids and types of `machineruntime`, `spindletime`, `*_axis_load`; (d) whether `avail` is ever AVAILABLE.
5. Haas streaming: still only the one unconfirmed report **[C: S15]**; every public integration polls `/current`
   **[C: S28, S29]**. Needs `curl -N "http://<haas>:8082/sample?interval=1000"` on a real machine.
6. MAPPS: item set **closed** by DMG MORI's sheet **[C: S31]**; id style from a plausible vendor file **[C: S30]**.
   Open: a capture from a real MAPPS machine (device name/uuid convention, real ids, whether the agent runs on the
   MAPPS PC at 5000 or only an adapter at 7878). CELOS: device name convention known **[C: S38]**, schema and ids open.
7. Which agent FANUC shops actually run: still open. Known real shapes now: FANUC MTConnect Server (PC) **[C: S14]**,
   mtconnect/adapter reference **[C: S12]**, Silex FBR-100AN **[C: S32]**. FANUC has **no on-control MTConnect agent**
   in any public material **[C: S14, S33; absence of evidence]**; FANUC's newer push is OPC UA.
7a. FANUC MTConnect Server's own Devices.xml (ids, schema version, port, nativeCode as `500` or `OT0500`): not public.
7b. Mitsubishi native MTConnect adapter (M700/M800) data-item list and port: not public; MachineMetrics mentions
    port 683 for its Mitsubishi connection **[C: search snippet, unverified]**.
8. `UpcaseDataItemValue` scope: all values or only controlled vocabularies?
9. Whether the agent marks *all* items UNAVAILABLE on adapter disconnect in 2.8, including Condition, and what happens to
   `Availability` when we never send it (AutoAvailable automatic default).
10. Base image of `mtconnect/agent` (needed if we copy the binary into a Node image instead of layering Node on it).
11. Kepware driver: does it use sample at all, and does it break on 2.x documents with the Agent device?
