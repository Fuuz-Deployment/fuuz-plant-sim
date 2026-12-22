# omron-nx: what the simulator does on the wire

What a client sees on the simulator's two faces, the OPC UA server (NJ/NX personas) and the Modbus
TCP server (all personas). This file describes the simulator's own behavior. It does not reproduce or
cite vendor documentation: check a real controller, or the vendor's current manuals, before relying on
any detail for a production integration.

Vendor manuals and function-block libraries must not be committed to this repository, in whole or in
part (no copies, extracts, tables, quotes or download hashes). Keep any local copies outside git.

## 1. Personas

| Preset | CPU Unit | Unit version | OPC UA server | Modbus TCP | DM / W area | Connections |
|---|---|---|---|---|---|---|
| `omron-nx102-9000` (default) | NX102-9000 | 1.68 | yes (4840) | server program | D0-D32767 / W0-W511 | 4 |
| `omron-nj501-1500` | NJ501-1500 | 1.67 | yes | server program | D0-D32767 / W0-W511 | 4 |
| `omron-nx1p2-9024dt` | NX1P2-9024DT | 1.64 | no | server program | D0-D15999 / W0-W511 | 4 |
| `omron-cp2e-n30dt` | CP2E-N30DT-D | not set | no | server function block (`serverFb: 'CP2E003'`) | D0-D16383 / W0-W127 | 3 |

The simulator has one network interface, so per-port restrictions of the real hardware do not show.

## 2. OPC UA (NJ501 / NX102 personas)

### 2.1 Endpoint
- `opc.tcp://<host>:<OPCUA_PORT>/` (default port 4840), with no path and a trailing slash.
- `settings.opcua` turns the server on. The NX1P2 and CP2E personas refuse it.

### 2.2 Security
- Endpoints are `settings.securityPolicies` × `settings.securityModes`. The presets offer Sign and
  SignAndEncrypt with Basic256Sha256, Aes128Sha256RsaOaep and Aes256Sha256RsaPss, and no None endpoint.
- Adding `None` to the policies adds a None endpoint.
- Policies apply to both modes; single combinations cannot be selected.
- Basic128Rsa15 is accepted in the settings, but Node 22 refuses its RSA PKCS#1 v1.5 decryption, so do
  not expect it to connect.

### 2.3 Address space
| Node | Sim NodeId |
|---|---|
| Objects > DeviceSet > Configuration > Resources > SupportedTypes > NxControllerType | `ns=4;s=DeviceSet`, `…;s=Configuration`, `…;s=Resources`, `…;s=SupportedTypes`, `…;s=NxControllerType` |
| Controller folder (under Resources and directly under Objects) | `ns=4;s=FlowWrap1` |
| DeviceStatus/ErrorStatus (String: NoError, MajorFault, ContinuousError) | `ns=4;s=FlowWrap1/DeviceStatus/ErrorStatus` |
| DeviceStatus/Mode (String: RUN, PROGRAM) | `ns=4;s=FlowWrap1/DeviceStatus/Mode` |
| DeviceStatus/UnpublishedVariablesStatus | `ns=4;s=FlowWrap1/DeviceStatus/UnpublishedVariablesStatus` (UInt16) |
| GlobalVars/`<variable>` | `ns=4;s=<variable name>` |
| NumOfVars, NumOfValues | `ns=4;s=FlowWrap1/NumOfVars` (UInt32) |
| Programs | `ns=4;s=FlowWrap1/Programs` (empty) |

- Namespaces the simulator registers:
  - ns=1: the server's application URI
  - ns=2: `http://opcfoundation.org/UA/DI/`
  - ns=3: `http://PLCopen.org/OpcUa/IEC61131-3/`
  - ns=4: `urn:OMRON:NxOpcUaServer:FactoryAutomation`

  These indexes and NodeId forms are the simulator's choice. Clients should look up the index in
  NamespaceArray (the asyncua test does).
- The variable name is both DisplayName and BrowseName.
- Arrays are one node. With `settings.expandArrays` each element also gets a node `ns=4;s=Name[i]`.
  Only 0-based arrays are published, with at most 2,048 elements.
- Structures are not published.
- Every published variable is CurrentRead|CurrentWrite, unless `address.constant` makes it read only.
  A write to a variable the program computes is accepted (Good) and overwritten by the next scan.

### 2.4 Data types
`src/omron/types.ts` maps each IEC type to an OPC UA type (BOOL → Boolean, INT → Int16, REAL → Float,
and so on). TIME is published as a Double in milliseconds. Date and time types are DateTime.
Enumerations are Int32.

### 2.5 Users and roles
- Authentication is user name and password, or anonymous (`settings.anonymous`). There is no X.509
  user token.
- `settings.users`: up to 20 users. Names are 4-32 characters of 0-9 a-z A-Z, passwords 8-32
  characters, and the role names cannot be used as user names. `validateSettings` enforces this.
- Roles map to node-opcua roles:
  - Observer → AuthenticatedUser + Observer
  - Operator → AuthenticatedUser + Operator
  - Maintainer → AuthenticatedUser + Supervisor
  - Designer → AuthenticatedUser + Engineer
  - Administrator → AuthenticatedUser + ConfigureAdmin + SecurityAdmin
- Observer can Browse and Read. Operator and above can also Write. An Observer write gets
  **BadUserAccessDenied**. Every published variable has the same permissions.
- Anonymous sessions get `settings.anonymousRole` (Observer by default). install/sim.json sets
  Administrator through `NX102_OPCUA_ANONYMOUS_ROLE`; see README "Connecting Fuuz".
- With anonymous login off, node-opcua refuses ActivateSession with BadIdentityTokenInvalid or
  BadIdentityTokenRejected, depending on the client.
- Test users (preset; change them in Protocol settings):
  - `fuuzgw` / `PlantSim2026`, Operator
  - `viewer` / `ViewOnly2026`, Observer

### 2.6 Certificates
- node-opcua makes its own self-signed certificate in `<state dir>/pki/own`.
- `settings.clientCertificates: 'trusted'` keeps unknown client certificates in `pki/rejected` until
  you move them to `pki/trusted`.
- The default `'auto'` trusts any certificate, so a Fuuz gateway connects without a manual step.
  It decides in memory and writes nothing to `pki/trusted`, so a client that makes a new certificate
  for each connection does not fill the folder (or, on macOS, the simulator's open files). Switching to
  `'trusted'` later therefore rejects that gateway once: move its certificate from `pki/rejected` to
  `pki/trusted`.

### 2.7 Controller modes and faults
- The OPC UA server keeps serving in PROGRAM mode and on a major fault. Variables are frozen while
  the program is stopped; reads and writes still return Good.
- ErrorStatus reads MajorFault on a major fault and ContinuousError on a minor fault. Mode keeps
  what the operator set.

| Condition | How to make it | OPC UA | Modbus |
|---|---|---|---|
| PROGRAM mode | Device → Stop (`PUT /api/device {run:'stop'}`), the `notRunning` fault, or scenario *program-mode* | Mode = PROGRAM; values frozen; reads and writes Good | no reply (§3.6) |
| Major fault | raise alarm `CTRL_MAJOR` (category majorFault), or scenario *major-fault* | ErrorStatus = MajorFault; values frozen; FW_AlarmCode 900 | no reply |
| Minor fault | raise alarm `CTRL_MINOR` (category minorFault) | ErrorStatus = ContinuousError; program runs | answers |
| Connection drop | `commLoss` or `flap` fault, or scenario *network-drop* | channels dropped, listener suspended | connections dropped |
| Slow replies | `latency` fault, or scenario *slow-replies* | every request delayed | every request delayed |
| Power off | `powerOff` fault | port closed | port closed |

### 2.8 Limits
- `settings.maxSessions` (5), `maxSubscriptions` (100) and `maxMonitoredItems` (2000), for the whole
  server. A sixth session gets BadTooManySessions.
- minimumSamplingInterval is 50 ms. node-opcua revises other intervals itself.
- **The 5-session limit matters for Fuuz.** The gateway's opcuaClient driver opens one session per
  subscription, so put several nodes in each `nodeValues` subscription (README "Connecting Fuuz").

### 2.9 Server identity
| Field | Value |
|---|---|
| ManufacturerName | `OMRON Corporation` |
| ProductName | the CPU model, e.g. `NX102-9000` |
| SoftwareVersion and BuildNumber | the unit version, e.g. `1.68` |
| ProductUri | `urn:OMRON:NxOpcUaServer` |
| ApplicationUri | `urn:OMRON:NxOpcUaServer:<controller name>` |
| ApplicationName | `NxOpcUaServer@<controller name>` |

## 3. Modbus TCP

### 3.1 Two server styles
- `serverFb: 'program'` (NJ/NX personas): a server written as a user program on the controller.
  Permissive: FC 01, 03, 05, 06, 15 and 16 over the whole DM and Work areas.
- `serverFb: 'CP2E003'` (CP2E persona): a fixed server function block. A smaller address range and
  no FC 05.

### 3.2 Register map
| Modbus | Controller memory | FC |
|---|---|---|
| holding register n | DM word **D n** | 03, 06, 16 |
| coil n | Work Area bit **W(n div 16).(n mod 16)** (coil 20 = W1.04) | 01, 15, and 05 on `program` |
| discrete input / input register | — | 02 / 04 → exception 01; with `settings.inputTables: 'mirror'`, FC02 reads W bits and FC04 reads D words |

- Variables reach the map through their AT address (`address.at`, e.g. `D100`, `W0.03`).
- Words that no variable covers are plain memory: a write is stored and read back.

### 3.3 Word order
- Within a register, bytes are big-endian.
- 32-bit and 64-bit values put the **lower word at the lower address**. A REAL at D4-D5 is `[low, high]`
  on the wire: "low word first" in Kepware terms, `swapEndianness: false` in Fuuz, decode `arr[i]` = low word.
- STRING variables have no AT address and are on OPC UA only.

### 3.4 Function codes and exceptions
| Case | Reply |
|---|---|
| `CP2E003`: FC 01, 03, 06, 0F, 10 | served |
| `CP2E003`: FC 05, 02, 04 and any other FC | exception 01 Illegal Function |
| `CP2E003`: start address past D14999 / coil 2047 (W127.15) | exception 02 Illegal Data Address |
| `CP2E003`: start valid, start + quantity past the end | exception 03 Illegal Data Value |
| `program`: FC 01, 03, 05, 06, 15, 16 | served |
| `program`: FC 02, 04 and any other FC | exception 01 Illegal Function |
| `program`: beyond the DM area (D32767, or D15999 on NX1P2) or the Work Area (W511) | exception 02 Illegal Data Address |
| quantity out of the Modbus limits (read 1-125 registers / 1-2000 bits, write 1-123 / 1-1968), bad byte count, coil value not FF00/0000 | exception 03 Illegal Data Value |
| injected protocol-error fault | exception 04 Server Device Failure |

### 3.5 Unit id and connections
- Any unit id is answered and echoed (`unitIdPolicy: 'any'`). `'strict'` answers only `settings.unitId`.
  The Fuuz modbusTCP driver has no unit-id setting.
- `settings.maxConnections` connections; one more is closed at once. CP2E: 3. NJ/NX: 4.

### 3.6 PROGRAM mode and major faults
- The server is part of the user program, so while the program is stopped requests get **no reply**:
  the TCP connection stays open and clients time out (`settings.whenStopped: 'silent'`).
- `'serve'` keeps answering (for example to model a gateway module).

### 3.7 Faults
- power off: the port is closed
- comm loss or flap: connections are dropped and new ones get no answer
- refuse: new connections are refused
- latency: each reply is delayed
- protocol error: exception 04

## 4. Not simulated
- Sysmac Studio online functions, FINS, EtherNet/IP tag data links and CIP. Use `apps/enip-logix` for CIP.
- OPC UA methods, published function blocks, structures, user-defined types and events or alarms.
- The real server certificate subject and lifetime, message-size limits and sampling-interval snapping.
- Per-combination security checkboxes.
- Retain / non-retain memory across power cycles: everything is retained in the state file.
