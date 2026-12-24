# Siemens S7 simulator (S7comm + the CPU OPC UA server)

A CPU 1516-3 PN/DP, 1215C DC/DC/DC or 315-2 PN/DP on **classic S7comm** (ISO-on-TCP, port 102), so
Snap7 / python-snap7, nodeS7, S7.Net, PLC4X, Kepware "Siemens TCP/IP Ethernet", Ignition, FactoryTalk
Optix S7 TCP and the Fuuz gateway connect to it as they would to a real CPU with **PUT/GET enabled and
non-optimized DBs**. The 1516 and 1215C also run the CPU's **built-in OPC UA server** on 4840
(`ns=3;s="Line"."Speed"`), for gateways with an OPC UA client and no S7 driver. What it implements, service by service: [PROTOCOL.md](PROTOCOL.md). Hardware checks
to run: [ACCEPTANCE.md](ACCEPTANCE.md).

**Our own server in plain Node** (no Snap7): Snap7's identity is a compiled-in S7-315 and it cannot
refuse a slot, cap the PDU, answer STOP or return the PUT/GET-off error.

## Run
```
node src/main.ts                                   # UI http://localhost:8080, S7comm on :102 (PROTOCOL_PORT), OPC UA opc.tcp://localhost:4840 (OPCUA_PORT)
PRESET=siemens-1215c PROTOCOL_PORT=10242 OPCUA_PORT=4942 node src/main.ts
npm test                                           # nodeS7 + python-snap7 (.venv-test or SIMS_PYTHON) + raw frames + node-opcua client
npm run make-preset                                # regenerate presets/ from tools/make-preset.mjs
```
Node.js 22.18 or later (runs the TypeScript directly); `npm ci` first. `npm start` runs `src/launch.ts`, which runs several PLCs in one process
(`INSTANCES`, `<ID>_<NAME>` overrides; see the README). In the fuuz-sim app it runs two, with `install/sim.json`'s
environment: `s7-1516` (UI http://localhost:7041, S7comm 102, OPC UA `opc.tcp://localhost:4941`) and `s7-1215c`
(UI http://localhost:7042, S7comm 10242, OPC UA `opc.tcp://localhost:4942`). The Fuuz gateway runs in Docker and
reaches them at `host.docker.internal`. Ports below 1024 (S7comm's 102) need extra rights on Linux; set the
S7comm port to a higher one there.

## Presets
| Preset | Persona | Slots | PDU / AmQ | OPC UA | Notes |
|---|---|---|---|---|---|
| `siemens-1516-3pn` | `6ES7 516-3AN02-0AB0` FW V2.9.2 | 0, 1 | 960 / 8 | on, 4840 | SZL 0x0011 with 5 records (module, HW, firmware, memory card, boot loader); LTIME, ULINT, WSTRING, DTL, LREAL |
| `siemens-1215c` | `6ES7 215-1AG40-0XB0` FW V4.6.0 | 0, 1 | 240 / 3 | on, 4840 | 3 records, MLFB repeated in 0x0007; 0x0232 refused; 480 is a setting |
| `siemens-315-2dp` | `6ES7 315-2EH14-0AB0` FW V3.2.6 | 2 | 240 / 3 | off (a 315 has none) | timers / counters, PLC stop / start (PI), clock read; DT instead of DTL |

One packaging-line program (121-124 tags) in standard DB layout, offsets computed by
`tools/make-preset.mjs`: **DB1 "Line"** (state bits, HMI command bits, speed, counts, OEE, run time,
shift start, product / batch strings, energy), **DB10 "Motors"** (`Motor[1..8]` of Run / Fault / Ready /
Speed / Current / Temperature / Hours), **DB20 "Analog"** (tank, pressure, flow, air, vibration, power,
raw input array 0..27648), **DB30 "Recipe"** (writable), **DB40 "Alarms"** (`Words[4]`, one bit per
active catalog alarm, plus an acknowledge bit), M clocks / heartbeat / scan time, I/Q bits, PIW64 /
PQW64, and on the 300 T1-T3 and C1-C2. **DB50** is optimized (reads fail) and **DB60** write-protected
(writes fail with 0x03) so those faults can be tried.

The line runs a state model (Running / Idle / Starved / Blocked / Fault / Stopped). `DB1.DBX0.5`
Start, `.6` Stop and `.7` Reset are pulse bits the "PLC" takes and resets. Alarms: drive -M3 fault,
E-stop, guard door, low air, starved, blocked, PROFINET device failure, HMI battery. E-stop and guard door
stop the line and block Start until they clear. The pack, case and pallet counters follow the line speed.

## Addressing
`tag.address = { area, db?, offset, bit?, type, length? }`; `tag.name` holds the TIA symbol
(`"Line".SpeedSetpoint`).
- area: `DB`, `M`, `I`, `Q`, `PE` / `PA` (peripheral views of I / Q; area 0x80 on the wire), `T`, `C`
  (300 only; offset = timer / counter number), `SIM` (a control tag that is not on the wire).
- type: BOOL BYTE CHAR SINT USINT WORD UINT INT DWORD UDINT DINT REAL LREAL LINT ULINT LWORD TIME LTIME
  TOD LTOD S5TIME DATE DT DTL STRING WSTRING TIMER COUNTER. Durations are ms in the core; DATE / DT /
  DTL are datetimes, encoded in UTC. Family-gated types are refused where the CPU lacks them.
- Arrays: `arrayLength`; BOOL arrays pack bits. Overlaps are rejected (bits in one byte may share it).
- DBs: sizes come from the tags or from `settings.dbs[]` (`{ number, name, size, optimized, writeProtected }`).
  A tag in a new DB creates that DB.

## What a client sees
| Situation | Answer |
|---|---|
| Wrong rack / slot, unknown connection type, connection limit | COTP DR (setting: close the TCP connection, or accept any slot) |
| PG, OP (Optix default) and S7 Basic (S7.Net) connection types | accepted |
| Setup Communication | PDU = min(request, preset cap), AmQ = min(request, preset); PDU reference echoed; pipelined jobs answered in order |
| PUT/GET off | header error 0x81/0x04 on every read and write (0x83/0x04 on writes is a setting); SZL still answered |
| Missing DB / past the end / optimized DB / write-protected DB / read-only tag | item 0x0A / 0x05 / 0x05 (setting: 0x0A) / 0x03 / 0x03 |
| Reply or request larger than the PDU | header error 0x85/0x00 |
| Malformed job (lengths past the frame, short item specs or write data) | header error 0x84/0x04, nothing written |
| Write item touching several tags | all or nothing: a refused tag leaves the bytes and every tag unchanged |
| More than 64 jobs queued on one connection | socket throttled; closed if still full after 500 ms |
| T / C on a 1200 / 1500 | item 0x0A |
| Unsupported job or userdata service | header error 0x81/0x04 / userdata error 0x8104 |
| Unknown SZL / index | userdata error 0xD401 / 0xD402 |
| CPU STOP (Run control, `notRunning`, 300 PI stop) | 0x0424 mode 0x04, values freeze, reads and writes still answered |
| Large SZL at a small PDU (0x001C at 240) | split into data units (Snap7 and python-snap7 continuation) |

Device rename = SZL 0x001C index 2 (module / PLC name, what TIA calls the PLC). Identity fields
(order number, firmware, serial, AS name, module type, boot loader, memory card) are on the Device page.
Faults: power off closes port 102, comm loss and flapping drop connections, refuse, latency, protocol
error (header 0x8500). Scenarios: CPU STOP, PUT/GET off, client on the wrong slot, network flap, drive
fault, E-stop.

Refused writes are counted per address (first one logged at once, then one summary line per 10 s);
counts, malformed / oversize requests and per-connection queues: `GET /api/s7/status`.

## OPC UA (the CPU's own server)
On for the 1500 and 1200 presets (`settings.opcua`; off on the 315, which has no OPC UA server). Endpoint
`opc.tcp://<host>:4840` (`OPCUA_PORT`), security None, anonymous. Values come from the same memory
image as S7comm, so a PUT/GET write shows over OPC UA and an OPC UA write (writable tags: DB30 Recipe,
HMI command bits, ...) shows over S7comm. Power off / comm loss close or cut the endpoint with port 102.
Tag table changes update the address space in place: subscriptions on unchanged nodes carry on.

TIA Portal layout: Objects > `<device name>` (`ns=3;s=PLC`) > `DataBlocksGlobal` > `"Line"` ..., and
`Inputs` / `Outputs` / `Memory` for I / Q / M tags. Node ids in **ns=3**
(`http://www.siemens.com/simatic-s7-opcua`), every name quoted, built from the TIA symbol:
`"Line".OEE.OEE` → `ns=3;s="Line"."OEE"."OEE"`, `"Motors".Motor[3].Speed` → `ns=3;s="Motors"."Motor"[3]."Speed"`,
array elements `ns=3;s="Alarms"."Words"[0]` (0-based), M / I / Q tags `ns=3;s="Clock_1Hz"`. Types: BOOL Boolean, INT
Int16, DINT Int32, REAL Float, LREAL Double, WORD UInt16, DWORD UInt32, STRING String, TIME Int32 ms (full
table: PROTOCOL.md §8).

Recommended dashboard subscriptions (also machine-readable: [fuuz/opcua-nodes.json](fuuz/opcua-nodes.json),
63 entries):

| Key | Node id | Type | Unit |
|---|---|---|---|
| lineRunning | `ns=3;s="Line"."Running"` | Boolean |  |
| lineFaulted | `ns=3;s="Line"."Faulted"` | Boolean |  |
| lineState | `ns=3;s="Line"."State"` | Int16 |  |
| lineSpeed | `ns=3;s="Line"."Speed"` | Float | ppm |
| lineSpeedSetpoint | `ns=3;s="Line"."SpeedSetpoint"` | Float | ppm |
| goodCount | `ns=3;s="Line"."GoodCount"` | Int32 |  |
| rejectCount | `ns=3;s="Line"."RejectCount"` | Int32 |  |
| totalCount | `ns=3;s="Line"."TotalCount"` | Int32 |  |
| oee | `ns=3;s="Line"."OEE"."OEE"` | Float | % |
| availability | `ns=3;s="Line"."OEE"."Availability"` | Float | % |
| performance | `ns=3;s="Line"."OEE"."Performance"` | Float | % |
| quality | `ns=3;s="Line"."OEE"."Quality"` | Float | % |
| activePower | `ns=3;s="Analog"."ActivePower"` | Float | kW |
| energyTotal | `ns=3;s="Line"."EnergyTotal"` | Double | kWh |
| tankLevel | `ns=3;s="Analog"."TankLevel"` | Float | % |
| tankTemperature | `ns=3;s="Analog"."TankTemperature"` | Float | degC |
| pressure | `ns=3;s="Analog"."Pressure"` | Float | bar |
| flow | `ns=3;s="Analog"."Flow"` | Float | l/min |
| vibration | `ns=3;s="Analog"."VibrationRMS"` | Float | mm/s |
| alarmWord0 | `ns=3;s="Alarms"."Words"[0]` | UInt16 |  |
| alarmWord1 | `ns=3;s="Alarms"."Words"[1]` | UInt16 |  |
| alarmWord2 | `ns=3;s="Alarms"."Words"[2]` | UInt16 |  |
| alarmWord3 | `ns=3;s="Alarms"."Words"[3]` | UInt16 |  |

Motors 1-8 (`m<n>Run`, `m<n>Fault`, `m<n>Speed`, `m<n>Current`, `m<n>Temp`): `ns=3;s="Motors"."Motor"[<n>]."Run"` (Boolean),
`."Fault"` (Boolean), `."Speed"` (Float, rpm), `."Current"` (Float, A), `."Temperature"` (Float, degC).

## Fuuz

The Fuuz gateway has no S7comm driver, so the Fuuz package (`simsS7`) reads the 1516 through this OPC UA server: an `opcuaClient` device at `opc.tcp://host.docker.internal:4941` with 24 of the [fuuz/opcua-nodes.json](fuuz/opcua-nodes.json) nodes (one OPC UA session per subscription on the gateway), and a live dashboard (`/simsS7/plantSimSiemensS7Dashboard`).

## Not simulated
S7comm-Plus (symbolic / optimized access from TIA Portal, Kepware "S7 Plus", Ignition "Enhanced"
symbolic mode), block upload / download, cyclic data, alarm (Alarm_S) messages, passwords,
OPC UA security policies / user authentication, the DI and SIMATIC type nodesets, OPC UA methods
and Alarms & Conditions. Values not confirmed on real hardware are listed in PROTOCOL.md §10.
