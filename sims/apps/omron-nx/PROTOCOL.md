# omron-nx: how Omron's documentation maps to the simulator

What a client of an Omron NJ/NX or CP2E controller sees on its two faces, the built-in OPC UA server
and a Modbus TCP server, and how the simulator reproduces it. Every fact is cited to an Omron
manual or datasheet (section, page or table). Where Omron's documents do not say, the choice is
marked **[A] assumed**, with the reason.

**Legend.** **[C]** confirmed in the cited Omron document. **[D]** derived from confirmed facts (the
reasoning is given). **[A]** assumed: not stated in any Omron source found. Treat it as a hypothesis
until a real controller confirms it.

Manuals were read from the copies in `sims/conformance/.cache/omron/` (gitignored, not vendored).
Download them again from the URLs below.

## 1. Sources

| # | Document | Edition | URL |
|---|---|---|---|
| O1 | NJ/NX-series CPU Unit OPC UA User's Manual, **W588** | W588-E1-13, October 2024 | https://files.omron.eu/downloads/latest/manual/en/w588_nj_nx-series_opc_ua_cpu_units_users_manual_en.pdf |
| O2 | NJ/NX-series CPU Unit Software User's Manual, **W501** | W501-E1-49, February 2025 | https://files.omron.eu/downloads/latest/manual/en/w501_nj_nx-series_cpu_unit_software_users_manual_en.pdf |
| O3 | NJ/NX-series CPU Unit Built-in EtherNet/IP Port User's Manual, **W506** | W506-E1-37 | https://files.omron.eu/downloads/latest/manual/en/w506_nj_nx-series_cpu_unit_built-in_ethernet_ip_port_users_manual_en.pdf |
| O4 | CP2E CPU Unit Software User's Manual, **W614** | W614-E1-03, August 2023 | https://files.omron.eu/downloads/latest/manual/en/w614_cp2e_software_users_manual_en.pdf |
| O5 | CP2E CPU Unit Hardware User's Manual, **W613** | W613-E1-03, August 2023 | https://files.omron.eu/downloads/latest/manual/en/w613_cp2e_hardware_users_manual_en.pdf |
| O6 | NX1 / NX102 Machine Automation Controller datasheet | P130-E1-25 | https://files.omron.eu/downloads/latest/datasheet/en/p130_nx1_machine_automation_controller_datasheet_en.pdf |
| O7 | NX1P-series datasheet | I179E-EN-02A | https://files.omron.eu/downloads/latest/datasheet/en/i179e_nx1p-series_machine_controller_datasheet_en.pdf |
| O8 | NJ/NX-series datasheet | CSM_NJ_NX-series_DS_E_4_9 | https://assets.omron.eu/downloads/latest/datasheet/en/nj_nx-series_machine_automation_controller_datasheet_en.pdf |
| O9 | CP2E datasheet | P145-E1-06 | https://files.omron.eu/downloads/latest/datasheet/en/p145_cp2e_datasheet_en.pdf |
| O10 | CP2E "Modbus TCP Server Function Block" product page (ia.omron.com) | web page | https://www.ia.omron.com/product/special/automation-systems/cp2e/fb/modbus-tcp-server.html |
| O11 | CP-series Function Block Practices Guide, **Modbus TCP Server** (`_CP2E003_ExecuteModTcpServer`, FB v1.00 2019.11), in Omron's CP2E FB library `ModbusTCP_Server.zip` | Rev. A, October 2019 | Omron FB library download (licence click-through); not redistributed, kept in `sims/conformance/.cache/omron/fb/` (zip SHA-256 af17cebf348c9049b113cc8c09766fe8f0d5ae1bd6b33e0844cd9983ef659466) |
| M1 | Modbus Application Protocol Specification V1.1b3 (modbus.org): the protocol limits only | 2012 | https://modbus.org/docs/Modbus_Application_Protocol_V1_1b3.pdf |

The CP2E FB itself (O10's download) sits behind a licence agreement with a confidentiality clause, so
it was **not** downloaded or read. Its register map below is therefore partly **[A]**.

## 2. Personas

| Preset | CPU Unit | Unit version | OPC UA server | Modbus TCP | DM / W area | Sources |
|---|---|---|---|---|---|---|
| `omron-nx102-9000` (default) | NX102-9000 | 1.68 | yes (port 1, 4840) | server program | D0-D32767 / W0-W511 | O2 App. A-20-1 p.A-296 (1.68 is the latest NX102-□□00 unit version, Sysmac Studio 1.61); O1 §1-2-1 p.1-4 (OPC UA from unit 1.30); O2 §6-3-8 p.6-61 (areas) |
| `omron-nj501-1500` | NJ501-1500 | 1.67 | yes | server program | D0-D32767 / W0-W511 | O2 App. A-21-1 p.A-302 (latest NJ unit version 1.67); O1 §1-2-1 (OPC UA from 1.17); O2 §6-3-8 |
| `omron-nx1p2-9024dt` | NX1P2-9024DT | 1.64 | **no** | server program | **D0-D15999** / W0-W511 | O2 App. A-20-1 footnote *4 (NX1P2 at 1.64); O1 §1-2-1 does not list the NX1P2, and O7 never mentions OPC UA; O2 §6-3-8 footnote *1 (NX1P2 DM range) |
| `omron-cp2e-n30dt` | CP2E-N30DT-D | not stated **[A]** | **no** | Omron's Modbus TCP Server FB | **D0-D16383 / W0-W127** | O4 §5-1-3 (N-type DM 16K words; Work Area W0-W127); O4 §15-5-1 p.15-36 (socket services: "a total of three ports"); O10 |

- The OPC UA server limits of the NX102 and NJ501 personas are **[C]**: 5 sessions, 100 subscriptions and 2,000 monitored items for the whole server (O1 spec table p.1-4/1-5; O6 p.21; O8 p.11).
- The OPC UA server runs only on built-in EtherNet/IP **port 1** of an NX102 (O1 p.1-7). The simulator has one network interface, so this does not show.
- The CP2E unit version is **[A]**. O5 §2-2-3 p.2-10 states "Unit version 1." but the digit after the point is lost in the PDF text, so the identity field is left empty.
- The CP2E-N30 has two Ethernet ports, and the second one "is only for switch" (O4 §15-1 p.15-3).

## 3. OPC UA (NJ501 / NX102)

### 3.1 Endpoint [C]
- The URL is `opc.tcp://[IP address]:[port No.]/`, with no path and a trailing slash. The default is `opc.tcp://192.168.250.1:4840/` (O1 §1-2-2 p.1-4, §3-2-2 p.3-7, §6-1-1 p.6-2).
- The port can be set from 1025 to 65535 (default 4840). A host name cannot be set (p.3-8).
- The transport is UA TCP binary. The profile is "Embedded 2017 UA Server Profile" with the "PLCopen Information Model 1.00" (p.1-4).
- In the simulator the endpoint is `OPCUA_PORT` (4840) with `resourcePath '/'`. node-opcua returns the URL with the trailing slash.
- "Use OPC UA Server" defaults to *Do not use* on a real CPU (O1 §3-2-2). On the OPC UA personas the preset turns it on (`settings.opcua`), as a commissioned controller would have it.

### 3.2 Security policies and modes [C]
Sysmac Studio offers one checkbox per combination (O1 §3-2-6 table p.3-26, §5-2-2 p.5-9/5-10):
- None
- Sign or SignAndEncrypt, each with one of: Basic128Rsa15, Basic256, Basic256Sha256, Aes128Sha256RsaOaep, Aes256Sha256RsaPss

The factory default selects:
- Sign and SignAndEncrypt with Basic256Sha256, Aes128Sha256RsaOaep and Aes256Sha256RsaPss.
- **None is not selected**, and neither are Basic128Rsa15 or Basic256 (p.3-27 footnotes *3-*6).

How the defaults changed over unit versions (O1 p.3-27 *3-*6, §5-2-2 *1-*3):
- None was selected by default before NJ501 1.43, NX102-□□00 1.43 and NX102-□□20 1.36.
- Basic128Rsa15 and Basic256 stopped being selected at NJ501 1.62, NX102 1.64 and NX701 1.34.
- The two Aes policies exist from NJ501 1.64 and NX102 1.64.

Simulator: `settings.securityPolicies` × `settings.securityModes`, which gives the same six endpoints as the default.
- Adding `None` to the policies adds a None endpoint.
- **[D] simplification:** policies apply to both modes, where Sysmac Studio can tick single combinations.
- **[A] Basic128Rsa15** is accepted in the settings. Node 22 refuses its RSA PKCS#1 v1.5 decryption, so do not expect it to connect.

### 3.3 Address space
| Node | Sim NodeId | Source |
|---|---|---|
| Objects > DeviceSet > Configuration > Resources > SupportedTypes > NxControllerType | `ns=4;s=DeviceSet`, `…;s=Configuration`, `…;s=Resources`, `…;s=SupportedTypes`, `…;s=NxControllerType` | O1 §6-2-1 figure p.6-3 **[C]** (ids **[A]**) |
| … > Resources > `<Controller name>` (also directly under Objects) | `ns=4;s=FlowWrap1` | O1 §6-2-1 figure p.6-3/6-4: both trees appear in the figure; "the Controller name set in the Sysmac Studio is displayed as the folder name" **[C]** |
| `<Controller>`/DeviceStatus/ErrorStatus (String: NoError, MajorFault, ContinuousError) | `ns=4;s=FlowWrap1/DeviceStatus/ErrorStatus` | O1 p.6-4 table; p.4-3 **[C]** |
| `<Controller>`/DeviceStatus/Mode (String: RUN, PROGRAM) | `ns=4;s=FlowWrap1/DeviceStatus/Mode` | O1 p.6-4 **[C]** |
| `<Controller>`/DeviceStatus/UnpublishedVariablesStatus (16 bits; bit 0 too many variables, bit 1 too many value attributes, bit 2 too many user types, bit 3 unsupported type) | `ns=4;s=FlowWrap1/DeviceStatus/UnpublishedVariablesStatus` (UInt16) | O1 p.6-5 **[C]**; the manual spells it UnpublishedVariableStatus in the figure and UnpublishedVariablesStatus in the table. The sim uses the table's spelling. Its data type is **[A]**. |
| `<Controller>`/GlobalVars/`<variable>` | `ns=4;s=<variable name>` | O1 §6-2-1 **[C]**; the NodeId form is **[A]** |
| `<Controller>`/NumOfVars, NumOfValues | `ns=4;s=FlowWrap1/NumOfVars` (UInt32) | O1 p.6-5 **[C]**; the data type is **[A]** |
| `<Controller>`/Programs | `ns=4;s=FlowWrap1/Programs` (empty: no published function blocks) | O1 p.6-3; function-block publishing needs NJ501 1.62 / NX102 1.64 (p.6-5) |

- **[A] Namespaces.** O1 names no namespace URI, index or NodeId format: no "urn:", "ns=" or NodeId form appears anywhere in the manual. The simulator registers:
  - ns=1: the server's application URI
  - ns=2: `http://opcfoundation.org/UA/DI/`
  - ns=3: `http://PLCopen.org/OpcUa/IEC61131-3/`
  - ns=4: `urn:OMRON:NxOpcUaServer:FactoryAutomation`

  Global variables get string ids equal to their name. Clients should look up the index in NamespaceArray (the asyncua test does).
- Names: the variable name is both DisplayName and BrowseName (O1 p.6-9) **[C]**.
- Arrays:
  - An array is one node. With "Expand nodes for array elements" (`settings.expandArrays`) it also gets element nodes `Name[0]` … (O1 p.6-6/6-7, from NJ501 1.62 / NX102 1.64) **[C]**.
  - Only 0-based arrays are published, with at most 2,048 elements per global array **[C]**.
  - The element NodeId `ns=4;s=Name[i]` is **[A]**.
- Structures: none in this program. The simulator does not publish structures (O1 p.6-7: members as child nodes with "Expand nodes for structure members").
- Access level:
  - Every published global is CurrentRead|CurrentWrite whatever its Network Publish attribute (Publish Only, Input or Output). Only the **Constant** attribute makes it CurrentRead (O1 p.6-9/6-10) **[C]**. The sim's `address.constant` does the same.
  - A write to a variable the program itself computes is accepted (Good) and overwritten by the next scan **[D]**. A PLC variable has no "read-only for clients" flag other than Constant.
- System-defined variables cannot be published (O1 p.6-10) **[C]**, so none are.

### 3.4 Data types [C]
From O1 §6-2-2 "Data Type of Variables Published to the OPC UA Client" (p.6-6, unnumbered table, "conforms to PLCopen OPC UA Information Model 1.00"). The table is implemented in `src/omron/types.mjs` and checked by `test/manual.test.mjs`.

| Omron | OPC UA | | Omron | OPC UA |
|---|---|---|---|---|
| BOOL | Boolean | | REAL | Float |
| SINT | SByte | | LREAL | Double |
| USINT, BYTE | Byte | | TIME | **Double** |
| INT | Int16 | | STRING | String |
| UINT, WORD | UInt16 | | DATE_AND_TIME, DATE, TIME_OF_DAY | DateTime |
| DINT | Int32 | | enumeration | Int32 |
| UDINT, DWORD | UInt32 | | LINT | Int64 |
| ULINT, LWORD | UInt64 | | | |

**[A]** O1 does not state the unit of TIME. The simulator publishes milliseconds, as PLCopen's Duration does.

### 3.5 Users and roles [C]
- Authentication methods (O1 p.1-6, §5-1-2 p.5-5):
  - User name and password, with a role.
  - Anonymous: Prohibit or Permit. **Default Prohibit**; before NJ501 1.43, NX102-□□00 1.43 and NX102-□□20 1.36 the default was Permit (p.3-26/3-27 *3).
  - There is **no** X.509 user-token authentication.
- Users (p.3-27):
  - Up to 20 users.
  - Names are 4-32 characters of 0-9 a-z A-Z. Passwords are 8-32 characters.
  - Administrator, Designer, Maintainer, Operator, Observer and Anonymous are reserved and cannot be used as user names.
  - The simulator's `validateSettings` enforces all of these rules.
- Roles map to OPC UA well-known roles (O1 §5-1-3 p.5-7/5-8). The sim gives each user these node-opcua roles:
  - Observer → AuthenticatedUser + Observer
  - Operator → AuthenticatedUser + Operator
  - Maintainer → AuthenticatedUser + Supervisor
  - Designer → AuthenticatedUser + Engineer
  - Administrator → AuthenticatedUser + ConfigureAdmin + SecurityAdmin
- Permissions:
  - Observer can Browse and Read, but cannot Write or Call. Operator and above can Write.
  - Each published variable carries matching RolePermissions, so an Observer write gets **BadUserAccessDenied** **[D]**. O1 gives no status code for variable writes; this is the OPC UA Part 4 code for a permission refusal.
  - Roles cannot be set per global variable (p.5-7), so every published variable has the same rule.
- Anonymous is treated as Observer: read only. Before NJ501 1.62, NX102/NX502 1.63 and NX701 1.34 Anonymous had Administrator rights (p.5-6). In the sim this is `settings.anonymousRole`.
- When anonymous login is prohibited, O1 §7-1-6 (p.7-12) logs BadIdentityTokenRejected. node-opcua refuses the ActivateSession with its own code (BadIdentityTokenInvalid or BadIdentityTokenRejected, depending on the client) **[D]**.
- Simulator test users (preset; change them in Protocol settings):
  - `fuuzgw` / `PlantSim2026`, Operator
  - `viewer` / `ViewOnly2026`, Observer

### 3.6 Certificates
- The server generates a self-signed certificate at start-up if it has none (O1 §3-2-4, §5-1-1 p.5-3) **[C]**:
  - CN `NxOpcUaServer@<IP>`, O=Omron Corporation, L=Kyoto, S=Kyoto, C=JP
  - valid for 20 years
- node-opcua makes its own self-signed certificate in `<state dir>/pki/own`, with node-opcua's subject and validity **[deviation]**.
- Client certificates are rejected unless they are on the Trusted list. An unknown certificate is saved to the Rejected list until an administrator moves it to Trusted (O1 p.5-4/5-5) **[C]**.
  - `settings.clientCertificates: 'trusted'` behaves the same way: the sim keeps unknown certificates in `pki/rejected`, and you move them to `pki/trusted`.
  - The default is `'auto'` (trust any certificate) so that a Fuuz gateway connects without a manual step **[deviation, on purpose]**.

### 3.7 Controller modes and faults [C]
- The OPC UA service runs in **both RUN and PROGRAM mode** (O1 §4-1-4 table p.4-4). It stops while a download runs, and keeps running during online edit and backup.
- It keeps running on a **major fault**, unless the fault is a CPU watchdog error (O1 p.4-3: "The OPC UA Server continues to operate even when a major fault level Controller error occurs"). DeviceStatus/ErrorStatus then reads MajorFault. A partial or minor fault reads ContinuousError.
- The user program does not execute in PROGRAM mode (O2 §2-8-3 p.2-45 table: PROGRAM mode "Not executed"). The simulator freezes the variables but keeps serving reads and writes.

How the simulator triggers each condition:

| Condition | How to make it | OPC UA | Modbus |
|---|---|---|---|
| PROGRAM mode | Device → Stop (`PUT /api/device {run:'stop'}`), the `notRunning` fault, or scenario *program-mode* | Mode = PROGRAM; values frozen; reads and writes Good | no reply (§4.6) |
| Major fault | raise alarm `CTRL_MAJOR` (category majorFault), or scenario *major-fault* | ErrorStatus = MajorFault; values frozen; FW_AlarmCode 900 | no reply |
| Minor fault | raise alarm `CTRL_MINOR` (category minorFault) | ErrorStatus = ContinuousError; program runs | answers |
| Connection drop | `commLoss` or `flap` fault, or scenario *network-drop* | channels dropped, listener suspended | connections dropped |
| Slow replies | `latency` fault, or scenario *slow-replies* | every request delayed | every request delayed |
| Power off | `powerOff` fault | port closed | port closed |

**[A]** O1 does not say whether Mode reads RUN or PROGRAM during a major fault. The simulator keeps the Mode the operator set.

### 3.8 Limits [C]
- From O1 p.1-4/1-5 (NJ501 and NX102): 5 sessions, 100 subscriptions and 2,000 monitored items for the whole server. These are `settings.maxSessions`, `maxSubscriptions` and `maxMonitoredItems`. A sixth session gets BadTooManySessions (O1 §7-1-6 lists that code).
- From the datasheets (O6 p.21; O8 p.11): sampling intervals 0, 50, 100, 250, 500, 1000, 2000, 5000 or 10000 ms, where 0 is treated as 50 **[C]**. The sim's minimumSamplingInterval is 50 ms. node-opcua revises other intervals itself and does not snap them to this list **[deviation]**.
- Message size: 60 KB per request or response (O1 *11). node-opcua's own limits apply instead **[deviation]**.
- **The 5-session limit matters for Fuuz.** The gateway's opcuaClient driver opens one session per subscription, so a real NX102 serves at most 5 Fuuz subscriptions. Put several nodes in each `nodeValues` subscription (README "Connecting Fuuz").

### 3.9 Server identity [A]
O1 gives no BuildInfo, ApplicationUri or ApplicationName values. The simulator uses:

| Field | Value |
|---|---|
| ManufacturerName | `OMRON Corporation`, the organisation in the server certificate (O1 p.3-16) |
| ProductName | the CPU model, e.g. `NX102-9000` |
| SoftwareVersion and BuildNumber | the unit version, e.g. `1.68` |
| ProductUri | `urn:OMRON:NxOpcUaServer` |
| ApplicationUri | `urn:OMRON:NxOpcUaServer:<controller name>` |
| ApplicationName | `NxOpcUaServer@<controller name>`, after the certificate CN pattern |

## 4. Modbus TCP

### 4.1 What Omron actually offers [C]
- **NJ/NX CPUs have no Modbus TCP server in firmware.** W506 has only Modbus TCP **client** instructions: ModbusTCPCmd, ModbusTCPRead and ModbusTCPWrite (O3 §9 p.9-2 to 9-4; "the default connection port is 502"). O6 lists "Modbus TCP protocol instructions", and O7 lists Modbus-RTU master for the NX1P.
- **The CP2E has no built-in Modbus TCP either.** Its Ethernet functions are FINS/UDP, FINS/TCP, socket services, SNTP and Auto IP (O4 §15-1 p.15-3). Modbus appears only as Modbus-RTU Easy Master and Slave on serial ports.
- Omron publishes a **"Modbus TCP Server Function Block"** for the CP2E, built on socket services (O10). Its Practices Guide (O11) gives the full behaviour: FC 01/03/06/0F/10, coils = W0.00-W127.15, holding registers = D0-D14999, one TCP connection per FB instance on socket 1, 2 or 3 (so at most three), any client IP accepted, local port settable (502 in the examples). **[C]**
- **[D]** On an NJ/NX, a Modbus TCP server is therefore a user program on the socket instructions (SktTcpAccept / SktTcpRcv / SktTcpSend, O3 §8), in practice the same pattern as the CP2E FB.
- The simulator models both the CP2E FB and such an NJ/NX program with **one register map** built on the "memory used for CJ-series Units", which NJ, NX102, NX502 and NX1P2 CPUs support (O2 §6-3-8 p.6-61) and where AT specifications place variables.

### 4.2 Register map
| Modbus | Omron memory | FC | Source |
|---|---|---|---|
| holding register n | DM word **D n** | 03, 06, 16 | CP2E FB: **[C]** O11 "CP2E fixed allocations" (0-14999 = D0-D14999); NJ/NX program: **[D]** same map |
| coil n | Work Area bit **W(n div 16).(n mod 16)** | 01, 15 (and 05 on NJ/NX) | CP2E FB: **[C]** O11 (0-2047 = W0.00-W127.15, worked example W1.04 = coil 20); NJ/NX: **[D]** |
| discrete input / input register | — | 02 / 04 → exception 01 | **[A]**; with `settings.inputTables: 'mirror'`, FC02 reads W bits and FC04 reads D words |

- Variables reach the map through their AT address (`address.at`, e.g. `D100`, `W0.03`), as an AT specification places them (O2 §6-3-8).
- Words that no variable covers are plain memory: a write is stored and read back.

### 4.3 Word order and data [C]/[D]
- Within a register, the bytes are big-endian (M1 §4.2).
- 32-bit and 64-bit values put the **lower word at the lower address**:
  - O4 App. A-1-13 p.A-30 draws 32-bit operands as `S+1 | S` (upper word at S+1), for DINT and REAL.
  - O4 §11-2-4 p.11-12 has "A271 (upper digits) and A270 (lower digits)" and "D100 PV data lower bytes / D101 … upper bytes".
  - O2 §6-3-8 places AT data "in increments of the data size from bit 0 of the specified CJ-series address".
- A REAL at D4-D5 is therefore `[low, high]` on the wire. In Kepware terms that is "low word first"; in Fuuz terms it is `swapEndianness: false` and decode `arr[i]` = low word.
- LREAL and other 64-bit types use four words, lowest first **[D]**.
- STRING variables are not given AT addresses here. The byte order of strings in CJ memory differs between CP and NJ, so strings stay on OPC UA only.

### 4.4 Function codes and exceptions
| Case | Reply | Status |
|---|---|---|
| **CP2E** (`settings.serverFb: 'CP2E003'`): FC 01, 03, 06, 0F, 10 | served | **[C]** O11 "Supported Modbus command" |
| **CP2E**: FC 05 (Write Single Coil), 02, 04 and any other FC | exception 01 Illegal Function | **[C]** O11 "Exception response" |
| **CP2E**: start address past D14999 / W127.15 (D15000 and up are the socket services' work and DM areas, O11 "Shared Resources") | exception 02 Illegal Data Address | **[C]** O11 |
| **CP2E**: start valid, start + quantity past the end | exception **03** Illegal Data Value ("the specified start address and data length exceed the valid range") | **[C]** O11. O11 writes the limit as "start + quantity < 15000" (and < 2048); the sim allows a read ending exactly at D14999 / W127.15, since the stated address range includes them **[D]** |
| **NJ/NX** server program: FC 01, 03, 05, 06, 15, 16 | served | **[A]**: a user program; the sim follows the CP2E FB but also serves FC 05 |
| **NJ/NX**: FC 02, 04 and any other FC | exception 01 Illegal Function | **[A]** |
| **NJ/NX**: beyond the DM area (D32767 on NJ/NX102, D15999 on NX1P2) or the Work Area (W511) | exception 02 Illegal Data Address | sizes **[C]** (O2 §6-3-8); code **[A]** |
| quantity out of the M1 limits (read 1-125 registers / 1-2000 bits, write 1-123 / 1-1968), bad byte count, coil value not FF00/0000 | exception 03 Illegal Data Value | M1 §6 **[C]**; the CP2E FB states the same limits (O11 command tables) **[C]** |
| injected protocol-error fault | exception 04 Server Device Failure | simulator fault |

### 4.5 Unit id and connections [A]
- **Unit id:** any unit id is answered, and the request's unit id is echoed (`unitIdPolicy: 'any'`). `'strict'` answers only `settings.unitId` and ignores the rest. The Fuuz modbusTCP driver has no unit-id setting.
- **Connections:** `settings.maxConnections` server instances. A connection beyond that limit is refused (closed at once).
  - CP2E: 3, because socket services allow "a total of three ports (UDP and TCP combined)" (O4 §15-5-1) **[C]** for the ports, **[D]** for the limit.
  - NJ/NX: 4 **[A]**, the program's number of server FB instances.

### 4.6 PROGRAM mode and major faults [D]
- The server is part of the user program, and the user program does not execute in PROGRAM mode (O2 §2-8-3 p.2-45) or after a major fault.
- While stopped, requests get **no reply**: the TCP connection stays open and clients time out (`settings.whenStopped: 'silent'`).
- `'serve'` models a server that would keep answering (for example a gateway module).

### 4.7 Faults
- power off: the port is closed
- comm loss or flap: connections are dropped and new ones get no answer
- refuse: new connections are refused
- latency: each reply is delayed
- protocol error: exception 04

## 5. Things not simulated
- Sysmac Studio online functions, FINS, EtherNet/IP tag data links and CIP: this persona speaks OPC UA and Modbus only. Use `apps/enip-logix` for CIP.
- OPC UA methods, published function blocks, structure expansion, user-defined types and events or alarms over OPC UA. The NJ/NX OPC UA server has no Alarms & Conditions in O1.
- Server certificate subject and lifetime (§3.6), 60 KB message limit and sampling-interval snapping (§3.8).
- The per-combination security checkboxes (§3.2), and the IP-change certificate mismatch event 15020000 hex (O1 §5-1-1).
- Retain / non-retain memory across power cycles: everything is retained in the state file.
