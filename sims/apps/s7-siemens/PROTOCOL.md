# s7-siemens: what the simulator implements

A classic S7comm server (absolute addressing, the "PUT/GET" access path) for three CPU personas,
plus the CPU's built-in OPC UA server on the 1500 and 1200 personas. Written in plain Node:
`src/server/index.mjs` (framing and services), `src/s7/` (memory image, types, SZL),
`src/opcua/` (node-opcua server). This file describes the behavior in the code; it is not a
protocol reference. S7comm values are big-endian.

## 1. Ports and layers

| Port | Use |
|---|---|
| TCP 102 (`PROTOCOL_PORT`) | TPKT (RFC 1006) → COTP class 0 → S7comm (protocol id 0x32) |
| TCP 4840 (`OPCUA_PORT`) | OPC UA, security None, anonymous (§8) |
| HTTP 8080 | sim-core config UI and API |

COTP: CR is answered with CC (TPDU size and both TSAPs echoed as sent); DT frames are reassembled
until the EOT bit; a DR from the client closes the socket. A DT before CC, a bad TPKT version or a
TPKT length under 7 closes the socket. Jobs on one connection are answered in order.

## 2. Connection setup

The called TSAP's first byte is the connection type (1 PG, 2 OP, 3 S7 Basic; others refused); its
last byte is rack (top 3 bits) and slot (low 5 bits). Rack must be 0 and the slot in
`allowedSlots` (1500 / 1200: 0 or 1; 315: 2). A refused CR, or one past `maxConnections`
(default 32), gets a COTP DR. Setting `wrongSlot` changes this: `close` drops the TCP connection,
`accept` takes any slot. The `Sim_WrongSlot` control tag drops all clients and refuses every slot.

## 3. Jobs (ROSCTR 1)

| Function | Behavior |
|---|---|
| Setup Communication `0xF0` | PDU = min(request, `maxPdu`); AmQ caller / callee = min(request, `amq`) |
| Read Var `0x04` | items with syntax `0x12 0x0A 0x10` (S7ANY); one return code per item; odd-length items padded except the last |
| Write Var `0x05` | as Read Var; one return code byte per item |
| PI start `0x28` / stop `0x29` | 300 persona only: `P_PROGRAM` start puts the CPU in RUN, stop puts it in STOP |
| anything else | header error 0x81/0x04 |

Item transport sizes: BIT (count must be 1), BYTE, CHAR, WORD, INT, DWORD, DINT, REAL, DATE, TOD,
TIME, S5TIME, DT, COUNTER, TIMER. Response transport sizes: BIT 0x03, byte/word types 0x04, INT /
DINT / TIME 0x05, REAL 0x07, COUNTER / TIMER 0x09. Lengths are in bytes for 0x03, 0x07 and 0x09,
in bits otherwise. A byte access with a bit offset in the address gets item code 0x05.

## 4. Userdata (ROSCTR 7)

**Read SZL** (group 4, subfunction 1). Supported lists:

| SZL id | Content |
|---|---|
| `0x0000` | the list of supported ids (minus refused ones) |
| `0x0011` / `0x0111` | module identification: order number (20 chars, space padded), hardware version, firmware as `V` major.minor.patch; 1500 adds memory card and boot loader records, 1200 repeats the order number in record 7 |
| `0x001C` / `0x011C` | component identification, 34-byte records: AS name, module name (the device name), plant id, copyright, serial, module type name, and memory card serial except on 1200 |
| `0x0131` index 1 | communication capabilities: max PDU and max connections |
| `0x0232` index 4 | protection level and mode switch (1 RUN, 3 STOP) |
| `0x0424` | CPU mode: RUN or STOP, and the time of the last mode change |

A reply larger than the PDU is split into data units; the client asks for the next unit with the
data-unit reference it was given. Unknown id: error 0xD401; unknown index: 0xD402; unknown
follow-up reference: 0xD406. Ids in setting `szlRefuse` answer 0xD401 (the 1215C preset refuses
0x0232).

**Read clock** (group 7, subfunction 1): 300 persona only, BCD date and time. Any other userdata
service answers error 0x8104.

## 5. Memory areas and addressing

| Wire area | Sim area | Notes |
|---|---|---|
| `0x84` | DB n | one buffer per DB; size from `settings.dbs[]` or from the highest tag offset |
| `0x83` | M | default 1024 bytes |
| `0x81` / `0x82` | I / Q | default 1024 bytes each |
| `0x80` | I on read, Q on write | the peripheral view (tag areas PE / PA) |
| `0x1D` / `0x1C` | T / C | 300 persona only; one word per timer / counter number |

`tag.address = { area, db?, offset, bit?, type, length? }`. Every core value change is encoded into
the memory image, so a read spanning several tags returns the bytes a CPU would. A write lands in
the image, then each tag it touches is decoded and handed to the core. Bytes no tag covers keep
what was written.

## 6. Data types

BOOL, BYTE, CHAR, SINT, USINT, WORD, UINT, INT, DWORD, UDINT, DINT, REAL, LREAL, LINT, ULINT, LWORD,
TIME, LTIME, TOD, LTOD, S5TIME, DATE, DT, DTL, STRING[n] (max, actual, chars), WSTRING[n] (UTF-16),
TIMER, COUNTER. Durations are milliseconds in the core; DATE / DT / DTL are datetimes, encoded in
UTC. Types the persona's family lacks are refused at tag validation (for example LINT only on 1500,
DTL and WSTRING not on 300, T / C only on 300). Overlapping tags are rejected.

## 7. Errors and fault behavior

| Situation | Answer |
|---|---|
| DB missing / area unknown | item 0x0A |
| range past the end of the area | item 0x05 |
| DB marked `optimized` | item `optimizedDbError` (0x05, or 0x0A) |
| DB marked `writeProtected`, or a write touching a read-only tag | item 0x03 |
| write data length differs from the item | item 0x07 |
| unsupported item syntax / transport size | item 0x05 / 0x06 |
| T / C on 1200 / 1500 | item 0x0A |
| Read Var reply larger than the PDU | header error 0x85/0x00 |
| PUT/GET off (setting `putGet: false` or `Sim_PutGetBlocked`) | header error 0x81/0x04 on reads and writes (writes 0x83/0x04 with `putGetWriteError: 8304`); SZL still answered |
| unknown ROSCTR | header error 0x81/0x04 |
| CPU STOP (core not running) | SZL 0x0424 reports STOP; values freeze; reads and writes still answered |
| power off | port 102 (and 4840) closed |
| comm loss / flap | connections dropped; refuse: new connections closed at once |
| latency | every reply delayed |
| protocol error | jobs answer header error 0x85/0x00; userdata error 0x8500 (Setup Communication still works) |

## 8. Built-in OPC UA server

On by default for families 1500 and 1200 (setting `opcua`), off for 300. Endpoint
`opc.tcp://<host>:4840`, no resource path, security None, anonymous. Namespaces: ns=1 the
application URI, ns=2 DI (registered, no types), ns=3 the PLC tags. Node ids are built from the TIA
symbol with every name quoted: `"Line".Speed` → `ns=3;s="Line"."Speed"`, array elements
`ns=3;s="Alarms"."Words"[0]`, M / I / Q tags `ns=3;s="Clock_1Hz"`. Folders: Objects > device >
DataBlocksGlobal > each DB, plus Inputs, Outputs, Memory (and Timers / Counters on 300).

Values come from the same memory image as S7comm, so writes on either side show on the other.
Optimized DBs are exposed here; SIM-area control tags are not.

| S7 type | OPC UA type |
|---|---|
| BOOL | Boolean |
| BYTE, USINT / SINT | Byte / SByte |
| WORD, UINT / INT | UInt16 / Int16 |
| DWORD, UDINT / DINT | UInt32 / Int32 |
| LWORD, ULINT / LINT | UInt64 / Int64 |
| REAL / LREAL | Float / Double |
| TIME, S5TIME, TIMER / LTIME | Int32 (ms) / Int64 |
| TOD / LTOD | UInt32 / UInt64 |
| COUNTER | Int16 |
| DATE, DT, DTL | DateTime |
| CHAR, STRING, WSTRING | String |

Device rename or a tag table change restarts the server (about 0.5 s). Faults: power off closes
the endpoint; comm loss suspends the listener and reads go Bad; protocol error answers reads with
BadCommunicationError.

## 9. Not implemented

S7comm-Plus (symbolic and optimized access), block upload / download and other PI services on
1200 / 1500, cyclic data, alarm messages, passwords and protection levels beyond the SZL report,
the S7-400 / H-system variants, multiple racks; on OPC UA: security policies, user authentication,
methods, Alarms & Conditions and the vendor type nodesets.

## 10. Values not confirmed on real hardware

Chosen defaults that a real CPU may report differently:
- the item code for an optimized DB (setting `optimizedDbError`);
- the PUT/GET-off error on writes (setting `putGetWriteError`), and whether Setup Communication and
  SZL still succeed with PUT/GET off (the sim answers them);
- what a wrong slot gets (setting `wrongSlot`), and what the client past the connection limit sees;
- the AmQ values and PDU caps per persona (settings `amq`, `maxPdu`);
- the contents of SZL `0x0000`, the `0x001C` records on a 1200 and their padding, and the raw
  `0x0131`, `0x0232` and `0x0424` bytes;
- whether reads and writes succeed in STOP on a 1200 / 1500 (the sim answers them), and the item
  code for a write-protected DB on a 1500.

Each is a setting or a single constant in the code, so it can be corrected without changing the rest.
