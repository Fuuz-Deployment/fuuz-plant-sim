# Omron NJ/NX / CP2E simulator (OPC UA + Modbus TCP)

An Omron controller running a **horizontal flow wrapper (HFFS) cell** that packs 45 g snack bars, with an in-line checkweigher and reject gate. Omron NJ/NX controllers commonly run this kind of motion packaging machine.

The controller has two faces:
- **OPC UA**: the NJ/NX CPU Unit's built-in server.
- **Modbus TCP**: the controller's DM and Work areas, served by a server program. On the CP2E persona it behaves like a fixed server function block.

[PROTOCOL.md](PROTOCOL.md) describes what the simulator does on each face. Vendor manuals and function-block libraries are not kept in this repository.

## Run

```
npm ci                                             # Node.js 22.18 or newer (runs the TypeScript directly)
node src/main.ts                                   # one controller: UI + API :8080, Modbus :502, OPC UA opc.tcp://localhost:4840/
PRESET=omron-cp2e-n30dt node src/main.ts           # another persona
npm start                                          # node src/launch.ts: the controllers named in INSTANCES (below)
npm test                                           # the Python tests also want requirements.txt (see Tests)
```

Port 502 needs administrator rights on Linux and macOS; set `MODBUS_PORT` to a higher port there.

Environment variables, in addition to the core's (`PRESET`, `STATE_FILE`, `UI_PORT`, `DEVICE_NAME`, `SEED`, `TIME_FACTOR`):

| Variable | Default | Meaning |
|---|---|---|
| `MODBUS_PORT` | 502 | Modbus TCP port |
| `OPCUA_PORT` | 4840 | OPC UA port |
| `ADVERTISE_HOST` | localhost | host shown on the Device page |
| `ADVERTISE_MODBUS_PORT` | `MODBUS_PORT` | Modbus port shown on the Device page |
| `OPCUA_ADVERTISE_PORT` | `OPCUA_PORT` | OPC UA port shown on the Device page |
| `OPCUA_ALT_HOSTS` | — | extra host names for the endpoint and certificate |
| `OPCUA_ADVERTISED_ENDPOINTS` | — | extra endpoint URLs the server returns (e.g. behind a port forward) |
| `PKI_DIR` | `<state dir>/pki` | OPC UA certificates |

The variables are checked when a controller starts (`src/schemas.ts`): a port that is not 0-65535, a host name with a space
or `/`, or an advertised endpoint that is not a URL stops the start with a message naming the variable.

### Two controllers in one process (`src/launch.ts`)

`npm start` runs `src/launch.ts`. `INSTANCES` names the controllers (a comma list); `<ID>_<NAME>` sets `<NAME>` for
one of them only, and everything else applies to all. The first controller takes `UI_PORT`; the others need
`<ID>_UI_PORT`. Each keeps its config and certificates in `<folder of STATE_FILE>/<id>/`. Without `INSTANCES` it runs
one controller from the plain environment. The fuuz-sim app starts it with the environment in
[install/sim.json](install/sim.json):

| Id | Preset | UI | OPC UA | Modbus TCP | From the Fuuz gateway (in Docker) |
|---|---|---|---|---|---|
| `nx102` | `omron-nx102-9000` | 7045 | `opc.tcp://localhost:4945/` | `localhost:5545` | `opc.tcp://host.docker.internal:4945/`, `host.docker.internal:5545` |
| `cp2e` | `omron-cp2e-n30dt` | 7046 | — | `localhost:5546` | `host.docker.internal:5546` |

## Personas (presets)

All four run the same program, with the same variables and AT addresses.

| Preset | CPU | Unit version | OPC UA | Modbus TCP |
|---|---|---|---|---|
| `omron-nx102-9000` (default) | NX102-9000 | 1.68 | yes: Basic256Sha256 / Aes128 / Aes256, Sign and SignAndEncrypt, user name, anonymous prohibited (install/sim.json permits it, see Connecting Fuuz) | server program, D0-D32767, W0-W511, 4 connections |
| `omron-nj501-1500` | NJ501-1500 | 1.67 | yes (same) | server program, same areas |
| `omron-nx1p2-9024dt` | NX1P2-9024DT | 1.64 | **none** (the NX1P2 has no OPC UA server) | server program, D0-**D15999** |
| `omron-cp2e-n30dt` | CP2E-N30DT-D | — | **none** | server FB (`serverFb: 'CP2E003'`): holding D0-**D14999**, coils W0.00-**W127.15**, FC 01/03/06/0F/10 only (no FC 05), **3** connections |

OPC UA test users, defined in the preset; change them in Device → Protocol settings → JSON:

| User | Password | Role |
|---|---|---|
| `fuuzgw` | `PlantSim2026` | Operator: read and write |
| `viewer` | `ViewOnly2026` | Observer: read only |

## The machine

| State (`FW_State`) | When | Effect |
|---|---|---|
| Running (1) | automatic | packs at `SP_PackRate` |
| Starved (2) | infeed gap, 15-90 s | rate 0 |
| Blocked (3) | case packer full, 20-120 s | rate 0 |
| Faulted (4) | `Jam` (alarm 101, 1-4 min) or `RegFault` (alarm 102, 0.5-2 min) | rate 0 |
| Film splice (5) | when the film reel runs empty | a full reel afterwards |
| Stopped (0) | `Cmd_Stop`, E-stop or guard door | rate 0 until `Cmd_Start` |

- **Packs and checkweigher.** Each pack is weighed, with a normal distribution around `CW_TargetWeight` + 0.55 g and σ 1.05 g.
  - A pack is rejected below `CW_LowLimit` or above `CW_HighLimit` while `Cfg_RejectEnable` is on.
  - A pack is also rejected for a bad seal when the print registration error exceeds 1.8 mm.
  - Five rejects in a row raise alarm 104.
- **Seal heaters.** The heaters follow `SP_JawTemp` and `SP_FinSealTemp` with a 90 s time constant. They switch off on E-stop. When the top jaw is more than 12 °C under its set point while running, alarm 103 is raised.
- **Film reel.** The reel runs down with film speed (pack rate × cut length). Below 120 mm, `Sts_FilmLow` turns on and alarm 201 is raised. When the reel is empty the machine splices.
- **OEE.** OEE is calculated per shift (06:00, 14:00 and 22:00 UTC), as availability × performance × quality, in %.
- **Commands.** `Cmd_Start`, `Cmd_Stop`, `Cmd_Reset` and `Cmd_AlarmAck` are taken and reset to FALSE by the program.
  - Start is refused while E-stop or the guard door is active.
  - Reset clears every alarm except E-stop and a major fault.

## Address map

The OPC UA node id is `ns=4;s=<variable>`. The Modbus address is 0-based: **holding register n = D n** and **coil n = W(n div 16).(n mod 16)**. REAL and UDINT values put the **lower word first** (CDAB). Every variable below is read only, except the commands, `Cfg_RejectEnable` and the set points marked *write*.

### Commands and status bits

| Variable | Type | AT | Coil | Notes |
|---|---|---|---|---|
| Cmd_Start / Cmd_Stop / Cmd_Reset / Cmd_AlarmAck | BOOL | W0.00-W0.03 | 0-3 | write TRUE; the program resets them |
| Sts_Running / Sts_Faulted / Sts_Starved / Sts_Blocked / Sts_Splice | BOOL | W1.00-W1.04 | 16-20 | |
| Sts_EStopOK / Sts_GuardClosed / Sts_FilmLow / Sts_HeatersAtTemp | BOOL | W1.05-W1.08 | 21-24 | |
| Cfg_RejectEnable | BOOL | W2.00 | 32 | write |

### Status block (D0-D63)

| Variable | Type | AT | Holding | Notes |
|---|---|---|---|---|
| FW_State | INT | D0 | 0 | 0 Stopped, 1 Running, 2 Starved, 3 Blocked, 4 Faulted, 5 Film splice |
| FW_AlarmCode | UINT | D1 | 1 | code of the highest-severity active alarm, 0 = none (table below) |
| FW_ActiveAlarms / FW_LastStopReason | UINT / INT | D2 / D3 | 2 / 3 | stop reason: 1 Stopped, 2 Starved, 3 Blocked, 4 Jam, 5 Registration, 6 Splice |
| FW_PackRate | REAL | D4 | 4-5 | ppm |
| FW_FilmSpeed | REAL | D6 | 6-7 | m/min |
| FW_JawTempTop / FW_JawTempBottom / FW_FinSealTemp | REAL | D8 / D10 / D12 | 8-13 | °C |
| FW_RollDiameter | REAL | D14 | 14-15 | mm |
| FW_RegError | REAL | D16 | 16-17 | mm |
| CW_LastWeight / CW_AvgWeight / CW_StdDev | REAL | D18 / D20 / D22 | 18-23 | g |
| FW_TotalCount / FW_GoodCount | UDINT | D24 / D26 | 24-27 | |
| CW_RejectUnder / CW_RejectOver / FW_RejectSeal | UDINT | D28 / D30 / D32 | 28-33 | |
| FW_OEE / FW_Availability / FW_Performance / FW_Quality | REAL | D34-D41 | 34-41 | % |
| FW_MainAxisCurrent | REAL | D42 | 42-43 | A |
| FW_RunTimeS | UDINT | D44 | 44-45 | s |
| FW_AlarmWords | ARRAY[0..3] OF WORD | D46 | 46-49 | one bit per alarm |
| FW_ConsecRejects | UINT | D50 | 50 | |
| FW_EnergyTotal | LREAL | D52 | 52-55 | kWh, four words, lowest first |
| FW_HeaterOutput | ARRAY[0..3] OF REAL | D60 | 60-67 | % |

### Set points (D100-D117)

| Variable | Type | AT | Holding | Notes |
|---|---|---|---|---|
| SP_PackRate | REAL | D100 | 100-101 | write, 20-150 ppm |
| SP_JawTemp / SP_FinSealTemp | REAL | D102 / D104 | 102-105 | write, °C |
| SP_CutLength | REAL | D106 | 106-107 | write, mm |
| CW_TargetWeight / CW_LowLimit / CW_HighLimit | REAL | D108 / D110 / D112 | 108-113 | write, g |
| FW_RecipeNo | UINT | D114 | 114 | write |
| FW_BatchNo | UDINT | D116 | 116-117 | write |

### OPC UA only

| Variable | Type | Notes |
|---|---|---|
| FW_AlarmText | STRING | text of the highest-severity active alarm, `''` when none |
| FW_ProductName | STRING | write |
| FW_ShiftStart | DATE_AND_TIME | |
| FW_CycleTime | TIME | Double, ms |
| FW_MachineId | STRING | Constant, so read only |

### Controller nodes (OPC UA)

These sit under `Objects > DeviceSet > Configuration > Resources > FlowWrap1`, also reachable as `Objects > FlowWrap1`:

| Node id | Value |
|---|---|
| `ns=4;s=FlowWrap1/DeviceStatus/Mode` | `RUN` or `PROGRAM` |
| `ns=4;s=FlowWrap1/DeviceStatus/ErrorStatus` | `NoError`, `MajorFault` or `ContinuousError` |
| `ns=4;s=FlowWrap1/NumOfVars` | number of published variables |
| `ns=4;s=FlowWrap1/GlobalVars` | the folder of the variables |

The NJ501 persona's controller is `FlowWrap2`.

### Alarms (`FW_AlarmCode`, `FW_AlarmText`, `FW_AlarmWords[0]` bit)

| Code | Bit | Text | Severity |
|---|---|---|---|
| 1 | 0 | Emergency stop pressed | 1000 |
| 2 | 1 | Guard door open (jaw area) | 900 |
| 101 | 2 | Product jam at infeed | 800 |
| 102 | 3 | Registration mark lost (print eye) | 700 |
| 103 | 4 | Seal jaw temperature low | 600 |
| 104 | 5 | Checkweigher: 5 consecutive rejects | 700 |
| 201 | 6 | Film reel low, splice soon | 300 |
| 203 | 7 | Compressed air pressure low | 400 |
| 901 | 14 | Controller minor fault: EtherNet/IP tag data link timeout (ErrorStatus ContinuousError) | 300 |
| 900 | 15 | Controller major fault: user program execution error (program stops, ErrorStatus MajorFault) | 1000 |

## PLC behavior and faults

| Condition | How | OPC UA | Modbus |
|---|---|---|---|
| PROGRAM mode | Device → Stop, the `notRunning` fault, or scenario *program-mode* | Mode = PROGRAM; values frozen; still answering | **no reply**: the server program does not execute |
| Major fault | raise `CTRL_MAJOR`, or scenario *major-fault* | ErrorStatus = MajorFault; values frozen; still answering | **no reply** |
| Minor fault | raise `CTRL_MINOR` | ErrorStatus = ContinuousError | normal |
| Connection drop | `commLoss` or `flap` fault, or scenario *network-drop* | channels dropped | connections dropped |
| Slow replies | `latency` fault, or scenario *slow-replies* | requests delayed | replies delayed |
| Device failure | `protocolError` fault | reads BadCommunicationError | exception 04 |
| Power off | `powerOff` fault | port closed | port closed |

There are also scenarios for E-stop, the guard door and a heater trip.

## Settings (Device → Protocol settings)

| Setting | Meaning |
|---|---|
| `family` | CPU family |
| `opcua` | OPC UA server on or off (refused for NX1P2 and CP2E) |
| `securityPolicies` | any of None, Basic128Rsa15, Basic256, Basic256Sha256, Aes128Sha256RsaOaep, Aes256Sha256RsaPss |
| `securityModes` | Sign and / or SignAndEncrypt |
| `anonymous` | allow anonymous login |
| `anonymousRole` | Observer, or Administrator as on old unit versions |
| `users` | up to 20 `{ name, password, role }` |
| `clientCertificates` | `auto` trusts any client certificate (in memory: nothing is written to `pki/trusted`); `trusted` rejects unknown ones as a real CPU does: move them from `pki/rejected` to `pki/trusted` |
| `expandArrays` | publish array element nodes |
| `maxSessions` / `maxSubscriptions` / `maxMonitoredItems` | 5 / 100 / 2000 on the OPC UA personas |
| `modbus` | Modbus server program on or off |
| `maxConnections` | Modbus server instances; further connections are refused |
| `unitIdPolicy` / `unitId` | `any` answers every unit id; `strict` answers only `unitId` |
| `inputTables` | FC02 / FC04: `none` gives exception 01, `mirror` serves W bits / D words |
| `whenStopped` | `silent` gives no Modbus reply in PROGRAM mode or a major fault; `serve` answers anyway |
| `dmWords` / `wrWords` | DM and Work area sizes |

## Connecting Fuuz

The stock gateway drivers are **opcuaClient** and **modbusTCP**. Generated wiring is in `sims/tools/fuuz-wire-omron.mjs`, which `tools/fuuz-wire.mjs` picks up, and the dashboard layout is `OMRON` in `sims/fuuz/dashboards/extra.mjs`. Nothing is pushed to a tenant by this app.

### opcuaClient (NX102 or NJ501 persona)

Fuuz connects **anonymously**, so no password is stored in Fuuz. The fuuz-sim app starts the NX102 with Sysmac's
"Anonymous login: Permit" (`NX102_OPCUA_ANONYMOUS=true` in install/sim.json) and the anonymous role `Administrator` (read and write), as on units
before NX102 1.63 / NJ501 1.62. On a real NX102 at 1.68 an anonymous session is an **Observer** and cannot write: set `NX102_OPCUA_ANONYMOUS_ROLE=Observer` to get that, or `NX102_OPCUA_ANONYMOUS=false` for the factory default
(anonymous prohibited, user name only). The presets themselves keep the factory default; the tests run against it.

```json
{ "endpoint": "opc.tcp://host.docker.internal:4945/", "applicationName": "FuuzDeviceGateway",
  "securityMode": "SignAndEncrypt", "securityPolicy": "Basic256Sha256", "userTokenType": "Anonymous" }
```

`Aes128_Sha256_RsaOaep` and `Aes256_Sha256_RsaPss` with `Sign` work as well. The user-name login (`fuuzgw` above) still
works for testing clients that need it.
- `securityMode` / `securityPolicy` `None` needs `None` added to `securityPolicies`. A real CPU before unit 1.43 had it on.

Subscriptions are of type `nodeValues`, with configuration `{ "nodes": ["ns=4;s=FW_AlarmText"], "storeAndForward": false, "continuousValues": true }`.
- The namespace index is 4: `urn:OMRON:NxOpcUaServer:FactoryAutomation`.
- **The controller allows 5 sessions, and the gateway opens one session per subscription.** Keep at most 4 subscriptions per controller, so one session stays free for an engineering tool. Put several nodes in one subscription's `nodes` list when you need more.
- The generated wiring subscribes to `FW_AlarmText`, `FW_AlarmCode`, `FlowWrap1/DeviceStatus/Mode` and `FlowWrap1/DeviceStatus/ErrorStatus`.

Each data change arrives as `{ topic, value: { value, nodeId } }`. For example:
- `{ "value": { "value": "Product jam at infeed", "nodeId": "ns=4;s=FW_AlarmText" } }`
- `{ "value": { "value": "PROGRAM", "nodeId": "ns=4;s=FlowWrap1/DeviceStatus/Mode" } }`

`FW_AlarmText` drives the Fuuz alarm-notification pattern in text mode (`sims/fuuz/native/alarms.mjs`). `FW_AlarmCode` drives it in code mode, with 0 = none.

### modbusTCP (any persona)

Device configuration: `{ "host": "host.docker.internal", "port": 5545, "scanRateSeconds": 1 }`. Use port 5546 for the CP2E. The driver has no unit-id setting, and the controller answers any unit id.

The CP2E's Modbus function block has no Write Single Coil (FC 05 gets exception 01), so a coil write to the CP2E must go out as Write Multiple Coils (FC 0F), even for one bit. Its holding registers stop at D14999.

Subscriptions are of type `modbusValues`:

| Key | Configuration | Content |
|---|---|---|
| STATUS | `{ "registerType": "Holding Register", "address": 0, "length": 56, "swapEndianness": false }` | D0-D55 |
| SETPOINTS | `{ "registerType": "Holding Register", "address": 100, "length": 18, "swapEndianness": false }` | D100-D117 |
| BITS | `{ "registerType": "Coil", "address": 0, "length": 48 }` | W0.00-W2.15 |

Each scan arrives as `{ topic, value: { address, length, values: [...] } }`. For example:

```json
{ "value": { "address": 0, "length": 56, "values": [1, 101, 2, 3, 0, 17112, …] } }
```

Decode with Omron's lower-word-first order:
- REAL at offset i = float32 of `(values[i+1] << 16) | values[i]`
- UDINT = `values[i] + values[i+1] × 65536`
- `FW_AlarmCode` = `values[1]`

Writes from Fuuz go to the set points D100-D117 (FC16, lower word first) and the command coils 0-3. FC02 / FC04 (Discrete Input / Input Register) return exception 01 unless `inputTables: 'mirror'` is set.

## Tests

`npm test` runs seven files (`npm run typecheck` in `sims/` type-checks the source):

| File | Client | What it checks |
|---|---|---|
| `personas.test.mjs` | — | the persona settings, type map and memory areas |
| `launch.test.mjs` | — | two controllers in one process (`src/launch.ts`) |
| `schemas.test.mjs` | — | the env, settings (every preset), address and Modbus write-request schemas |
| `modbus.test.mjs` | modbus-serial and raw frames | the Modbus face |
| `pymodbus.test.mjs` | pymodbus 3.x | the Modbus face, independently |
| `opcua.test.mjs` | node-opcua client | the OPC UA face, as the Fuuz driver uses it |
| `asyncua.test.mjs` | asyncua | the OPC UA face, independently, over Basic256Sha256 SignAndEncrypt |

The Python tests use `sims/.venv-test` (or `SIMS_PYTHON`) and are skipped when the module is missing. `sims/tools/probe-stack.py` probes the running simulators.

## Not simulated

See PROTOCOL.md §4 (Not simulated): FINS, EtherNet/IP and CIP, OPC UA methods and events, structure expansion, the exact server certificate, and the per-combination security checkboxes.
