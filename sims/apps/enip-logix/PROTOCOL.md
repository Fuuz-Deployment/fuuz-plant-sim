# enip-logix: what clients send and expect (research notes)

Research for PLAN.md §4.4. This describes the protocol from the **client's** side: what the
common client libraries and SCADA drivers send to a ControlLogix 5580 (1756-L8x) or CompactLogix
5380 (5069-L3xx), and what bytes they need back. It is not an implementation.

**Labels.** **[C]** means confirmed, with the source named (usually client source code, which tells us
what real controllers must return, because these clients work against real hardware).
**[U]** means unconfirmed: from memory of the CIP spec, a single forum post, or an inference.
Capture these from a real controller before relying on them.

All multi-byte values are little-endian unless stated otherwise.

### What changed in this pass (research pass 2)
- **Product codes settled** for 1756-L81E…L85E, all 5069-L3xx and 1769-L3x, from Logix Designer v38
  L5X exports (§4.2). The earlier 5069-L330ER = 218 guess is now confirmed. The codes are not sequential: **L306ER is 196, L310ER 216, L350ERM 195,
  L380ERM 228**.
- **A real ListIdentity reply from a 1756-L83E/B** (pycomm3 discussion #185) confirms the product name
  format `<catalog>/<series>`, rev 33.11, **state byte 3** and status `0x3170` (§4.1, §4.2).
- **Identity status bits 4–7 for Logix** (5 = faulted, 6 = Run, 7 = Program) and bits 14–15
  (changing modes / debug) are corroborated by two sources quoting Rockwell help (§4.2).
- **Wrong slot:** an empty slot gives `0x01/0x0204` (seen against a real L83E); a slot past the
  chassis gives `0x01/0x0312`. The Unconnected Send error reply carries **remaining path size +
  reserved**, per the Wireshark dissector (§5, §6).
- **Template name suffix:** real controllers return `Name;n` followed by **2 ASCII characters per
  member** (for example `my_UDT;nHAEA` for REAL, DINT). Over-reads return filler bytes with no error
  (§3.7, §8).
- External access mapping confirmed from pycomm3 (0 R/W, 1 reserved, 2 RO, 3 None).
- 5380 connection limits: 256 CIP / 120 TCP (secondary sources). 0x0113 meaning confirmed; whether a
  Logix actually returns it at the limit is still unconfirmed.
- New section §9: what FactoryTalk Optix's RA and Omron EtherNet/IP drivers expect, and the cost of
  an Omron NJ/NX persona.

---

## 1. Sources

Client source code (read on GitHub, raw view):
- pylogix comms: https://raw.githubusercontent.com/dmroeder/pylogix/master/pylogix/lgx_comm.py
- pylogix services: https://raw.githubusercontent.com/dmroeder/pylogix/master/pylogix/eip.py
- pycomm3 driver: https://raw.githubusercontent.com/ottowayi/pycomm3/master/pycomm3/logix_driver.py
- pycomm3 base: https://raw.githubusercontent.com/ottowayi/pycomm3/master/pycomm3/cip_driver.py
- pycomm3 constants: https://raw.githubusercontent.com/ottowayi/pycomm3/master/pycomm3/const.py
- pycomm3 status tables: https://raw.githubusercontent.com/ottowayi/pycomm3/master/pycomm3/cip/status_info.py
- pycomm3 class codes: https://raw.githubusercontent.com/ottowayi/pycomm3/master/pycomm3/cip/object_library.py
- pycomm3 packets: https://raw.githubusercontent.com/ottowayi/pycomm3/master/pycomm3/packets/ethernetip.py
- pycomm3 string types: https://raw.githubusercontent.com/ottowayi/pycomm3/master/pycomm3/cip/data_types.py
- libplctag session: https://raw.githubusercontent.com/libplctag/libplctag/release/src/libplctag/protocols/ab/session.c
- libplctag constants: https://raw.githubusercontent.com/libplctag/libplctag/release/src/libplctag/protocols/ab/defs.h
- libplctag tag I/O: https://raw.githubusercontent.com/libplctag/libplctag/release/src/libplctag/protocols/ab/eip_cip.c
- libplctag @tags and @udt: https://raw.githubusercontent.com/libplctag/libplctag/release/src/libplctag/protocols/ab/eip_cip_special.c
- st-ethernet-ip controller: https://raw.githubusercontent.com/SerafinTech/ST-node-ethernet-ip/master/src/controller/index.ts
- st-ethernet-ip tag list: https://raw.githubusercontent.com/SerafinTech/ST-node-ethernet-ip/master/src/tag-list/index.ts
- gologix (client and a small class 3 server): https://github.com/danomagnum/gologix

Server and simulator implementations:
- libplctag ab_server: https://github.com/libplctag/libplctag/tree/release/src/tools/ab_server
  (`cip.c`, `eip.c` read raw at `.../src/tools/ab_server/cip.c` and `.../eip.c`)
- cpppo (Python EtherNet/IP server and Logix simulator): https://github.com/pjkundert/cpppo
- OpENer (adapter stack, no Logix tags): https://github.com/EIPStackGroup/OpENer, not read in detail

Rockwell and vendor documents:
- Logix 5000 Data Access, 1756-PM020. Rockwell's PDF returns 403 to automated fetches. Read via the
  HTML mirror https://silo.tips/download/logix5000-data-access (2016 "D" edition). The current
  edition is 1756-PM020I (Sept 2025), not read.
- Rockwell "Access the ControllerDevice object" (Studio 5000 help). Every locale returns 403.
  Product codes below come from search-engine extracts of that page, for example
  https://www.rockwellautomation.com/en-in/docs/studio-5000-logix-designer/37-00/contents-ditamap/instruction-set/input-output-instructions/access-the-controllerdevice-object.html
- ODVA Declaration of Conformity listing 5069-L330ER/A at rev 37.012:
  https://marketplace.odva.org/uploads/product/doc_file/1973/11709_DOC_073025.pdf (from a search extract, not opened)
- Ignition Logix driver docs: https://docs.inductiveautomation.com/docs/8.3/ignition-modules/opc-ua/opc-ua-drivers/allen-bradley-ethernet/connecting-to-logix
- Ignition forum, class 0xAC change detection: https://forum.inductiveautomation.com/t/logix-driver-detect-edits-in-the-plc/40601
- Ignition forum, v21 instance-ID addressing: https://forum.inductiveautomation.com/t/allen-bradley-firmware-v20-and-prior/6658
- Kepware / TOP Server protocol modes: https://www.softwaretoolbox.com/topserver/html/clogixprotocols.html
- PTC article on logical modes vs firmware 20.19/20.57/20.58: https://www.ptc.com/en/support/article/CS420687 (title only)
- Wireshark dissectors, for checking captures: `epan/dissectors/packet-enip.c` and `packet-cip.c` in
  https://gitlab.com/wireshark/wireshark. Not read in detail; use them as the decoder in tests.

---

## 2. Client behaviour, per library

### 2.1 pylogix (Python)  [C: lgx_comm.py, eip.py]
- **Sequence:** TCP connect, then RegisterSession (`0x65`, length 4, protocol version 1). The
  session handle is read from offset 4 of the reply. If connected messaging is used, a Forward Open
  follows.
- **Forward Open size:** it first tries **Large Forward Open (0x5B) with ConnectionSize 4002**. If
  that fails, it falls back to **standard Forward Open (0x54) with 504**. The choice rule is
  `ConnectionSize <= 511` → 0x54, otherwise 0x5B.
  - Network parameters: standard `0x4200 + size`, large `(0x4200 << 16) + size`.
  - priority/tick `0x0A`, timeout ticks `0x0E`, O→T connection ID sent as `0x20000002`
    (a placeholder the target replaces), T→O ID random, connection serial random, vendor `0x1337`,
    originator serial `42`, timeout multiplier `3`, O→T RPI `0x00201234`, T→O RPI `0x00204001`,
    transport trigger `0xA3`.
  - Connection path: `[size words] 01 <slot> 20 02 24 01`, **not padded** (no reserved byte).
    `Micro800=True` sends no port segment.
- **Unconnected messages** are wrapped in Unconnected Send (`0x52` to `20 06 24 01`, timeout ticks
  `0xFF`) with route `01 <slot>`.
- **SendUnitData:** command `0x70`. Item `0xA1` (length 4) carries the O→T connection ID. Item
  `0xB1` begins with a **16-bit sequence count** that starts at 0, increments per request and wraps
  at 0x10000. The status byte is read at **fixed offset 48** (connected) or **42** (unconnected).
- **Tag list:** service `0x55` on class `0x6B`. The instance segment is 8-bit (`0x24`) below 256,
  otherwise 16-bit (`0x25 00`). It requests **attributes 1, 2, 8** (name, type, dims).
  - Records are parsed at fixed offsets from byte 50: `u32 instance, u16 namelen, name, u16 type,
    3×u32 dims`.
  - Paging: on status 0x06 it resumes at the last instance + 1. Status 0 ends the listing.
  - Names containing `Program:` are collected as programs. With `allTags=True` each program is then
    listed with a `0x91 "Program:X"` prefix.
- **Templates:** Get Attribute List (`0x03`) on `0x6C` requesting **attributes `[4, 3, 2, 1]`**.
  - It reads `u32` attr 4 at reply offset 10 and member count `u16` at reply offset 24. These
    offsets only work if **attribute 3 comes back as a 2-byte value with status 0** [C, inferred
    from the offsets; see §3.7].
  - Template read size: `words = attr4*4 - 23`, rounded up to a multiple of 4. Reads use `0x4C` on
    `0x6C/<id>` with data `u32 offset, u16 length` and continue on status 0x06.
  - Member names are split on `0x00`. The UDT name is the text before `;`. Bytes after `;` are read
    as 2 bytes per member, with the access right in the low 2 bits of the second byte.
- **Reads:** a first single-element `0x4C` read learns the type (the type byte is at offset 50).
  - Arrays are read with `0x52` fragmented, looping on status 6. **Each fragment's reply includes
    the type bytes again** (it skips 2 for atomic or 4 for struct on every chunk).
  - Batches go in Multiple Service Packet `0x0A` on `20 02 24 01`, packed up to ConnectionSize
    (default 508). Each reply segment is `status` at +2, `type` at +4, value at +6.
- **BOOL arrays:** type `0xD3`. **The client divides the index by 32 and reads DWORDs.** Bits of
  words are read as the whole word and masked on the client. Bit writes use RMW `0x4E`.
- **STRING:** a struct with handle `0x0FCE`, type `A0 02 CE 0F`, `u32 LEN` followed by the chars.
  Writes send the full struct with type `A0 02 CE 0F`.
- **Clock:** `GetPLCTime` is `0x03` on `0x8B/1` for attribute `0x0B` (u64 µs since 1970).
  `SetPLCTime` is `0x04` with attribute `0x06` (u64 µs) and `0x0A` (u8 DST).
- **Identity:** `GetDeviceProperties` sends `0x01` Get_Attributes_All on `01/01`, unconnected.
  `Discover` broadcasts ListIdentity on UDP to 255.255.255.255:44818 with a fixed 8-byte sender
  context, and **accepts only replies that echo that context**.

### 2.2 pycomm3 (Python)  [C: logix_driver.py, cip_driver.py, const.py]
- **open():** TCP, then RegisterSession (context `_pycomm_`). On init it then sends, in order:
  1. **ListIdentity over the TCP session.** If the product name starts with `2080` it is a Micro800.
  2. **Identity Get_Attributes_All**, unconnected, **wrapped in Unconnected Send**. The keyswitch is
     decoded from the status word (§4.2).
  3. If revision major ≥ 21, it sets **`use_instance_ids` (symbol instance addressing)**.
  4. **Controller name: Get_Attributes_All on class `0x64` instance 1** (Rockwell KB 23341),
     decoded as a STRING (u16 length + chars).
  5. **Tag list** (with program tags if requested), then all templates.
- **Forward Open:** Large first with size **4000** (net params `0x42000FA0`), RPI bytes
  `01 40 20 00` (~2.1 s). On any failure it falls back permanently to standard 0x54 with **500**
  (`0x43F4`).
  - The O→T ID is sent as 0. The client uses the ID from the reply.
  - FO path: size byte, no pad. **Forward Close path is padded** (size + reserved).
  - Sequence counter starts at 1 and wraps at 65535.
- **Route:** `ip` alone means `bp/0`. `ip/3` means `bp/3`. `ip/bp/0/enet/...` gives multi-hop.
- **Fixed offsets:** SendRRData service at 40 and status at 42. SendUnitData service at 46 and
  status at 48. ListIdentity identity item at offset 26. **So the CPF layout must be exactly the
  standard two items, with nothing extra (§3.2).**
- **Tag list:** `0x55`, attributes **1, 2, 3, 5, 6, 8, and 10 if rev ≥ 18**. The record is parsed in
  request order: `u32 inst, STRING(u16) name, u16 type, u32 address, u32 object address,
  u32 software control, 3×u32 dims, u8 external access`. Paging continues on status 6 at last + 1.
  - **Filters:** `Program:` records the program and is skipped. `Routine:` and `Task:` are recorded.
    `Map:` and `Cxn:` are skipped. Names with `:I` `:O` `:C` `:S` are kept as I/O modules. Any other
    name with `:` is skipped, as is any name starting with `__`, and **any symbol with bit 12
    (0x1000) set**.
  - `software_control & (1<<26)` marks a base tag (not an alias).
- **Templates:** attributes **4, 5, 2, 1**. Read size `attr4*4 - 21 - offset`, i.e. **2 bytes more
  than libplctag asks for** (§3.7).
  - Member info is 8 bytes: u16 info, u16 type, u32 offset.
  - Names: the first containing `;` is the template name. Predefined types (instance `<0x100` or
    `>0xEFF`) take the first string as the name, and `ASCIISTRING82` is renamed STRING.
  - Members starting `ZZZZZZZZZZ` or `__` are hidden.
  - A struct with exactly members `LEN, DATA(SINT[])` is treated as a string of size
    `structure_size - 4`.
- **Reads:** Multiple Service Packet grouping sized against `connection_size` (overhead 10). If a
  request exceeds it, it uses fragmented read.
  - BOOL arrays are read as DWORDs. **Writes to BOOL arrays must be whole DWORDs.** Bits use RMW.
  - Struct writes send `A0 02 <handle>`.
- **Clock:** `0x03` on `0x8B/1` with data `01 00 06 00` (attribute 6, ULINT µs).

### 2.3 libplctag (C; also behind the Node, .NET and Python wrappers)  [C: session.c, defs.h, eip_cip.c, eip_cip_special.c]
- **Sequence:** TCP, RegisterSession, then Forward Open if connected messaging (the default for
  Logix). **It never sends ListIdentity.**
- **Forward Open:** extended first, size **4000** (`MAX_CIP_LGX_MSG_SIZE_EX`), falling back to old
  0x54 with **504**.
  - Constants: secs/tick `0x0A`, timeout ticks `0x0E`, vendor `0xF33D`, orig serial `0x21504345`,
    multiplier `3`, **RPI 1,000,000 µs**, conn params `0x4200` / `0x42000000`, transport `0xA3`.
  - Connection timeout is taken as `RPI*4*8 = 32 s`. The client closes and reconnects after ~31 s
    idle.
- **Forward Open error handling:**
  - general `0x08` → retry with old FO.
  - general `0x01` + ext `0x0100` (duplicate) → retry with a new connection ID.
  - general `0x01` + ext **`0x0109`** → read the **supported size from the next u16** and retry
    smaller (minimum 500 for CIP).
  - anything else → unregister.
- **Packing:** requests marked `allow_packing` are batched into `0x0A` up to the negotiated size,
  at most 400 per packet.
  - The response must be `0x8A`, with a count equal to the number sent and offsets inside the data.
  - Connected sequence numbers are checked on the reply, so **echo the request's sequence count**.
- **Reads always use `0x52` Read Tag Fragmented** with an offset, even for small tags. Writes use
  `0x4D`, or `0x53` if the data exceeds one packet.
  - The first write does a read to learn the encoded type, then **echoes those exact type bytes**
    (struct: `A0 02 <handle>`).
- **Bit tags:** RMW `0x4E`: `u16 mask size (elem_size)`, OR mask, AND mask.
- **`@tags`:** `0x55`, path `[program 0x91 seg] 20 6B 25 00 <u16 inst>`, **attributes 2, 7, 8, 1**
  (type, element size, dims, name). Paging on 0x06 at last + 1, max instance 65535.
- **`@udt/<id>`:** Get Attribute List `0x03` on `20 6C 25 00 <id>` for **attributes 4, 5, 2, 1**.
  - The client expects a **30-byte payload** with attr4 at 6, attr5 at 14, attr2 at 22 and handle at
    28.
  - Then `0x4C` on 0x6C with size `4*attr4 - 23` rounded up to a multiple of 4.

### 2.4 st-ethernet-ip (Node)  [C: controller/index.ts, tag-list/index.ts]
- **connect(ip, slot):** RegisterSession, then Forward Open by default. Path `01 <slot>` plus
  `20 02 24 01`, no pad. Standard FO with size **500**, vendor `0x1337`. The Forward Close path is
  padded.
- **Setup:** Identity Get_Attributes_All (`01/01`), then the tag list.
  - The identity is parsed at fixed offsets: revision bytes 6/7, status u16 at 8, serial u32 at 10,
    name length u8 at 14, name from 15.
  - Status decode: `(s & 0xF0)==0x60` run, `0x70` program, any of `0x0F00` faulted.
- **Tag list:** `0x55` requesting only **attributes 1, 2**. The first request uses the raw bytes
  `25 00 00 00`, after that the logical builder. Programs are found by the `Program:` prefix.
  - Bit 12 is decoded as `reserved` and hidden by the `tagList` getter.
- **Reads/writes:** status 6 on a read triggers fragmented reads. **General 0xFF with ext 0x2105
  (8453) is used to probe array sizes** by retrying smaller.
  - Writes fragment when the data is over `480 - pathlen`. Multiple-service status `0x1E` is
    tolerated.
  - The scan loop runs every 200 ms.
- **Wall clock:** attribute 5 on `0x8B` (7 DINTs), **only if the product name contains "L8"**.

### 2.5 Ignition (Inductive Automation Logix driver)  [C/U]
- [C docs] It has settings for slot or connection path, **CIP Connection Size** (default 500 in
  8.1), CIP connection timeout, **Identity Request Frequency** (periodic Identity reads, a de facto
  keep-alive), max concurrent requests and automatic rebrowse.
- [C docs] **BOOL arrays are exposed as DWORD members**: `BOOL[64]` becomes `DWORD[2]`.
- [C forum] On firmware **v21+** it reads by **symbol instance ID** (CIP path `20 6B 25 00 <inst>`
  instead of the ASCII name). On v20 and earlier it uses symbolic addressing.
- [C forum, staff] Rebrowse detection "reads 5 un-named attributes as specified by 1756-pm020":
  **Get Attribute List on class 0xAC instance 1, attributes 1, 2, 3, 4, 10.**
- [U] It probably lists templates and symbols much like pycomm3. The exact attribute set is unknown;
  capture it with Wireshark against the simulator.

### 2.6 Kepware / TOP Server ControlLogix driver  [C/U]
- [C] It has three protocol modes:
  - **Symbolic:** ASCII names in Multi-Request packets.
  - **Logical Non-Blocking** (default): "physical address", i.e. instance IDs on v21+ [U].
  - **Logical Blocking:** whole-structure reads with member offsets parsed by the driver.
- [C] Connection size up to 4000. It falls back to 500 when the controller can't do more. At
  start-up it reads the firmware revision to pick a protocol.
- [C, PTC forum] It falls back to Symbolic on its own when logical mapping fails. **A simulator
  that only supports symbolic addressing will still work with Kepware, but in a degraded mode.**
- [U] Automatic tag generation uses the Symbol and Template objects, like the others.

### 2.7 gologix (Go)  [C: README only]
- The client has ReadMulti, ListAllTags, ListAllPrograms and UDT read/write. Its server side only
  handles class 3 data-table reads and writes and class 1 I/O. It is not a full Logix emulation.
  Useful as another independent client.

### 2.8 Existing servers: what they implement and skip
- **libplctag ab_server** [C: cip.c, eip.c]
  - Encapsulation: RegisterSession, UnRegisterSession, SendRRData, SendUnitData only. **No
    ListIdentity or ListServices.**
  - CIP: FO, FO-Ex, FC, Unconnected Send, PCCC, Read/Write (plain and fragmented), Multiple Service
    Packet. Response status `0x1E` if any sub-reply fails.
  - **No `0x55`, no templates, no RMW, no UDTs.** Tags are fixed from the command line, up to 3
    dims.
  - The FO path must exactly equal the configured path (else `0x05`). FO size masks are `0x1FF` and
    `0x0FFF`.
  - FO reply (30 bytes): `D4/DB 00 00 00 | O→T id | T→O id | serial | vendor | orig serial |
    O→T API | T→O API | 00 00`. Size rejection: `01 02 09 01 <u16 size>`.
  - Uses status `0x03` for most errors, which is not what a real controller returns.
  - **Quirk not to copy:** RegisterSession requires sender context == 0. pycomm3 sends `_pycomm_`
    and real PLCs accept any context.
- **cpppo** [C: README]
  - Has ListIdentity, ListServices, ListInterfaces (TCP and UDP), Read/Write Tag (plain and
    fragmented), Multiple Service Packet, Get/Set Attribute Single/All, Forward Open/Close, and an
    optional `--route-path` check (ignored by default).
  - Types: SINT/INT/DINT/REAL/BOOL/SSTRING/STRING and arrays.
  - **It does not mention Get Instance Attribute List, templates or UDTs**, and Large FO is not
    mentioned.
- **OpENer:** an adapter or target stack (Identity, TCP/IP, Ethernet Link, Connection Manager,
  Assembly). No Logix tag services. Only useful for reading the encapsulation and Connection Manager
  code.

**Conclusion:** no existing server satisfies pycomm3 or libplctag `@tags` / `@udt`, or Ignition's
instance-ID and 0xAC requests. This supports the plan's decision to write our own.

---

## 3. Minimum server feature set (byte-level)

### 3.1 Encapsulation (TCP 44818, and UDP 44818 for List* commands)
Header (24 bytes): `u16 command, u16 length, u32 session, u32 status, u8[8] context, u32 options`.
**Always echo the context bytes** [C: pylogix discover]. Reply `length` = bytes after the header.

| Cmd | Name | Notes |
|---|---|---|
| 0x0004 | ListServices | One item 0x0100: version 1, capability flags 0x0120 (CIP over TCP, class 0/1 UDP), name `Communications` (16 bytes, NUL padded). [U, spec] |
| 0x0063 | ListIdentity | TCP and UDP (broadcast). Layout in §4.1. pycomm3 sends it over TCP after registering. |
| 0x0064 | ListInterfaces | Reply with item count 0. [U] Cheap to add. |
| 0x0065 | RegisterSession | Body `u16 version=1, u16 options=0`. Return a non-zero random handle and echo the body. Reject version ≠ 1 with encap status 0x0069. [U] |
| 0x0066 | UnRegisterSession | No reply. Close the TCP socket. |
| 0x006F | SendRRData | Unconnected (UCMM). |
| 0x0070 | SendUnitData | Connected (class 3). |

Encapsulation error statuses [U, spec]: 0x0001 invalid/unsupported command, 0x0002 insufficient
memory, 0x0003 bad data, **0x0064 invalid session handle**, 0x0065 invalid length, 0x0069
unsupported protocol version. Send/Unit data with a wrong session must return 0x0064, not drop the
socket.

### 3.2 Common Packet Format (must match exactly; clients use fixed offsets)
- SendRRData request and reply: `u32 interface handle = 0, u16 timeout, u16 item count = 2`, then
  `{0x0000, len 0}` (null address) and `{0x00B2, len N}` (unconnected data) holding the CIP message.
  **The reply must have exactly these two items, so the CIP reply service byte lands at offset 40**
  [C: pycomm3 offsets 40/42, pylogix 42].
- SendUnitData: same prefix, then `{0x00A1, len 4, u32 connection ID}` and `{0x00B1, len N+2,
  u16 sequence count, CIP message}`.
  - The request carries the **O→T** ID (the one the server assigned). The reply carries the
    **T→O** ID (the client's), with **the same sequence count echoed** [C: libplctag checks it].
  - This puts the reply service at offset 46 [C: pycomm3].
- A repeated sequence count is a retry. Resend the cached reply rather than re-executing the write
  [U, spec; PM020 says retries reuse the count].
- No sockaddr info items (0x8000/0x8001) in class 3 replies.

### 3.3 Message routing: wrapped and unwrapped requests
Clients reach the controller in three ways, and **all three must work**:
1. **Unconnected Send** `0x52` on `20 06 24 01`. Request: `u8 priority/tick, u8 timeout ticks,
   u16 embedded length, embedded request, [pad byte if odd], u8 route size (words), u8 reserved,
   route`.
   - The route is `01 <slot>` (port 1 backplane), or extended forms (`0x11 len "ip"` and so on)
     that we should reject.
   - On success, return **the embedded service's reply directly**. It is not wrapped in a D2
     reply [U, spec; consistent with pylogix and pycomm3 parsing].
2. **A bare CIP request in SendRRData** (no Unconnected Send), for example st-ethernet-ip
   attribute reads and pycomm3 on Micro800.
   - The L8x embedded port and the 5380 *are* the controller, so handle it as addressed to the
     controller [U for real 1756-L8x: an L8x embedded port should behave this way; a 1756-EN2T in
     front of the CPU would answer as itself instead].
3. **Connected (SendUnitData)** after Forward Open. The path is fixed by the connection; requests
   go straight to the Message Router.

Note that **`0x52` is ambiguous**. On `20 06 24 01` it is Unconnected Send. On a tag path
(`0x91…` or `20 6B…`) it is Read Tag Fragmented. Dispatch by path [C: ab_server does this].

### 3.4 Connection Manager (`20 06 24 01`)
- **Forward Open `0x54`** request: `u8 tick, u8 timeout ticks, u32 O→T id (ignore), u32 T→O id,
  u16 conn serial, u16 vendor, u32 orig serial, u8 multiplier, 3 reserved, u32 O→T RPI, u16 O→T
  params, u32 T→O RPI, u16 T→O params, u8 transport (0xA3), u8 path size (words), path`.
  - The path is **not padded**. It is `01 <slot> 20 02 24 01`, sometimes with only `20 02 24 01`.
- **Large Forward Open `0x5B`:** same, but both params fields are u32. The size is the low 16 bits.
  - Clients ask for 4000 or 4002. Accept ≤ 4002 [U: 4002 is the commonly cited Logix maximum].
  - Standard: size is the low 9 bits, ≤ 511. Clients ask for 500, 504 or 508.
- **Success reply** (`D4` / `DB`, status 0, ext size 0): `u32 O→T id (server-chosen, random),
  u32 T→O id (echo), u16 serial, u16 vendor, u32 orig serial, u32 O→T API, u32 T→O API, u8 app
  reply size = 0, u8 reserved` [C: ab_server layout, matching libplctag and pycomm3 parsing].
  - Set API = RPI.
- **Errors:** reply `D4/DB 00 01 <ext size words> <ext…>`, then per spec `u16 serial, u16 vendor,
  u32 orig serial, u8 remaining path size, u8 reserved` [U for the trailer; clients ignore it].
  - Size too big: ext size 2, `0x0109`, followed by **u16 maximum supported size** [C: libplctag
    reads it].
  - Duplicate triplet (serial + vendor + orig serial still open): `0x0100` [C: libplctag retries].
  - Out of connections: `0x0113` [U, spec; pycomm3 only lists `0x011A`]. This is the "connection
    limit" fault in the plan.
  - Wrong slot: see §6.
  - The service is unsupported for 0x5B only if we model pre-v20 firmware (`0x08`). Clients then
    retry with 0x54 [C: libplctag, pylogix, pycomm3].
- **Forward Close `0x4E`:** `u8 tick, u8 ticks, u16 serial, u16 vendor, u32 orig serial, u8 path
  size, u8 reserved, path` (padded) [C: pylogix, pycomm3, libplctag].
  - Reply `CE 00 00 00 u16 serial, u16 vendor, u32 orig serial, u8 app reply size 0, u8 reserved`.
  - Unknown triplet: `0x01` / `0x0107` [U].
- **Inactivity timeout** = O→T RPI × `4 << multiplier` [C: libplctag computes 32 s from 1 s and ×32].
  - Examples: pylogix and pycomm3 ≈ 2.1 s × 32 ≈ 67 s; libplctag 32 s.
  - On expiry, free the connection silently. The next SendUnitData on it should fail [U: real
    behaviour is probably encap status 0x0064 or a dropped socket; capture it].
- Also drop all of a session's connections when its TCP socket closes.

### 3.5 Message Router and generic objects
- **Multiple Service Packet `0x0A`** on `20 02 24 01`: `u16 count, u16 offsets[count]` (from the
  start of the count), then requests.
  - Reply `8A 00 <status> 00`, `u16 count, u16 offsets`, replies. Status is **0x1E if any embedded
    reply failed**, else 0 [C: ab_server, libplctag constant `AB_CIP_ERR_PARTIAL_ERROR=0x1E`,
    st-ethernet-ip tolerates 30].
  - Must work both connected and inside Unconnected Send.
  - If the whole reply would exceed the connection size: [U] return the sub-replies that fit and
    give the rest status `0x06`? Better to reject the packet with `0x11` (reply data too large).
    Capture real behaviour; clients pre-size, so this is rare.
- **Identity `0x01/1`:** Get_Attributes_All `0x01` → `u16 vendor, u16 device type, u16 product
  code, u8 major, u8 minor, u16 status, u32 serial, SHORT_STRING product name` [C: st-ethernet-ip
  offsets, pycomm3 attribute list].
  - Also Get_Attribute_Single `0x0E` for attributes 1–7 [U: RSLinx-style tools use it].
- **Controller name, class `0x64` instance 1**, Get_Attributes_All: reply `u16 len + ASCII name`
  [C: pycomm3, KB 23341; the exact reply layout beyond what pycomm3 decodes is U].
- **Change detection, class `0xAC` instance 1**, Get_Attribute_List `0x03`, attributes **1, 2, 3,
  4, 10** [C: PM020, Ignition].
  - Types: 1 and 2 INT, 3, 4 and 10 DINT [C: PM020].
  - Meanings [U, single forum author]: 1 = edit counter, 2 = always 1, 3/4 = download finish/start
    time, 10 = ACD creation time.
  - **Bump attribute 1 whenever the simulator's tag set or UDTs change**, so Ignition rebrowses.
- **Wall clock, class `0x8B` instance 1:** Get_Attribute_List attributes **5** (7 DINTs:
  Y,M,D,h,m,s,µs), **6** (ULINT µs since epoch) and **0x0B** (u64 µs, local time?) [C: clients ask
  for them; the meaning of 0x0B vs 6 is U].
  - Set_Attribute_List `0x04` for 6 and 0x0A (DST flag).
- **Get Attribute List reply** format (used for 0x6C, 0xAC, 0x8B): `83 00 <status> 00 | u16 count |
  per attribute: u16 id, u16 status, value` [C: PM020; libplctag offsets match].
  - An unsupported attribute gets its own status `0x14` with no value. The general status is then
    `0x0A` (attribute list error) [C: PM020 lists 0x0A].

### 3.6 Symbol object `0x6B`: tag listing (`0x55` Get Instance Attribute List)
- **Request path:** optional `91 len "Program:MainProgram" [pad]`, then `20 6B`, then the instance
  as `24 xx`, `25 00 xx xx` or `26 00 xxxxxxxx`. Accept all three.
  - Data: `u16 count, u16 attr ids…`.
- **Reply:** `D5 00 <status> 00`, then for each symbol with instance ≥ the start: `u32 instance`,
  then **the requested attributes in the requested order** [C: pycomm3, libplctag and pylogix each
  ask a different set and order, and all parse in request order]:

| Attr | Type | Content | Asked by |
|---|---|---|---|
| 1 | STRING (u16 len + chars, no pad) | name | all |
| 2 | UINT | symbol type (below) | all |
| 3 | UDINT | memory address (any stable value) | pycomm3 |
| 5 | UDINT | object address (any stable value) | pycomm3 |
| 6 | UDINT | software control. Bit 26 set = base tag (not an alias) | pycomm3 |
| 7 | UINT | element size in bytes | libplctag |
| 8 | 3×UDINT | array dims (0 if unused) | pylogix, pycomm3, libplctag |
| 10 | USINT | external access: 0 Read/Write, 1 reserved, 2 Read Only, 3 None [C: pycomm3 `EXTERNAL_ACCESS` in https://raw.githubusercontent.com/ottowayi/pycomm3/master/pycomm3/cip/status_info.py] | pycomm3 (rev ≥ 18) |

- **Paging:** fill up to the available reply size (connection size, or ~500 unconnected) with
  whole records. If more remain, status **0x06**. The client resumes at last + 1 [C: PM020, all
  clients]. Instance IDs may be sparse [C: PM020].
- **Symbol type word** [C: PM020, pycomm3]:
  - bit 15 = structure
  - bits 13–14 = dimension count
  - bit 12 = system / hidden
  - bits 0–11 = atomic type code, or template instance ID for structs
  - for BOOL (0xC1), bits 8–10 = bit position
- **Atomic codes:** C1 BOOL, C2 SINT, C3 INT, C4 DINT, C5 LINT, C6 USINT, C7 UINT, C8 UDINT, C9 ULINT,
  CA REAL, CB LREAL, D3 DWORD (BOOL array storage) [C: PM020 for C1–C5/CA/D3; the rest U, standard
  CIP].
- **What a real list contains, which we should mimic so client filters get exercised** [C: pycomm3
  filters, PM020]:
  - User tags.
  - `Program:<name>` entries, one per program, which is how every client discovers programs.
  - `Task:<name>`, `Map:<module>` and `Cxn:…` entries.
  - Module I/O tags such as `Local:1:I` and `Local:1:O`.
  - `__`-prefixed hidden tags, some with bit 12 set.
  - Inside a program list: its tags plus `Routine:<name>` entries.
  - Tags with External Access = None are **not returned** [C: PM020].
- **Template ID ranges:** user UDTs 0x100–0xEFF. Predefined and module-defined types ≥ 0xF00 [C:
  PM020 and pycomm3 range checks].
  - STRING's symbol type is `0x8FCE` [U: very likely, since the handle is 0x0FCE].

### 3.7 Template object `0x6C`
- **Get Attribute List** on `20 6C 25 00 <id>` (or `24 <id>`):

| Attr | Type | Meaning |
|---|---|---|
| 1 | UINT | structure handle (16-bit CRC-like value; the one used in `A0 02 <handle>`) |
| 2 | UINT | member count |
| 3 | **UINT** | requested by pylogix. Meaning unknown. **pylogix's fixed offsets need a 2-byte value with status 0** [C: inferred from eip.py offsets 10 and 24] |
| 4 | UDINT | definition size in 32-bit words |
| 5 | UDINT | structure size in bytes on the wire |

- **Read Template `0x4C`** on the same path. Data `u32 byte offset, u16 bytes`.
  - Reply `CC 00 <status> 00` + bytes. Status 0x06 if more remain (client re-requests from
    offset + received) [C: PM020, all clients].
  - **Choose attr 4 so that `attr4*4 - 23` ≥ the real payload length.** Then:
    - **pad** the payload to the rounded-up length (libplctag, pylogix ask for a multiple of 4);
    - when a client asks past the end (pycomm3 asks for 2 more), **return what exists with status
      0**, not an error. [C: real controllers return a few non-NUL "garbage" bytes after the last
      member name when over-asked, with no error; maintainer comments in
      https://github.com/dmroeder/pylogix/issues/55 and the dump in issue #45. Padding with NULs is
      fine; clients split on NUL.]
- **Payload:**
  1. `member_count × {u16 info, u16 type, u32 offset}`. Info is the array length for arrays, the
     bit number for BOOL, otherwise 0. Type uses the symbol-type bit layout [C: PM020 examples].
  2. NUL-terminated template name `"<Name>;n" + 2 ASCII chars per member`. Real captures:
     `my_UDT;nHAEA` (REAL, DINT) and `my_UDT2;nEAEA` (DINT, DINT) [C: real controller bytes in
     https://github.com/dmroeder/pylogix/issues/45]. pylogix takes the low 2 bits of the second char
     of each pair as the access right ('A' = 0x41 → 1). Emit `E` + `A` for DINT and `H` + `A` for
     REAL. The first letter for other types is [U]; see §8 item 4.
  3. NUL-terminated member names, in member order.
- **BOOL members** are packed into hidden host SINTs named `ZZZZZZZZZZ<udt><n>` (type C2). Each BOOL
  member has type C1, info = bit (0–7) and offset = host SINT offset [C: PM020, pycomm3].
- **STRING template:** handle **0x0FCE**, structure size **88**, members `LEN` (DINT @0) and `DATA`
  (SINT[82] @4), name `ASCIISTRING82` [C: pylogix StringID 0x0FCE, pycomm3 rename; 88 = 4 + 82 + 2
  pad is U but standard]. Custom STRING_n types follow the same pattern with other sizes.
- **Layout and alignment of UDT data on the wire** [U]: members at Logix offsets (SINT 1, INT 2,
  DINT/REAL 4, LINT/LREAL 8 aligned). The struct size is rounded to 4, or to 8 if it contains 64-bit
  members. Pick one rule and keep attr 5 and the read data consistent.

### 3.8 Tag data services (Logix-specific, on symbolic or instance paths)
- **Tag path parsing** [C: ab_server, PM020, clients]:
  - `91 len name [pad to even]`, repeated for members (`Line.Speed` = `91 04 Line 91 05 Speed 00`).
  - Element indexes `28 u8`, `29 00 u16`, `2A 00 u32`, up to 3.
  - `Program:X` as the first `0x91` segment.
  - **Symbol instance form `20 6B 25 00 <inst>`**, optionally followed by member or index segments
    (needed for Ignition v21+, pycomm3 rev ≥ 21 and Kepware logical modes).
  - Program-scoped instance form: `91 "Program:X" 20 6B 25 00 <inst>`.
  - Bit members are **not** sent as segments. Clients read the word and mask [C: pylogix, pycomm3,
    libplctag].
- **Read Tag `0x4C`:** data `u16 elements`.
  - Reply `CC 00 <st> 00 <type> data`. Type is `u16 code` for atomic, or `A0 02 <u16 handle>` for
    structs.
  - If it does not fit: status **0x06** with as much as fits [C: PM020; st-ethernet-ip then
    switches to 0x52].
  - BOOL reads return `0x00` or `0xFF` [C: PM020].
- **Read Tag Fragmented `0x52`:** data `u16 elements, u32 byte offset`. Reply `D2 …`.
  - **Type bytes on every fragment.** Status 0x06 until the last chunk [C: pylogix skips the type on
    every chunk, PM020].
  - Chunk on element boundaries (ab_server uses multiples of 8 bytes) [C].
  - libplctag uses this for everything, so it is the most exercised service.
- **Write Tag `0x4D`:** data `<type> u16 elements data`. Type must match exactly, else
  **`0xFF` / `0x2107`** [C: PM020]. Non-zero BOOL is stored as 1 [C: PM020]. Reply `CD 00 00 00`.
- **Write Tag Fragmented `0x53`:** `<type> u16 total elements, u32 byte offset, data`. Reply
  `D3 00 00 00` per chunk.
- **Read-Modify-Write `0x4E`:** `u16 mask size (1, 2, 4, 8 or 12), OR mask, AND mask`. Result:
  `new = (old | OR) & AND`.
  - A bad size, or a size bigger than the element, gives `0x03` [C: PM020]. Reply `CE 00 00 00`.
- **BOOL arrays:** stored as DWORD (`D3`). **Element indexes in requests are DWORD indexes**: every
  client divides the bit index by 32 before sending [C: pylogix, pycomm3, Ignition docs].
  - The dims reported in the tag list for `BOOL[64]` [U: bits (64) or DWORDs (2)?] are an open
    question.
- **Out of range:** index beyond the end gives `0xFF` / `0x2105`. Offset beyond the end gives
  `0xFF` / `0x2104` [C: PM020]. st-ethernet-ip relies on 0x2105 for size probing.
- **Unknown tag or member:** `0x05` (path destination unknown) [C: PM020; ext 0x0000].
- **Malformed path:** `0x04` [C: PM020].

---

## 4. Identity values

### 4.1 ListIdentity reply (item 0x000C)  [layout U: CIP Vol 2; matches pycomm3 offset 26 and pylogix parsing]
`u16 item count = 1`, then:
- `u16 type 0x000C, u16 length`
- `u16 encap protocol version = 1`
- **sockaddr in big-endian**: `i16 family = 2, u16 port = 44818, u32 IPv4, 8 zero bytes`
- `u16 vendor, u16 device type, u16 product code, u8 major, u8 minor, u16 status, u32 serial`
- `u8 name length, name`
- `u8 state` = **3 (Operational)** for a running L83E [C: real reply in
  https://github.com/ottowayi/pycomm3/discussions/185]. pycomm3's `STATES` table: 0 nonexistent,
  1 self-testing, 2 standby, 3 operational, 4 major recoverable fault, 5 major unrecoverable fault,
  255 default. Whether a faulted Logix reports 4 here is [U]; keep 3 unless modelling a hard fault.

**Real reply decoded by pycomm3** (1756-L83E, discussion #185): vendor `Rockwell Automation/Allen-Bradley`
(1), type `Programmable Logic Controller` (14), product code **166**, revision **33.11**, status
bytes `b'p1'` = **0x3170** (Remote, Program mode, bit 8 minor recoverable fault set), serial
`00c8ffbd`, product name **`1756-L83E/B`**, state **3**. Use this as the first golden value.

The sockaddr IP is what discovery tools display. **In Docker it must be the address clients can
reach (configurable "advertised IP")**, not the container IP. UDP replies go back to the sender's
address and port.

### 4.2 Values

Vendor 1 and device type 14 for every Logix controller [C: Rockwell ControllerDevice doc extract;
real reply in https://github.com/ottowayi/pycomm3/discussions/185].

**Product codes** [C unless marked: Logix Designer v38.01 L5X exports of empty projects, one per
processor, committed as test data in https://github.com/joyautomation/nautilus/pull/389
("ProductType 14 for all"). Cross-checks: L83E = 166 also in the real pycomm3 reply above;
L320ER = 217 also in a search extract of Rockwell's "Access the ControllerDevice object" page]:

| Catalog | Code | | Catalog | Code |
|---|---|---|---|---|
| 1756-L81E | 164 | | 5069-L306ER | **196** |
| 1756-L82E | 165 | | 5069-L306ERM | 189 |
| 1756-L83E | **166** | | 5069-L310ER | **216** |
| 1756-L84E | 167 | | 5069-L310ER-NSE | 188 |
| 1756-L85E | 168 | | 5069-L310ERM | 190 |
| 1769-L30ER | 106 | | 5069-L320ER | **217** |
| 1769-L30ER-NSE | 109 | | 5069-L320ERM | 192 |
| 1769-L30ERM | 156 | | 5069-L330ER | **218** |
| 1769-L33ER | 107 | | 5069-L330ERM | 193 |
| 1769-L33ERM | 110 | | 5069-L340ER | **219** |
| 1769-L36ERM | 108 | | 5069-L340ERM | 194 |
| | | | 5069-L350ERM | **195** |
| | | | 5069-L380ERM | **228** |
| | | | 5069-L3100ERM | 230 |

We assume the L5X `ProductCode` equals the Identity attribute 3 value [U inference, but consistent
for L83E, the only one confirmed on the wire].
1769-L3x (5370) is context only: older firmware, no L8-style clock attribute.

| Field | 1756-L83E (ControlLogix 5580) | 5069-L330ER (CompactLogix 5380) | Status |
|---|---|---|---|
| Revision | 33.11 seen on real hardware; 35.11, 36.11 also realistic | 35.11 (PCDC lists all 5069-L3xxER /A at 35.011), 37.12 | **C** L83E 33.11 (pycomm3 #185). **C** 5069 Series A at 29.011…35.011, from Rockwell PCDC: https://compatibility.rockwellautomation.com/Pages/MultiProductCompareSelections.aspx?crumb=113&versions=61835%2C61004%2C61742%2C60314%2C59552%2C61612%2C59006%2C58615%2C58413%2C57385%2C59891%2C57331%2C57330%2C60113%2C57329%2C57328%2C57327%2C58763 . 37.012 from the ODVA DoC extract |
| Product name | `1756-L83E/B` | `5069-L330ER/A` | 1756: **C** on the wire (pycomm3 #185, and the pycomm3 docs example). 5069: format **C** by analogy (`<catalog>/<series>`), series A **C** (PCDC). The exact 5069 wire string is **U** (not seen in a capture). Other L8x are series B on current hardware [U]. st-ethernet-ip needs the name to contain `L8` for L8x clock reads |
| Serial | any u32, e.g. 0x00C8FFBD | any | free |

**Status word (Identity attribute 5, also GSV ControllerDevice.Status)** [C for the Logix meaning
of bits 4–7 and 12–15: Allen-Bradley GSV help as quoted in
https://forum.inductiveautomation.com/t/logix-device-status/24103 and the PLCtalk thread
https://plctalk.net/threads/logix5000-fault-status.137381 (search extracts); bits 8–11 C:
st-ethernet-ip, the same sources and the CIP spec]:
- bit 0: owned (set when an I/O connection is open). bit 2: configured.
- **bits 4–7, Logix mode: `0x1` flash update in progress, `0x4` flash bad, `0x5` faulted,
  `0x6` Run, `0x7` Program.** Logix uses this Rockwell meaning, not the generic CIP "extended
  device status". No value for a Test mode is listed in the sources [U whether one exists].
- bits 8–11 are fault flags: bit 8 minor recoverable, bit 9 minor unrecoverable, **bit 10 major
  recoverable, bit 11 major unrecoverable**. A minor fault (bit 8) is common in normal service: the
  real L83E above reports it while in Remote Program.
- **bits 12–13, keyswitch: 1 = RUN, 2 = PROG, 3 = REMOTE** [C: pycomm3 KEYSWITCH, and the GSV help].
- **bits 14–15: `01` = controller changing modes, `10` = debug mode (only in Run)** [C: same GSV
  sources].
- pycomm3 decodes the keyswitch only for low byte 0x60/0x70. Any other mode, such as faulted 0x50,
  gives keyswitch `"UNKNOWN"` without an error [C: `KEYSWITCH.get(...).get(..., "UNKNOWN")` in
  logix_driver.py]. st-ethernet-ip treats any of `0x0F00` as faulted.
- 5069-L3xx and 1756-L8x both have a physical mode switch, so all three keyswitch values apply.
- Suggested values:
  - Remote Run: `0x3060`. Remote Program: `0x3070`.
  - Remote Program with a minor fault (as seen on real hardware): `0x3170`.
  - Major recoverable fault (a type 4 program fault, for example), remote key: **`0x3450`** (mode 5
    plus bit 10). A Logix major fault stops logic, so the mode nibble becomes 5, not 6 [C for the
    mode value; the exact combination on the wire is U].
  - Hard RUN key: `0x1060`.
  - Set bit 0 (owned) only if we simulate an I/O owner.

---

## 5. Status codes clients act on

General status (byte 2 of every CIP reply; byte 3 = extended status size in words) [C:
pycomm3 status_info.py]:

| Code | Use in the simulator |
|---|---|
| 0x00 | success |
| 0x01 | connection failure: FO/FC/Unconnected Send errors with extended status |
| 0x03 | bad parameter (RMW mask size) [C: PM020] |
| 0x04 | path syntax error [C: PM020] |
| 0x05 | path destination unknown (unknown tag or member, missing instance); also **during a simulated download** [C: PM020] |
| 0x06 | partial data, more to come (lists, templates, fragmented reads) — **not an error** |
| 0x08 | service not supported |
| 0x0A | attribute list error |
| 0x10 | device state conflict (password or source locked; with 0x2101 for forces in hard RUN) [C: PM020] |
| 0x11 | reply data too large |
| 0x13 | not enough command data [C: PM020] |
| 0x14 | attribute not supported (per attribute in lists) |
| 0x15 | too much data |
| 0x1E | embedded service error (Multiple Service Packet) |
| 0x26 | path size invalid [C: PM020] |
| 0xFF | general error. Extended: 0x2104 offset beyond end, 0x2105 beyond end of object, **0x2107 type mismatch**, 0x2100 privilege, 0x2101 keyswitch, 0x2108 upload/download in progress, 0x2113 controller faulted [C: pycomm3 table; first three also PM020] |

Connection Manager extended codes under 0x01 [C: pycomm3 table]: 0x0100 connection in use /
duplicate, 0x0106 ownership conflict, 0x0107 connection not found, 0x0108 invalid connection type,
**0x0109 invalid connection size (+ u16 max)**, 0x0111 RPI not supported, 0x0114 wrong module,
0x011A application out of connections, 0x0203 connection timed out, **0x0204 unconnected message
timeout**, 0x0205 unconnected send parameter error, 0x0206 message too large, 0x0311 port not
available, **0x0312 link address not available**, 0x0315 invalid segment type. Also **0x0113
out of connections** ("Connection Manager has reached the max supported connections") [C for the
meaning: https://autosoln.atlassian.net/wiki/spaces/ACMDOCS/pages/190644398/ControlLogix+Error+Codes
and the CIP status list https://osdes.com/en/plc/cip_status.html. pycomm3 has no entry for it.
Whether a Logix sends 0x0113 or 0x011A at its limit is U].

**Error reply layouts** [C: Wireshark `dissect_cip_cm_data()` in
https://raw.githubusercontent.com/wireshark/wireshark/master/epan/dissectors/packet-cip.c]:
- **Unconnected Send failure** (a routing error raised by the Connection Manager, e.g. 0x0204,
  0x0311, 0x0312, 0x0315): `D2 00 <gen> <ext size> <ext…> u8 remaining path size, u8 reserved`.
  Wireshark always reads these 2 bytes for an unsuccessful Unconnected Send. If the *embedded*
  request reaches the controller and fails (unknown tag and so on), the reply is the embedded
  service's own reply (`CC 00 05 00`…), not a D2.
- **Forward Open / Forward Close failure**: `D4|DB|CE 00 <gen> <ext size> <ext…> u16 conn serial,
  u16 vendor, u32 orig serial`, then **optionally** `u8 remaining path size, u8 reserved` (Wireshark
  checks the length first). Send them. Every client ignores them.

---

## 6. Quirks and behaviours to simulate

- **Wrong slot**: two cases.
  - Route `01 <n>` to an **empty slot inside the chassis**: the request is put on the backplane and
    nobody answers, so after the Unconnected Send timeout the reply is **`0x01` / ext `0x0204`
    (unconnected message timeout)** [C: real 1756-L83E, `get_module_info(0)` with the CPU in slot 1
    returned `(01, 204)`, https://github.com/ottowayi/pycomm3/discussions/185]. The delay matters:
    hold the reply for the Unconnected Send timeout (from the request's tick/timeout bytes, capped
    at a few seconds) before sending it.
  - **Slot number past the chassis size**: `0x01` / ext **`0x0312`** (link address not valid)
    [C for meaning, single forum sources: PLCtalk "slot number greater than rack size", the ACM
    error guide above; not seen in a capture].
  - Kepware logs `0x01/0x0315` for bad path segment types (for example a non-port segment in the
    route).
  - Both errors use the D2 layout with remaining path size (§5).
  - A slot with another module (e.g. a 1756-EN2T or I/O card) would accept the Forward Open to its
    own Message Router. Tag reads then fail with `0x05` or `0x08`.
  - Make the code configurable. Default: empty slot → `0x01/0x0204` after the timeout; slot >
    chassis size (configurable, e.g. 10) → `0x01/0x0312` immediately.
  - CompactLogix 5380: the controller is always slot 0. Port 1 slot n>0 are local 5069 I/O modules.
- **PROGRAM mode** [C: PM020 says nothing against it; widely known]: CIP reads **and writes**
  still succeed. Values only "freeze" because logic is not scanning, so the simulator should stop
  updating values but keep accepting writes.
  - Identity status changes to 0x7 mode.
  - The plan says "reads OK, values freeze". Add "writes accepted".
- **Major fault** [U]: tag services keep working. Status word bit 10 is set and the mode goes to
  faulted or program. Model `S:FAULT`-style info as tags, not as protocol errors.
- **Download in progress** [C: PM020]: return `0x05` to tag services and bump the 0xAC counters
  afterwards. Ignition and PM020-compliant clients then refresh symbols and templates.
- **Online edit / tag set change:** increment 0xAC attribute 1 [C: forum; PM020 says rebrowse on
  any change].
- **Max connections**: CompactLogix 5380 **256 EtherNet/IP (CIP) connections and 120 TCP
  connections** [secondary: jumbled extract of Rockwell selection guide 1769-SG003
  https://literature.rockwellautomation.com/idc/groups/literature/documents/sg/1769-sg003_-en-p.pdf
  and a blog citing 5069-UM001; the PDFs return 403]. ControlLogix 5580 embedded port: **U**. The
  1756-TD001 tables list 256 CIP / 128 TCP for a 1756-EN2x and 528 / 512 for a 1756-EN4TR, but no
  embedded-port figure was found. Rockwell's developer guide also mentions 32 *cached* MSG
  connections (a different limit). Make the limits configurable: preset 5380 = 256 / 120, 5580 =
  256 / 128 [U]. At the limit reject the FO with `0x01/0x0113` (configurable to `0x011A`) and keep
  the session. A TCP connect beyond the TCP limit: refuse or reset [U].
- **Connection timeouts:** RPI × multiplier, as in §3.4. libplctag reconnects after ~31 s idle by
  design, so expect regular Forward Close, Forward Open cycles in logs.
- **Sequence counts:** echo them. Handle wrap (pylogix wraps 0xFFFF→0, pycomm3 starts at 1).
  Treat a repeat as a retry.
- **Slow responses / drops:** clients time out at 5 s (pycomm3 socket default), 10 s
  (st-ethernet-ip) or 2 s (Unconnected Send timeout in st-ethernet-ip). Inject delays around those
  values to test client recovery.
- **Sender context:** echo it. Never require it to be zero (unlike ab_server).
- **TCP framing:** clients pipeline requests (libplctag with several tags, Ignition "max concurrent
  requests"). Read from the stream by encapsulation length. Never assume one packet per read.
- **Firmware gating** [C: pycomm3 const]: present rev ≥ 21 so clients use instance IDs. Rev ≥ 20
  enables large connections. Rev ≥ 18 adds the external-access attribute.
  - L8x and 5380 firmware starts at v28 or later anyway (L8x and 5380 install docs list v28 to v30
    minimums), so presets in the 33–37 range are realistic.
- **ListIdentity on UDP:** answer broadcasts on any interface. pylogix, pycomm3 and cpppo
  discovery all broadcast to 255.255.255.255:44818. Docker bridge networking blocks broadcast from
  the host, so document that discovery needs host networking or a direct unicast.

---

## 7. Test clients

| Client | Why | Covers |
|---|---|---|
| **pycomm3** | Strictest parser: ListIdentity over TCP, class 0x64 name, attrs 1/2/3/5/6/8/10, template rules, instance IDs | init, tag list, UDTs, strings, BOOL arrays, RMW, clock |
| **pylogix** | Large FO 4002 then 504, attr-3 template quirk, UDP discover with context check | discovery, reads/writes, fragmented, multi-service |
| **libplctag** (`list_tags_logix`, `tag_rw2` tools, or the Node/.NET/Python wrappers) | Always uses 0x52; `@tags` attrs 2/7/8/1; `@udt` 30-byte check; 0x0109 size negotiation; idle reconnect | read frag, write frag, RMW bits, packing, reconnect |
| **st-ethernet-ip** (Node) | Status bits from Identity, attrs 1/2 listing, 0x2105 size probing, 200 ms scan | identity, program/run status, scan load |
| gologix (Go) | Independent implementation | multi-read, UDT |
| cpppo client (`python -m cpppo.server.enip.client`, `…list_identity_simple`) | Unconnected, `--route-path` style addressing | UCMM reads, ListIdentity, ListServices |
| Wireshark (enip/cip dissectors) | Byte-level check of every reply; malformed-packet warnings | all |
| Ignition (trial) | Instance-ID reads, 0xAC polling, Identity polling, browse | SCADA acceptance |
| Kepware KEPServerEX (demo) | Logical Non-Blocking/Blocking vs Symbolic fallback, auto tag generation | SCADA acceptance |

Golden-file tests: capture the same exchanges from a real L83E and 5069-L330ER if one is ever
available, and diff them byte for byte against the simulator (see open questions).

---

## 8. Open questions (capture from real hardware or deeper reading)

1. ~~Product codes~~ **Settled** (§4.2): all 5580, 5380 and 5370 codes from Logix Designer v38
   L5X exports. ListIdentity `state` = 3 [C]. **Still open:** the exact 5069 product name string on
   the wire (expected `5069-L330ER/A`), and whether the Identity product code always equals the L5X
   code (true for L83E).
2. **Mostly settled** (§4.2): mode nibble 5 = faulted, 6 = Run, 7 = Program; bits 8–11 fault flags;
   bits 14–15 changing modes / debug. **Still open:** which of bit 10 or bit 11 a given Logix major
   fault type sets; whether the ListIdentity state byte changes to 4 or 5 when faulted; a Test mode
   value, if any.
3. **Settled** (§5, §6): empty slot → `0x01/0x0204` after a timeout (real L83E); slot past the
   chassis → `0x01/0x0312` (forum and error guides only). The Unconnected Send error reply carries
   `remaining path size, reserved` (Wireshark dissector).
4. **Partly settled.** Bytes after `;n`: 2 ASCII characters per member, from real dumps
   (`my_UDT;nHAEA` = REAL, DINT; `;nEAEA` = DINT, DINT). The second character is 'A' in every
   sample, and pylogix reads its low 2 bits as access. **Still open:** the first-character
   alphabet for other types (SINT, INT, BOOL, struct, arrays) and the second character for read-only
   members. Read Template over-read: real controllers return filler bytes with status 0 [C, pylogix
   #45/#55]. Attribute 3 is a **2-byte value with status 0** [C by pylogix offsets]. Its meaning is
   still U (no public source found). Suggest returning the same value as attribute 1 or 0.
5. **Still open.** BOOL arrays appear as type DWORD (0xD3) and clients use DWORD element indexes
   [C: pycomm3 docs "implemented as DWORD arrays in the PLC", Ignition docs]. Whether attribute 8
   dims count bits or DWORDs was not found. pycomm3's request parser treats a user index as a bit
   number and converts it, which works either way. Default: report dims in DWORDs (matches type
   0xD3 and Ignition's `DWORD[2]` view) and test with pycomm3.
6. External access **settled**: 0 R/W, 1 reserved, 2 RO, 3 None [C: pycomm3 status_info.py].
   Symbol type of `Program:` / `Task:` / `Map:` entries is still open.
7. What Ignition and Kepware request at browse time beyond 0x55, 0x6C and 0xAC (for example
   `0x55` on class 0x6C, or class 0x68/0x6A physical-memory services in Kepware logical modes).
   Capture with Wireshark against the simulator and add whatever fails with 0x08.
8. **Partly settled** (§6): 5380 = 256 CIP / 120 TCP (secondary sources). 0x0113 means "out of
   connections" [C]. **Still open:** the 5580 embedded-port figures, and whether a real controller
   sends 0x0113 or 0x011A at the limit.
9. Multiple Service Packet behaviour when the combined reply overflows the connection size.
10. Behaviour of a stale connection ID on SendUnitData (encap error vs CIP error vs socket close).
11. Class 0x8B attribute 0x0B vs 6 semantics (UTC vs local).
12. RSLinx / FactoryTalk Linx RSWho browsing (Port object 0xF4, backplane enumeration) is **out of
    scope**. Studio 5000 online access is impossible (proprietary services).
13. New, from §9: what FactoryTalk Optix's RA driver sends for online import and for the
    Controller variables (Identity? 0xAC?). Capture it with Wireshark against the simulator.

---

## 9. Client drivers: FactoryTalk Optix (RA and Omron)

Sources (Optix 1.4.1.7 help, all loaded):
- RA driver: https://help.optix.cloud.rockwellautomation.com/1.4.1.7/en/creating-projects/communication-driver/Ra-ethernet-ip-driver.html
- Omron driver: https://help.optix.cloud.rockwellautomation.com/1.4.1.7/en/creating-projects/communication-driver/omron-ethernet-ip-driver.html
- Station references: `.../1.4.1.7/en/Reference/FTOptix-RAEtherNetIP/ObjectTypes/RAEtherNetIPStation.html`,
  `.../RAEtherNetIPDriver.html`, `.../FTOptix-OmronEthernetIP/ObjectTypes/OmronEthernetIPStation.html`
- Overview and operation codes: `.../communication-driver/Communication-drivers-overview.html`,
  `.../Read-write-operation-codes.html`

The pages document configuration, not wire behaviour, so everything about bytes on the wire below
is [U] until captured.

### 9.1 RA EtherNet/IP driver
- **Connection:** one property, **`Route`**, a string of the form `IP\Backplane\Slot`, e.g.
  `192.168.1.10\Backplane\1`. A 1756-CMEE in the chassis can use `\Backplane\<slot>` without
  Ethernet. Also `Timeout` (Duration) and `EnableExtendedProperties` (Boolean). **No connection-size,
  connected/unconnected or concurrency setting is exposed.** We have to detect the size it asks for
  (expect Large FO 4002/4000 with a fallback to 504, as in Rockwell's other clients [U]).
- **Simulator impact:** the route always ends in a backplane slot, so `01 <slot>` handling (§3.3,
  §6) is on the main path. For a 5380 the user enters `IP\Backplane\0`.
- **Tag import:** both **online** (from the controller) and **offline** (L5X or ACD file, per
  1756-RM014). The driver property `AllowRuntimeTagImport` imports tags at runtime from the
  controller. Online import means the Symbol (0x6B) and Template (0x6C) listing must work for
  Optix as well [U which attributes it asks for]. AOIs import as structures. The help says AOI
  members should be made Read Only or Output in the controller, so **external access (attribute 10)
  and template member access bits matter**.
- **Supported targets:** ControlLogix 5560/5570/5580, GuardLogix 5570/5580, Compact GuardLogix
  5370/5380, CompactLogix 1768, 1769-L3x, 5370, 5380, 5480, firmware v20, v24, v28 and later.
  1756-ENET is not supported. Redundancy (IP swapping) on 5580 needs v33 or later. Our 1756-L83E and
  5069-L330ER presets at v33–v37 are inside the supported range.
- **Controller variables** (22 read-only, under the station): Vendor, Product type, Product code,
  Major rev, Minor rev, Catalog number, Controller name, Mode (Run, Program, Fault, Remote Run,
  Remote Program), Run mode, Present, Synchronized, Synchronization state, four fault Booleans
  (recoverable/unrecoverable × major/minor), Path, plus counters (Active data items, Failed data
  items, Optimized blocks, Activity counter). These map one to one onto the **Identity object**
  (vendor, device type, product code, revision, product name as catalog number, status-word mode,
  keyswitch and bits 8–11) and the **class 0x64 controller name**. So Optix exercises exactly the
  §4.2 status word. "Fault" as a mode confirms that the faulted nibble (5) is visible to clients.
  "Synchronized" probably compares the controller's tag and type definitions against the imported
  ones (likely via 0xAC or template handles) [U].
- **Errors:** Optix shows only four operation codes per read/write: `Good`, `BadNoCommunication`
  (timeout, from the station's Timeout), `BadCommunicationError` (controller returned an error),
  `BadConfigurationError` (bad tag configuration, e.g. invalid address). No CIP code mapping is
  documented. Expect `0x05` on an unknown tag to show as BadConfigurationError or
  BadCommunicationError [U]. Both are fine for fault-injection tests.
- **Data types:** not listed on the page. Assume the standard Logix set (§3.6).

### 9.2 Omron EtherNet/IP driver
- **Station properties:** `IPAddress`, `Port` (must match the controller, i.e. 44818), `Timeout`
  (ms), **`CpuSlot`** (slot of the CPU in the rack), **`MaximumJobSizeInBytes`** (0 = 504, which is
  also the maximum). A 504-byte cap means a standard Forward Open (≤ 511) or unconnected messaging,
  never Large FO [U which one].
- **Tag import: offline only**, from a Sysmac Studio TXT export of variables with Network Publish
  set to "Publish only". No online browse, so the driver does **not** need Omron's tag-listing
  service (0x5F on class 0x6A, per https://github.com/libplctag/libplctag/issues/466).
- **Targets:** "may support" NJ, NX and NU series. Tested with NJ301-1100 fw 1.09 and NJ101-9000
  fw 1.50.
- **Types:** BOOL, BYTE, WORD, DWORD, LWORD, SINT, INT, DINT, USINT, UINT, UDINT, LINT, ULINT, REAL,
  LREAL, TIME, DATE, TIME_OF_DAY, DATE_AND_TIME, STRING(256), and arrays up to 3 dims. (The page's
  byte lengths for DINT and LINT are wrong as printed.)

### 9.3 Is an Omron NJ/NX persona cheap?
**Mostly yes, for the Optix Omron driver**, because it needs only symbolic read/write and no
browsing:
- Reuse encapsulation, sessions, Forward Open (standard size only), Unconnected Send with a
  `01 <CpuSlot>` route, Multiple Service Packet and Read/Write Tag (0x4C/0x4D, `0x91` symbolic
  paths). Omron uses the same 0x91 segments and 16-bit instance segments [C: libplctag #466].
- Persona differences to add:
  - Identity: vendor **47 (OMRON)**, device type **0x0C (Communications Adapter)** [C: ODVA
    marketplace listing for NJ501-1x00, https://marketplace.odva.org/products/1099-nj501-1x00],
    product code and name strings [U].
  - **Type codes:** Omron adds `0xD0` STRING (not Logix's 0x0FCE struct), `0xD1` BYTE, `0xD2` WORD,
    `0xD4` LWORD, and date/time codes (`0x08` DATE, `0x09` TIME, `0x0A` DT, `0x0B` TOD, `0xDB`
    TIME) [C: libplctag #466 enum, reverse-engineered]. Structures use `0xA0`/`0xA2`, arrays
    `0xA3`. This is a per-persona type table plus a STRING encoder.
  - BOOL arrays are packed into words, as on Logix [C: same issue].
  - Omron's extended status is reportedly 16-bit [U: libplctag #466 comment].
  - No 0x6B/0x6C/0xAC needed for Optix (offline import). Omron's listing (0x5F on 0x6A) is
    needed only for libplctag-style browsing clients, and it is out of scope.
- Estimate: a few hundred lines (persona config, type table, STRING codec, name-based tag store
  with Omron types). Most of the effort is confirming the wire details (STRING read layout, struct
  read type bytes, whether `CpuSlot` is routed via Unconnected Send) with a real NJ or with the
  Omron W506 manual's "CIP message" chapter (not read: PDFs do not decode here).
