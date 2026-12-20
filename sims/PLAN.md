# Equipment simulators: plan

> **2026-12:** history. Each simulator moved to its own repo (`Fuuz-Deployment/factory-sim-*`, its marketplace listing in
> `sources.json`) and back again, converted to TypeScript: every simulator is in `apps/<id>` and builds on the SDK
> (`core`, `@fuuz-sims/sdk`).
> The simulators no longer run in Docker: they run on the user's computer in the fuuz-sim app, each on the host port
> in the table of § 5, and the Fuuz gateway (still in Docker, with the shared MQTT broker) reaches them at
> `host.docker.internal:<host port>`. The containers, compose files and `plant-floor` addresses below are how they ran
> before; `plant-floor` now holds only the gateway (.240–.242) and the broker (.51).

**Status:** plan v2.1, 2026-11-28. Revised after protocol research and a second, deep-search pass
on the values v2 left unconfirmed (each app's `PROTOCOL.md`). Nothing built yet. Awaiting sign-off.

**v2.1 (deep search):** real-device data found for most open values. A real Haas VF-4 `/probe`
(Haas presets now copy it, served by a small Haas-style Node agent instead of cppagent); Logix
5380 / 5580 product codes and a real 1756-L83E identity reply; real S7-1500 / 1200 SZL dumps and
error codes; FANUC 32-bit word order (low word first) from code that talks to a real robot. The
FactoryTalk Optix RA EtherNet/IP, Omron EtherNet/IP and S7 TCP driver docs were read and are now
acceptance targets too.
**Branch:** `claude/plant-sim-modular-plan-f26b31` · **Home:** `sims/`

**What changed since v1:** the research read the source of the real clients (pylogix, pycomm3,
libplctag, nodeS7, S7.Net, PLC4X, MTConnect.NET, Eclipse Tahu, node-opcua…), the specs and
vendor manuals, and corrected the plan where the v1 guesses were wrong:
- **S7:** Snap7 cannot be used. Its identity is a compiled-in S7-315, and it cannot refuse a bad
  slot, cap the PDU size, block reads in STOP or return the PUT/GET-off error. We write our own
  S7comm server.
- **FANUC Modbus:** the real map is fixed by the controller (HMI device option).
  UI/UO are read-only discrete inputs, GI/GO are input registers, registers, positions and alarms
  are holding registers. No FC 23. The v1 map is replaced.
- **PackML:** OPC 30050 uses nested state machines with command methods, not the PackTags names v1
  listed. We model the spec and add a flat mirror for simple clients.
- **MQTT:** the `sparkplug-client` npm package breaks the spec (no `bdSeq` increment, QoS 0 Will),
  so we write a thin edge-node layer. The factory starts with 10 devices.
- **Logix:** clients parse replies at fixed byte offsets and each lists tags differently; the
  server feature set grew (symbol-instance addressing, class 0xAC change counters, controller
  name, wall clock).
- **MTConnect:** Haas NGC's built-in agent on 8082 is confirmed, with Haas-style device naming;
  FANUC is always a PC adapter + agent on 5000; Mori Seiki has a native agent only on MAPPS.

The per-app detail, with sources and every claim marked confirmed or unconfirmed, is in
`sims/apps/<app>/PROTOCOL.md`. This plan keeps only the decisions.

## 1. What we are building

A **family of small simulators**. Each acts like one kind of real equipment, speaks that
equipment's native protocol on its native port, runs in its own Docker container, and has its own
configuration UI on a local port. A client (the Fuuz gateway, Kepware, Ignition, pylogix, UaExpert,
an MTConnect client…) connects as it would to the real device: same addressing, same identity
strings, same error codes, for every feature we cover.

| # | App | Pretends to be | Protocol | Server implementation |
|---|---|---|---|---|
| 1 | `opcua-food-plant` | a dairy and packaging plant | OPC UA + PackML (OPC 30050) | node-opcua |
| 2 | `opcua-mes` | an on-premise MES | OPC UA + ISA-95 Job Control (OPC 10031-4) | node-opcua |
| 3 | `mtconnect-cnc` | FANUC, Haas, Mori Seiki CNCs | MTConnect | cppagent + our SHDR adapter (FANUC, Mori); our Haas-style agent (Haas) |
| 4 | `enip-logix` | ControlLogix 1756-L83E, CompactLogix 5069-L330ER | EtherNet/IP + CIP | **our own** (Node) |
| 5 | `s7-siemens` | S7-1500, S7-1200, S7-300 | S7comm (ISO-on-TCP 102) | **our own** (Node) |
| 6 | `mqtt-factory` | 10 factory devices on a broker | MQTT: Sparkplug B 3.0, JSON UNS, VDA 5050 | Mosquitto + our edge layer on mqtt.js |
| 7 | `modbus-fanuc-robot` | FANUC R-30iB Plus | Modbus TCP | modbus-serial `ServerTCP` |

**The existing `sim/` stays** (recommended, still open in §8). The new core reuses its seeded RNG,
signal behaviors, P-F failure curves and expression compiler. `ecoat/` can become `opcua-ecoat`
later.

## 2. Repo layout and naming

```
sims/
  PLAN.md
  package.json                 npm workspaces: core, ui, apps/*   (Node 22, ESM .mjs, like the rest of the repo)
  docker-compose.yml           `include:`s every app's compose; defines the plant-floor network
  .env.example                 host ports, presets, instance counts
  core/                        @plant-sim/sim-core   (no protocol code)
  ui/                          @plant-sim/sim-ui     (React config UI shell + shared panels)
  apps/<protocol>-<subject>/
    README.md  PROTOCOL.md  ACCEPTANCE.md
    package.json  Dockerfile  docker-compose.yml
    presets/*.json             identity + tag set + alarms + scenarios
    src/main.mjs  src/server/  src/model/
    ui/                        protocol-specific panels (address editor, identity form)
    test/                      npm test, headless, Node 22, independent client libraries
    test/golden/               byte captures from real devices, when we get them (§7)
```

| Thing | Convention | Example |
|---|---|---|
| App folder | `<protocol>-<subject>` | `enip-logix` |
| npm package | `@plant-sim/<app>` | `@plant-sim/s7-siemens` |
| Docker image | `plant-sim/<app>:<version>` | `plant-sim/mtconnect-cnc:0.1.0` |
| Compose service / hostname | `<app-short>-<instance>` | `cnc-haas-vf2`, `logix-l83e`, `s7-1516` |
| Preset id | `<vendor>-<model>[-<role>]` | `fanuc-0i-tf-lathe`, `ab-1756-l83e` |
| Compose project | `plant-sims` | runs beside the existing `plant-sim` stack |

**One version per dependency across the workspace.** node-opcua today is 2.186.15 (`sim/`),
2.153.0 (`ecoat/`) and ^2.134.0 (`collector/`). The sims pin **2.186.15** (proven here) and move
to 2.188 only after checking its stricter AccessRestrictions against companion nodesets over
security None.

## 3. Shared architecture

```
 ┌──────────────── one container per device instance ─────────────────┐
 │  presets/<id>.json ─▶ sim-core                                      │
 │                        ├─ TagStore   (value, quality, timestamp)    │
 │                        ├─ Generators (sine, walk, counter, state…)  │
 │                        ├─ Device model (state machine) per app      │◀── /data/config.json
 │                        ├─ Faults + alarms + scenarios               │
 │                        └─ Scheduler (device rate, per-tag rates)    │
 │          ┌───────────────────┴───────────────┐                      │
 │   protocol server (native port)       control API + UI (:70xx)     │
 └──────────────┬───────────────────────────────────┬──────────────────┘
        client (Fuuz gateway, Kepware…)        browser
```

### 3.1 sim-core
- **Tag model:** `id`, `name`, `description`, `dataType` (bool, int8–64, uint8–64, float32/64,
  string, datetime, arrays, structs), `unit`, `range`, `writable`, `updateMs` (falls back to the
  device rate), `generator`, `alarms`, and a protocol `address` block each app validates.
- **Generators:** constant, sine, ramp, random walk, counter with rollover, step sequence, noise,
  expression (`contracts/lib/expr.mjs`), follow-with-lag, state-driven (value depends on the device
  model's state).
- **Device model hook:** a small state machine per app (CNC execution, PackML, Logix run/program,
  S7 RUN/STOP, robot UOP, MES job states).
- **Faults:** tag (stuck, drift, spike, noise burst, flatline, out of range, bad / uncertain
  quality, NaN) and device (power off, accept-then-drop, refuse connections, latency / jitter,
  intermittent disconnects, protocol error replies, controller not running). Manual, scheduled, or
  random with an MTBF. Each app maps them to what a real device shows (§4).
- **Alarms:** limit alarms per tag (hi-hi … lo-lo, deviation, deadband), a discrete catalog per
  device, manual raise / clear / ack, mapped to the protocol's native form.
- **Scenarios:** timed scripts of faults and alarms, one click to run.
- **Live edits are protocol events.** Adding, renaming or deleting a tag, or renaming the device,
  tells the protocol server, which does what the real device would: Sparkplug rebirth, Logix
  change counters bump (class 0xAC), OPC UA nodes added / removed with model-change events,
  MTConnect agent reload (new `instanceId`).
- **Persistence:** `/data/config.json` on a volume; reset to preset; JSON export / import, tags
  also CSV.
- **Seeded RNG** so test runs repeat.

### 3.2 Control API (identical on every app)
`GET/PUT /api/device` · `GET/POST/PUT/DELETE /api/tags` · `POST /api/tags/:id/write` ·
`GET/POST/DELETE /api/faults` · `GET/POST /api/alarms` · `POST /api/scenarios/:id/run` ·
`GET /api/clients` · `GET /api/log` (decoded protocol trace) · `POST /api/config/reset|import` ·
`GET /api/config/export` · `WS /ws` (live values, alarms, client events). Documented in
`sims/core/API.md`. A fleet page over all sims is easy later because the shape is shared.

### 3.3 Configuration UI (one build per app, same look as `ui/`)

| Panel | What the user can do |
|---|---|
| **Device** | rename (changes the identity the protocol reports, §4), description, run / stop / power off, mode, time acceleration, endpoints to copy |
| **Tags** | live table with sparklines; add, edit, clone, delete; generator, range, noise, writable; per-tag rate; CSV/JSON import; manual write |
| **Rates** | device update frequency, per-group rates, publish interval (MQTT), sample interval (MTConnect) |
| **Faults** | tag and device faults with magnitude and duration; random faults with MTBF |
| **Alarms** | the device's native alarm catalog with Raise / Clear / Ack; active list; history |
| **Scenarios** | run, stop, edit |
| **Clients** | connected clients and sessions, request rate, last error; kick a client |
| **Log** | decoded protocol trace for debugging a client |
| **Config** | save, export, import, reset to preset |

## 4. The seven simulators

### 4.1 `opcua-food-plant`: OPC UA, dairy and packaging plant
Detail: [apps/opcua-food-plant/PROTOCOL.md](https://github.com/Fuuz-Deployment/factory-sim-opc-ua-food-plant/blob/v1.4.2/PROTOCOL.md) (also holds the
OPC UA client notes shared with the MES).
- **Server:** node-opcua, PackML nodeset loaded from node-opcua's bundled nodesets (no download).
  Security None + Basic256Sha256, anonymous + username. **Session and subscription limits copied
  from `sim/`** (node-opcua defaults to 10 sessions; the Fuuz gateway opens one session per data
  point). Advertise every hostname a client may use (as `sim/` does with `OPCUA_ALT_HOSTS`).
- **Two faces on every machine:**
  - **Spec face:** OPC 30050 PackML: the `BaseStateMachine › MachineState › ExecuteState`
    nested state machines with their command methods (Start, Stop, Hold, Unhold, Suspend,
    Unsuspend, Abort, Clear, Reset), `PackMLCountDataType[]` counts, stop reason, unit mode.
  - **Flat mirror** for clients that do not handle methods, structures or A&C (Ignition does not
    consume external A&C; Kepware rejects unsupported types): `StateCurrent` as the ISA-TR88
    number, `UnitModeCurrent`, `ProdProcessedCount`, `ProdDefectiveCount`, `StopReason`, a
    writable `CommandRequest`, and every alarm as plain variables (`Active`, `Acked`,
    `Severity`, `Message`).
- **Alarms & Conditions:** ExclusiveLimitAlarm / OffNormalAlarm with acknowledge, confirm and
  ConditionRefresh, on the area objects; mirrored as above.
- **Preset (≈180 tags):** raw milk silos, **HTST pasteurizer** (hold-tube temp with the legal
  72 °C / 15 s minimum, flow, flow divert valve and its logic, regen temps, recorder-controller),
  separator, homogenizer, batch tanks, **CIP skid** (pre-rinse / caustic / rinse / acid / final
  rinse with conductivity, temp, flow, return temp), filler + capper (PackML), checkweigher,
  metal detector, case packer, palletizer, cold storage, ammonia refrigeration, boiler. Equipment
  codes from the MES hierarchy by default (§8).
- **Native alarms:** pasteurization below minimum → divert (food-safety CCP), CIP conductivity
  low, metal detector reject / failed verification test, checkweigher under-weight run, filler jam
  (PackML Held / Aborted), cold room high temperature.
- **Open:** add a Weihenstephan Standards (OPC 40600) face for the filler line? It is a real
  food / beverage interface standard and node-opcua bundles it. (§8)
- **Tests:** node-opcua client (browse, read, subscribe, A&C, methods, writes) and **asyncua**
  (Python) as the independent client; UaExpert by hand.

### 4.2 `opcua-mes`: OPC UA, on-premise MES
Detail: [apps/opcua-mes/PROTOCOL.md](https://github.com/Fuuz-Deployment/factory-sim-opc-ua-mes/blob/v1.4.2/PROTOCOL.md).
- **Server:** node-opcua with the bundled ISA-95 Job Control V2 nodeset, laid out as Machinery
  Job Management (`JobManagement` › `JobOrderControl` + `JobOrderResults`).
- **Methods:** Store, StoreAndStart, Start, Update, Stop, Cancel, Clear, Pause, Resume, Abort,
  RevokeStart. **ReturnStatus is the spec's UInt64 bitmap** (bit 0 OK, 1 unknown job id, 3 invalid
  state, 4 cannot accept, 32 invalid request …). Clear and Cancel are mandatory for the receiver.
- **State machine:** jobs move NotAllowedToStart → AllowedToStart → Running → Ended / Aborted;
  **the server itself** moves AllowedToStart → Running when it starts a job (no method does that).
  `JobOrderList` is bounded by `MaxDownloadableJobOrders`.
- **Events:** a concrete subtype of the abstract `ISA95JobOrderStatusEventType` on each state
  change, plus production reports.
- **Variable dispatch path** for clients that cannot call methods with structure arguments: a
  writable request block (job id, item, quantity, work center, command) and a response block, like
  `sim/`'s `PLC/Cmd/Request`. Every job is also mirrored as plain variables.
- **Behavior and preset (≈120 tags + methods):** 4 work centers, a rolling schedule of 20 job
  orders that run, count good and scrap, log downtime, build lot genealogy and quality results;
  operators on shift; OEE inputs. The UI can create, release and cancel jobs.
- **Faults:** job rejected (spec codes), material shortage, "database offline" (variables go
  `BadResourceUnavailable`), slow method responses.
- **Tests:** asyncua and node-opcua clients: every method with valid and invalid arguments,
  events, the variable dispatch path.

### 4.3 `mtconnect-cnc`: MTConnect CNCs
Detail: [apps/mtconnect-cnc/PROTOCOL.md](https://github.com/Fuuz-Deployment/factory-sim-mtconnect-cncs/blob/v1.3.2/PROTOCOL.md).
- **Design, two agent back ends behind one adapter model:**
  - **FANUC and Mori presets:** the official MTConnect C++ agent (`mtconnect/agent:2.8.0.6`,
    Apache-2.0) copied into our image, serving probe / current / sample / assets with real
    sequences, buffer and streaming; our Node adapter feeds it SHDR. This matches the field: FANUC
    is always a PC adapter + agent (no agent runs on the control), and MAPPS uses an agent.
  - **Haas presets:** a small Node agent that reproduces the Haas NGC built-in agent, because
    cppagent cannot: schema 1.2, header `sender="NGC"` and `version="1.2.0.1.2"`,
    `bufferSize="333"`, device `dev1` / name = model / uuid `000`, Haas's own component element
    names (`Contourcontrol`, `Linearrotary`, `Pathposition`), and Haas's data item ids (`rstat`,
    `mode`, `ncprog`, `mcond` as the only condition, `aalarms`, `m30c1` part count as a MESSAGE,
    `sspeed`, `xyzact`). Copied from a real VF-4 `/probe` (MTConnect.NET discussion #43), matched by
    two other public projects.
  - One container per machine (adapter + agent + UI).
- **Per-preset agent settings:** `SchemaVersion` (2.x FANUC, 1.3 MAPPS per DMG MORI's own
  data-item sheet, 1.2 Haas), `DisableAgentDevice` for older agents, port, URL prefix, assets on or
  off (off by default: only Okuma is publicly shown publishing CuttingTool assets), and an
  execution-state mapping per vendor (e.g. FANUC feed hold → `INTERRUPTED`). MAPPS presets expose
  alarms only through logic and motion conditions, with no door, chuck or feed-hold items, as DMG
  MORI's sheet lists.
- **Presets:**

  | Preset | Machine | Port / URL | Default instance |
  |---|---|---|---|
  | `fanuc-0i-tf-lathe` | FANUC 0i-TF Plus 2-axis lathe (FOCAS adapter + agent, as in the field) | 5000 | yes |
  | `fanuc-robodrill-31i` | FANUC Robodrill vertical drill / tap center | 5000 | |
  | `haas-vf2-ngc` | Haas VF-2 vertical mill, NGC built-in agent | **8082**, `/<model>/probe` | yes |
  | `haas-st20-ngc` | Haas ST-20 lathe, NGC | 8082 | yes |
  | `mori-nhx5000` | Mori Seiki NHX 5000 horizontal mill, MAPPS (Mitsubishi) agent | 5000 | yes |
  | `mori-nlx2500` | Mori Seiki NLX 2500 lathe, MAPPS | 5000 | |

  Haas presets follow the real probe: no Path, no per-axis Linear components, no Door. Haas alarms
  read like `1.108 X AXIS SERVO OVERLOAD` (the number before the dot is the axis). An optional
  "no streaming" mode makes clients poll (one unconfirmed field report says Haas does not stream).
- **Data items (~40–70 per machine):** Availability, EmergencyStop, Execution, ControllerMode,
  Program, Block, Line, PartCount, overrides, axis positions and loads, spindle speed / load /
  temperature, coolant, door, tool number, pallet (horizontal), chuck (lathe), Conditions with
  vendor native codes (FANUC: bare alarm number, as the FOCAS reference adapter does).
- **Faults, defined as a client sees them:** *adapter disconnect* → items go `UNAVAILABLE`
  (a machine turned off); *agent restart* → new `instanceId` (clients must re-probe); E-stop, feed
  hold, stale data.
- **Tests:** XSD validation of probe and current; **MTConnect.NET** client (probe → current →
  streamed sample, `instanceId` change handling, polling fallback); compare structure against the
  public demo agent.

### 4.4 `enip-logix`: Allen-Bradley ControlLogix and CompactLogix
Detail: [apps/enip-logix/PROTOCOL.md](https://github.com/Fuuz-Deployment/factory-sim-controllogix-ethernet-ip/blob/v1.4.2/PROTOCOL.md) (byte-level).
- **Our own Node server.** libplctag's `ab_server` and cpppo are test-grade with fixed tags.
- **Reply format is strict:** clients parse at fixed offsets (pylogix, pycomm3), so replies carry
  exactly the standard two CPF items and echo the sender context and the connected sequence count.
- **Encapsulation:** ListIdentity (TCP and UDP 44818, with a configurable advertised IP for Docker),
  ListServices, RegisterSession, UnRegisterSession, SendRRData, SendUnitData.
- **Connection Manager:** Large Forward Open first (clients ask for ~4000 bytes), fall back to
  Forward Open (500–508), and answer an oversized request with the `0x01 / 0x0109` error carrying
  the supported size (libplctag retries with it). Forward Close; Unconnected Send; **requests
  accepted both wrapped in Unconnected Send and bare**; route path checked against the slot. An **empty slot** answers 0x01 / ext 0x0204
  after a delay (as a real L83E does); a slot **past the chassis size** answers 0x01 / ext 0x0312;
  the Unconnected Send error reply ends with the remaining path size and a reserved byte.
- **Services:** Read Tag 0x4C, Read Fragmented 0x52, Write 0x4D, Write Fragmented 0x53,
  **Read-Modify-Write 0x4E** (how clients write `Tag.3` and BOOL arrays; they never send bit
  segments), Multiple Service Packet 0x0A, on symbolic paths **and on symbol-instance paths**
  (`20 6B 25 00 <inst>`, used by Ignition and pycomm3 on v21+ firmware).
- **Tag listing (0x6B / 0x55):** answer whatever attribute set is asked for, in the order asked
  (pylogix 1,2,8; libplctag 2,7,8,1; pycomm3 1,2,3,5,6,8,10), with paging by instance id. The list
  includes realistic system entries (`Program:`, `Task:`, `Map:`, `__` names, system bit 12).
- **Templates (0x6C):** attributes 1, 2, 3 (as a 2-byte value; pylogix needs this), 4, 5 and Read
  Template. Template names are `Name;n` plus 2 ASCII characters per member (e.g. `my_UDT;nHAEA`);
  reads past the end return filler bytes, not an error (pycomm3 relies on it).
- **Change detection (class 0xAC):** attributes 1, 2, 3, 4, 10, which Ignition polls to decide when
  to rebrowse; bumped by tag edits in the UI.
- **Controller:** name via class 0x64 (pycomm3 reads it; the UI's device name), wall clock 0x8B,
  Identity: vendor 1, device type 14. **Product codes (confirmed from Logix Designer v38 exports):**
  1756-L81E…L85E = 164…168; 5069-L306ER 196, L310ER 216, L320ER 217, L330ER 218, L340ER 219,
  L350ERM 195, L380ERM 228; 1769-L30ER 106, L33ER 107, L36ERM 108. A real 1756-L83E answers
  `1756-L83E/B`, revision 33.11, status 0x3170, ListIdentity state 3. Status bits 4–7 give the mode
  (5 faulted, 6 run, 7 program), bits 8–11 fault flags, 12–13 keyswitch, 14–15 changing mode /
  debug. External access attribute: 0 read/write, 2 read only, 3 none.
- **Types:** BOOL, SINT, INT, DINT, LINT, REAL, LREAL, Logix STRING, arrays, BOOL arrays, UDTs,
  program-scoped tags.
- **Presets:** `ab-1756-l83e` (slot 0, 10-slot chassis) and `ab-5069-l330er`. A packaging-line
  program: `Line`, motor and recipe UDTs, analog arrays, `HMI_` command bits, `Alarm[64]` +
  `AlarmCode`, program-scoped tags. ~150 tags.
- **Faults:** major fault (Identity status), PROGRAM mode (values freeze, **writes still
  accepted**, as on a real controller), connection limit (Forward Open rejected), dropped
  connections, slow replies, wrong slot.
- **Optional Omron NJ/NX persona (cheap, §8):** same CIP server with vendor 47, device type 0x0C
  and Omron type codes (STRING 0xD0 …). The FactoryTalk Optix Omron driver imports tags offline and
  caps messages at 504 bytes, so it needs no tag browsing.
- **Tests:** **pycomm3** (strictest parser), **pylogix**, **libplctag**, `st-ethernet-ip`: read,
  write, fragmented read, RMW bit write, UDT read, full tag list, wrong slot, ListIdentity. Plus
  the FactoryTalk Optix RA driver, whose only connection setting is a route (`IP\Backplane\Slot`)
  and whose controller-status values come straight from the Identity object.

### 4.5 `s7-siemens`: Siemens S7comm
Detail: [apps/s7-siemens/PROTOCOL.md](https://github.com/Fuuz-Deployment/factory-sim-siemens-s7-opc-ua/blob/v1.2.2/PROTOCOL.md).
- **Our own S7comm server in plain Node** (~1–2k lines + tests). Snap7, python-snap7 3.x and
  Wireshark's dissector are the references and test oracles. Snap7 is rejected because its identity
  is a compiled-in CPU 315-2 PN/DP ("SNAP7-SERVER", which PLC4X would treat as an S7-300 for every
  preset), it accepts any TSAP and any PDU size up to 4096, keeps answering reads in STOP, cannot
  return the PUT/GET-off error, and node-snap7 has native-build problems on Node 22.
- **Coverage:** TPKT / COTP connect with **TSAP checks** (PG, OP and S7-basic connection types,
  as S7.Net uses), Setup Communication with **per-preset PDU size** (clients ask 480, 960 or
  1024; the CPU answers with its own cap) and parallel jobs (nodeS7 and PLC4X send several at
  once), Read Var / Write Var on DB, M, I, Q (and T, C on the 300 only), multi-item requests,
  **SZL reads with fragmented replies** (0x0011, 0x001C, 0x0424, 0x0131 … with records in the
  order the Snap7 client and nmap expect), CPU state.
- **Per-preset behavior:**

  | Preset | Rack / slot | Notes |
  |---|---|---|
  | `siemens-1516-3pn` | 0 / 0 or 1 | PUT/GET must be enabled; non-optimized DBs only; refuses T/C, clock, run/stop control; SZL 0x0011 sends all **5 records** as a real 1500 does (module, hardware, firmware e.g. V2.9.2, memory card, boot loader); 0x001C AS name like `S71500/ET200MP station_1`, copyright `Original Siemens Equipment`, serial `S V-…` |
  | `siemens-1215c` | 0 / 0 or 1 | as above; SZL 0x0011 sends 3 records with the order number in each; firmware e.g. V4.6.0; PDU **240 or 480** (configurable: FW ≤ 3 negotiates 240) |
  | `siemens-315-2dp` | 0 / 2 | T/C areas, classic behavior |

  Order numbers use the real format `"6ES7 516-3FN02-0AB0 "` (space after 6ES7, one trailing
  space). Peripheral area (PE / PA) and the LTIME, LTOD and ULINT types are supported, since the
  FactoryTalk Optix S7 TCP driver uses them.

- **Faults as the client sees them:** PUT/GET off → header error 0x81/0x04 on every read
  (confirmed on a 1511F); write to a write-protected DB → item code 0x03, no header error
  (confirmed on a 1214C); missing DB → item code 0x0A (confirmed on a 1500); optimized DB → access
  error (code unconfirmed); CPU STOP (state in SZL 0x0424, values freeze); wrong rack / slot
  refused; max connections; drops. The Optix S7 TCP driver defaults to an OP connection and
  **slot 2**, so an Optix user with default settings hits the wrong-slot path against a 1200 / 1500;
  it also caps jobs at 243 bytes, which must work against a 240-byte PDU.
- **Out of scope:** S7comm-Plus (proprietary, integrity-protected); only the symbolic-access
  drivers use it (Kepware S7 Plus, Ignition 8.3 Enhanced). Optional extra later: an S7-1500-style
  OPC UA face (`ns=3;s="DB"."Tag"`).
- **Types:** BOOL, BYTE, WORD, DWORD, INT, DINT, REAL, LREAL, STRING[n], WSTRING, DTL,
  DATE_AND_TIME, S5TIME (all big-endian).
- **Tests:** **nodeS7**, **python-snap7 3.x** client, **S7.Net**, **PLC4X**, **nmap s7-info**:
  read / write each type, multi-var, SZL identity, STOP, PUT/GET off, wrong slot.

### 4.6 `mqtt-factory`: MQTT simulation factory
Detail: [apps/mqtt-factory/PROTOCOL.md](https://github.com/Fuuz-Deployment/factory-sim-mqtt-factory/blob/v1.4.2/PROTOCOL.md).
- **Containers:** `eclipse-mosquitto:2.1.4-alpine` (1883, 8883 TLS, 9001 websockets; anonymous or
  password) and the factory publisher + UI. An external broker URL can replace Mosquitto.
- **Default factory: 10 devices, ~10 metrics each, every value published every 10 s** (all
  adjustable in the UI):
  4 injection molding machines (EUROMAP 77 vocabulary; one Sparkplug template + one DataSet
  metric), 2 assembly cells, 2 AGVs, 1 air compressor, 1 energy meter. More devices from templates
  (environment sensors, more meters) in the UI.
- **Payload style per device:**
  - **Sparkplug B 3.0** (our own thin edge-node layer on mqtt.js 5 + protobufjs with the vendored
    Tahu `sparkplug_b.proto`): NDEATH Will at QoS 1 not retained carrying `bdSeq`; `bdSeq`
    **persisted** and incremented per connect (wraps at 255), kept on rebirth; NBIRTH `seq` 0 with
    `Node Control/Rebirth`; one `seq` counter for births and data; QoS 0 not retained; DCMD writes;
    optional Primary Host ID gating on the 3.0 `spBv1.0/STATE/<host>` JSON message, with an
    optional 2.2 STATE listener; timestamps stay real UTC under time acceleration. **One DDATA per
    device every 10 s carrying its ~10 metrics.**
  - **UNS JSON:** ISA-95 topics `acme/detroit/<area>/<line>/<cell>/<metric>`, retained, payload
    shape a per-device preset (default `{value, timestamp, quality, unit}`), a `/cmd` topic for
    writes, a retained status topic as the Last Will. **One message per topic every 10 s**
    (~100 per 10 s for the factory).
  - **VDA 5050 2.1** for the AGVs (state, connection, visualization topics), the real MQTT
    standard AGVs use.
- **Faults:** edge node offline (NDEATH), session takeover, half-open connection, ignored rebirth,
  `seq` gap or reorder, malformed payload, historical burst, stale data, broker disconnect and
  reconnect storm, retained flood.
- **Tests:** in-process `aedes` broker for `npm test`; mqtt.js consumer decoding with Tahu's
  schema; birth / death / rebirth order and `bdSeq` rules; UNS retained values; writes round-trip.
  Wave 3: the Sparkplug TCK (HiveMQ CE + extension) and Ignition MQTT Engine.

### 4.7 `modbus-fanuc-robot`: FANUC R-30iB Plus over Modbus TCP
Detail: [apps/modbus-fanuc-robot/PROTOCOL.md](https://github.com/Fuuz-Deployment/factory-sim-fanuc-robot-modbus-tcp/blob/v1.4.2/PROTOCOL.md).
- **Real device:** the Modbus TCP server in the R-30iB "HMI device" function (option R800,
  `$SNPX_PARAM.$NUM_MODBUS` > 0, port 502). Function codes **1, 2, 3, 4, 5, 6, 15, 16 only**;
  anything else (FC 23 included) gets exception 01.
- **Map (FANUC fixed tables; 0-based wire address):**

  | Table | Contents |
  |---|---|
  | Discrete inputs (FC 2, read-only) | DI 0+, RI 10000+, **UI 20000+**, **UO 21000+**, SI 22000+, SO 23000+ |
  | Coils (FC 1/5/15) | DO 0+, RO 10000+, flags F 20000+ |
  | Input registers (FC 4, read-only) | GI 0+, GO 1000+, AI 2000+, AO 3000+ |
  | Holding registers (FC 3/6/16) | 0–16383 as assigned by `$SNPX_ASG`: R[] as int16 and float32, current position (50-word record), PR[1] home, `PRG[1]` program status (18 words), `ALM[1]` active alarm (100 words), alarm history, override % |

- **Driving the robot:** a client cannot write UI over Modbus on a real controller, not even
  through `$SNPX_ASG` (confirmed). Integrators assign UI to flags or to memory I/O, and the preset
  offers both: `uopSource: "flags"` (default: coils F[1..18] at 20000+ drive UI[1..18]),
  `"dout"` (DO coils drive UI, the Rack 0 memory-I/O setup), or `"none"` (monitoring only). Minimum
  pulse width configurable (default 0, real cells use 200–250 ms). The standard UOP handshake works:
  CMDENBL conditions, ENBL, RESET, START / PNS strobe, HOLD, IMSTP.
- **Behavior:** a pick-and-place cycle driving positions, PROGRUN, R[1] cycle count, R[2] cycle
  time, R[3]/R[4] good / rejected parts.
- **Alarms:** readable over Modbus through the 100-word `ALM[]` record (layout confirmed):
  facility id (SRVO 11, INTP 12, SYST 24 confirmed; MOTN 15, PRIO 13, HOST 67 … from manual
  snippets), number, severity (WARN 0, STOP.G 38, SERVO 54 …), date / time, message; plus UO FAULT.
  `PRG[]` status 0 aborted, 1 paused, 2 running. Catalog of SRVO / MOTN / INTP / SYST alarms with
  real texts (e.g. SRVO-001 operator panel E-stop, SRVO-050 collision detect, MOTN-017 limit
  error). Every Modbus exception the sim sends also posts **PRIO-490 "Modbus TCP Server Error"**
  (warning) on the robot, as the real controller does.
- **32-bit values: low word first (CDAB), big-endian within each word** (confirmed from code
  talking to a real robot; Kepware's default matches, Ignition needs "Reverse Word Order").
  Strings put the first character in the high byte.
- **Connections:** `numModbus` default 2 (the field setting), closing the oldest when full (as the
  R-30iA did). Unit id: unit 1 is known to work; the policy for others stays configurable.
- **Tests:** modbus-serial client, pymodbus, mbpoll: every function code, exception 01 for FC 23,
  word order, UOP handshake.

## 5. Docker and networking (history: the host port column is what the simulators use now)

- **One container per device instance.** MQTT adds the broker; the CNC image bundles cppagent.
- **A shared `plant-floor` network** (bridge `172.30.0.0/24`, static IPs). Each device listens on
  its real port at its own IP, like an OT subnet. The Fuuz gateway (`docker/`) joins this network.
  This matters: S7 is always 102, and many Logix clients assume 44818.
- **Host access:** each instance is also published on a unique host port (Docker Desktop does not
  route to container IPs). UI ports are always published.
- `sims/docker-compose.yml` uses `include:` for all apps; each app's compose also runs alone.
  Instance counts and presets come from `.env`.

| Instance (default) | IP | Native port | Host port | UI |
|---|---|---|---|---|
| food-plant | 172.30.0.11 | 4840 | 4841 | 7011 |
| mes | 172.30.0.12 | 4840 | 4842 | 7012 |
| cnc-fanuc-lathe | 172.30.0.21 | 5000 | 5021 | 7021 |
| cnc-haas-vf2 | 172.30.0.22 | 8082 | 5022 | 7022 |
| cnc-haas-st20 | 172.30.0.23 | 8082 | 5023 | 7023 |
| cnc-mori-nhx5000 | 172.30.0.24 | 5000 | 5024 | 7024 |
| logix-l83e | 172.30.0.31 | 44818 tcp/udp | 44818 | 7031 |
| logix-l330er | 172.30.0.32 | 44818 tcp/udp | 44819 | 7032 |
| s7-1516 | 172.30.0.41 | 102 | 102 | 7041 |
| s7-1215c | 172.30.0.42 | 102 | 10242 | 7042 |
| mqtt-broker | 172.30.0.51 | 1883 / 8883 / 9001 | same | — |
| mqtt-factory (10 devices) | 172.30.0.52 | — | — | 7051 |
| robot-r30ib | 172.30.0.61 | 502 | 5502 | 7061 |
| energy-msb1 (Link150 + 4 × PM5560, `apps/modbus-energy`) | 172.30.0.65 | 502 | 5565 | 7065 |
| drive-l3-filler (ACS880 + FENA-21, `apps/modbus-energy`) | 172.30.0.66 | 502 | 5566 | 7066 |
| i3x-line3 (i3X 1.0, `apps/i3x-packaging`) | 172.30.0.71 | 8000 | 8071 | 7071 |
| ai-datacenter (`apps/ai-datacenter`) | 172.30.0.81 | 502 · 9400 · 9090 · 80 · 6820 | 5581 · 9481 · 9491 · 8481 · 6881 | 7081 |
| aerospace (`apps/opcua-aerospace`) | 172.30.0.91 | 4840 | 4891 | 7091 |
| enip-cheese (`apps/enip-cheese`, ControlLogix L85E) | 172.30.0.92 | 44818 tcp/udp | 44892 (tcp) | 7092 |
| modbus-distillery (`apps/modbus-distillery`) | 172.30.0.93 | 502 | 5593 | 7093 |
| mqtt-auto-plant publisher (`apps/mqtt-auto-plant`) | 172.30.0.94 | — | — | 7094 |
| auto-broker (Mosquitto for the auto plant) | 172.30.0.95 | 1883 | 1885 | — |
| bms-building (`apps/bms-building`, building automation controller) | 172.30.0.111 | 502 · 4840 | 5611 · 4911 | 7111 |
| sap-ecc (SAP ECC 6.0, classic RFC + BAPI / RFC over HTTP, `apps/sap-ecc`) | 172.30.0.121 | 3300 · 8000 | 3321 · 8121 | 7121 |

No clash with the existing stack (4850–4853, 4860, 5700–5750, 8085, 9000, 8812).

## 6. Build order

**Wave 0 done (2026-11-28):** `sims/core`, `sims/ui`, `apps/_template` (a working app with a toy
TCP protocol), workspace, Dockerfile pattern, root compose with the plant-floor network,
`tools/new-app.mjs`. 34 tests pass (core engine and API, template end to end over TCP, UI smoke);
the UI was checked by hand in a browser; the template image builds and runs. One change from §2:
the UI is **one build for every app**, with the app's address and identity fields described in
`/api/meta`, so apps have no `ui/` folder unless they later need a custom panel.

**Wave 1 done (2026-11-28):** `opcua-food-plant` (dairy, 173 tags, PackML ×4 with flat
mirrors, A&C + mirrored alarms, 7 scenarios), `opcua-mes` (ISA-95 Job Control V2 in the Machinery
Job Management layout, MES engine on 4 work centers, variable dispatch path), `modbus-fanuc-robot`
(own Modbus TCP server on FANUC's fixed tables and an editable `$SNPX_ASG`, UOP handshake,
pick-and-place, ALM[]/PRG[] records, PRIO-490), `mqtt-factory` (10 devices × 10–12 metrics every
10 s; Sparkplug B 3.0 edge node, UNS JSON, VDA 5050 2.1; Mosquitto 2.1.4). Core gained app
settings (`/api/settings`, the Device page's Protocol settings card) and an array-tag fix.
91 tests pass across the workspace (2 skipped: Python clients not installed); all images build
and start healthy with their protocol ports open. **Not yet verified:** any Fuuz gateway driver,
UaExpert, Kepware, Ignition, the Sparkplug TCK, Mosquitto `--test-config`, and a full
`docker compose up` of the stack. Follow-ups found: app-defined actions/forms in the UI (MES job
creation is a JSON write today), ExclusiveLimit/OffNormal alarm types and model-change events in
the food plant, MQTT half-open / data-before-birth / unknown-alias faults.

**Wave 2 done (2026-11-28):** `mtconnect-cnc` (six presets; cppagent 2.8.0.6 in the image behind
our SHDR adapter for FANUC and Mori, our Haas-style Node agent copying the real VF-4 probe for
Haas; four compose instances), `s7-siemens` (own S7comm server: TSAP / slot checks, per-preset PDU,
SZL identity in the real record layout with fragmentation, PUT/GET-off 0x8104, STOP, 27 types;
1516 / 1215C / 315 presets), `enip-logix` (own EtherNet/IP + CIP Logix server: Large / standard
Forward Open with fallback, symbolic and instance paths, RMW bits, tag listing and templates, 0xAC
change counters, wrong-slot codes; L83E and L330ER presets). Core gained `settings` scenario steps
and passes the other tags and settings to `validateAddress`. A test-only Python venv
(`sims/.venv-test`: pylogix, pycomm3, python-snap7, asyncua, pymodbus) now runs every independent
client: **168 tests pass, none skipped**. All wave 2 images build; from outside the containers,
python-snap7 reads the 1516's identity and RUN state, pycomm3 reads `1756-L83E/B` rev 33.11 and
the tag list, and both MTConnect back ends serve their probes. **Not yet verified:** Fuuz gateway
drivers, Kepware / Ignition / Optix, libplctag, MTConnect.NET, PLC4X / S7.Net / nmap, and a full
`docker compose up`. Not built: CuttingTool assets, multi-dimensional Logix arrays and BOOL arrays
in UDTs, the Omron persona (§8 decision 7).

**Stack test (2026-11-28):** `docker compose up -d --build` in sims/ starts all 14 containers on
`plant-floor`; every app reports healthy. `tools/probe-stack.py` (venv) reads every device through
its host port with an independent client and passes 13 / 13 (asyncua ×2, python-snap7 ×2, pycomm3
and pylogix ×2, pymodbus, HTTP ×4); MQTT carries ~100 UNS messages and 10 Sparkplug DDATA per
10 s. The Fuuz gateway (`plant-sim-gateway-1`) was attached to `plant-floor` (172.30.0.2) and
reaches all 12 device endpoints at their native ports. **Its installed drivers:** opcuaClient
(node-opcua), ethernetIpPlc (built on **st-ethernet-ip**, the library enip-logix is tested with),
modbusTCP, mqttClient, mqttSparkplugB (Tahu client). **No S7 and no MTConnect driver** is installed,
so s7-siemens and mtconnect-cnc cannot be gateway-tested until such drivers exist. Next: Fuuz device
connections and subscriptions for the five supported apps (tenant writes; needs approval).

**Gateway acceptance (2026-11-28):** with your approval, 5 devices, 5 gateway links and 39
subscriptions were created in the mesIsa95 tenant through its API Explorer, from
`tools/fuuz-wire.mjs --emit` (every mutation schema-checked first; every subscription came back
with a topic). Results from the sims' side: **food plant** 11 OPC UA sessions (one per point),
~5 req/s; **MES** subscribed to all 12 nodes, ~3.5 req/s; **Logix L83E** read by the Fuuz
ethernetIpPlc driver at 1 req/s; **MQTT** factory consumed by the Fuuz mqttClient. **Robot (Modbus):**
the Fuuz modbusTCP driver connects only when the gateway initializes the device and **does not
reconnect after the device drops** (a sim restart left it failing every scan with "Modbus client is
disconnected" while its status check still reported OK; toggling the device inactive/active did not
recover it). Recovery needs a gateway restart: after `docker restart plant-sim-gateway-1` (and `netctl`, which shares its network namespace) the driver re-initialized and the robot is read at 6 req/s with no errors; all five devices were then being read with zero errors and the gateway reported socketActive again. Also found and fixed: the robot sim's motion loop threw
on every tick once a cycle ended mid-tick (regression test added). The Fuuz mqttSparkplugB driver is an
edge-node publisher, not a host, so Sparkplug reaches Fuuz only as raw MQTT. Teardown:
`node tools/fuuz-wire.mjs --teardown --apply` (needs API credentials) or delete ids starting `sims`.

**MTConnect through Fuuz HTTP drivers (2026-11-28):** `apps/mtconnect-cnc/fuuz/` is an installable
package: 4 HTTP Client devices (one per agent), an HTTP Server on the gateway (port 5741) with one httpEndpoint
device subscription per CNC, an edge flow `simsMtconnectPoll` (minute cron plus a 5 s delay chain; GET
/current → xmlToJson → shape → POST /mtconnect/<machine>) and an example backend listener
`simsMtconnectListener`. Installed and verified in mesIsa95: the listener logs all four machines every
5 s (e.g. `cnc-fanuc-lathe: ACTIVE / AUTOMATIC / program O1001 / parts 1353 / alarms 0`). **Hand-off
finding:** the gateway's service user can call device functions, but cannot `executeFlow` a backend flow
(403: needs `orchestration:executeFlow`), publish to a tenant topic, or subscribe to one ("User is not
authorized"). So the edge flow posts directly, and the device subscriptions are the hand-off to backend
flows. Haas NGC has no PartCount; the snapshot uses its M30 counter.

**Fuuz package (2026-11-28):** the same records are a Package Builder package, `simsMtconnect` 1.0.0
("Plant Sim MTConnect CNCs"), created in mesIsa95 from `fuuz/package.mjs`: Device ×6, DeviceGatewayDevice ×6,
DeviceSubscription ×4, DataFlow ×2, DeviceGatewayDataFlow ×1. The linter is clean once the gateway and module
dependency checks are ignored: `plant-sim-gateway` and the MES `equipment` module are prerequisites, not content.
**Findings:** only Fuuz's app management user may set a package's `applicationPublisherId`, `readOnly` or
`exportedFileId`, so App Store publishing is theirs. The poll flow's gateway binding now has a fixed id
(`plant-sim-gateway.simsMtconnectPoll`) so the package can select it. The EdgePublish binding was removed. **Exported 2026-11-28 21:20Z:** `Plant Sim MTConnect CNCs@1.0.0.fuuz` (File `cmx0wzu6tfaio013p2z1ngp18`, linter clean, sensitive-data scan 0 entries). Version 1.0.0 is read-only. **1.0.1** (exported 21:31Z, File `cmx0xdvvjfbmi013p9zz8hs5y`, linter clean, scan 0 entries) fixes the subscription descriptions, which still named the retired `simsMtconnectPublish` flow; the tenant subscriptions were corrected too. **Verified in the Event Explorer:** all four `/mtconnect/<machine>` subscriptions receive a full snapshot about every 5 s. **1.0.2** ships its own module (`simsMtconnect`) and group (`plantSimulators`), because the 1.0.0 install into mesIsa88Development failed on the MES `equipment` module: the linter can ignore it, but the installer can't. **Cross-tenant test passed (2026-11-28):** a second gateway (`sims/apps/mtconnect-cnc/fuuz/test-gateway`) was paired to mesIsa88Development (hosted MFGx build) as `plant-sim-gateway`, and the 1.0.2 `.fuuz` was installed through Manual Installation. The install completed, the flows arrived deployed, and the Event Explorer there showed all four subscriptions receiving snapshots every 5 s. Not yet published to the App Store.

| Wave | Work | Size |
|---|---|---|
| **0. Foundation** ✅ | `sims/core`, `sims/ui`, app template, workspace, root compose, network; port `rng`, signals and failure curves from `sim/` | L |
| **1. Library-backed** ✅ | `opcua-food-plant`, `opcua-mes`, `modbus-fanuc-robot`, `mqtt-factory` (our Sparkplug layer, but small) | M each |
| **2. Own protocol stacks** ✅ | `mtconnect-cnc` (agent integration, 4 machines) M · `s7-siemens` (own server) **L** · `enip-logix` (own server) **L** | |
| **3. Acceptance** | each app's `ACCEPTANCE.md` against the Fuuz gateway drivers on your host; Sparkplug TCK; Ignition / Kepware where available; Wireshark captures of what commercial clients send, fixing anything they need | M |

Apps within a wave are independent and can be built in parallel once wave 0 lands. Repo rules
hold: tests run natively on Node 22 with `npm test` (Python clients run where installed and are
skipped with a clear message otherwise), you run Docker on the host, nothing is written to a Fuuz
tenant, no commits or pushes without your OK.

## 7. Risks and what would remove them

| Risk | What removes it |
|---|---|
| The Fuuz drivers are undocumented: which OPC UA features (methods, events, structures), which Sparkplug role (primary host, listener, plain MQTT), what the Logix and S7 drivers send at connect | Driver list and versions from the gateway (§8), then Wireshark captures in wave 3. Flat mirrors and variable dispatch paths mean nothing is lost if features are missing. |
| Values still unconfirmed after the deep search: the 5069 product name string on the wire (expected `5069-L330ER/A`), 5580 connection limits and the at-limit Forward Open code; S7 optimized-DB code, behavior in STOP and on a wrong slot, a real 1200 SZL 0x001C, whether a 1516 negotiates 960; a Haas `/current` capture (alarm format) and any real MAPPS capture; FANUC unit-id policy, exception codes and the R-30iB connection limit | Any capture from a real device, or ROBOGUIDE with R800 for FANUC. Captures go in `test/golden/`. Until then these values are configurable and marked unconfirmed. |
| Own stacks (CIP, S7comm) are the largest work and only proven against real clients | Five independent client libraries per stack; strictest parsers (pycomm3, PLC4X) first. |
| Ignition rebirth loops on small Sparkplug slips; Mosquitto is probably not Sparkplug-aware, so late-joining hosts trigger rebirth storms | TCK in wave 3; rebirth rate limit in the edge layer. |
| cppagent may not down-level output faithfully to 1.3 for the MAPPS presets (Haas no longer uses it) | Check in wave 2; the Haas-style agent can serve MAPPS too if needed. |
| node-opcua 2.187+ AccessRestrictions; namespace index shifts when nodesets load | Pin 2.186.15; resolve namespaces by URI, never by index. |

## 8. Decisions needed

1. Keep the existing `sim/` beside the new family (recommended), or plan to retire it?
2. Which **Fuuz gateway drivers** (and versions) must each app pass? Does Fuuz act as a Sparkplug
   primary host?
3. Default instance counts: 4 CNCs, 2 Logix, 2 S7, 1 robot, 1 food plant, 1 MES, 1 MQTT factory
   of 10 devices. More or fewer?
4. Use the MES app's equipment codes (`ENT-ACME/…`) in OPC UA paths and UNS topics by default
   (recommended, configurable)?
5. Add a Weihenstephan (OPC 40600) face to the food plant's filler line?
6. Can you get any real-device captures (a CompactLogix 5380, an S7-1200/1500, a Haas NGC
   `/current`, a DMG MORI MAPPS machine, a FANUC robot or ROBOGUIDE)? They would settle the values
   still listed in §7.
7. Add the Omron NJ/NX persona to `enip-logix` (cheap, since FactoryTalk Optix's Omron driver needs
   no tag browsing)?
8. Is FactoryTalk Optix one of the clients each app must pass, alongside the Fuuz gateway?

**Native-driver packages (2026-11-29):** `sims/fuuz/` builds one package per native-driver simulator (Food Plant, MES,
Logix, Robot, MQTT), each holding the Device, its DeviceGatewayDevice and its DeviceSubscriptions. All five were created,
linted and exported (1.0.0) in mesIsa95, then installed in mesIsa88Development through Manual Installation.
**Food Plant, Logix, Robot and MQTT passed:** the installs completed, the test gateway picked up the devices, and the
Event Explorer showed live data on their subscriptions (values that never change only publish once).
**MES failed** with "Cannot create DeviceSubscription data: 11 documents have conflicting unique fields." No MES name
exists in isa88. The 11 records are the Food Plant's, the only other `nodeValues` subscriptions there. The installer
seems to check `deviceSubscriptionTypeId` as unique on its own; the database doesn't (mesIsa95 holds both sets). So a
tenant can only take one OPC UA package by installer until Fuuz fixes this. The MES Device and DeviceGatewayDevice
were created before the error.
**MES subscriptions created by hand:** the same 12 records, created with a plain `createDeviceSubscription` in isa88's
API Explorer, were accepted beside the Food Plant's, which confirms the conflict is only the installer's check. All 12
showed live MES data in the Event Explorer, so all five simulators now stream into isa88.

**Factory simulators (2026-11-29):** four whole-plant simulators, each researched first (`PROTOCOL.md` with sources,
every number confirmed or assumed), each on a different native driver: `opcua-aerospace` (ACME Aerostructures Wichita:
cleanroom layup, autoclave cure recipes with out-of-spec detection, 5-axis trim, UT, CMM with FAI and Cpk, assembly jigs,
serialized work orders / NCR / MRB; 234 tags, 11 tests), `enip-cheese` (ACME Creamery Green Bay on a ControlLogix
1756-L85E reusing the enip-logix CIP server: reception, HTST, six vats with batch state machines, cheddaring, brine,
ripening, packaging; 240 tags, 22 tests), `modbus-distillery` (ACME Distilling Bardstown bourbon behind one Modbus TCP PLC:
cooker, fermenters, beer still and doubler cuts, spirit receiver, rickhouse with angel's share, scheduled bottling; 219
tags, 18 tests) and `mqtt-auto-plant` (ACME Motors Spartanburg: press, BIW, paint, GA with takt and andon, EOL, OEE as
UNS JSON + Sparkplug B on its own broker; 240 tags, 20 tests). All run in Docker on plant-floor (.91–.95). In mesIsa95
they are wired as 4 devices and 46 subscriptions (`tools/fuuz-wire-factories.mjs`), each has a live dashboard
(`fuuz/dashboards/factories.mjs`, flow simsDeviceDashboard 1.26.0), a route and a menu entry, and a package
(`simsAerospace`, `simsCheese`, `simsDistillery`, `simsAutoPlant` 1.0.0) linted clean and exported as .fuuz.
**Findings:** the Fuuz EtherNet/IP driver decodes Logix STRING tags to text; the dashboard's starting read must pass a
program-scoped tag's `scope` (fixed in build.mjs); the Modbus driver publishes a block only when its words change
(`continuousValues` has no effect there); each factory package shares a subscription type with an existing package, so
the installer's uniqueness bug (fuuz/README.md) applies to all four.
