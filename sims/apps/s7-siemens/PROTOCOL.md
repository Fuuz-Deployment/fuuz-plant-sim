# s7-siemens: S7comm protocol research (client's point of view)

Research for PLAN.md §4.5. Goal: a server on TCP 102 that any third-party S7comm client
cannot tell apart from a CPU 1516-3 PN/DP, a CPU 1215C or (optionally) a CPU 315-2 PN/DP.
No simulator code here.

**Legend.** **[C]** = confirmed, with the source number in brackets (for example [C:S3]).
**[D]** = derived by working out byte offsets from confirmed client source (shown as the
arithmetic). **[U]** = unconfirmed: from memory, common community knowledge or a secondary
source. Treat it as a hypothesis until a capture from a real CPU proves it.

### What changed in this pass (identity / error-code research, sources S25-S39)
1. **SZL 0x0011 from real CPUs found** (python-snap7 issue #783, raw dumps): S7-1500 returns **5 records
   (0x0001, 0x0006, 0x0007, 0x0080, 0x0081)**, S7-1200 returns **3 (0x0001, 0x0006, 0x0007)**, and the
   1200 puts the MLFB in record 0x0007 too. Firmware bytes `56 02 09 02` = V2.9.2 (1516F), `56 04 06 00`
   = V4.6.0 (1214C) confirmed. MLFB format `"6ES7 516-3FN02-0AB0 "` (space after 6ES7, one trailing
   space to 20 chars) confirmed for 1500 and 1200. §5 rewritten.
2. **Snap7-family clients show the 1500's boot loader version, not its firmware.** That is real-world
   behaviour to reproduce, not a bug of ours (§5.4).
3. **Real 1500 0x001C (via nmap, CPU 1512C-1 PN FW 2.9.8):** AS name `S71500/ET200MP station_1`,
   copyright `Original Siemens Equipment`, serial prefix `S V-`, plant id empty. Confirmed.
4. **PUT/GET off on an S7-1500 (1511F-1 PN FW V2.9.7): every classic read refused with header error
   0x81/0x04**, confirmed on hardware. One PLC4X report gives **0x83/0x04 on a write** (CPU not named).
   1200 is still unconfirmed.
5. **0x81/0x04 is also what a 1212C (FW V4.7.3, PUT/GET on) returns for block upload.** Confirmed.
6. **Write to a write-protected DB on a 1214C (FW V4.2) = item code 0x03, no header error.** Confirmed from a capture.
7. **Wrong DB number on an S7-1500 = "Object does not exist" (0x0A)**, and an S7-1500 accepted **slot 0**
   (S7.Net, TSAP 0x0300). Confirmed (user report).
8. **PDU:** S7-1200 FW 2.2 / 3.0.2 negotiates **240** (confirmed). One report has FW 4.x at **480**. 1516 at 960 is
   still second-hand.
9. **0x0424 is answered** by 1212C V4.7.3, 1511F V2.9.7 and 1200 FW 3.0.2 (RUN read back). Confirmed. Old 1200 FW 3.0.2
   **refuses 0x001C and 0x0232** ("function refused by CPU"). Confirmed.
10. Optimized-DB code, wrong-slot refusal, STOP behaviour, AmQ and SZL-unknown codes on 1200/1500 are **still
    open** (§12).
11. Conpot's S7 identity is placeholders only (not a real CPU), and HoneyPLC's 1200/1500 personas are
    hand-edited Snap7 arrays. Both were downgraded to secondary.
12. New §13: FactoryTalk Optix S7 TCP driver (OP channel by default, slot 2 default, 243-byte job cap,
    non-optimized only, PUT/GET required).

---

## 1. Sources

| # | Source | What it gave |
|---|---|---|
| S1 | Snap7 server page, https://snap7.sourceforge.net/snap7_server.html | Server feature list, "looks like a CPU 315-2PN/DP", callbacks, events |
| S2 | Snap7 1.4.2 source (Debian mirror), `src/core/s7_server.cpp`, https://sources.debian.org/data/main/s/snap7/1.4.2+dfsg-1/src/core/s7_server.cpp | SZL dispatch, PDU negotiation, read/write error paths, CPU status handling |
| S3 | Snap7 1.4.2 `src/core/s7_firmware.h` (same mirror) | Canned SZL byte arrays and identity strings |
| S4 | Snap7 1.4.2 `s7_isotcp.cpp` / `s7_isotcp.h` / `s7_server.h` / `s7_types.h` (same mirror) | COTP CC built by echoing the CR, no TSAP check; IsoPayload_Size 4096, MinPduSize 240, MaxVars 20, area codes, Code7* error values |
| S5 | Snap7 1.4.2 `s7_micro_client.cpp` (same mirror) | Client SZL ids, indexes and parse offsets; remote TSAP formula |
| S6 | Snap7 client page, https://snap7.sourceforge.net/snap7_client.html (section 1200_1500) | 1200/1500 requirements and the function compatibility table |
| S7 | node-snap7 server docs, https://app.unpkg.com/node-snap7@1.0.9/files/doc/server.md | S7Server API, `readWrite` event in resourceless mode, SetCpuStatus, params |
| S8 | node-snap7 repo, https://github.com/mathiask88/node-snap7 | v1.0.9 bundles snap7 1.4.2, prebuild + compile fallback, "S7Server implementation has some bugs" |
| S9 | ioBroker forum thread, https://forum.iobroker.net/topic/68224/s7-adapter-funktioniert-nicht-mehr-noch-node-update/26 | node-snap7 ABI / rebuild failures on Node 22 (Nov 2025) |
| S10 | python-snap7 (3.x pure Python) server source, https://raw.githubusercontent.com/gijzelaerr/python-snap7/master/snap7/server/__init__.py | A second server implementation: SZL contents, error codes, COTP handling |
| S11 | python-snap7 3.x `connection.py`, https://raw.githubusercontent.com/gijzelaerr/python-snap7/master/snap7/connection.py | Client CR bytes, TSAP defaults, CC validation |
| S12 | python-snap7 docs: intro (3.0 is pure Python), error reference, TIA config: https://python-snap7.readthedocs.io/en/latest/introduction.html , /error-reference.html , /tia-portal-config.html | PUT/GET-off symptom = header error class 0x81 code 0x04; "function refused by CPU" |
| S13 | nodeS7 source, https://raw.githubusercontent.com/plcpeople/nodeS7/master/nodeS7.js | CR / setup bytes, 960 PDU, 8 AmQ, item encoding, no SZL |
| S14 | S7.Net Plus source, https://raw.githubusercontent.com/S7NetPlus/s7netplus/main/S7.Net/Protocol/TsapPair.cs , `PLCHelpers.cs`, `PlcAsynchronous.cs` | TSAP 0x0100 / 0x03xx, setup 960 PDU, AmQ 3/3, ReadStatus = SZL 0x0424 byte 37 |
| S15 | gos7, https://raw.githubusercontent.com/robinson/gos7/master/tcpclient.go and `client.go` | TSAP formula, PG/OP/Basic = 1/2/3, PDU 480, error byte offsets |
| S16 | Apache PLC4X S7 docs, https://plc4x.apache.org/plc4x/latest/users/protocols/s7.html | Connection options, controller-type autodetect via SZL, address syntax |
| S17 | PLC4X Go source, https://apache.googlesource.com/plc4x/+/HEAD/plc4go/internal/s7/ (`Connection.go`, `UserDataService.go`, `TsapIdEncoder.go`) | Identity probe 0x001C/0x0001 then 0x0011/0x0000; article-number to family mapping; TSAP rack<<4 |
| S18 | Wireshark s7comm dissector, https://raw.githubusercontent.com/wireshark/wireshark/master/epan/dissectors/packet-s7comm.c and `packet-s7comm.h` | Area codes, transport sizes, item return codes, error classes, userdata subfunctions |
| S19 | nmap `s7-info.nse`, https://raw.githubusercontent.com/nmap/nmap/master/scripts/s7-info.nse | Scanner identity probe: TSAPs, SZL 0x0011/0x001C idx 1, parse offsets |
| S20 | Ignition 8.3 Siemens Enhanced driver docs, https://docs.inductiveautomation.com/docs/8.3/ignition-modules/opc-ua/opc-ua-drivers/siemens/siemens-enhanced-driver.md | Symbolic / optimized access for 1200/1500, secure mode, rack 0 slot 0 default |
| S21 | Kepware Siemens S7 Plus Ethernet driver page, https://www.ptc.com/en/store/kepware/drivers/siemens-s7-plus-ethernet ; Siemens TCP/IP Ethernet driver page, https://www.ptc.com/en/store/kepware/drivers/siemens-tcp-ip-ethernet | Kepware has a separate S7comm-Plus driver; the classic driver is absolute addressing |
| S22 | Rogue7 (Black Hat USA 2019), https://i.blackhat.com/USA-19/Thursday/us-19-Bitan-Rogue7-Rogue-Engineering-Station-Attacks-On-S7-Simatic-PLCs.pdf | S7comm-Plus has a cryptographic integrity check (HMAC over the packet with a session key) |
| S23 | `s7-server` npm package README, https://cdn.jsdelivr.net/npm/s7-server@1.0.0/README.md | Pure TS S7 server, v1.0.0, no SZL mentioned, no repo link |
| S24 | Siemens catalog entry, https://mall.industry.siemens.com/mall/en/WW/Catalog/Product/6ES7516-3AN02-0AB0 ; Siemens IO controller list, https://support.industry.siemens.com/cs/attachments/23678970/23678970_IO_Controller_List_en.pdf | Order numbers 6ES7516-3AN02-0AB0 and 6ES7215-1AG40-0XB0 exist |
| S25 | python-snap7 issue #783 (get_order_code on S7-1500), https://github.com/gijzelaerr/python-snap7/issues/783 | **Raw SZL 0x0011 dumps** from a 1516F-3 PN/DP, 1510SP F-1 PN, 1214C, plus nmap s7-info output of a CPU 1512C-1 PN |
| S26 | python-snap7 hardware reports, CPU 1212C FW V4.7.3: https://github.com/gijzelaerr/python-snap7/issues/907 , https://github.com/gijzelaerr/python-snap7/issues/919 | Order code `"6ES7 212-1BE40-0XB0 "`, RUN via 0x0424, rack 0 slot 1, upload → 0x81/0x04 |
| S27 | python-snap7 hardware reports, CPU 1511F-1 PN FW V2.9.7: https://github.com/gijzelaerr/python-snap7/issues/909 , https://github.com/gijzelaerr/python-snap7/issues/952 | PUT/GET off → every read 0x81/0x04; order code `"6ES7 511-1FK02-0AB0 "`; rack 0 slot 1 |
| S28 | python-snap7 issue #976, https://github.com/gijzelaerr/python-snap7/issues/976 | 1214C DC/DC/DC V4.2 write to write-protected DB → item 0x03, no header error (from a capture) |
| S29 | python-snap7 docs: PLC support matrix https://python-snap7.readthedocs.io/en/latest/plc-support.html , error reference https://python-snap7.readthedocs.io/en/latest/_sources/error-reference.rst.txt , connecting https://python-snap7.readthedocs.io/en/latest/_sources/connecting.rst.txt | Hardware matrix, 0x81/0x04 meaning, rack 0 slot 1 for 1200/1500 |
| S30 | Snap7 forum threads: https://sourceforge.net/p/snap7/discussion/general/thread/92871bb1/ , https://sourceforge.net/p/snap7/discussion/bugfix/thread/728c0f1d/ , https://sourceforge.net/p/snap7/discussion/bugfix/thread/7ec0aaed/ | 1200 FW 3.0.2: PDU 240, max conn 55, GetCpuInfo/GetProtection refused; 1200 FW 2.2 = 240, FW 4.x = 480; "SZL partial" on 1200/1500; 1516 "960 per Siemens" |
| S31 | S7.Net issue #368, https://github.com/S7NetPlus/s7netplus/issues/368 | S7-1500 connects with slot 0; wrong DB → "Object does not exist" |
| S32 | Apache PLC4X JIRA PLC4X-208, https://issues.apache.org/jira/browse/PLC4X-208 | Write with PUT/GET off → error class 0x83, code 0x04 (CPU not named) |
| S33 | Wireshark `packet-s7comm.c` (error texts) and `packet-s7comm_szl_ids.c` (0x001C index names, bzu-id names), https://raw.githubusercontent.com/wireshark/wireshark/master/epan/dissectors/packet-s7comm_szl_ids.c | Exact meaning of 0x8104 / 0x8304 / 0xD401 etc.; 0x001C idx 0x0008-0x000B names |
| S34 | HoneyPLC (CCS 2020 honeypot) modified Snap7 firmware headers, https://github.com/sefcom/honeyplc/tree/master/snap7/src/core (`s7_firmware.h`, `s7_firmware_1500.h`) | 1212C / 1511-1 PN personas. **Secondary**: hand-edited arrays (stale comments, shared version bytes) |
| S35 | Conpot default template, https://raw.githubusercontent.com/mushorg/conpot/master/conpot/templates/default/s7comm.toml | Only placeholders (`SystemName`, `s7_id`…), plus 0x001C idx 0x000A/0x000B. **Not a real CPU** |
| S36 | FactoryTalk Optix 1.4.1.7 help: S7TCP driver https://help.optix.cloud.rockwellautomation.com/1.4.1.7/en/creating-projects/communication-driver/S7TCP-driver.html , S7TCPStation https://help.optix.cloud.rockwellautomation.com/1.4.1.7/en/Reference/FTOptix-S7TCP/ObjectTypes/S7TCPStation.html , S7TCPTag https://help.optix.cloud.rockwellautomation.com/1.4.1.7/en/Reference/FTOptix-S7TCP/VariableTypes/S7TCPTag.html , MemoryArea / Encoding data types (same tree, `DataTypes/`) | §13 |
| S37 | Modat exposure study, https://modat.io/blog/siemens-s7-plcs-exposed/ | Firmware-version distribution of internet-facing S7-1200 (most common 4.5.1) |
| S38 | Hampel Software S7 constants, https://dokuwiki.hampel-soft.com/kb/production/s7-communication/constants | Secondary: PDU 240 (1200) / 960 (1500); slot 1 for 1200/1500; "0x8104 = PUT/GET not enabled" |
| S39 | 6ES7215-1AG40-0XB0 datasheet copy, https://cdn.shopify.com/s/files/1/0364/0505/1527/files/6ES72151AG400XB0_datasheet_en.pdf | Secondary: 1215C connections PG 4/4, HMI 12/18 (reserved/max) |

Sources were read on the web. Nothing was cloned, downloaded or run.

---

## 2. Wire basics every client shares

### 2.1 Layers
`TCP:102` → **TPKT** (RFC 1006: `03 00 LL LL`, length includes the 4-byte header) →
**COTP** (ISO 8073 class 0) → **S7comm** (protocol id `0x32`). [C:S4,S18]

COTP PDUs used:
- **CR** `0xE0` (connection request), **CC** `0xD0` (confirm), **DT** `0xF0` (data, the
  header is `02 F0 80`, where 0x80 means the last data unit), and optionally **DR** `0x80`
  (disconnect request). [C:S13,S11,S19]
- CR parameters: `C0 01 xx` TPDU size (`0x0A` = 1024 is what nodeS7, python-snap7 and nmap
  send), `C1 02 hh ll` calling TSAP (local), `C2 02 hh ll` called TSAP (remote). [C:S11,S13,S19]

Example CR from nodeS7 (22 bytes): `03 00 00 16 11 E0 00 00 00 02 00 C0 01 0A C1 02 01 00 C2 02 01 02`. [C:S13]
Parameter **order differs between clients** (nodeS7: C0, C1, C2; python-snap7: C1, C2, C0), so
parse by type-length-value, never by fixed offset. [C:S11,S13]

### 2.2 TSAP encoding (rack / slot / connection type)
- Calling (local) TSAP: almost always `0x0100`. [C:S11,S13,S14,S15,S19]
- Called (remote) TSAP: `hi = connection type`, `lo = rack * 0x20 + slot` (rack in bits 5-7,
  slot in bits 0-4). [C:S5,S13,S14,S15]
  - Connection type: **PG = 0x01, OP = 0x02, S7 Basic = 0x03**. [C:S15] Defaults: Snap7 /
    python-snap7 / nodeS7 / gos7 use PG (0x01xx). [C:S11,S13,S15] **S7.Net uses 0x03xx for
    all S7 types.** [C:S14]
  - **PLC4X Go encodes rack with `<< 4`, not `<< 5`**, and puts a "device group" in the high
    byte. [C:S17] Rack 0 is the same either way; a rack ≠ 0 differs. Also PLC4X defaults
    `local-rack=1, local-slot=1` (calling TSAP is not 0x0100). [C:S16]
  - S7-200 / LOGO use fixed TSAPs (0x1000/0x1001, 0x0100/0x0102 or 0x0200), out of scope. [C:S14,S16]
- Examples: S7-1500/1200 rack 0 slot 1 → `0x0101` (PG), `0x0301` (S7.Net); S7-300 rack 0
  slot 2 → `0x0102`. nodeS7 defaults to slot 2 (`0x0102`). [C:S13]
- nmap s7-info tries `0x0102`, then retries with called TSAP `0x0200` when the reply is not a CC.
  [C:S19]

**Server consequence:** accept all three connection types (0x01, 0x02, 0x03) and both rack
encodings. Validate only the slot (and rack 0). **Snap7 does not check TSAPs at all** (it
echoes the CR back as the CC). [C:S4] The python-snap7 server does not check them either. [C:S10]
To reject a wrong slot like a real CPU does, we have to add that ourselves.

CC contents: echo the TSAPs and the TPDU size, set dst-ref to the client's src-ref and pick a
src-ref. Snap7 hard-codes src-ref 0x0100 and comments that the "S7PLC as client needs it".
[C:S4] python-snap7's client does not check echoed TSAPs. [C:S11] PLC4X adopts the calling
TSAP the server returns ("Switching calling TSAP id"). [C:S17] **Echo exactly what was sent.**

### 2.3 S7 header
`32 | ROSCTR | 00 00 (redundancy id) | PDU ref (2) | param len (2) | data len (2) | [err class, err code]`.
The 2 error bytes appear only for ROSCTR 2 (Ack) and 3 (Ack_Data). ROSCTR values: 1 Job,
2 Ack, 3 Ack_Data, 7 Userdata. [C:S18 for the error classes; ROSCTR values U but universal]

Header error classes: 0x00 none, 0x81 application relationship, 0x82 object definition,
0x83 no resources, 0x84 error on service processing, 0x85 error on supplies, 0x87 access
error. [C:S18]

gos7 reads the error class and code at frame bytes 17-18 (TPKT included) and the first item
return code at byte 21. [C:S15] **Header length must be exact.**

**The server must echo the PDU reference.** nodeS7 and PLC4X pipeline requests (AmQ > 1) and
match replies by it. [U, follows from the AmQ handling in S13 and S17]

### 2.4 Setup Communication (function 0xF0)
Request params: `F0 00 | AmQ calling (2) | AmQ called (2) | PDU length (2)`. The reply
repeats the same layout with the negotiated values.

| Client | PDU requested | AmQ calling/called | Source |
|---|---|---|---|
| Snap7 / node-snap7 / python-snap7 (pre-3) | 480 | 1/1 | [U] default `PDURequest`; [C:S1] log shows 480 |
| python-snap7 3.x | (initial 240 until negotiated) | ? | [C:S11] |
| nodeS7 | **960** | **8/8** | [C:S13] |
| S7.Net | **960** | 3/3 (inferred) | [C:S14] |
| gos7 | 480 | ? | [C:S15] |
| PLC4X | **1024** (default) | **8/8** | [C:S16] |
| nmap s7-info | 480 | 1/1 | [C:S19] |

Clients take `min(requested, returned)`. nodeS7 does this for both the PDU and AmQ. [C:S13]
PLC4X sets its concurrency to AmQ callee. [C:S17] S7.Net reads the PDU at bytes 18-19 of
the S7 part and needs at least 20 bytes. [C:S14]

**Real CPU negotiated PDU [U]:** CPU 315-2 PN/DP **240**; CPU 1215C **240**; CPU 1516-3 PN/DP
**960** (one secondary source says 960 for S7-1500). Real CPUs also return AmQ values (often 1
or 3 for S7-300; reportedly 3 to 8 for 1500). Snap7's own docs say "PDU is fixed and varies
from 240 to 960". [C:S6]

**Snap7 server:** starts with FPDULength 2048 and clamps the client's request to
[240 … 4096], so a 1024 request from PLC4X comes back as **1024**, which no real CPU would
do. `SetParam(PDURequest)` (param 10 in node-snap7) forces a fixed value. [C:S2,S4,S7]
python-snap7's server caps at 480 and always returns AmQ 1/1. [C:S10]
→ The server needs **per-preset `min(request, presetMax)`** and preset AmQ values.

### 2.5 Read Var (0x04) / Write Var (0x05)
Request params: `04|05, item count (1)`, then per item 12 bytes:
`12 0A 10 | transport size (1) | count (2) | DB number (2) | area (1) | address (3)`.
Address = byte offset × 8 + bit number (a bit address). For T/C it is the timer/counter number. [C:S13,S14,S18]

Area codes [C:S4,S18]: `0x81` I (PE), `0x82` Q (PA), `0x83` M (MK), `0x84` DB, `0x1C` C,
`0x1D` T. Others exist (0x80 P, 0x85 DI, 0x86 L, 0x87 V, 0x1E/0x1F S7-200 IEC C/T) but are not
needed.

Request transport sizes [C:S4,S18]: 0x01 BIT, 0x02 BYTE, 0x03 CHAR, 0x04 WORD, 0x05 INT,
0x06 DWORD, 0x07 DINT, 0x08 REAL, 0x09 DATE, 0x0A TOD, 0x0B TIME, 0x0C S5TIME, 0x0F DT,
0x1C COUNTER, 0x1D TIMER.
- **What clients actually send:** S7.Net always uses 0x02 BYTE (except T/C) and never 0x01, so
  it writes a bool by read-modify-write or a byte-size BIT write. [C:S14] nodeS7 uses 0x02 BYTE
  with a byte count for almost everything (bits get special handling). [C:S13] Snap7 client
  uses the WordLen the user passes (S7WLBit 0x01 … S7WLReal 0x08, T 0x1D, C 0x1C). [C:S4]
- **BIT reads/writes:** transport 0x01, count 1, address = byte*8+bit. Snap7 rejects a BIT
  item with count > 1 as out-of-range. [C:S2]
- **T / C items:** transport 0x1D / 0x1C, area 0x1D / 0x1C, address = number (not ×8); 2 bytes
  per element. S7.Net sends T/C addresses unscaled. [C:S14] python-snap7 server ×2 for the byte
  offset. [C:S10]

Response data items: `return code (1) | data transport size (1) | length (2) | data | pad`.
- Return codes [C:S18]: `0xFF` OK, `0x01` hardware fault, `0x03` access to object not
  allowed, `0x05` address out of range, `0x06` data type not supported, `0x07` data type
  inconsistent / size mismatch, `0x0A` object does not exist.
- Data transport sizes [C:S18]: 0x00 null (used on error), 0x03 BIT, 0x04 BYTE/WORD/DWORD,
  0x05 INTEGER, 0x06 DINT, 0x07 REAL, 0x09 OCTET STRING.
- **Length units:** for 0x04/0x05 (and 0x06), length is in **bits**. For 0x03 BIT, 0x07 REAL and
  0x09 OCTET it is in **bytes** (BIT: 1). gos7 does exactly this (`>>3` only for byte/word/int).
  [C:S15] python-snap7's server treats 0x03/0x07/0x09 as bytes on write. [C:S10] Snap7 uses
  TS_ResBit 0x03, TS_ResByte 0x04, TS_ResInt 0x05, TS_ResReal 0x07, TS_ResOctet 0x09. [C:S4]
- **Padding:** every item except the last is padded to an even length (nodeS7 pads odd lengths,
  S7.Net aligns the parse offset to even). [C:S13,S14]
- **On item error:** `code, 0x00, 0x0000` (4 bytes, no data). [U but standard]
- **Write response:** data part = one return-code byte per item. [C:S5 (Data[0]), S15 (22-byte response for 1 item)]
- Write request data items: `00 | tsize (0x03 bit, 0x04 byte…, 0x09 octet) | length | data | pad`.
  Accept 0x03/0x04/0x05/0x07/0x09 with the matching length units. [C:S10]

**Item-count / PDU limits**
- Snap7 client: `MaxVars = 20` for multi read/write, `errCliTooManyItems` above that. [C:S4,S5]
  The Snap7 server truncates reads to 20 items. [C:S2]
- Snap7 server: if the reply would exceed the PDU → header error **0x8500** (Code7DataOverPDU).
  [C:S2,S4]
- nodeS7: packs items until the request or reply would exceed the PDU; max bytes per item =
  `4*floor((PDU-18)/4)` (940 at 960). [C:S13]
- gos7: elements per request = `(PDU-18)/size` read, `(PDU-35)/size` write. [C:S15]
- S7.Net: request = 19 + 12×items; it relies on `AssertPduSizeForRead` and says Snap7 "chokes on PDU
  sizes above 256". [C:S14]
- Real CPU [U]: replies that do not fit in the PDU get 0x8500, or the CPU drops the request. Also
  reported: an S7-1500 limit of about 19-20 items per request.
- **Server rule:** compute `reply size = 14 + Σ(4 + len + pad)` (approx.; [U] exact header
  overhead) against the negotiated PDU and reply with header error 0x8500 when it is exceeded.
  Request size > PDU → reject.

### 2.6 Read SZL (Userdata, group 4 "CPU functions", subfunction 0x01)
Request (ROSCTR 7):
- params `00 01 12 04 11 44 01 00`: param head 000112, length 4, method 0x11 (request), type 4
  / group 4 = 0x44, subfunction 0x01 = READSZL, sequence 0x00. [C:S18 subfunction; S19 uses
  group byte 0x44; U for the byte-by-byte breakdown]
- data `FF 09 00 04 | SZL-ID (2) | index (2)`. [C:S14 (tsize 0x09, group 0b100, sub 0x01)]

Response:
- params `00 01 12 08 12 84 01 | seq | data-unit-ref | last-unit (00 = last) | error (2)`. [U]
- data `FF 09 | len (2) | SZL-ID (2) | index (2) | LENTHDR (2) | N_DR (2) | records…`. [D from S5/S19 offsets]

**Fragmentation:** when the list does not fit in one PDU, the response says "more follows",
and the client sends follow-up requests with the sequence number. Snap7 loops while
`(resvd & 0xFF00) != 0`. [C:S5] Snap7's server instead caps a single reply at `PDU-22` and
does not fragment. [C:S2] **Needed for SZL 0x001C at PDU 240** (6-10 records of 34 bytes
= 200-340 bytes plus headers) and for any SZL 0x0000 list.

Unknown SZL: Snap7 server returns error **0x02D4** with a 26-byte "not available" reply. [C:S2]
python-snap7's server returns 0x8104. [C:S10] Real CPU [U]: an error in the userdata params
error word (commonly 0xD401 "SZL ID not available" / 0xD402 index). **Open: what each real CPU
returns.**

### 2.7 Other functions clients may touch
- Userdata group 7 (clock), group 3 (block list/info), group 5 (security/password), job 0x28 (PI:
  run/start), 0x29 (stop), 0x1A-0x1F (download/upload). [C:S18 for the userdata groups; U for
  the job function codes]
- **The Snap7 compatibility table says 1200/1500 do NOT support** T/C read/write, directory, date/time,
  run/stop control, security, or block upload/download/delete over S7comm. They DO support DB,
  I, Q, M read/write, Read SZL and multi read/write. [C:S6] → The 1215C / 1516 presets must
  refuse those. The exact refusal code is [U]: probably header error 0x8104 or item 0x0A /
  userdata error 0xD... Snap7's server answers all of them like an S7-300. [C:S1,S2]

---

## 3. Client behaviour per library

### 3.1 Snap7 client (C) and its bindings (node-snap7 client, python-snap7 ≤2.x, Sharp7, Settimino by API)
- Connect: local 0x0100, remote `(ConnectionType<<8) + rack*0x20 + slot`, default PG. [C:S5]
  `ConnectTo(ip, rack, slot)`. SmartConnect pings (ICMP) first; when ICMP is blocked it falls
  back to a direct connect. [C:S6]
- PDU request 480. [U for the default; C:S1 log]
- SZL helpers [C:S5]:

  | Function | SZL ID / index | Parsed |
  |---|---|---|
  | `GetOrderCode` | 0x0011 / 0x0000 | `opData[6..25]` = order number (20 chars); version = **last 3 bytes of the whole list** |
  | `GetCpuInfo` | 0x001C / 0x0000 | `[6]` AS name (24), `[40]` module name (24), `[108]` copyright (26), `[142]` serial (24), `[176]` module type name (32) |
  | `GetCpInfo` | 0x0131 / 0x0001 | `[6..7]` max PDU, `[8..9]` max connections, `[10..13]` MPI rate, `[14..17]` bus rate |
  | `GetPlcStatus` | 0x0424 / 0x0000 | `opData[7]`: 0x08 RUN, 0x04 STOP, 0x00 unknown, anything else → STOP |
  | `GetProtection` | 0x0232 / 0x0004 | `[6..]` sch_schal, sch_par, sch_rel, bart_sch, anl_sch (words) |
  | `ReadSZL` / `ReadSZLList` | any / 0x0000 list | raw |

  `opData` starts at LENTHDR (after the SZL-ID/index), so `opData[4]` is the first record.
  [D: order code at 6 = 4 + 2-byte record index]
- **Implication for 0x001C [D]:** records are 34 bytes (index 2 + text 32), at opData 4, 38,
  72, 106, 140, 174 → the indexes must come **in this order: 0x0001 AS name, 0x0002 module
  name, 0x0003 plant id, 0x0004 copyright, 0x0005 serial, 0x0007 module type name** (0x0006 is
  absent), then 0x0008+ optional. This matches Snap7's canned list. [C:S3]
- **Implication for 0x0011 [D]:** the first record must be index 0x0001 (module MLFB). The last record
  must end with the firmware version bytes (major, minor, patch), so the last record is index
  0x0007 (firmware, Ausbg = 'V'+major, Ausbe = minor, patch).
- Error mapping: item code ≠ 0xFF → `CpuError(code)`: 0x05 → "Address out of range",
  0x06 → "Invalid transport size", 0x07 → "Write data size mismatch", 0x0A → "Item not
  available", 0x8500 → "Size over PDU", 0xD241 → "Need password", anything unlisted →
  **"function refused by CPU"**. A header error class/code ≠ 0 on a read also ends as
  "function refused". [C:S4 values, S5 mapping structure, S12 messages]
- A multi-write that fails on item 1 → that error; later items → `errCliPartialDataWritten`. [C:S5]

### 3.2 python-snap7 3.x (pure Python, no C library)
- 3.0+ reimplements TPKT/COTP/S7 in Python and also ships an experimental S7CommPlus
  client/server. [C:S12, docs search; S7CommPlus "not validated against hardware"]
- CR: `TPKT | 11 E0 00 00 00 01 00 C1 02 01 00 C2 02 01 02 C0 01 0A` (src-ref 0x0001, local
  0x0100, remote 0x0102 by default, TPDU 1024). The CC must be ≥ 7 bytes with type 0xD0; TSAPs
  are not checked; a TPDU size in the range 7-13 (exponent) or 128-8192 (raw) is accepted. [C:S11]
- Same SZL helpers and offsets as Snap7 (API compatible). [U, consistent with the S10 server mirroring them]
- Error text examples: "CLI : function refused by CPU", "CPU : Item not available", "CPU :
  Address out of range", "S7 protocol error (class=0x81, code=0x04)". [C:S12]

### 3.3 nodeS7 (plcpeople, pure JS)
- CR above; `connBuf[21] = rack*32 + slot`. Default slot **2**. Optional explicit
  `localTSAP`/`remoteTSAP`. [C:S13]
- Setup: PDU 960, AmQ 8. Uses min(request, reply). [C:S13]
- Items: transport 0x02 + byte length (T/C special), addresses `DB1,REAL4`, `DB1,X4.3`,
  `DB1,S10.20` (string, max 20), `DB1,INT2.5` arrays; types DT, DTL, REAL, LREAL, DWORD, DINT,
  INT, WORD, X, B, S, C, TIMER, COUNTER. [C:S13]
- **No SZL reads.** [C (visible part):S13]
- Checks byte 7 == 0x32 and ROSCTR == 3; anything else → connection reset. Item code ≠ 0xFF →
  bad quality. Does not look at the header error class. [C:S13]
- Timeouts: 1500 ms per packet, 5000 ms TCP connect. [C:S13] → Simulated slow responses above
  1.5 s will make nodeS7 reconnect.

### 3.4 node-snap7 (client)
Same as 3.1 (thin N-API wrapper over Snap7 1.4.2). [C:S8]

### 3.5 S7.Net Plus (C#)
- TSAP: local 0x0100, remote `0x03, (rack<<5)|slot` for S7-300/400/1200/1500/200Smart; LOGO
  0x0100/0x0102; S7-200 0x1000/0x1001. Rack and slot must be 0-15. Comment: "for S7 1500 only
  the remote TSAP needs to match". [C:S14]
- Setup: PDU 960; checks `s7data[1] == 0x03` (ROSCTR Ack_Data) and length ≥ 20. [C:S14]
- `ReadStatusAsync`: SZL 0x0424 / 0, returns `s7data[37] & 0x0F` (0x08 = RUN). [C:S14]
  [D] s7data = the S7 part after TPKT+COTP: header 10 + params 12 + data header 4 + id/idx 4 +
  LENTHDR/N_DR 4 = 34 → record at 34: ereig (2), ae (1), **bzu-id at 37**. Our 0x0424 layout must
  put the state nibble exactly there.
- Item code ≠ 0xFF → `WrongNumberReceivedBytes` (misleading). [C:S14]

### 3.6 gos7 (Go)
- Remote TSAP `(connType<<8) + rack*0x20 + slot`, local 0x0100, PG / OP / Basic = 1 / 2 / 3,
  PDU 480, 10 s timeout. [C:S15]
- Reads the header error at bytes 17-18 and the item code at 21. A write response must be
  exactly 22 bytes for one item. [C:S15]
- Has Snap7-style GetCPUInfo / GetOrderCode helpers. [U: not in the files read]

### 3.7 Apache PLC4X (Java / Go; also used inside some gateways)
- Options: `remote-rack`/`remote-slot` (default 0/0), `local-rack`/`local-slot` (1/1), explicit
  TSAPs, `pdu-size` 1024, `max-amq-caller/callee` 8/8, `controller-type` default ANY. [C:S16]
- **Identity probe at connect (Go):** SZL **0x001C / 0x0001** first, then **0x0011 / 0x0000**
  as a fallback; if both fail, userdata services are disabled (that is how LOGO is handled). [C:S17]
  The family comes from scanning the reply for an ASCII run that starts with `6ES7`/`6GK`, then
  the first digit after `6ES7`: **2 → S7-1200, 5 → S7-1500, 3 → S7-300, 4 → S7-400**. Failing
  that it uses "CPU nnn(n)": 3xx → 300, 4xx → 400, 12xx → 1200, 15xx → 1500. [C:S17]
  → **With Snap7's canned identity, PLC4X will classify every preset as an S7-300.** Some PLC4X
  data types are family-gated (WSTRING, LREAL, LINT… only 1200/1500). [C:S16]
- Address syntax `%DB1.DBD4:REAL`, `%DB1.DBX0.0:BOOL`, `%DB1:10:INT`, `STRING(80)`. [C:S16]
- Supports subscriptions/alarms (userdata cyclic and alarm services) on 300/400; on 1200/1500
  they are rejected as UNSUPPORTED. [C:S16] → The server may answer those userdata groups
  with an error.

### 3.8 Wireshark s7comm dissector
Not a client, but it is the reference for field values (all of §2's tables) and the tool for
comparing captures of our server with real-CPU captures. [C:S18]

### 3.9 nmap s7-info (scanners, asset-inventory tools)
- CR with called TSAP 0x0102, falls back to 0x0200; setup PDU 480, AmQ 1/1. [C:S19]
- SZL **0x0011 index 0x0001** and **0x001C index 0x0001**. [C:S19]
- Parses at fixed offsets (Lua 1-based, frame incl. TPKT): Module @44, Basic Hardware @72,
  Version bytes 123-125. [C:S19] [D] → 0x0011 records must be in order **0x0001 (module),
  0x0006 (basic hardware), 0x0007 (basic firmware)**, 28 bytes each.
  0x001C: System Name @40+off, Module Type @74+off, Plant Id @108+off, Copyright @142+off,
  Serial @176+off, where off = 0 if byte 31 == 0x1C else 4. [C:S19]

### 3.10 Commercial gateways (Kepware, Ignition, Fuuz-type drivers)
- Kepware **Siemens TCP/IP Ethernet** driver = classic S7comm, absolute addresses (DB10.DBD4),
  needs PUT/GET + non-optimized DBs. Kepware sells a separate **Siemens S7 Plus Ethernet**
  driver for symbolic / optimized access via S7comm-Plus. [C:S21]
- Ignition 8.3 has a "Siemens Driver" (classic) and a **"Siemens Enhanced Driver"** (AGLink
  based) with symbolic addressing and optimized-DB access for 1200/1500 and a Secure Connection
  Mode (REQUIRED / PREFERRED / DISABLED, default PREFERRED). Default rack 0 **slot 0**. [C:S20]
  → **The server must accept slot 0 as well as slot 1 for 1200/1500 presets** [U: real
  1200/1500 are commonly reported to accept 0 or 1].
- What identity SZLs Kepware / Ignition (classic) read at connect: **unknown** [U]. Kepware's classic
  driver has model selection and is not known to auto-detect.
- Fuuz's own S7 connector: not researched (no public source). [U] Likely a classic S7comm
  library (Snap7 / nodeS7 / PLC4X class).

---

## 4. Minimum server feature set

Must have (any client in §3 fails without it):
1. TCP 102, TPKT, COTP CR/CC/DT with TLV parameter parsing, TSAP echo, TPDU size echo, COTP
   segmentation (EOT bit) on receive. [C:S4,S11,S13]
2. TSAP check per preset: accept conn types 0x01/0x02/0x03, rack 0; slot {0,1} for 1200/1500,
   {2} for 300. On mismatch: refuse (see §6). Alternative: an "any slot" mode, Snap7-compatible.
3. Setup Communication with per-preset PDU cap and AmQ; echo the PDU ref.
4. Read Var / Write Var, multi-item (≥ 20 items), areas DB/I/Q/M (+T/C only on 300), transport
   sizes BIT/BYTE/CHAR/WORD/INT/DWORD/DINT/REAL/T/C, correct length units and padding, item
   return codes 0xFF/0x05/0x06/0x07/0x0A/0x03, header error 0x8500 for over-PDU.
5. Userdata Read SZL with fragmentation: 0x0000 (list), 0x0011, 0x001C (index 0 and index 1
   both returning the full list, or the right subset; see open questions), 0x0131/0x0001,
   0x0232/0x0004, 0x0424/0x0000 with a live state and timestamp, 0x0111 / 0x011C single-record
   variants [U], unknown → error.
6. CPU state: RUN / STOP reflected in 0x0424 (STOP = 0x04 [C:S5,S10]; real CPUs may also put a
   requested-mode nibble in the high half [U]; S7.Net masks it with 0x0F [C:S14]).
7. Fault modes from PLAN §4.5: PUT/GET disabled → **header error class 0x81 code 0x04 on every
   read/write** (python-snap7 docs observed this on an S7-1500) [C:S12]; optimized DB → item error
   (code [U]: 0x05 or 0x0A; Snap7 users see "Item not available" or "function refused"); max
   connections; drop; slow reply.

Nice to have:
- Clock read (group 7) for 300 only; PI start/stop for 300 only; block list showing the DBs (300).
- A connection-resource limit per preset (§5).
- COTP DR on deliberate disconnect.

Not needed: block upload/download, cyclic data, alarms, password, S7comm-Plus.

---

## 5. Identity / SZL values per preset

### 5.1 What Snap7's server claims (canned, compiled in) [C:S3]
- 0x0011: idx 0001 and 0006 `"6ES7 315-2EH14-0AB0 "`, idx 0007 blank (spaces), plus "Boot
  Loader".
- 0x001C: 0001 AS name `"SNAP7-SERVER"`, 0002 module name `"CPU 315-2 PN/DP"`, 0003 plant id
  blank, 0004 `"Original Siemens Equipment"`, 0005 serial `"S C-C2UR28922012"`, 0007 module type
  `"CPU 315-2 PN/DP"`, 0008 memory card `"MMC 267FF11F"`.
- It also has canned 0x0131 idx 1-9, 0x0132 idx 1-0xC, 0x0424 (status byte at offset 15 and time at
  24 patched live), 0x0074, 0x0F74, 0x0111, 0x0112, 0x011C, 0x0222, 0x0232, 0x0A91… about 100
  arrays. [C:S2,S3]
- `SZL_ID131_IDX003` gets the negotiated PDU patched in. [C:S2]
- **Bug:** subfunction 0x02 "system state" copies the wrong buffer (`SZLNotAvail`). [C:S2]
- There is **no API to change any of it**. node-snap7 exposes no SZL hook (events only). [C:S7] The
  only routes are: fork node-snap7 and edit `s7_firmware.h` per preset (one binary per identity,
  or add a C setter); or put a proxy in front that rewrites userdata replies.

### 5.2 python-snap7 3.x server identity [C:S10]
0x001C: AS `"SNAP7-SERVER"`, module `"CPU 315-2 PN/DP"`, copyright, serial `"S C-C2UR28922012"`.
0x0011: one record `"6ES7 315-2EH14-0AB0"` v3.3.0. 0x0131: PDU 480, 32 conns. 0x0424: ereig
0x4302 RUN / 0x4304 STOP, ae 0xFF, state 8/4. 0x0000 lists only 0000/0011/001C/0131/0232/0424.
(Same S7-300 persona. Its 0x0011 is a single record, so nmap's offsets would fail there.)

### 5.3 Real-CPU SZL 0x0011 (module identification) — confirmed from raw dumps [C:S25]
Partial-list header on every CPU: `LENTHDR = 0x001C` (28-byte records), then `N_DR`. Each record:
index (2) + MLFB (20 ASCII, space-padded) + BGTyp (2) + Ausbg (2) + Ausbe (2).

**S7-1500** (CPU 1516F-3 PN/DP, display FW 2.9.2; the same layout on a 1510SP F-1 PN FW 3.0.3): `N_DR = 5`

| Index | MLFB field (20 bytes) | Last 6 bytes (BGTyp, Ausbg, Ausbe) | Meaning |
|---|---|---|---|
| 0x0001 | `"6ES7 516-3FN02-0AB0 "` | `00 00 00 02 00 00` | module |
| 0x0006 | `"6ES7 516-3FN02-0AB0 "` | `00 00 00 02 00 00` | basic hardware |
| 0x0007 | 20 × 0x20 (blank) | `00 00 56 02 09 02` → **V2.9.2** | basic firmware |
| 0x0080 | `"6ES7 954-8LE03-0AA0 "` (SIMATIC memory card) | `00 00 01 00 00 00` | memory card [boundary reading slightly uncertain in the thread] |
| 0x0081 | `"Boot Loader"` text | `00 00 56 03 03 00` → V3.3.0 | boot loader |

On the 1510SP: 0x0007 = `56 03 00 03` (V3.0.3), 0x0081 = `56 04 02 03` (V4.2.3), and the MLFB in records 1 and 6 has Ausbg `00 03`.
The record-1 Ausbg (`00 02` / `00 03`) is evidently the hardware product version.

**S7-1200** (CPU 1214C DC/DC/DC, FW 4.6.0): `N_DR = 3`

| Index | MLFB field | Last 6 bytes | Meaning |
|---|---|---|---|
| 0x0001 | `"6ES7 214-1AG40-0XB0 "` | `00 00 00 10 20 20` | module |
| 0x0006 | `"6ES7 214-1AG40-0XB0 "` | `00 00 00 10 20 20` | basic hardware |
| 0x0007 | `"6ES7 214-1AG40-0XB0 "` (**MLFB repeated, not blank**) | `00 00 56 04 06 00` → **V4.6.0** | basic firmware |

Also confirmed: 1212C FW V4.7.3 order code `"6ES7 212-1BE40-0XB0 "` [C:S26]; 1511F-1 PN FW V2.9.7
`"6ES7 511-1FK02-0AB0 "` [C:S27]; 1512C-1 PN FW 2.9.8 `"6ES7 512-1CK01-0AB0 "` [C:S25]. The space after
"6ES7" and the trailing space are real on 1200 and 1500.

**S7-300** (CPU 315-2 PN/DP 6ES7 315-2ND07?): one dump, judged unreliable in the thread, `N_DR = 3`. [U] Keep Snap7's canned set [C:S3].
A 318-3 had a boot-loader record 0x0081 = "V34.9.9". [C:S25]

### 5.4 How clients read 0x0011, and the consequences
- **Snap7 C client / python-snap7 ≤ 2.x `GetOrderCode`** take the version from the last 3 bytes of the whole list
  [C:S5]. On a real 1500 that is the **0x0081 boot-loader record** (e.g. 3.3.0 instead of 2.9.2). The 2.x
  client reported "3.3.0" against the 1516F whose firmware is 2.9.2. [C:S25] **Our 1500 preset must send all 5 records, so
  Snap7-based tools show the same "wrong" version a real CPU produces.** On a 1200 the last record is 0x0007, so the version is right.
- python-snap7 ≥ 3.1 (PR #789, Aug 2026) parses records and prefers 0x0007. [C:S25]
- **nmap s7-info**: Module @44 = record 1, Basic Hardware @72 = record 2 (0x0006), Version = bytes 123-125 = end of record 3
  (0x0007). This works for both layouts above (1512C showed `Version: 2.9.8`). [C:S19,S25]
- PLC4X: the first `6ES7` run → digit after it (5 = 1500, 2 = 1200). [C:S17] Real MLFBs satisfy this.

### 5.5 Real-CPU SZL 0x001C (component identification)
Index names (Wireshark [C:S33]): 0x0001 AS name, 0x0002 module name, 0x0003 plant designation,
0x0004 copyright, 0x0005 module serial, 0x0007 module type name, 0x0008 memory-card serial,
0x0009 manufacturer/profile, 0x000A OEM id, 0x000B location id (0x0006 undefined).

**Real S7-1500** (CPU 1512C-1 PN FW 2.9.8, nmap output in [C:S25]):
```
System Name: S71500/ET200MP station_1      (idx 1: TIA default station name)
Module Type: S7 1512                         (nmap's label for idx 2 = module name; likely the user's TIA PLC name) [U whether this is a default]
Serial Number: S V-<redacted>                (idx 5: "S V-" prefix confirmed)
Plant Identification: (empty)                (idx 3)
Copyright: Original Siemens Equipment        (idx 4)
```
Not seen on any real 1200/1500: the exact idx 7 module type name, idx 8-0x0B contents, record count and padding. [U]

**S7-1200**: no real 0x001C dump found. Facts we have: an old 1200 (FW 3.0.2) **refuses** 0x001C
(`GetCpuInfo` → "function refused by CPU"). [C:S30] Snap7 calls its 1200/1500 SZL support "partial". [C:S30]
Internet-scan datasets show module type names for 1200s such as "S7-1214C DC/DC/DC" (normalised by
the scanner, not raw). [secondary, S37]

**Secondary / non-authoritative personas** (honeypots; do not treat as captures):
- HoneyPLC 1212C persona [S34]: MLFB `6ES7 212-1BD30-0XB0`, 0x0011 = 4 records (0x0001, 0x0006, 0x0007
  blank+V3.2.6, 0x0081 "Boot Loader"), 0x001C = 10 records of 34 bytes, **NUL-padded** texts: AS
  `PRODUCTION S7-1200`, module `CPU 1212C`, copyright `Original Siemens Equipment`, serial `S ZVC5YU6038586`,
  type `CPU 1212C`, idx 8 `MMC 276FB12B`. Its 1511-1 PN persona has the same version bytes, so it is hand-edited.
- Conpot: placeholders only (`SystemName`, `s7_id`, `s7_module_type`) for 0x0001-0x0005, 0x0007, 0x000A, 0x000B. [S35]

### 5.6 Target values for our presets (updated)
MLFB: 20 bytes, space-padded. 001C texts: **NUL-padded** to 32 [U; HoneyPLC and Snap7 do so, no real capture seen].

| Field | siemens-1516-3pn | siemens-1215c | siemens-315-2dp |
|---|---|---|---|
| 0x0011 records | 5: 0001, 0006, 0007, 0080, 0081 [C:S25 layout] | 3: 0001, 0006, 0007 (MLFB in all three) [C:S25 layout] | 0001, 0006, 0007 (+ boot loader) [C:S3] |
| Order number | `"6ES7 516-3AN02-0AB0 "` (exists [C:S24]; format [C:S25]) | `"6ES7 215-1AG40-0XB0 "` (exists [C:S24]; format [C:S25]) | `"6ES7 315-2EH14-0AB0 "` [C:S3] |
| Rec-1 Ausbg (HW version) | `00 02` [C pattern from 1516F 3FN02] | `00 10`, Ausbe `20 20` [C pattern from 1214C] | per Snap7 |
| Firmware (0x0007) | V2.9.x (e.g. `56 02 09 02`) [C value seen on 1500s]; V3.x also plausible | V4.6.0 `56 04 06 00` [C:S25] or V4.5.1 (most common in the field [S37]) | V3.3.x [U] |
| Memory card (0x0080) | `"6ES7 954-8LE03-0AA0 "`, `00 00 01 00 00 00` [C:S25] | n/a | n/a |
| Boot loader (0x0081) | `"Boot Loader"`, `00 00 56 03 03 00` [C:S25] | n/a | per Snap7 |
| AS name (001C idx 1) | `S71500/ET200MP station_1` [C:S25] | `S71200/ET200S station_1`-style TIA default [U] | `SIMATIC 300(1)` [C:S19] |
| Module name (idx 2) | TIA PLC name, e.g. `PLC_1` [U]; a real one showed `S7 1512` [C:S25] | `PLC_1` [U] | `CPU 315-2 PN/DP` [C:S3] |
| Plant id (idx 3) | empty [C:S25] | empty [U] | empty [C:S19] |
| Copyright (idx 4) | `Original Siemens Equipment` [C:S25] | same [U] | same [C:S3,S19] |
| Serial (idx 5) | `S V-` + 12 chars [prefix C:S25; length U] | `S V-`/`S C-` [U] | `S C-xxxxxxxxxxxx` [C:S3,S19] |
| Module type (idx 7) | `CPU 1516-3 PN/DP` [U] | `CPU 1215C DC/DC/DC` [U] | `CPU 315-2 PN/DP` [C:S3] |
| 0131 idx 1 max PDU | 960 [U, second-hand C:S30] | 240 (FW ≤ 3) [C:S30] / 480 (FW 4.x, one report) [C:S30] | 240 [U] |
| 0131 idx 1 max connections | [U] | 55 reported on FW 3.0.2 [C:S30] | [U] |
| 0424 | answered, RUN = state 0x08 [C:S26,S27]; STOP = 0x04 [C:S5]; ereig / bytes [U] | answered on FW 3.0.2 and 4.7.3 [C:S26,S30] | answered [C:S3] |
| 0232 (protection) | [U] | **refused** on FW 3.0.2 [C:S30] | answered [C:S3] |
| 001C | answered [C:S25] | refused on FW 3.0.2 [C:S30]; FW 4.x [U] (answer it; scanners show 1200 identities) | answered [C:S3,S19] |

Wireshark state names for the bzu-id nibble [C:S33]: 0x1 STOP (update), 0x2 STOP (memory reset), 0x3 STOP
(self init), **0x4 STOP (internal)**, 0x5 startup (complete restart), 0x7 restart, **0x8 RUN**, 0xA HOLD, 0xD DEFECT.

PLC4X identifies the family from the first digit after "6ES7" or from "CPU 15xx". [C:S17] Real MLFBs and
the formatting above satisfy it. **Still wanted: one real 1200 FW 4.x 0x001C dump, and real 0x0424/0x0131 bytes from a 1200 and a 1500.**

---

## 6. Error codes and fault behaviour (what the client sees)

Header error = class byte + code byte, so "class 0x81 code 0x04" and "0x8104" are the same value.
Wireshark texts [C:S33]: **0x8104** "This service is not implemented on the module or a frame error was
reported"; **0x8304** "No further parallel upload possible. There is a resource bottleneck"; 0x8500 "S7
protocol error: Wrong frames" (Snap7 uses it for data over PDU [C:S4]); 0x8404 "The function cannot be
performed"; **0xD401 / 0xD402** "Information function unavailable" (older dissector revisions: "invalid
SZL ID" / "invalid index"); 0xD406 "Required information currently unavailable"; 0xD241 "not permitted in the
current protection level".

| Situation | Real CPU | Client symptom | Status |
|---|---|---|---|
| PUT/GET not permitted, **read** | header error **0x81 / 0x04**, on every classic read | python-snap7: `S7ProtocolError class=0x81, code=0x04`; Snap7: "function refused by CPU"; nodeS7: bad quality | **[C:S27]** on a 1511F-1 PN FW V2.9.7 ("refuses every classic S7 read with class=0x81, code=0x04"). 1200 [U] |
| PUT/GET not permitted, **write** | header error **0x83 / 0x04** in one report (CPU not named); 0x81/0x04 just as likely | as above | [C:S32] single report; family [U]. **Default the fault to 0x8104 on both; offer 0x8304 for writes as an option** |
| PUT/GET off: do Setup Comm and SZL still work? | probably yes (the reports describe reads being refused after a connect) | — | [U] no capture |
| Block upload (1200, PUT/GET on) | header error **0x81 / 0x04** | "This service is not implemented on the module" | **[C:S26,S29]** 1212C FW V4.7.3 |
| Write to a write-protected DB | item **0x03**, **no** header error (`05 01` / `03`) | "Accessing the object not allowed (0x03)" | **[C:S28]** 1214C DC/DC/DC V4.2, capture |
| Optimized DB | item code [U]. Secondary blogs claim 0x05; Snap7 docs give "function refused" | python-snap7 docs: "function refused by CPU" listed for "PUT/GET off **or** optimized DB" [S29] | **[U]**: still needs a capture. Keep 0x05 as the default, configurable |
| DB does not exist | item **0x0A** | S7.Net "Object does not exist"; Snap7 "CPU : Item not available" | **[C:S31]** S7-1500 (wrong DB number); text [C:S12] |
| Offset past DB end | item **0x05** | "CPU : Address out of range" | [C:S2,S12]; real-CPU capture [U] |
| Wrong transport size | item 0x06 | "Invalid transport size" | [C:S4] |
| Write length mismatch | item 0x07 | "Write data size mismatch" | [C:S4] |
| Reply bigger than PDU | header error 0x8500 | "Size over PDU" | [C:S2,S4] (Snap7 behaviour; real CPU [U]) |
| SZL function not supported (old 1200) | refused | Snap7 "S7 function refused by the CPU" for GetCpuInfo (0x001C), GetProtection (0x0232), date/time, stop/start, block info | **[C:S30]** 1200 FW 3.0.2. Exact code [U] (likely userdata error 0xD401/0xD402) |
| Unsupported service (T/C on 1500, clock, control…) | header 0x8104 [U, strongly suggested by the upload case] | "function not available" | [U] |
| Password-protected function | 0xD241 | "Need password" | [C:S4,S18] |
| SZL not available | userdata error 0xD401 / 0xD402 [U real] (Snap7 server: 0x02D4 [C:S2]) | ReadSZL error | real code [U] |
| Slot 0 on a 1500 | **accepted** (S7.Net, remote TSAP 0x0300, reads then worked or failed only for other reasons) | — | **[C:S31]** user report. Slot 1 is accepted on 1200 and 1500 [C:S26,S27] |
| Wrong rack/slot (e.g. slot 2 on 1200/1500) | CPU sends COTP DR or closes TCP after the CR [U] | Snap7 "ISO : Connection refused / Invalid PDU"; nodeS7: timeout + reconnect | [U] |
| PG vs S7 Basic connection type on a 1200 FW 4.1-4.2 | one user only got data after switching from PG (0x01) to S7 Basic (0x03) | DB reads empty / failing on PG | [C:S30] single report. **Accept all three types**; a "PG refused" quirk is optional |
| Too many connections | TCP accepted then CR refused / closed [U] | connect error | [U]. 1215C datasheet: HMI 12 reserved / 18 max, PG 4/4 [S39 secondary] |
| CPU STOP | reads / writes still answered (DB data kept, outputs off on 1200; the 1500 may hold outputs) [U]; 0x0424 bzu-id = 0x4 | values freeze; `GetPlcStatus` = STOP | Snap7 does not gate reads on STOP [C:S2]; real behaviour **[U]**: nothing public found |

Snap7 server limits relevant to faults: no blacklist/whitelist, no PUT/GET emulation (the
resourceless callback can only return "not found" → 0x0A) [C:S1,S2], no header-error injection,
no TSAP refusal [C:S4], STOP does not affect reads [C:S2], `MaxClients` param 11 exists [C:S7].

---

## 7. Data types and encodings (all big-endian) [U unless noted; standard S7 layouts]

| Type | Bytes | Encoding |
|---|---|---|
| BOOL | bit | byte*8+bit address; BIT transport 0x01, response tsize 0x03 len 1 |
| BYTE / USINT / SINT / CHAR | 1 | raw |
| WORD / INT / UINT | 2 | uint16 / int16 BE |
| DWORD / DINT / UDINT | 4 | BE |
| REAL | 4 | IEEE-754 single BE |
| LREAL / LINT / LWORD | 8 | BE (1200/1500 only; LWORD 1500 only [C:S16]) |
| STRING[n] | n+2 | byte 0 = max length n (≤254), byte 1 = actual length, then chars (Latin-1), rest undefined (usually 0x00). nodeS7 `S10.20` = max 20 [C:S13]; PLC4X STRING default 254 [C:S16] |
| WSTRING[n] | 2n+4 | uint16 max, uint16 actual, UTF-16BE chars (1200/1500 only [C:S16]) |
| WCHAR | 2 | UTF-16BE |
| DATE | 2 | days since 1990-01-01 |
| TIME | 4 | int32 ms |
| TIME_OF_DAY | 4 | uint32 ms since midnight |
| S5TIME | 2 | bits 12-13 time base (00=10 ms, 01=100 ms, 10=1 s, 11=10 s), bits 0-11 three BCD digits (0-999) |
| DATE_AND_TIME (DT) | 8 | BCD: yy (90-99 → 19xx, 00-89 → 20xx), mm, dd, hh, mi, ss, ms (3 BCD digits in byte 6 + high nibble of byte 7), weekday low nibble (1 = Sunday). Not on 1200 (PLC4X: 300/400/1500 [C:S16]) |
| DTL | 12 | uint16 year, month, day, weekday (1 = Sunday), hour, minute, second (1 byte each), uint32 nanoseconds (1200/1500) |
| Timer area (T) | 2 per timer | S5TIME format; transport 0x1D |
| Counter area (C) | 2 per counter | BCD 0-999; transport 0x1C |

UDT / struct alignment in non-optimized DBs: WORD alignment (fields ≥ 2 bytes start on even
offsets; BOOLs pack into bytes; a struct starts on an even byte) [U]. The tag-table offsets must
follow this so they match a real TIA "standard" DB.

---

## 8. Quirks to replicate (or not)
1. **Pipelining:** nodeS7 (AmQ 8) and PLC4X send several jobs before reading replies; answer in
   order and echo the PDU ref. [C:S13,S17]
2. **TPKT fragmentation:** clients may split or merge TCP segments; buffer by TPKT length. [U]
3. **COTP DT EOT bit:** Snap7 assembles multi-DT messages; an incoming request > TPDU arrives in
   pieces. [U]
4. **Snap7 bugs not to copy:** SysState wrong buffer [C:S2]; partial write before the bounds
   error (python-snap7) [C:S10]; PDU echoes up to 4096 [C:S2].
5. **ICMP:** Snap7 SmartConnect pings first. A container without ICMP reply still works, because it
   falls back to a direct connect [C:S6].
6. **Timeouts:** nodeS7 1.5 s/packet [C:S13]; python-snap7 5 s [C:S11]; gos7 10 s [C:S15];
   PLC4X 10 s read [C:S16]. A "slow response" fault should step across these.
7. **Port 102:** privileged on Linux (needs root/CAP_NET_BIND_SERVICE inside the container); on Windows
   the Step 7 service `s7oiehsx` can hold it. [C:S1] Snap7 cannot change the port. [C:S1]
   node-snap7 has a `LocalPort` param. [C:S7] Most clients allow a custom port (python-snap7
   `tcp_port`, nodeS7 `port`, PLC4X URL); Kepware / Ignition: port 102 by default, Ignition
   configurable [C:S20].
8. **Slot 0 vs 1** on 1200/1500 (Ignition defaults to 0) [C:S20].

---

## 9. S7comm-Plus and OPC UA (scope notes)
- **S7comm-Plus** (protocol id 0x72) is what TIA Portal, and newer HMIs and drivers, use for
  symbolic, optimized access to 1200/1500. It adds session keys and a cryptographic integrity
  code (HMAC-SHA256 per packet in the analysed version); researchers had to reverse-engineer the
  crypto (Rogue7). [C:S22] Newer firmware / TIA (V17+) wraps it in TLS ("secure PG/PC and HMI
  communication") [U].
- Third-party gateways mostly avoid it: it is undocumented, versioned and crypto-protected.
  Commercial vendors license it (Kepware "S7 Plus Ethernet" [C:S21]; Ignition 8.3 "Enhanced"
  via AGLink [C:S20]). python-snap7 3.x has an experimental, unvalidated S7CommPlus
  client/server. [C: docs search, see S12]
- **Who needs it:** only a client configured for symbolic / optimized access (Kepware S7 Plus
  driver, Ignition Enhanced with symbolic mode, TIA Portal, WinCC Unified). Classic drivers
  (Kepware Siemens TCP/IP Ethernet, Ignition legacy / Enhanced-absolute, PLC4X, Snap7, nodeS7,
  S7.Net) do not. [C:S20,S21] An Ignition Enhanced connection in PREFERRED mode should fall back
  to unsecure, but whether it falls back to classic S7comm against a server that refuses S7+ is
  [U].
- **Optional extra: OPC UA on the 1500 preset.** The real S7-1500 has an OPC UA server on
  `opc.tcp://<ip>:4840`. Tags appear in the namespace `http://www.siemens.com/simatic-s7-opcua`
  (index typically **3**, but resolve it by URI) with string NodeIds `ns=3;s="DB_Name"."Tag"`
  (array `"DB"."Arr"[2]`, struct `"DB"."S"."Field"`), plus `ns=3;s=PLC_1` / `DataBlocksGlobal`
  folders [U: widely reported, not confirmed from Siemens docs here]. The OPC UA server also
  sees optimized DBs, and absolute addresses are not valid NodeIds. [secondary source, U]
  **Implemented** (1500 and 1200 presets, node-opcua): see §14.

---

## 10. Recommended implementation

**Recommendation: roll our own S7comm server in TypeScript (pure JS, no native code).** Use
Snap7 (`s7_server.cpp`, `s7_firmware.h`), the python-snap7 3.x server and Wireshark's dissector
as references. Use Snap7 / python-snap7 / nodeS7 / PLC4X as test oracles.

Reasons:
1. **Identity:** Snap7's SZL answers are compiled-in S7-300 byte arrays with no API [C:S2,S3,S7].
   "Patching" means forking node-snap7 and the C sources, per preset, or a rewriting proxy. Either
   way we would own C code anyway.
2. **Faults the plan needs are impossible in Snap7:** PUT/GET-off = header error 0x8104
   [C:S12] (Snap7's callback can only say "not found"); TSAP / slot refusal (no check [C:S4]);
   per-preset PDU (Snap7 echoes up to 4096 [C:S2]); STOP behaviour; 1200/1500 refusing T/C,
   clock and control [C:S6].
3. **Live values:** node-snap7's live path (`readWrite` event in resourceless mode) blocks the
   Snap7 worker thread until JS calls back, and the README warns of server bugs [C:S7,S8]. That
   is risky under multi-client load. Register-area mode (shared buffers) works, but the identity
   problem remains.
4. **Build:** node-snap7 1.0.9 (snap7 1.4.2, prebuild + node-gyp fallback); reports from Nov 2025 show
   ABI / rebuild failures on Node 22 [C:S8,S9]. The maintainer's planned node-addon-api rewrite is not
   shipped [C:S8]. Inside Docker this is solvable (pin Node 20 + build tools), but on Windows dev
   machines it is a constant cost.
5. **The subset is small:** TPKT / COTP CR-CC-DT, setup, read / write var, userdata SZL with
   fragmentation, plus error injection. Estimate: 1-2 k LOC + tests. The memory model
   (Buffer per area) is the same one Snap7 uses.

Alternatives considered:
- `node-snap7` S7Server: fastest to a demo, wrong identity, no faults. Acceptable only as a
  throwaway spike.
- python-snap7 3.x `Server` (pure Python): readable and hackable (SZL in Python [C:S10]), but it
  is another runtime in our Node sims, still an S7-300 persona, and has a single-record 0x0011.
  Good as an oracle / second opinion.
- `s7-server` npm (pure TS, v1.0.0, MIT): no SZL mentioned, no public repo link, unknown
  maturity [C:S23]. Read it for ideas; do not depend on it.
- PLC4X: client side only (no S7 server). [U]
- Snap7 behind a rewriting TCP proxy: possible, but it adds a hop and still lacks TSAP and PDU control.

---

## 11. Test clients
1. **python-snap7 3.x client** (pure Python, pip install): `connect(ip, 0, 1)`, `db_read/db_write`,
   `read_multi_vars` (20 items), `get_cpu_info`, `get_order_code`, `get_cpu_state`,
   `get_cp_info`, `read_szl(0x0000)`. Error texts per §6.
2. **python-snap7 ≤ 2.x / Snap7 C client** (the Snap7 C library itself): same API as point 1, but on
   the real Snap7 parser. Catches offset bugs that a pure-Python reimplementation might share with ours.
3. **nodeS7:** 960/8 negotiation, pipelining, `DB1,X4.3`, `DB1,S10.20`, slot 2 default.
4. **S7.Net** (dotnet test project): S7 Basic TSAP 0x03xx, `ReadStatusAsync` byte 37.
5. **PLC4X** (Java `plc4j` CLI or Go): identity probe → must classify 1516 as S7_1500 and 1215C
   as S7_1200; AmQ 8; PDU 1024 request.
6. **nmap `--script s7-info -p 102`**: identity offsets (0x0011 record order).
7. **Wireshark** with the s7comm dissector: zero "malformed" warnings; diff against public real-CPU
   captures.
8. Optional: Kepware Siemens TCP/IP Ethernet (demo mode) and Ignition (trial), model = S7-1500 /
   S7-1200, slot 0 and slot 1.

---

## 12. Open questions (status after the identity / error-code pass)
1. **Partly settled.** SZL 0x0011 record layout, MLFB format and firmware bytes are confirmed for 1500 and 1200
   (§5.3) [C:S25]. 1500 0x001C AS name / copyright / serial prefix / empty plant id confirmed [C:S25].
   **Still open:** 0x0000 list contents; 0x001C on a 1200 FW 4.x (any of it); 0x001C idx 7-0x0B and padding on a 1500;
   raw 0x0131/1 and 0x0424 bytes (ereig, timestamp) from a 1200 and a 1500; whether the 1500 answers 0x0232/4;
   the 1516-3AN02 specifically (we only have 1516F-3FN02, 1511F, 1512C, 1510SP).
2. **Open.** Optimized-DB item error code (0x05 vs 0x0A vs header error). No public capture found; only
   secondary blogs (0x05).
3. **Partly settled.** PUT/GET off on a 1500 = 0x81/0x04 on reads [C:S27]; one report of 0x83/0x04 on a write [C:S32].
   **Open:** 1200, and whether Setup Comm / SZL still succeed with PUT/GET off.
4. **Partly settled.** 1500 accepts slot 0 and slot 1 [C:S27,S31]; 1200 accepts slot 1 [C:S26].
   **Open:** 1200 slot 0, and what a wrong slot (e.g. 2) gets (COTP DR, RST or silence).
5. **Partly settled.** 1200 FW ≤ 3: PDU 240 [C:S30]; 1200 FW 4.x: 480 (one forum report) [C:S30]; 1516:
   960 (second-hand) [S30,S38]. **Open:** AmQ values returned by any 1200/1500; max items per request.
6. **Partly settled.** Block upload on a 1200 = 0x81/0x04 [C:S26]; old 1200 refuses SZL 0x001C/0x0232, date/time,
   stop/start, block info [C:S30]. **Open:** T/C read code, and the codes on a 1500.
7. **Open.** Read / write in STOP on 1200/1500. Nothing public found.
8. **Partly settled (secondary):** 1215C HMI 12 reserved / 18 max, PG 4/4 [S39]. **Open:** what the n+1th client sees.
9. Open (not researched this pass), except FactoryTalk Optix, which reads no SZL as far as its docs say (§13).
10. **Partly settled.** Wireshark meaning of 0xD401/0xD402 = "information function unavailable" [C:S33]. **Open:**
    which one a real 1200/1500 sends for an unknown SZL id.
11. Open (not researched this pass).
12. **New.** Write to a write-protected DB = item 0x03 on a 1214C [C:S28]. Is it the same on a 1500? [U]
13. **New.** Is the 1214C's record-1 trailer `00 10 20 20` typical for all 1200 FW 4.x (Ausbe = two spaces)? [U]

---

## 13. Client drivers: FactoryTalk Optix S7 TCP
Source: Optix 1.4.1.7 help [C:S36] (the supplied page loaded; its child reference pages were read too).
Rockwell's own 1.7.0 doc host returned 403, but a search snippet of that page lists S7-1200, S7-1500 and S7-300
(1.5.7 also lists S7-400), and the Optix network-ports page lists S7 TCP on **102/TCP**.

**What it expects from the CPU**
- **Families:** S7-1200 and S7-1500 (online and offline tag import); S7-300 / S7-400 (offline import only).
- **CPU settings for online import:** an access level with full access; **"Permit access with PUT/GET
  communication from remote partner"** enabled; "Only allow secure PG/PC and HMI communication" **disabled**.
  → Optix talks **classic S7comm** (no S7comm-Plus, no TLS).
- **Optimized access:** "the driver supports only **non-optimized** structures". Offline import reads
  TIA project files `.ap13`-`.ap18` (the page also says the project must be compiled with "Optimized block
  access", which contradicts the previous sentence; we treat the runtime requirement as non-optimized DBs).
- **No SZL / identity use is documented.** Optix is not known to probe 0x0011 / 0x001C at connect. [U: not in docs]

**Station properties (S7TCPStation)**

| Property | Default | Meaning for our server |
|---|---|---|
| IPAddress, Port | Port must match the controller's | port 102; a custom port is possible |
| **RemoteDeviceId** | **2** | the high byte of the called TSAP: **1 = PG, 2 = OP**. **Optix defaults to OP (0x02xx)**, so our TSAP check must accept 0x02 |
| **RemoteRack / RemoteSlot** | **0 / 2** | the S7-300 default; a user must set slot 1 (or 0) for 1200/1500. If they forget, a real 1200/1500 behaviour for slot 2 is [U] (§12 item 4). **Our "wrong slot" fault is exactly what an Optix user with default settings would hit** |
| Timeout | — (ms) | slow-reply fault must step across it |
| **MaximumJobSizeInBytes** | 0 = max **243 bytes** | Optix caps each job at 243 bytes, so it never relies on a PDU above 240 (how it counts the 243 is undocumented; with PDU 240 a single-item read reply holds at most 222 data bytes, so Optix must split further). Expect many small requests. Our PDU 240 cap must not produce 0x8500 for a 243-byte job: **check this case in tests** [U] |
| MaximumGapInBytes | — | Optix merges nearby tags into one byte-range read; expect **large BYTE-transport reads spanning several tags** rather than one item per tag |

**Tag properties (S7TCPTag):** MemoryArea, Encoding, MaximumLength (strings), BlockNumber (DB number),
CounterNumber, TimerNumber, Position (byte offset), Bit, StartArrayIndex. There is no textual address string; the
address is these fields.
- **MemoryArea enum:** DataBlock, Marker (M), **Peripheral** (P, area 0x80), Counter, Timer, Input, Output.
  → Our server should accept area **0x80** (peripheral) at least for 300, and decide on 1200/1500 [U: real
  behaviour; refuse with item 0x0A or 0x05 is safest].
- **Encoding enum:** Default, Counter, S5Time (any / 10 ms / 100 ms / 1 s / 10 s), Extended string, Date only,
  LTime, WString, LTimeOfDay, Extended Wide String.
- **Types mapped:** BOOL, BYTE, WORD, DWORD, LWORD, SINT, INT, DINT, USINT, UINT, UDINT, LINT, ULINT, REAL, LREAL,
  TIME, LTIME, DATE, TOD, LTOD, DT, S5TIME, STRING / WSTRING (→ string, max 254), STRUCT, DTL, IEC timer/counter
  structs, Timer, COUNTER, arrays of 1-3 dimensions. (The page's length column lists DINT as 2 and LINT as 4 bytes,
  which is a doc error.) → §7 needs **LTIME (8-byte ns), LTOD, ULINT** entries.

**Errors it shows:** per-operation codes `Good`, `BadNoCommunication` (timeout / no connection; one older
version says "controller returned an error"), `BadConfigurationError` (bad tag setup, e.g. an invalid
address), `BadCommunicationError`. The S7 item/header codes are not exposed separately. [C: Optix 1.00/1.03 docs via
search snippets] → An Optix user sees any item error (0x05 / 0x0A / 0x03) as a Bad status on that tag, and a
PUT/GET-off header error or a refused connection as `BadNoCommunication`/`BadCommunicationError`.

**Test plan addition:** Optix (trial) against the 1215C and 1516 presets with RemoteDeviceId 2, slot 1, and
then slot 2 (the default) to check the wrong-slot fault; one DataBlock tag of each type above; a Peripheral tag.

---

## 14. The CPU's built-in OPC UA server (what the simulator does)

Real CPUs: S7-1500 (FW 2.0+) and S7-1200 (FW 4.4+) have an OPC UA server that TIA Portal switches on;
a 315-2 PN/DP has none. The simulator runs one next to S7comm (`src/opcua/`), so a gateway with an
OPC UA client and no S7 driver (the Fuuz gateway) reads the same program. [Layout U: as reported for
TIA V16+ in UaExpert screenshots / forum posts; not checked against a CPU here.]

- **On / off:** `settings.opcua` (true / false). Unset means on for family 1500 / 1200, off for 300.
  The presets set it (`true`, `true`, `false`). Toggling it opens / closes the endpoint live.
- **Endpoint:** `opc.tcp://<ip>:4840` (`OPCUA_PORT`), no resource path, security None, anonymous
  (a real CPU needs "guest authentication" and "no security" enabled in TIA for this).
  `OPCUA_ADVERTISED_ENDPOINTS` adds endpoint URLs for Docker port mapping; the container's own IPs and
  `OPCUA_ALT_HOSTS` are advertised as host names.
- **Namespaces:** ns=1 `urn:SIMATIC.S7-1500.OPC-UA.Application:<device name>` (S7-1200 on a 1200),
  ns=2 `http://opcfoundation.org/UA/DI/` (registered, no DI types loaded), **ns=3
  `http://www.siemens.com/simatic-s7-opcua`** holds every PLC tag. Resolve the index by URI in a client;
  here it is always 3.
- **Folders:** Objects > `<device name>` (`ns=3;s=PLC`) > `DataBlocksGlobal` (`ns=3;s=DataBlocksGlobal`) >
  one object per DB (`ns=3;s="Line"`), struct members as child objects; `Inputs` / `Outputs` / `Memory`
  (`ns=3;s=Inputs` …) for I (and PE) / Q (and PA) / M tags. SIM-area control tags are not exposed.
- **Node ids**, built from the TIA symbol in `tag.name`, every name quoted:

  | Symbol (tag.name) | Node id |
  |---|---|
  | `"Line".Speed` | `ns=3;s="Line"."Speed"` |
  | `"Line".OEE.OEE` (struct member) | `ns=3;s="Line"."OEE"."OEE"` |
  | `"Motors".Motor[1].Speed` (array of struct) | `ns=3;s="Motors"."Motor"[1]."Speed"` (browse: Motor > Motor[1] > Speed) |
  | `"Alarms".Words` (WORD[4]) | `ns=3;s="Alarms"."Words"` (UInt16[4]) and elements `ns=3;s="Alarms"."Words"[0]` … `[3]` (0-based) |
  | `Clock_1Hz` (M0.5), `EStop_OK` (I0.0), `Beacon_Green` (Q0.1) | `ns=3;s="Clock_1Hz"`, `ns=3;s="EStop_OK"`, `ns=3;s="Beacon_Green"` |

  A DB tag whose name has no `"DB".` prefix gets `"<DB name from settings.dbs>"."<tag id>"`.
- **Data types:** BOOL Boolean, BYTE / USINT Byte, SINT SByte, WORD / UINT UInt16, INT Int16, DWORD /
  UDINT UInt32, DINT Int32, REAL Float, LREAL Double, LINT Int64, ULINT / LWORD UInt64, TIME Int32 (ms),
  LTIME Int64 (ns), TOD UInt32 (ms), LTOD UInt64 (ns), STRING / WSTRING / CHAR String, DATE / DT / DTL
  DateTime (a real CPU maps DATE to UInt16 days and DTL to a DTL structure; we give a DateTime),
  S5TIME / TIMER Int32 (ms), COUNTER Int16. Arrays are ValueRank 1. Tags with a unit are AnalogItemType
  (EngineeringUnits).
- **Values** are decoded from the S7comm server's memory image on every read / sample, so a PUT/GET
  write is visible over OPC UA at once and an OPC UA write (sim.write → memory image) is visible over
  S7comm. Writable = the tag's `writable` flag (DB30 Recipe, HMI command bits, counters, …); read-only
  tags answer BadNotWritable. Optimized DBs would be exposed too (real CPUs expose them over OPC UA);
  the presets have no tags in DB50 / DB60. PUT/GET off does not affect OPC UA (as on a real CPU).
- **Faults:** power off closes 4840 with 102; comm loss / flap suspend the listener and drop channels
  (reads Bad while down); refuse keeps sessions, refuses new ones; latency delays requests; protocol
  error answers reads with BadCommunicationError at the fault's rate; tag quality bad → Bad. CPU STOP:
  values freeze, status Good.
- **Restarts** (about half a second, sessions reconnect): device rename, tag table change, DB list or
  family change.

Recommended dashboard subscriptions: `fuuz/opcua-nodes.json` (key, nodeId, label, unit, UA type, group).
