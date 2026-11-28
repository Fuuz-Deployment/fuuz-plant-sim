# modbus-fanuc-robot: protocol research (FANUC R-30iB / R-30iB Plus as a Modbus TCP server)

Research notes for PLAN.md §4.7, written from the Modbus **client's** point of view. No simulator code here.

### What changed in this pass (research pass 2)

- **32-bit word order is now confirmed as low word first** (CDAB: the lower register holds the low 16 bits, and the bytes inside each word are big-endian as Modbus requires). Two independent sources agree: working Modbus TCP client code for a real R-30iB (S14), and an SRTP driver vendor that tested against an R-30iB (S15). See §2.5. The simulator default stays low word first, and it is now a confirmed default instead of a guess.
- **String byte order confirmed:** the first character sits in the **high** byte of each word (S14). See §2.5.
- **`PRG[]` status word confirmed:** 0 = ABORTED, 1 = PAUSED, 2 = RUNNING (S14). The 18-word and 50-word (`POS[0]@27.19` = joints) layouts are corroborated by S14 and S15.
- **`ALM[]` 100-word record layout confirmed** word by word (S14), including date/time in words 6-11.
- **Facility codes:** SRVO=11, INTP=12, SYST=24 confirmed in code (S14). PROG=3, MEMO=7, TPIF=9, PRIO=13, MOTN=15, HOST=67, FILE=2, OS=0 are partially confirmed from FANUC manual excerpts (S18). See §5.
- **Alarm texts confirmed** for SRVO-001/002/007/403, SYST-011/034, INTP-106/222/267 (S14), plus severities from manual reprints for MOTN-017/018/023 and INTP-105 (S20).
- **UI really cannot be written over Modbus.** A forum post quotes the FANUC HMI manual: an input signal cannot be changed even when it is assigned to a holding register (S16). Integrators either **assign UI to Rack 34 (flags)**, so that the F[] coils at wire 20000+ drive UI, or **assign UI to Rack 0 memory I/O and write DO coils** (S14). §3.5 now describes both, and our F[] design is a real integrator pattern, not a BG Logic workaround. **This changes the plan:** add a `uopSource: "dout"` variant (§3.5).
- **Pulse widths used in practice are 200-250 ms**, not 8 ms (S14, S16). §4.3 is updated.
- **Connections and timeout:** the R-30iA interface allows at most 4 connections, closes the oldest when full, and has an idle timeout (0 = none) (S19, snippet). Two real R-30iB setups use `$NUM_MODBUS = 2` (S14, S17). The R-30iB maximum is still unconfirmed.
- **Errors:** the robot does send Modbus exception responses, and the TP shows "Modbus TCP Server Error" (PRIO-490) when that happens (S17b, S22). The exact codes are still unconfirmed.
- Still open: unit id policy, R-30iB connection maximum and timeout, exact exception codes, and severities for most SRVO codes. See §8.

Labels used on every claim:

- **[C:Sn]**: confirmed by source Sn below.
- **[C-partial:Sn]**: the source supports it, but the text is garbled or ambiguous, so details may be off.
- **[U]**: unconfirmed. It comes from general FANUC knowledge or secondary blogs, and must be checked on a real controller or in the English manual.
- **[DESIGN]**: our choice for the simulator, not a FANUC fact.

---

## 1. Sources

| Id | Source | Quality |
|---|---|---|
| S1 | FANUC *R-30iB/R-30iB Mate Optional Function Operator's Manual* **B-83284CM-2/05** (Japanese), ch. 55 "HMI device", §55.1.2 Ethernet, §55.2 MODBUS, §55.3 `$SNPX_ASG`. Public text extract at https://manuals.plus/m/2a082f33b2a477587271ed28515a2be1a6246ea105564d14c2a3a41a91d947be | **Primary.** The extract lost the kanji text, but numbers, table structure, variable names and function codes survive. This is the main source. |
| S2 | CyberTech HumanOS UHAL "FANUC Robot R-30iB" Modbus/OPC-UA array page: https://doc.cybertech.swiss/runtime/Manuals/HumanOS.UHAL.OpcUaControl/FanucRobotR30iB/ | Secondary, but agrees exactly with S1's tables (independent corroboration). |
| S3 | AutomationDirect C-more "FANUC R-30iB Addressing and Mapping" (SNPX/SRTP, not Modbus): https://cdn.automationdirect.com/static/helpfiles/c-more/cm5/Content/121.htm | Vendor doc. Gives the same `$SNPX_ASG` default (`R[1]@1.1`, size 10000) used by the Modbus server. |
| S4 | FANUC R-30iA *Modbus TCP Interface Operator's Manual* **B-82844EN/01** (older, separate option). Copies at https://studylib.net/doc/25959495/b-82844en-01 and https://cdn.pubdoc.ru/doc/339834/b-82844en-01---modbus-tcp-interface. **Not readable** here (Cloudflare challenge or connection refused); only search-engine snippets were seen. | Primary but **seen only in snippets**. |
| S5 | Robot-Forum thread "Robot addressing" (`$SNPX_ASG` fields): https://www.robot-forum.com/robotforum/thread/15582-robot-addressing/ | Forum. |
| S6 | Robot-Forum thread "Roboguide, modbus digital I/O mapping" (Rack 96 / Slot 1, libmodbus): https://www.robot-forum.com/robotforum/thread/38364-roboguide-modbus-digiital-i-o-mapping/ | Forum, unresolved thread. |
| S7 | node-modbus-serial source: https://github.com/yaacov/node-modbus-serial (`servers/servertcp.js`, `servers/servertcp_handler.js`), npm registry https://registry.npmjs.org/modbus-serial | Primary (code). |
| S8 | jsmodbus: https://github.com/Cloud-Automation/node-modbus, npm registry https://registry.npmjs.org/jsmodbus | Primary (README + registry). |
| S9 | Inductive Automation Ignition Modbus addressing docs: https://docs.inductiveautomation.com/docs/8.1/ignition-modules/opc-ua/opc-ua-drivers/modbus/modbus-addressing and the 7.9 / 8.3 versions | Vendor doc. |
| S10 | PTC Kepware Modbus addressing help: https://support.ptc.com/help/kepware/drivers/en/kepware/drivers/MODBUS/Address_Descriptions__Modbus.html, plus a Kepware-family manual (Lufkin driver) stating "First Word Low" is checked by default: https://cdn.logic-control.com/media/vendors/Lufkin-Modbus-Manual.pdf | Vendor doc. |
| S11 | gavanderhoorn/dominh (FANUC HTTP/KCL access; alarm text examples): https://github.com/gavanderhoorn/dominh | Open source. |
| S12 | Scanned FANUC B-83284EN UOP table (search snippet only): https://www.scribd.com/doc/299314468/fanucmanual | Snippet only. |
| S13 | industrialmonitordirect.com knowledge-base articles (many FANUC Modbus posts) | **Low quality.** They contradict each other and S1 (for example, invented `$MODBUSTCP.*` variables and option numbers J530/J580/R840/R581). Pass 2 found the same site giving both "big-endian" and "low word first" for the same question. **Do not use them as a source.** They are listed only so nobody else relies on them. |
| S14 | MisoRobotics/fanuc-hmi-jointstreaming (BSD-3). A ROS driver that talks Modbus TCP (umodbus, port 502) to a real FANUC robot with R553, `$NUM_MODBUS = 2`. Files read: [README](https://github.com/MisoRobotics/fanuc-hmi-jointstreaming), [hmi_engine.py](https://github.com/MisoRobotics/fanuc-hmi-jointstreaming/blob/master/fanuc_driver/src/fanuc_driver/hmi_engine.py), [alarm.py](https://github.com/MisoRobotics/fanuc-hmi-jointstreaming/blob/master/fanuc_driver/src/fanuc_driver/alarm.py), [hmi_driver.py](https://github.com/MisoRobotics/fanuc-hmi-jointstreaming/blob/master/fanuc_driver/src/fanuc_driver/hmi_driver.py), [modbus_interface.py](https://github.com/MisoRobotics/fanuc-hmi-jointstreaming/blob/master/fanuc_driver/src/fanuc_driver/modbus_interface.py), [`__init__.py`](https://github.com/MisoRobotics/fanuc-hmi-jointstreaming/blob/master/fanuc_driver/src/fanuc_driver/__init__.py) | **Primary (working code against real hardware).** The best source in this pass. |
| S15 | Ipesoft D2000 "General Electric SRTP protocol" (tested against an R-30iB): https://d2.doc.ipesoft.com/wiki/spaces/D2DOCV26EN/pages/98272133/General+Electric+SRTP+protocol | Vendor doc, tested on real hardware (SRTP, the same SNPX data as Modbus). |
| S16 | Robot-Forum "How to control UIs (UOP) from an HMI device" (Roboguide, R553, Modbus TCP): https://www.robot-forum.com/robotforum/thread/38544-how-to-control-uis-uop-from-an-hmi-device/ | Forum. Quotes the FANUC HMI manual. |
| S17 | Robot-Forum "unable to set DOs" (pymodbus, `$MODBUS_ADR = 1`, `$NUM_MODBUS = 2`, unit=1): https://www.robot-forum.com/robotforum/thread/42087-unable-to-set-dos/ and (S17b) "pymodbus with fanuc AttributeError" (exception response + TP "Modbus TCP Server Error"): https://www.robot-forum.com/robotforum/thread/38731-pymodbus-with-fanuc-attributeerror-object-has-no-attribute-registers/ | Forum. |
| S18 | FANUC alarm-code and optional-function manual excerpts with the facility table (search-engine snippets only; the full pages returned 403/429): R-30iB Optional Function manual "alarm code monitoring" list https://robochallenge.pl/wp-content/uploads/2022/09/Additional-Option-Manual.pdf, R-30iB Error Code Manual copies https://studylib.net/doc/25997350/error-code-manual and https://pdfcoffee.com/r-30ibbasicoperatormanualalarmcodemarrbercd04121erevdpdf-pdf-free.html | Primary text, **seen only in snippets**. |
| S19 | B-82844EN/01 (R-30iA Modbus TCP Interface) snippets: "Setting up a Modbus TCP slave" https://1library.net/article/setting-up-a-modbus-tcp-slave-press-menus.yngve7mj, plus S4 | Primary, **snippets only**. |
| S20 | Alarm reprints with severities (snippets): https://pdfcoffee.com/alarmas-fanuc-pdf-free.html, https://pdfcoffee.com/error-code-fanuc-pdf-free.html; titles: https://roboticsinmfg.com/fault-codes/fanuc/srvo | Secondary. |
| S21 | UnderAutomation Fanuc SDK, SNPX overview (option requirements): https://underautomation.com/fanuc/documentation/snpx | Commercial SDK doc. |
| S22 | Haas alarm page "Alarm 9156.490 PRIO-490 Modbus TCP Server Error" (Haas robot packages use FANUC controllers): https://www.haascnc.com/video/alarm-videos/alarm-9156-490-prio-490-modbus-tcp-server-error.html | Secondary (title and search snippet). |

Not reachable: Delta HMI "FANUC Robot Modbus TCP" guide (behind a terms-of-use gate), Pro-face APNT notes (403), robochallenge.pl English B-83284EN PDF (over 10 MB, could not be fetched). **The English B-83284EN ch. "HMI device" is the single most valuable document to obtain next** (see §8).

---

## 2. What is confirmed about FANUC's Modbus TCP server

### 2.1 Two different FANUC Modbus products exist (do not mix them)

1. **R-30iB / R-30iB Plus: "HMI Device" + MODBUS TCP option (R800).** On R-30iB the Modbus TCP server is a front end of the **HMI Device (SNPX)** function. It has a **fixed data model** (DI/DO/UI/UO/GI/GO/AI/AO/F at fixed offsets) plus holding registers defined by `$SNPX_ASG`. [C:S1] Option: S1 names **"MODBUS TCP (R800)"** and also mentions R553 / R650 / R651 in the HMI-device introduction [C-partial:S1]. (R553 = HMI Device (SNPX). R650/R651 = the FRA/FRL parameter packages, which appear to include it. The exact wording was lost in the extract.)
2. **R-30iA-era "Modbus TCP Interface" (B-82844EN).** This is an I/O-device style interface: Modbus data appears as **Rack 96, Slot 1** I/O that you assign to DI/DO on the I/O config screen. Discrete-input and input-register tables are **overlaid** (the same bits). It supports **up to 4 simultaneous connections**. [C-partial:S4 snippets, S6] Rack 96 = Modbus TCP is corroborated by forum posts and rack lists [C-partial:S6].

**The preset should model (1), the R-30iB Plus HMI-device data model.** That is what a client sees on a current controller with R800. Model (2) is listed only so the difference is understood.

### 2.2 Enabling, port, unit id, connections (R-30iB, model 1)

| Item | Finding | Status |
|---|---|---|
| Option | MODBUS TCP (R800). Without it, or with `$SNPX_PARAM.$NUM_MODBUS = 0`, the server is not available; PRIO-090 (SNPX) and HRTL-048 errors are mentioned | [C-partial:S1] |
| Option packaging | FANUC America (R650 FRA) controllers need R553 "HMI Device (SNPX)". FANUC Ltd. (R651 FRL) controllers need no extra option for SNPX | [C:S21] for SNPX. For Modbus TCP on top of that: [U] |
| Number of server connections | `$SNPX_PARAM.$NUM_MODBUS` (0 = disabled). Two independent real setups use **2** ([S14 README](https://github.com/MisoRobotics/fanuc-hmi-jointstreaming), [S17](https://www.robot-forum.com/robotforum/thread/42087-unable-to-set-dos/)). The maximum is still not found | [C:S1] variable; value 2 seen in practice [C:S14,S17]; max [U] |
| TCP port | `$SNPX_PARAM.$MODBUS_PORT`, default **502** | [C:S1, S14 uses 502] |
| RTU station address (serial variant) | `$SNPX_PARAM.$MODBUS_ADR`, default 1 | [C:S1] |
| Unit id over TCP | Still not settled. Evidence: S17 has `$MODBUS_ADR = 1` and sends unit 1; S14 hard-codes unit 1. Both work, so **unit 1 is safe**. Nobody reports what happens with other ids. Blogs (S13) cite a nonexistent `$MODBUS_ID` | [U]. Unit 1 works: [C:S14,S17] |
| Max connections (R-30iA interface B-82844) | **4**. When all are in use, a new connection **closes the oldest** (as the Modbus TCP spec recommends). `Number of Connections = 0` disables the slave | [C-partial:S19 snippet] |
| Idle timeout (R-30iA interface B-82844) | "Timeout" field: idle time after which a connection expires. 0 = none; the example screen shows 300. Units are unclear in the snippets (ms or s). "Keep Input on Timeout" FALSE means inputs go to 0 on timeout. "Error Severity" is configurable (example STOP) | [C-partial:S19 snippet] |
| Idle timeout (R-30iB HMI device) | Not found. A blog cites `$SNPX_PARAM.$TIMEOUT`; unverified. Haas field advice for PRIO-490 is to "increase the Modbus TCP Timeout", so some timeout setting exists on Haas-shipped controllers | [U]; [C-partial:S22] that a timeout exists |
| Error alarm | When the server returns an error, the TP shows **"Modbus TCP Server Error"**, alarm **PRIO-490** (warning) | [C-partial:S17b, S22] |
| Shares connection pool with SNPX HMI connections (PRIO-096 "connection limit" on SNPX) | Likely | [U] |

### 2.3 Function codes (R-30iB, model 1): confirmed list

S1 §55.2.3 lists exactly eight: **01** Read Coils, **02** Read Discrete Inputs, **03** Read Holding Registers, **04** Read Input Registers, **05** Write Single Coil, **06** Write Single Register, **0F (15)** Write Multiple Coils, **10 (16)** Write Multiple Registers. [C:S1, S2 agrees]

- **FC 23 (0x17) Read/Write Multiple Registers is NOT supported**, nor are FC 22, FC 08 (diagnostics) or FC 43/14 (device identification). [C:S1, because they are absent from the list] The response to them is assumed to be exception 01 (Illegal Function) [U].

### 2.4 Data model: the four tables (R-30iB, model 1)

S1 §55.2.1: Discrete Inputs (single bit, read only), Coils (single bit, read/write), Input Registers (16-bit word, read only), Holding Registers (16-bit word, read/write). [C:S1]

S1 §55.2.2 gives **1-based document addresses 1 to 65536** per table. S2 states that "Modbus address = array index + 1", so **on the wire (PDU, 0-based) address = document address - 1**. [C:S1+S2]

**Discrete inputs (FC 02, read only)** [C:S1, S2 confirms DI/RI/UI]

| Doc address | Wire (0-based) | Robot data |
|---|---|---|
| 1 - 10000 | 0 - 9999 | DI[1..10000] |
| 10001 - 20000 | 10000 - 19999 | RI[1..] (robot/EE inputs) |
| 20001 - 21000 | 20000 - 20999 | **UI[1..]** (UOP inputs) |
| 21001 - 22000 | 21000 - 21999 | **UO[1..]** (UOP outputs) |
| 22001 - 23000 | 22000 - 22999 | SI[1..] (SOP inputs). S1 prints "22000 ~ 21999", an obvious typo. [C-partial] |
| 23001 - 24000 | 23000 - 23999 | SO[1..] [C-partial] |
| 24001 - 25000 | 24000 - 24999 | WI[1..] (weld inputs) |
| 25001 - 26000 | 25000 - 25999 | WO[1..] |
| 26001 - 27000 | 26000 - 26999 | WSI[1..] |
| 27001 - 28000 | 27000 - 27999 | WSO[1..] |
| 28001 - 65536 | 28000 - 65535 | none (reserved). Assumed to read 0 [U] |

**Coils (FC 01 read, FC 05 / 15 write)** [C:S1, S2]

| Doc address | Wire | Robot data |
|---|---|---|
| 1 - 10000 | 0 - 9999 | DO[1..10000] |
| 10001 - 20000 | 10000 - 19999 | RO[1..] |
| 20001 - 30000 | 20000 - 29999 | **F[1..]** (flags) |
| 30001 - 65536 | 30000 - 65535 | none. Assumed to read 0 / ignore writes [U] |

**Input registers (FC 04, read only)** [C:S1, S2]

| Doc address | Wire | Robot data |
|---|---|---|
| 1 - 1000 | 0 - 999 | GI[1..1000] |
| 1001 - 2000 | 1000 - 1999 | GO[1..1000] |
| 2001 - 3000 | 2000 - 2999 | AI[1..1000] |
| 3001 - 4000 | 3000 - 3999 | AO[1..1000] |
| 4001 - 65536 | 4000 - 65535 | none |

Each group signal is one 16-bit word, 0000 to FFFF. [C-partial:S1]

**Holding registers (FC 03 read, FC 06 / 16 write)** [C:S1]

| Doc address | Wire | Robot data |
|---|---|---|
| 1 - 16384 | 0 - 16383 | Whatever `$SNPX_ASG[1..80]` assigns (default: R[1..10000] as signed int16) |
| 16385 - 65536 | 16384 - 65535 | Always 0 (S1 prints "0" in the content column) [C-partial] |

Important consequences for the client:

- **UI and UO are both read-only discrete inputs.** UI is **not** a coil. A Modbus client **cannot write UI or DI** through the fixed table. [C:S1] Writable bits are DO, RO and F (coils). Writable words are only holding registers (R[], PR[], SR[], system variables, I/O through `$SNPX_ASG`).
- **Inputs are not writable through `$SNPX_ASG` either.** A forum post quotes the FANUC HMI manual: an input signal cannot be changed even when it is assigned to a holding register. [C-partial:S16, quoting the manual]
- **DO is writable as a coil.** S14 drives UOP by writing DO[3..6] coils over Modbus on a real robot, so DO writes do take effect at least for DOs that are mapped to memory I/O. [C:S14] In S17 a coil write read back as ON but the TP showed the DO as OFF. That thread is unresolved and has an address offset mix-up, so whether physically assigned DOs accept external writes is still [U].
- A remote PLC that wants to *start* the robot over Modbus therefore needs integrator I/O configuration: **UI assigned to Rack 34 (flags)**, driven through F[] coils, or **UI assigned to Rack 0 memory I/O**, driven through DO coils. See §3.5. [C-partial:S16; C:S14]

### 2.5 `$SNPX_ASG` holding-register assignments (what a client actually reads in 4xxxx)

`$SNPX_ASG[1..80]`, each entry with fields `$ADDRESS` (1..16384, document address), `$SIZE` (words), `$VAR_NAME`, `$MULTIPLY`. [C:S1, S5]

- **Default:** `$ADDRESS=1, $SIZE=10000, $VAR_NAME='R[1]@1.1', $MULTIPLY=1`, which maps R[1..10000] to HR doc 1..10000 (wire 0..9999) as **signed 16-bit, fraction rounded, range -32768..32767**. [C:S1, S3]
- **Numeric-register formats** (S1 §55.3.1 / §55.3.2 example table) [C-partial:S1]:
  - `R[n]@1.1` gives **one word per register**, int16, with `$MULTIPLY` as a scale.
  - Plain `R[n]` gives **two words per register (32-bit)**. `$MULTIPLY = 0` means **IEEE 754 float32**. `$MULTIPLY = 10` or `100` means a scaled int32 (for example 123.45 x 10 = 1235). Example from S1: `R[1]`, `$MULTIPLY 100`, `$SIZE 4` gives R[1]x100 at words 3-4 and R[2]x100 at 5-6.
  - **32-bit word order: LOW WORD FIRST (CDAB).** The lower-numbered register holds bits 0-15 and the next register holds bits 16-31. Inside each register the value is a normal Modbus big-endian 16-bit word. **[C:S14, S15]**
    - S14 (Modbus TCP against a real robot) decodes float32 as `struct.unpack('<f', struct.pack('<hh', reg[0], reg[1]))`, and int32 as `'<i'` the same way. `reg[0]` is the low word. It encodes writes with the inverse `'<hh'` split. It uses these for `POS[0]` joints (`$MULTIPLY = 0`), `$MOR_GRP.$CUR_DIS_TRQ` torques (`$MULTIPLY = 0`) and `R[n]` (plain, 2 words, `$MULTIPLY = 1`).
    - S15 (SRTP, tested on an R-30iB) states that 4-byte types are little-endian across the two consecutive registers (`%RF` / `%RD`).
    - Example: 1.0f = 0x3F800000 reads as `[0x0000, 0x3F80]`. Kepware's default "First Word Low" matches. Ignition's default (high word first) needs "Reverse Word Order".
  - **Plain `R[n]` with `$MULTIPLY = 1` = int32, 2 words per register** (S14 maps `R[start]` with size = count x 2, multiply 1, decoded as `'<i'`). [C:S14]
  - **`$MULTIPLY = -1`** is used for string-like and record entries (`$VAR_NAME` strings, `ALM[1]`, `PRG[1]`) in S14. S15 uses `1` for `ALM`/`PRG`. Both work. [C:S14, S15]
- **Strings** (`SR[]`, comments, alarm text, program names): 2 characters per word, **first character in the high byte** (S14 decodes `chr(w >> 8) + chr(w & 0xFF)`). Pad bytes are 0. [C:S14]
- **`$SNPX_ASG` can be rewritten over Modbus.** S14 maps `$SNPX_ASG[80].$ADDRESS/$SIZE/$VAR_NAME/$MULTIPLY` into holding registers 16300-16345 and uses them to reconfigure assignments 1..75 at start-up. (S1 says HR 16385+ always read 0, so the usable top of the map is 16384.) [C:S14] The sim does not need to support this, but a client may try it. [DESIGN: optional]
- **Writes:** S15 confirms that writes to R (`%R`, `%RD`, `%RF`) work. Writes to other readable SRTP memory types (I/O tables) "succeed" but the value does not change. [C:S15 for SRTP]
- **Position registers / positions** (`PR[n]`, `POS[0]` = current position, `PR[G2:1]` for group 2): **50 words per position**, float32 when `$MULTIPLY = 0`. [C-partial:S1; corroborated by S14 (`POS[0]@27.19` = J1..J9 + VALIDJ) and S15 (`PR[1]` size 100 = PR[1..2], `POS[0]` size 100)] Layout:
  - words 1-18: X, Y, Z (mm), W, P, R (deg), E1, E2, E3, each 2 words
  - 19 FLIP, 20 LEFT, 21 UP, 22 FRONT, 23-25 TURN4/5/6 (-128..127), 26 VALIDC
  - 27-44: J1..J9, each 2 words
  - 45 VALIDJ, 46 UF (-1..62), 47 UT (-1..30), 48-50 reserved
  - Invalid data ("******") reads as 0.
  - For `POS[0]`, UF/UT = -1 is the current frame/tool. "LOCK PREG" applies when PR is read or written.
- **String registers** `SR[n]@1.50` and comments `R[C1]`, `DI[C1]` …: 40 or 80 words per string [C-partial:S1].
- **Alarms** `ALM[...]`: see §5. **Program status** `PRG[...]`: see §2.6. **System variables**: `$VAR_NAME` can be any variable (for example `$MNUFRAME[1,1]@1.6`). INTEGER = 32-bit (2 words), SHORT = 16-bit, BYTE = 8-bit, REAL = 32-bit, BOOLEAN = 1/0. [C-partial:S1]
- **I/O through `$SNPX_ASG`** (for example `DI[11]`): with `$MULTIPLY = 1` each word = one signal (0/1). With `$MULTIPLY = 0` there are 16 signals packed per word. GI/GO/AI/AO give one value per word. [C-partial:S1]

### 2.6 Program status `PRG[n]` (18 words per task) [C-partial:S1]

| Word | Content |
|---|---|
| 1-8 | Running program name (16 chars, 2 per word) |
| 9 | Line number |
| 10 | Status: **0 = ABORTED, 1 = PAUSED, 2 = RUNNING** [C:S14 `ProgramStatusCodes`] |
| 11-18 | Parent (calling) program name |

Variants: `PRG[1]` task 1, `PRG[M1]`, `PRG[K1]`, `PRG[MK1]`, `PRG[KM1]` (TP vs KAREL filtering). S1's example is `PRG[1]@9.2`, size 4. The `@w.n` suffix selects a sub-range of words.

### 2.7 Exception behaviour of the real device

Still not documented in anything readable for the R-30iB HMI device. What is known:

- The robot **does return Modbus exception responses**. In S17b, a pymodbus `read_holding_registers` got an `ExceptionResponse`, and the TP showed "Modbus TCP Server Error" at the same time. The code was not logged. [C-partial:S17b]
- That TP message is alarm **PRIO-490 "Modbus TCP Server Error"** (severity WARN). The FANUC remedy text says its severity can be changed on the Modbus TCP configuration screen. [C-partial:S22 and search snippet of a FANUC PRIO list] **Sim implication [DESIGN]:** post PRIO-490 (warning) in the alarm history whenever the sim returns an exception.
- The R-30iA interface (B-82844) returns **Illegal Data Address (02)** when robot DOs are addressed incorrectly. [C-partial:S19 snippet]
- Every working client seen (S14, S17) stays inside mapped ranges, so the response to reads of reserved areas is still [U].

**[U]** The sensible assumption follows the Modbus spec:

- 01 for unsupported FC
- 02 for an address range not mapped. **Caveat:** S1 says unassigned holding registers in 16385+ read **0**, so the real device may *not* raise 02 for reserved areas.
- 03 for a bad quantity
- 04 for an internal failure

Exception 06 (Slave Device Busy) is unlikely to be used by FANUC. [U]

### 2.8 How FANUC robots are actually integrated (context)

- PLC-to-robot cell I/O is almost always **EtherNet/IP adapter** (North America) or **PROFINET device** (Europe), with UOP mapped onto that rack (for example rack 89 for EtherNet/IP). Modbus TCP (R800) is a niche option, used mostly for HMIs, monitoring/MES and non-Rockwell/Siemens PLCs. [U, widely held integrator knowledge; S13 says the same but is not citable]
- FANUC's HMI-device function exists for HMIs/SCADA (SNPX, Modbus RTU, Modbus TCP). So a Modbus TCP client is typically an **HMI, SCADA or MES gateway polling the robot as a server**. [C-partial:S1 chapter purpose]
- The robot can also act as a Modbus **client/master** in the older B-82844 interface (it polls remote Modbus devices as Rack 96 I/O) [C-partial:S4 snippet "Setting up a Modbus TCP slave/master"]. This is out of scope for the simulator.

---

## 3. Recommended register map for preset `fanuc-r30ib-plus`

Principle: **the fixed tables are FANUC's (confirmed), so copy them exactly.** Only the `$SNPX_ASG` holding-register layout, the signal counts and the UOP-write path are our design (a typical integrator configuration). All addresses below are **wire, 0-based**; add 1 for doc / 4xxxx style.

### 3.1 Discrete inputs (FC 02): FANUC fixed table [C:S1]

| Wire | Signal | Notes |
|---|---|---|
| 0 - 63 | DI[1..64] | Cell inputs (part present, gripper closed sensor, …) [DESIGN: count = 64] |
| 10000 - 10007 | RI[1..8] | EE inputs (vacuum ok, gripper open/closed) [DESIGN] |
| 20000 - 20017 | UI[1..18] | Read-back of the UOP inputs (see §4) |
| 21000 - 21019 | UO[1..20] | CMDENBL, SYSRDY, PROGRUN, PAUSED, HELD, FAULT, ATPERCH, TPENBL, BATALM, BUSY, ACK/SNO1-8, SNACK, reserved |
| 22000 - 22015 | SI[0..15] / [1..16] | SOP inputs. Whether SI index 0 maps to the first address is [U] |
| 23000 - 23015 | SO[..] | SOP outputs (REMOTE, BUSY, HELD, FAULT, BATAL …) [U names] |
| other | 0 | Reserved: return 0, no exception [DESIGN, mirroring S1's "0" for unassigned HR] |

### 3.2 Coils (FC 01 / 05 / 15): FANUC fixed table [C:S1]

| Wire | Signal | Notes |
|---|---|---|
| 0 - 63 | DO[1..64] | Writable. The sim's program also drives them (gripper close cmd, cycle done…) [DESIGN] |
| 10000 - 10007 | RO[1..8] | EE outputs (gripper close / open, vacuum on) [DESIGN] |
| 20000 - 20255 | F[1..256] | Flags. **F[1..18] drive UI[1..18]** (see §3.5) [DESIGN] |

### 3.3 Input registers (FC 04): FANUC fixed table [C:S1]

| Wire | Signal | Content (DESIGN) |
|---|---|---|
| 0 - 7 | GI[1..8] | GI[1] = PNS/style number requested by cell, GI[2] = part type … |
| 1000 - 1007 | GO[1..8] | GO[1] = running program number (PNS number echo), GO[2] = **active alarm code** packed as an integrator would (for example facility*1000+number mod 65536, see §5.3), GO[3] = cycle count low 16 bits |
| 2000 - 2003 | AI[1..4] | Optional (0) |
| 3000 - 3003 | AO[1..4] | Optional (0) |

### 3.4 Holding registers (FC 03 / 06 / 16): our `$SNPX_ASG` table [DESIGN, using FANUC-confirmed formats]

| ASG | `$ADDRESS` (doc) | Wire | `$SIZE` | `$VAR_NAME` | `$MULTIPLY` | Content |
|---|---|---|---|---|---|---|
| 1 | 1 | 0 - 99 | 100 | `R[1]@1.1` | 1 | R[1..100] as int16 (FANUC default style) |
| 2 | 101 | 100 - 199 | 100 | `R[1]` | 0 | R[1..50] as float32, 2 words each |
| 3 | 1001 | 1000 - 1049 | 50 | `POS[0]` | 0 | Current position (world, current UF/UT): XYZWPR, config, J1..J6 (FANUC 50-word layout, §2.5) |
| 4 | 1051 | 1050 - 1099 | 50 | `PR[1]` | 0 | PR[1] = home position |
| 5 | 2001 | 2000 - 2017 | 18 | `PRG[1]` | 1 | Task 1 program name, line, status, parent |
| 6 | 3001 | 3000 - 3099 | 100 | `ALM[1]` | 1 | Most recent / active alarm, 100-word record (§5.2) |
| 7 | 3101 | 3100 - 3399 | 300 | `ALM[E1]` | 1 | Alarm history, 3 records [U semantics of "E"] |
| 8 | 4001 | 4000 - 4001 | 2 | `$MCR.$GENOVERRIDE` | 1 | Speed override % as int32, low word first (var name and size 2 [C:S15]) |

Numeric register usage in the sim program [DESIGN]: R[1] cycle count, R[2] last cycle time (ms, int16 view; float view at wire 102-103), R[3] parts good, R[4] parts rejected, R[5] requested part type, R[10..19] writable recipe values (speed %, place offset), others free.

- Reads of unassigned words in 0..16383 return 0, and so do 16384+ [C-partial:S1 for 16384+, DESIGN for gaps].
- Word order of 32-bit pairs: **default low word first (CDAB), which matches the real controller** [C:S14, S15]. Keep a `wordOrder: "lowFirst" | "highFirst"` preset option [DESIGN] so that gateway misconfiguration can be tested deliberately.
- Strings: first character in the high byte [C:S14].

### 3.5 UOP control path (real integrator patterns, now sourced)

UI is read-only over Modbus, and cannot be written through `$SNPX_ASG` either [C:S1, C-partial:S16]. Real cells drive UOP by **changing the UI rack assignment** in MENU > I/O > UOP > Config, so that UI is fed from something a Modbus client *can* write:

1. **UI on Rack 34 (flags).** UI[1..n] is assigned to Rack 34, Slot 1, start 1, so UI[k] follows F[k]. The client writes **coils at wire 20000+** (F[]). This was recommended on Robot-Forum for exactly this R553 + Modbus TCP case [C-partial:S16]. A CyberTech page confirms that `F[x]` is coil `20000 + x - 1` [C:S2]. Caveat: flags are cleared at power-up, so the PLC must re-assert *IMSTP / *HOLD / *SFSPD / ENBL after a restart [U].
2. **UI on Rack 0 memory I/O, driven by DO.** S14 (real robot) maps DO[3] to UI[6] START, DO[4] to UI[2] *HOLD, DO[5] to UI[5] RESET and DO[6] to UI[4] CSTOPI through a "MemPort" (rack 0, slot 0), and writes **DO coils at wire 0+**. It sets Enable UI signals TRUE, Remote, "START for CONTINUE only" FALSE, "CSTOPI for ABORT" TRUE, and Prog Select Mode "Other". [C:S14]
3. Monitoring only: no UOP writes at all.

Preset option `uopSource: "flags" | "dout" | "none"` [DESIGN]:

- `"flags"` (default): UI[k] = F[k] (coils 20000-20017), which is pattern 1.
- `"dout"`: UI[k] = DO[map[k]], with a configurable map that defaults to S14's {6:3, 2:4, 5:5, 4:6} or a contiguous block. This is pattern 2.
- `"none"`: UI only from the sim UI.

UI state is always visible on discrete inputs 20000-20017. In `"flags"` mode the UI read-back equals the F[] coils.

### 3.6 Changes this makes to the map proposed in PLAN.md §4.7

| PLAN guess | Correct / recommended |
|---|---|
| UO as discrete inputs | Yes, but at **wire 21000+**, inside one DI table that also holds DI/RI/UI/SI/SO |
| UI as coils | **No.** UI = discrete inputs at 20000+ (read only). Writes go via F[] coils (UI on Rack 34) or DO coils (UI on Rack 0 memory), both real integrator patterns |
| 32-bit word order | Low word first (CDAB), confirmed |
| DI/DO blocks | DI = discrete inputs at 0+, DO = **coils** at 0+ (writable) |
| GI/GO | Both **input registers** (GI 0+, GO 1000+), read only. The client cannot write GI over Modbus |
| R[1..50] holding (int16 + float32 pairs) | Yes, via `$SNPX_ASG` (int16 `R[]@1.1` and float32 `$MULTIPLY=0`) |
| Positions as input registers | **No.** Positions are **holding registers** via `$SNPX_ASG` (`POS[0]`, `PR[n]`, 50 words) |
| Active alarm code and severity registers | Holding registers via `ALM[...]` 100-word records (confirmed format) |
| FC 23 supported | **No.** FANUC lists only 1, 2, 3, 4, 5, 6, 15, 16. The sim should answer FC 23 with exception 01 |

---

## 4. UOP signals and the remote start handshake

### 4.1 Signal list (R-30iB, full UOP, 18 in / 20 out)

Names [C-partial:S12 for UI1-8 and UO1-9; the rest U]. A `*` prefix means active-low (the signal must be ON for the robot to run).

| UI | Name | Meaning |
|---|---|---|
| 1 | *IMSTP | Immediate stop (servo power off when OFF) |
| 2 | *HOLD | Hold (pause, decelerate) when OFF |
| 3 | *SFSPD | Safety speed: OFF = fence open, which pauses and limits speed |
| 4 | CSTOPI | Cycle stop: ends the program at the end of the cycle or aborts it (depends on `$SHELL_CFG` / "CSTOPI for ABORT"); clears the RSR queue |
| 5 | FAULT RESET | Clears alarms and restores servo power |
| 6 | START | Resumes a paused program, or starts the selected one (config dependent); acts on the **falling edge** [U] |
| 7 | HOME | Runs the home macro (if configured) |
| 8 | ENBL | Enable: must be ON for motion and for any remote start |
| 9-16 | RSR1-8 / PNS1-8 / STYLE1-8 | Program request or binary program number (depends on the "program select" mode) |
| 17 | PNSTROBE | Latches PNS1-8 (rising edge [U]) |
| 18 | PROD_START | Starts the PNS-selected program (falling edge [U]) |

| UO | Name | Meaning |
|---|---|---|
| 1 | CMDENBL | Command enabled: remote conditions met, no fault, ready to accept a remote start |
| 2 | SYSRDY | Servo power on, system ready |
| 3 | PROGRUN | A program is running |
| 4 | PAUSED | A program is paused (can be resumed with START) |
| 5 | HELD | A hold is active (button or *HOLD input) |
| 6 | FAULT | An alarm is active |
| 7 | ATPERCH | Robot at reference position 1 (perch/home) |
| 8 | TPENBL | Teach pendant enabled |
| 9 | BATALM | Battery alarm (encoder battery low) |
| 10 | BUSY | Robot is processing (running a program or busy with TP operations) |
| 11-18 | ACK1-8 / SNO1-8 | RSR acknowledge pulses, or the PNS-selected number echo |
| 19 | SNACK | PNS acknowledge pulse |
| 20 | (reserved) | |

### 4.2 CMDENBL conditions [U, standard FANUC behaviour]

CMDENBL is ON only when **all** of these hold:

- Remote mode: the SOP REMOTE/LOCAL selection is remote (`$RMT_MASTER = 0`)
- UOP enabled (`ENABLE UI SIGNAL` = TRUE)
- AUTO mode (not T1/T2)
- TP disabled
- ENBL (UI8) ON, *IMSTP / *HOLD / *SFSPD ON
- No active fault (FAULT OFF)
- Continuous mode (not step)

### 4.3 Normal start-up handshake a PLC performs [U, matches integrator practice]

1. **Power-up:** the PLC holds UI1 *IMSTP, UI2 *HOLD, UI3 *SFSPD and UI8 ENBL ON.
2. **Fault reset:** pulse UI5 FAULT RESET (S14 uses 200 ms [C:S14]; the FANUC minimum is [U]). The robot clears alarms. **SYSRDY** (UO2) comes ON once servo power is on, and FAULT (UO6) goes OFF.
3. **Wait for CMDENBL** (UO1) ON.
4. **Program select and start**, one of:
   - **PNS:** write PNS1-8 (UI9-16) = binary program number, then pulse **PNSTROBE** (UI17). The robot selects `PNSnnnn` (number + base), echoes the number on **SNO1-8** (UO11-18) and pulses **SNACK** (UO19). The PLC checks the echo, then pulses **PROD_START** (UI18). The program starts on its falling edge, and PROGRUN (UO3) and BUSY (UO10) go ON.
   - **RSR:** pulse RSRn (UI9-16). The robot pulses **ACKn** (UO11-18) and starts or queues `RSRnnnn` (RSR number + base).
   - **START only** (program already selected on the TP, `START for CONTINUATION only` = FALSE): pulse UI6.
5. **Running:** the PLC monitors PROGRUN, BUSY, FAULT and ATPERCH. **HOLD**: drop *HOLD gives PAUSED=1 and HELD=1. Raise *HOLD again, then pulse START, to resume.
6. **Stop:** pulse CSTOPI (ends or aborts, depending on config). **Fault:** FAULT=1, PROGRUN=0, PAUSED or aborted, CMDENBL=0. The PLC pulses FAULT RESET, then restarts.

**Pulse widths used in practice:**

- S14 pulses START, RESET and CSTOPI as LOW, HIGH, LOW with **200 ms** per step, "to meet fanuc timing requirements". [C:S14]
- On Robot-Forum, the advice to resume from HOLD is: raise *HOLD, wait about 0.25 s, then pulse START for about 0.25 s. [C-partial:S16]
- S14 recovers by first pulsing RESET only when every active alarm is on a known list, then pulsing CSTOPI until no program runs, then pulsing START. [C:S14]

Simulator behaviour to implement [DESIGN]: edge detection exactly as above, a minimum pulse width (configurable, **default 0 = any**, so that fast test clients work; set to 100-200 ms to emulate strict timing), and alarms raised for misuse:

- start without CMDENBL raises **INTP-105 (ABORT) "Run request failed"**: text and severity [C-partial:S20]
- resume refused raises **INTP-106 "Continue request failed"** [C:S14 text]
- *HOLD dropped by the PLC raises **SYST-034 "HOLD signal from SOP/UOP is lost"** [C:S14 text]
- start attempted while the run conditions are not met can raise **SYST-011 "Failed to run task"** [C:S14 text]
- SFSPD OFF while running raises SRVO-004 "Fence open" [C-partial:S20 title; using it for SFSPD is U]

### 4.4 Writing UOP over Modbus

See §3.5. Because UI is read-only over the FANUC Modbus table, the sim's default `uopSource: "flags"` maps **F[1..18] coils (wire 20000-20017) to UI[1..18]**, which models a real "UI on Rack 34" assignment [C-partial:S16]. A client therefore does `writeCoil(20004, true)` for FAULT RESET, `writeCoils(20008, [...])` for PNS bits, and so on. With `uopSource: "dout"` the same writes go to DO coils at wire 0+ (S14 pattern).

---

## 5. Alarms

### 5.1 Code families and format

An alarm is `FACILITY-NNN` + message + severity (for example `SRVO-002 Teach pendant E-stop`). The numeric item code is **facility x 1000 + number** (for example SRVO-001 = 11001, MOTN-018 = 15018). [C:S11 examples; C-partial:S18 snippets "Type=11 Item=11001" and "15018 is MOTN-018"]

**Facility codes** (word 1 of an `ALM[]` record, and word 3 for the cause code):

| Facility | Code (dec / hex) | Covers | Status |
|---|---|---|---|
| OS | 0 / 0x00 | Operating system | [C-partial:S18] |
| FILE | 2 / 0x02 | File system | [C-partial:S18] |
| PROG | 3 / 0x03 | Program / PNS | [C-partial:S18] |
| MEMO | 7 / 0x07 | Memory, program files | [C-partial:S18] |
| TPIF | 9 / 0x09 | Teach pendant user interface | [C-partial:S18] |
| **SRVO** | **11 / 0x0B** | Servo, safety chain, E-stops, collision ("FLTR & SERVO in motion sub-system") | **[C:S1, S14, S18]** |
| **INTP** | **12 / 0x0C** | Interpreter, program execution | **[C:S14, S18]** |
| PRIO | 13 / 0x0D | I/O, including SNPX/HMI and Modbus server | [C-partial:S18] |
| MOTN | 15 / 0x0F | Motion planning, reachability, limits | [C-partial:S18 ×2] |
| **SYST** | **24 / 0x18** | System, mode, UOP/remote conditions | **[C:S14, S18]** |
| PALT | 26 | Palletizing | [C-partial:S18] |
| LASR | 50 | Laser | [C-partial:S18] |
| HOST | 67 / 0x43 | Host communications general | [C-partial:S18] |
| VARS, DCS, CVIS, HRTL | ? | Variables, dual check safety, iRVision, host real-time library | [U] codes not found |

Representative codes. A text marked C is from an integrator's whitelist in working code (S14) or a FANUC manual excerpt. Severities are from manual reprints (S20) unless marked [U]:

| Code | Item | Text | Severity | Status |
|---|---|---|---|---|
| SRVO-001 | 11001 | Operator panel E-stop | SERVO [U] | text [C:S14, S18]; S18 snippet gives the severity as "PAUSE" in one example, so it is unclear [U] |
| SRVO-002 | 11002 | Teach pendant E-stop | SERVO [U] | text [C:S14] |
| SRVO-003 | 11003 | Deadman switch released | SERVO [U] | text [C-partial:S20] |
| SRVO-004 | 11004 | Fence open | SERVO [U] | text [C-partial:S20] |
| SRVO-005 | 11005 | Robot overtravel | SERVO [U] | text [C-partial:S20] |
| SRVO-007 | 11007 | External emergency stops | SERVO [U] | text [C:S14] |
| SRVO-037 | 11037 | IMSTP input (Group:%d) | SERVO [U] | [U] |
| SRVO-050 | 11050 | Collision Detect alarm (G:%d A:%d) | SERVO [U] | text [C-partial:S20]; FANUC manuals describe a stop on detection |
| SRVO-062 | 11062 | BZAL alarm (G:%d A:%d) | SERVO2 [U] | text [C-partial:S20]; needs remastering |
| SRVO-065 | 11065 | BLAL alarm (G:%d A:%d) | **WARN** | [C-partial:S20] |
| SRVO-403 | 11403 | DCS Cart. speed limit | [U] | text [C:S14] |
| MOTN-017 | 15017 | Limit error (G:%d^2, A:%x^3 Hex) | **STOP.G** | [C-partial:S20] |
| MOTN-018 | 15018 | Position not reachable | **STOP** (likely STOP.G) | [C-partial:S18, S20] |
| MOTN-023 | 15023 | In singularity | **STOP** | [C-partial:S20] |
| INTP-105 | 12105 | (%s^4, %d^5) Run request failed | **ABORT** (likely ABORT.L) | [C-partial:S20] |
| INTP-106 | 12106 | (%s^4, %d^5) Continue request failed | [U] | text [C:S14] |
| INTP-222 | 12222 | (%s^4, %d^5) Call program failed | [U] | text [C:S14] |
| INTP-267 | 12267 | (%s^4, %d^5) RUN stmt failed | [U] | text [C:S14] |
| SYST-011 | 24011 | Failed to run task | [U] | text [C:S14] |
| SYST-034 | 24034 | HOLD signal from SOP/UOP is lost | [U] | text [C:S14] |
| PRIO-090 | 13090 | (SNPX / HMI-device related; named in S1 as the error shown when Modbus is not enabled) | [U] | [C-partial:S1] |
| PRIO-490 | 13490 | Modbus TCP Server Error | WARN | [C-partial:S22] |

S14's whitelist comments show the alarm as rendered, for example "INTP-106 (MISOMAIN, 29) Continue request failed". The `%s^4, %d^5` parameters are the program name and line number. [C:S14]

### 5.2 How a Modbus client gets the active alarm: **yes, over Modbus, via `$SNPX_ASG` `ALM[...]`** [C:S1 §55.3.6]

`$VAR_NAME = "ALM[n]"` maps alarm records of **100 words each**. The variants are:

- `ALM[1]`: plain form
- `ALM[E1]`, `ALM[M1]`, `ALM[S1]`, `ALM[A1]`, `ALM[P1]`: letter-prefixed lists

The meaning of each letter (active vs. error/motion/system/application/password history) was lost in the extract [U]. With `$MULTIPLY = 1 / -1`, entry n = the n-th newest alarm, and the record reads 0 when there is no alarm. [C-partial:S1]

| Word | Content |
|---|---|
| 1 | **Alarm facility id** (16-bit). Example in S1: "SRVO" = **11** [C:S1] |
| 2 | **Alarm number** (`SRVO-001` gives 1) [C:S1] |
| 3 | Cause-code facility id |
| 4 | Cause-code number |
| 5 | **Severity** (16-bit): NONE=128, WARN=0, PAUSE.L=2, PAUSE.G=34, STOP.L=6, STOP.G=38, SERVO=54, ABORT.L=11, ABORT.G=43, SERVO2=58, SYSTEM=123 [C:S1] |
| 6-11 | Date/time, 6 words (year, month, day, hour, minute, second) [C:S14]. All 0 when there is no alarm |
| 12-51 | Alarm message text, 80 chars (high byte = first char) [C:S14] |
| 52-91 | Cause message text, 80 chars [C:S14] |
| 92-100 | Severity text, 18 chars ("WARN" …) [C:S14] |

S14 treats a record as empty when words 1 and 2 are both 0, and reads consecutive 100-word records (`ALM[1]`, size n x 100, `$MULTIPLY = -1`) until it finds the first empty one. So in `ALM[1]` the list is packed newest first with no gaps. [C:S14] S15 uses `ALM[1]`, size 300 (3 records), as its "alarm history" example. [C:S15] Which list `ALM[1]` shows (active alarms or history) is still [U]. S14 uses it to decide whether a reset will clear the robot, which suggests active alarms.

S1's example: `ALM[E1]@1.4`, `$SIZE 12` returns words 1-4 (facility, number, cause facility, cause number) for alarms 1, 2 and 3, packed back to back.

Facility ids: see the table in §5.1. SRVO = 11, INTP = 12 and SYST = 24 are confirmed by S14, and the others are partially confirmed by S18. The simulator ships that table as a configurable lookup.

### 5.3 Other ways integrators expose alarms (for comparison)

- UO6 FAULT bit, always available [C:S1 UO in the DI table].
- Integrator-written GO (for example a GO with an alarm number computed in a TP/KAREL program from `$ALM_IF`) [U]. This is optional in our map (GO[2], §3.3).
- EtherNet/IP explicit messaging (active/history alarm objects), not Modbus [U].

---

## 6. Node Modbus server library

| | **modbus-serial** (`ServerTCP`) | **jsmodbus** |
|---|---|---|
| Latest | 8.0.25, published 2026-03-20; steady releases 2025-2026 (8.0.20 → 8.0.25) [C:S7 npm] | 5.0.0, published 2026-09-14, after a gap since 4.0.10 (2023-12); Node `^20.19 \|\| >=22.12` [C:S8 npm] |
| Server FCs | 1, 2, 3, 4, 5, 6, 15, 16, 17 (report server id), 43/14; **no 22, no 23**. Any other FC gets **exception 01** automatically (default branch) [C:S7 code] | README: 1-6, 15, 16, 43/14; no 23 [C:S8] |
| Dynamic values | **Vector callbacks per address**: `getCoil`, `getDiscreteInput`, `getInputRegister`, `getHoldingRegister`, `getMultipleHoldingRegisters`, `setCoil`, `setRegister`, …; sync, callback (arity-detected) or Promise [C:S7] | Backing **Buffers** plus pre/post request events; dynamic values mean mutating buffers [U detail] |
| Exceptions | Throw/reject/callback with `{ modbusErrorCode: n }` and any code is sent. Missing code means 0x04 [C:S7] | Not documented [U] |
| Unit id | `unitID` option. Default **255 = answer every unit id**. A specific id means **mismatches are dropped silently** (client times out). The unit id is passed to every vector call, so the sim can implement its own policy (for example an exception 0x0B-style reply is *not* possible without patching) [C:S7] | Server responds regardless [U] |
| Connections | Multiple sockets, **no limit option**. Can be capped through the underlying `net.Server` (`maxConnections`) or by destroying sockets on `connection` [C:S7 / Node] | [U] |
| Quirks | Some handlers `return` without replying on malformed FC15/16 lengths (no exception, so the client times out). The `setCoilArray` path has a bug. Types ship (`ServerTCP.d.ts` imports serialport types, so use `skipLibCheck`) [C:S7] | v4 was "early beta" for years [C:S8] |

**Recommendation: `modbus-serial` `ServerTCP`.** It is actively maintained, its per-address vector API fits a simulator whose values change every tick, its exceptions are explicit, and FC 23 → 01 is exactly what the real FANUC (no FC 23) should answer.

- Use `unitID: 255` (accept all) as the default [DESIGN; FANUC policy still U]. Real clients send unit 1 [C:S14, S17], so this is safe either way.
- Add an optional "strict unit id" preset flag (default id 1, matching `$MODBUS_ADR = 1`) that drops other ids (modbus-serial's native behaviour).
- Cap connections in the sim with a socket counter (configurable `numModbus`, **default 2** to match the `$NUM_MODBUS = 2` seen in two real setups [C:S14, S17]; up to 4 per the R-30iA manual [C-partial:S19]). When a connection arrives while full, **close the oldest** (B-82844 behaviour [C-partial:S19]). `net.Server.maxConnections` refuses new ones instead, so do not use it for this.
- Optional idle timeout (`idleTimeoutMs`, default 0 = none [C-partial:S19]).
- Whenever an exception is sent, post PRIO-490 "Modbus TCP Server Error" (WARN) [C-partial:S17b, S22].
- Validate quantity limits in our vector layer (FC1/2 ≤ 2000, FC3/4 ≤ 125, FC15 ≤ 1968, FC16 ≤ 123) and return 03. **[U]** whether modbus-serial enforces these itself.
- Device faults (slow response, refused connection, exception storms) are implemented by wrapping the vector functions (Promise delay) and closing the listener.

---

## 7. Test clients and gateway addressing

| Client | Addressing | 32-bit | Notes |
|---|---|---|---|
| **modbus-serial** (client) | 0-based wire addresses: `readDiscreteInputs(21000, 20)`, `readCoils`, `readHoldingRegisters`, `readInputRegisters`, `writeCoil`, `writeCoils`, `writeRegister`, `writeRegisters`, `setID(unit)`, `setTimeout(ms)` | Manual word assembly | Same package as the server. Good for CI |
| **pymodbus 3.x** | 0-based. Unit argument `slave=` (renamed `device_id=` in newer 3.x [U]) | `client.convert_from_registers(..., data_type=FLOAT32, word_order=...)` [U API detail] | Second independent stack |
| **mbpoll** | **1-based by default** (`-r 1` = wire 0); `-0` switches to 0-based. `-t 0` coil, `-t 1` DI, `-t 3` IR, `-t 4` HR, `-t 4:float` / `-t 4:int`; `-B` = big-endian (high word first); default for 32-bit is little-endian word order; `-a` unit id [U, from mbpoll docs knowledge] | | Good for off-by-one checks |
| **Kepware** Modbus TCP/IP Ethernet | 6-digit (or 5-digit) Modicon refs: 000001 coils, 100001 DI, 300001 IR, 400001 HR, **1-based**. "Zero-Based Addressing" device option (default on: ref 400001 = wire 0) [C-partial:S10] | "First Word Low" **checked by default** [C-partial:S10] | Example: HR doc 1001 (`POS[0]` X) = `401001`, wire 1000 |
| **Ignition** Modbus TCP | Prefixes `C`, `DI`, `IR`, `HR`, plus `HRF` (float), `HRI` (int32), `HRUS`, `HRUI`, `IRF`…; **one-based by default** (HR1 = 40001 = wire 0); "Zero-based Addressing" / "One-based Addressing" option; "Reverse Word Order" (default high word first) [C:S9] | | Example: UO[1] = `DI21001` (one-based) |

**Note the defaults clash: Kepware is low word first and Ignition is high word first.** The real robot is low word first [C:S14, S15], so Kepware works out of the box and Ignition needs "Reverse Word Order". The sim's configurable word order (default low word first) lets us test both, including the misconfigured case.

FANUC's own manual uses **1-based document addresses** (DI[1] = 1, UO[1] = 21001, R[1] = 1) [C:S1]. These line up with 1-based gateways (Kepware / Ignition defaults) without an offset. Raw tools (modbus-serial, pymodbus, mbpoll `-0`) need -1.

---

## 8. Open questions (ranked)

Status after pass 2. Items 1, 5 and 7 are closed; the rest are re-ranked.

1. ~~32-bit word order~~ **CLOSED: low word first** [C:S14, S15] (§2.5).
2. **Unit id policy** over Modbus TCP (ignored vs. checked against `$MODBUS_ADR`). Unit 1 is known to work [C:S14, S17]. Behaviour with other ids is [U]. Still open.
3. **Max concurrent Modbus TCP connections on R-30iB** (`$NUM_MODBUS` range; 2 is used in the field; R-30iA allowed 4 and dropped the oldest), the R-30iB idle-timeout variable, and whether the pool is shared with SNPX. Still open.
4. **Exception codes actually returned** for unmapped addresses (02 vs. read-as-0), oversize quantities and writes to read-only mapped variables. Exceptions do occur and raise PRIO-490 [C-partial]. The codes are [U]. Still open.
5. ~~How real cells drive UOP over Modbus~~ **CLOSED:** UI on Rack 34 (F[] coils) or UI on Rack 0 memory driven by DO coils; `$SNPX_ASG` cannot write inputs [C:S14, C-partial:S16] (§3.5).
6. Meaning of the `ALM[1]` vs. `ALM[E1]/[M1]/[S1]/[A1]/[P1]` variants (active list vs. history types). The facility table is now mostly filled (§5.1); VARS/DCS/CVIS/HRTL codes are still [U].
7. ~~`PRG[]` status values and alarm time layout~~ **CLOSED** [C:S14].
8. Whether DO coil writes are refused for physically assigned or program-owned outputs. Writes work for memory-mapped DOs [C:S14]; S17 is ambiguous.
9. SI/SO/WI index base (SI[0] exists on FANUC) within the DI table.
10. Severities of SRVO-001/002/003/004/005/007/037/050/062, and of INTP-106/222/267 and SYST-011/034. The texts are now confirmed (§5.1).
11. Option-number labelling: R553 is needed on R650 FRA, nothing extra on R651 FRL for SNPX [C:S21]. Whether R800 is still a separate order item on R-30iB Plus is [U].

Best next source is unchanged: the English **B-83284EN** Optional Function manual, chapter "HMI DEVICE (SNPX)". The robochallenge.pl copy is over 10 MB and the fetch tool refuses it; manuals.plus, pdfcoffee, studylib and manualmachine now return 403/429. A Roboguide virtual controller with R553/R800 would settle items 2-4 in an afternoon: send unit ids 0/1/2/255, open 5 connections, and read HR 16385 and DI 28000.
