# enip-logix: Allen-Bradley ControlLogix / CompactLogix simulator

An EtherNet/IP + CIP server in Node (strict TypeScript) that answers like a Logix 5580 / 5380 controller:
symbolic and symbol-instance tag access, UDTs, program-scoped tags, tag and template browsing,
identity, controller name, change counters and wall clock. It runs on the shared sim-core
(config UI, faults, alarms, scenarios). What it implements, service by service: [PROTOCOL.md](PROTOCOL.md).
Checklist for real clients: [ACCEPTANCE.md](ACCEPTANCE.md).

| Preset | Controller | Identity | Route |
|---|---|---|---|
| `ab-1756-l83e` (default) | ControlLogix 5580 | `1756-L83E/B`, code 166, rev 33.11 | `1,0` (10-slot chassis) |
| `ab-5069-l330er` | CompactLogix 5380 | `5069-L330ER/A`, code 218, rev 35.11 | `1,0` (8 local I/O slots) |

Both carry the same packaging-line program (141 core tags): `Line` (LINE_STATUS), `Motor[8]`
(MOTOR), `Recipe` (RECIPE), `Conveyor[4]` (CONVEYOR), `AI_Eng[16]` / `AI_Raw[16]`, `Zone_Temp[6]`,
`Trend_Buffer[500]`, `HMI_*` bits and `HMI_Cmd` bits, `Alarm[64]` + `AlarmCode`, and the programs
`MainProgram` and `Filler`. Every Logix type is used: BOOL, SINT, INT, DINT, LINT, REAL, LREAL,
STRING, arrays, BOOL arrays, UDTs (with BOOL members, nested STRINGs and arrays).

## Run
The fuuz-sim app starts both controllers in one process with the environment in [install/sim.json](install/sim.json)
(README.md, "Two controllers in one process"): the L83E on 198.18.0.31:44818 (UI 7031) and the L330ER on
198.18.0.32:44818 (UI 7032). Those two addresses have to exist on the computer first (README.md, "The controllers'
IP addresses"). From source (Node.js 22.18 or later, which runs the TypeScript directly):

```
npm ci
UI_PORT=7031 INSTANCES=l83e,l330er L83E_BIND_HOST=198.18.0.31 L83E_ADVERTISE_IP=198.18.0.31 L83E_ADVERTISE_HOST=198.18.0.31 \
  L330ER_PRESET=ab-5069-l330er L330ER_UI_PORT=7032 L330ER_BIND_HOST=198.18.0.32 L330ER_ADVERTISE_IP=198.18.0.32 L330ER_ADVERTISE_HOST=198.18.0.32 npm start
node src/main.ts                      # one controller: UI + API http://localhost:8080, EtherNet/IP tcp/udp 44818 on every address
PROTOCOL_PORT=44819 node src/main.ts  # another port (pycomm3 "127.0.0.1:44819/0", pylogix comm.Port)
npm test                              # raw byte-level, st-ethernet-ip, pycomm3 + pylogix (.venv-test), the launcher
node tools/make-preset.mjs            # regenerate both presets
```
`BIND_HOST` is the address EtherNet/IP listens on (default: every address). Set `ADVERTISE_IP` to the address
clients use; ListIdentity reports it.

Connect a client: pycomm3 `LogixDriver('host/0')`, pylogix `PLC('host')` with `ProcessorSlot = 0`,
Optix RA driver route `host\Backplane\0`, Ignition / Kepware: Logix driver, path `1,0`.

## How core tags map onto Logix tags
`tag.address.tagPath` names the Logix element a core tag is: `Line.Speed`, `Motor[3].Amps`,
`AI_Eng[2]`, `HMI_Cmd.3` (bit 3 of a DINT), `Program:MainProgram.CycleCount`. Several core tags
share one base tag; members and elements no core tag maps are plain controller memory.
- Structures and their arrays are declared in **Protocol settings → JSON**: `udts`
  (`{ NAME: { members: [{ name, type, dims? }] } }`) and `tags` (`{ "Motor": { type: "MOTOR", dims: 8 } }`).
  Atomic base tags are inferred (`Name`, `Name[i]` sized by the largest index, `Name.N` as a DINT).
- External access: `address.access` (ReadWrite / ReadOnly / None) or `settings.tags[...].access`;
  default ReadOnly for a plain tag whose core tag is read-only. A write to a member of a ReadWrite
  structure whose core tag is read-only is accepted and overwritten by the logic at once.
- `address.role`: `start` / `stop` / `reset` (momentary HMI commands the line logic acts on),
  `alarmBits` / `alarmCode` / `alarmCount` (driven from the active catalog alarms; each catalog
  alarm has a `bit` and a `numCode`).
- Simulator controls (not in the controller): `address: { internal: true, control }` with
  `slot` (the slot the controller answers on), `maxConnections`, `download`.
Changing tags or UDTs bumps the 0xAC edit counter so clients rebrowse.

## Faults and modes, as a client sees them
| Core / scenario | On the wire |
|---|---|
| Run / Stop (Device page) | Identity status 0x3060 Remote Run / 0x3070 Remote Program; values freeze in Program, reads and writes still work |
| `MAJOR_FAULT_T04_C20` alarm (scenario `major-fault`) | mode 5 + bit 10 (0x3450), logic stops |
| `BATTERY_LOW` (category minorFault) or setting `minorFault` | status bit 8 |
| scenario `wrong-slot` (control `slot`) | route to the old slot: 0x01/0x0204 after the Unconnected Send timeout; slot ≥ chassis: 0x01/0x0312 |
| scenario `connection-limit` (control `maxConnections`) | Forward Open refused 0x01/0x0113 (setting `connLimitCode` for 0x011A) |
| scenario `download` (control `download`) | tag services 0x05, then the 0xAC counters move |
| power off | TCP and UDP 44818 closed |
| comm loss / flap | sessions dropped; refuse: new TCP connections closed |
| latency | every reply delayed |
| protocol error | Message Router requests answer general status 0x02 (setting `protocolErrorStatus`) |

## Not implemented
Multi-dimensional arrays (one dimension only), BOOL arrays inside UDTs, STRING arrays mapped to
core tags, module-defined I/O tags (`Local:1:I`), class 1 (implicit) I/O, the Omron NJ/NX persona,
RSLinx backplane browsing (Port object). Values not confirmed on hardware (PROTOCOL.md §9: the 5069
product-name string on the wire, template letters for non-DINT/REAL members, at-limit code) are
settings or best guesses.
