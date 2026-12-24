# enip-logix: what the simulator implements

An EtherNet/IP server with CIP explicit messaging and the Logix tag services, written in Node (strict TypeScript, run directly)
(`src/server/index.ts` for encapsulation and the Connection Manager, `src/server/cip.ts` for the
Message Router and objects, `src/logix/` for the tag database). This file describes the behavior in
the code; it is not a protocol reference. Multi-byte values are little-endian.

## 1. Ports

| Port | Use |
|---|---|
| TCP 44818 (`PROTOCOL_PORT`, on `BIND_HOST`, default every address) | encapsulation sessions, explicit messaging |
| UDP 44818 (same port) | ListIdentity and ListServices only (broadcast discovery); skipped if the port is taken |
| HTTP 8080 | sim-core config UI and API |

ListIdentity reports the IP in setting `advertiseIp`, else `ADVERTISE_IP`, else the socket's local
address, and the port in `LISTIDENTITY_PORT` (default 44818). TCP sessions are capped at setting
`maxSessions` (128); a connection past the cap is closed at once.

## 2. Encapsulation commands

| Command | Behavior |
|---|---|
| NOP `0x00` | ignored, no reply |
| ListServices `0x04` | one item: "Communications", version 1, flags 0x0120 |
| ListIdentity `0x63` | one identity item (vendor, device type, product code, revision, status, serial, name), state byte 3 |
| ListInterfaces `0x64` | zero items |
| RegisterSession `0x65` | protocol version must be 1 (else status 0x69); returns a random non-zero session handle |
| UnRegisterSession `0x66` | closes the TCP connection |
| SendRRData `0x6F` | unconnected request in a CPF data item `0xB2`; reply carries a null address item and `0xB2` |
| SendUnitData `0x70` | connected request: address item `0xA1` (O→T id) and data item `0xB1` (sequence + request) |
| anything else | encapsulation status 0x01 |

Wrong or missing session handle: status 0x64. A CPF without the needed items: status 0x03.
SendUnitData on an unknown connection, or one owned by another session: status 0x64. A repeated
sequence number on a connection resends the previous reply without running the request again.
Requests on one TCP connection are answered in order.

## 3. Connection Manager and routing

Requests to class 0x06 instance 1 are handled by the Connection Manager:

- **Unconnected Send `0x52`**: unwraps the embedded request and checks the route path. Nested
  Unconnected Send is refused with 0x08.
- **Forward Open `0x54`** and **Large Forward Open `0x5B`**: the connection path may hold a port
  segment plus `class 0x02 / instance 1` (Message Router), nothing else (else 0x01/0x0315).
  Connection size must be 16..511 bytes (Forward Open) or 16..`maxConnectionSize` (Large, default
  4002), else 0x01/0x0109 with the maximum. A duplicate connection triple (serial, vendor,
  originator serial) gets 0x01/0x0100. Past the connection limit (`maxConnections`, default 256, or
  the `maxConnections` control tag) the reply is 0x01 with `connLimitCode` (default 0x0113).
  Setting `largeForwardOpen: false` makes `0x5B` answer 0x08.
- **Forward Close `0x4E`**: closes the matching connection; unknown triple gets 0x01/0x0107.
- A connection is dropped after RPI × timeout multiplier (minimum 1 s) with no SendUnitData.
  Closing the TCP connection drops all its CIP connections.

**Routing.** A route of one backplane hop (port 1) to the controller's slot (setting `slot`, or the
`slot` control tag) reaches the controller. Any other slot inside the chassis (`chassisSize`,
default 10) answers 0x01/0x0204 after the request's timeout, capped at `emptySlotDelayMs` (2000 ms).
A slot at or past `chassisSize` answers 0x01/0x0312. Multi-hop or extended port segments answer
0x01/0x0311. Requests sent without Unconnected Send go straight to the Message Router.

Unconnected replies are capped at 504 bytes; connected replies at the connection size.

## 4. Message Router objects

| Class | Services |
|---|---|
| `0x01` Identity, instance 1 | Get_Attributes_All `0x01`; Get_Attribute_List `0x03` and Get_Attribute_Single `0x0E` for attributes 1-7 |
| `0x02` Message Router | Multiple Service Packet `0x0A` (each embedded request runs on its own; 0x1E if any fails; 0x11 if the reply is too large) |
| `0x64` controller name, instance 1 | Get_Attributes_All: length-prefixed device name (40 chars max) |
| `0x6B` Symbol | Get_Instance_Attribute_List `0x55` (controller or `Program:<name>` scope) |
| `0x6C` Template | Get_Attribute_List `0x03` (attributes 1-5); Read `0x4C` of the member definition block |
| `0x8B` wall clock, instance 1 | Get_Attribute_List (attrs 5, 6, 0x0A, 0x0B); Set_Attribute_List `0x04` (attrs 5, 6, 0x0A) shifts the sim's clock offset |
| `0xAC` change counters, instance 1 | Get_Attribute_List (attrs 1, 2, 3, 4, 10) |

Unknown classes answer 0x05, unknown instances 0x05, unknown services 0x08, unknown attributes 0x14
(or 0x0A with per-attribute status in a list reply).

**Symbol listing** returns, per symbol from the requested start instance, the instance id and any of
attributes 1-10 (name, symbol type word, addresses, dimensions, element size, external access).
Symbols with external access None are hidden. With setting `systemEntries` the list also holds
`Program:<name>`, `Task:MainTask`, `Map:Local` and a `__DEFVAL_` entry, as a real controller's list
does. A reply that would pass the size cap stops early with status 0x06; clients continue from the
last instance + 1.

**Templates.** Each UDT gets a template instance; its handle is a CRC of the member layout.
STRING is the predefined template 0x0FCE (LEN DINT, DATA SINT[82], 88 bytes). The template read
returns 8-byte member definitions, then `<name>;n<type letters>`, then member names. Partial reads
answer 0x06.

**Change counters.** The edit counter rises whenever the tag table, UDTs or settings change, and
when a simulated download finishes, so browsing clients refresh their tag list.

## 5. Tag services

On symbolic paths (`0x91` segments), symbol instance paths (class 0x6B + instance) and
`Program:<name>` scopes, with array indexes and UDT member names. On a symbol instance path a member can
also be a number (`0x28` / `0x29`): its position in the template, hidden BOOL hosts included. `Line.State` is
then `20 6B 24 <instance> 28 00`, and `Motor[0].Run` is `20 6B 24 <instance> 28 00 28 01`, as Ignition's
Logix driver sends them. A member number after a symbolic tag name answers 0x05.


| Service | Behavior |
|---|---|
| Read Tag `0x4C` | element count; replies with the type code (or `A0 02 <handle>` for structures) and data |
| Read Tag Fragmented `0x52` | adds a byte offset; status 0x06 while more data remains |
| Write Tag `0x4D` | type must match (a DINT write to a BOOL-array DWORD is allowed); count ≤ elements available |
| Write Tag Fragmented `0x53` | as above with a byte offset |
| Read Modify Write `0x4E` | OR / AND masks of 1, 2, 4, 8 or 12 bytes on integer tags or a single bit |

Errors: unknown tag, program or member 0x05; bad path 0x04; index past the end or count too large
0xFF/0x2105; byte offset past the data 0xFF/0x2104; type mismatch 0xFF/0x2107; write to a ReadOnly
tag 0x0F; short data 0x13; bad RMW mask 0x03. While the `download` control tag is on, every tag
service answers 0x05. Extra bytes after the declared elements in a write are ignored.

## 6. Data types and memory

Atomic types and codes: BOOL C1, SINT C2, INT C3, DINT C4, LINT C5, USINT C6, UINT C7, UDINT C8,
ULINT C9, REAL CA, LREAL CB, DWORD D3 (the storage of BOOL arrays). A BOOL reads as 0x00 / 0xFF;
any non-zero write sets it.

UDT layout (`src/logix/image.ts`): members align to their size (8 for LINT / LREAL, 4 for DINT,
REAL and nested structures); runs of BOOL members share hidden SINT host bytes named
`ZZZZZZZZZZ<udt><n>`; the structure size rounds up to 4, or 8 with 64-bit members.

Core tags map onto Logix tags through `address.tagPath` (`Line.Speed`, `Motor[3].Amps`,
`AI_Eng[2]`, `HMI_Cmd.3`, `Program:MainProgram.Count`). Several core tags can share one base tag;
unmapped members are plain controller memory. A client write to a member whose core tag is
read-only is accepted and then overwritten by the logic.

## 7. Reply format and status codes

Reply: service | 0x80, reserved, general status, extended status size in words, extended status,
data. General statuses used: 0x00, 0x01 (with an extended code), 0x02, 0x03, 0x04, 0x05, 0x06,
0x08, 0x0A, 0x0F, 0x11, 0x13, 0x14, 0x1E, 0x26 (path size), 0xFF (with 0x2104 / 0x2105 / 0x2107).

## 8. Modes, faults and simulator controls

The Identity status word holds the keyswitch (setting `keyswitch`, bits 12-13), the mode nibble
(bits 4-7: 6 Run, 7 Program, 5 Faulted), major fault bit 10 and minor fault bit 8.

| Sim state | On the wire |
|---|---|
| core not running | Program mode (or Faulted with `notRunningMode: faulted`); values freeze, reads and writes still work |
| catalog alarm in category `majorFault` | Faulted + bit 10; the logic stops until it clears |
| catalog alarm in category `minorFault`, or setting `minorFault` | bit 8 |
| power off | TCP and UDP closed |
| comm loss / flap | all sockets dropped; refuse: new connections closed at once |
| latency | every reply delayed |
| protocol error | Message Router requests answer `protocolErrorStatus` (default 0x02) |

Control tags (`address: { internal: true, control }`): `slot`, `maxConnections`, `download`.

## 9. Not implemented

Class 1 (implicit, UDP 2222) I/O; multi-dimensional arrays; BOOL arrays inside UDTs; STRING arrays
mapped to core tags; module-defined I/O tags; the Port object and backplane browsing; PCCC; file and
program upload / download; security (CIP Security, user authentication). Values that a real
controller may report differently (the 5069 product-name string, template type letters other than
for DINT and REAL members, the code returned at the connection limit) are settings or best guesses.
