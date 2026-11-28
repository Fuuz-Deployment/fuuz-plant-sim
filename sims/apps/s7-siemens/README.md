# Siemens S7 simulator (S7comm)

A CPU 1516-3 PN/DP, 1215C DC/DC/DC or 315-2 PN/DP on **classic S7comm** (ISO-on-TCP, port 102), so
Snap7 / python-snap7, nodeS7, S7.Net, PLC4X, Kepware "Siemens TCP/IP Ethernet", Ignition, FactoryTalk
Optix S7 TCP and the Fuuz gateway connect to it as they would to a real CPU with **PUT/GET enabled and
non-optimized DBs**. Research and every byte-level decision: [PROTOCOL.md](PROTOCOL.md). Hardware checks
to run: [ACCEPTANCE.md](ACCEPTANCE.md).

**Our own server in plain Node** (no Snap7): Snap7's identity is a compiled-in S7-315 and it cannot
refuse a slot, cap the PDU, answer STOP or return the PUT/GET-off error (PROTOCOL.md §10).

## Run
```
node src/main.mjs                                  # UI http://localhost:8080, S7comm on :102 (PROTOCOL_PORT)
PRESET=siemens-1215c PROTOCOL_PORT=10242 node src/main.mjs
npm test                                           # nodeS7 + python-snap7 (sims/.venv-test) + raw frames
npm run make-preset                                # regenerate presets/ from tools/make-preset.mjs
```
Docker (from `sims/`): `docker compose -f apps/s7-siemens/docker-compose.yml up -d --build` starts
`s7-1516` (172.30.0.41, host 102, UI 7041) and `s7-1215c` (172.30.0.42, host 10242, UI 7042).

## Presets
| Preset | Persona | Slots | PDU / AmQ | Notes |
|---|---|---|---|---|
| `siemens-1516-3pn` | `6ES7 516-3AN02-0AB0` FW V2.9.2 | 0, 1 | 960 / 8 | SZL 0x0011 with 5 records (module, HW, firmware, memory card, boot loader); LTIME, ULINT, WSTRING, DTL, LREAL |
| `siemens-1215c` | `6ES7 215-1AG40-0XB0` FW V4.6.0 | 0, 1 | 240 / 3 | 3 records, MLFB repeated in 0x0007; 0x0232 refused; 480 is a setting |
| `siemens-315-2dp` | `6ES7 315-2EH14-0AB0` FW V3.2.6 | 2 | 240 / 3 | timers / counters, PLC stop / start (PI), clock read; DT instead of DTL |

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
E-stop, guard door, low air, starved, blocked, PROFINET device failure, HMI battery.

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
| Reply larger than the PDU | header error 0x85/0x00 |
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

## Not simulated
S7comm-Plus (symbolic / optimized access from TIA Portal, Kepware "S7 Plus", Ignition "Enhanced"
symbolic mode), block upload / download, cyclic data, alarm (Alarm_S) messages, passwords, the
S7-1500's own OPC UA server. Values not confirmed on real hardware are listed in PROTOCOL.md §12.
