# opcua-food-plant: protocol research (client's point of view)

Research for PLAN.md §4.1. No code. This file also holds the **shared OPC UA client-behavior
notes** that `sims/apps/opcua-mes/PROTOCOL.md` points to (§2, §7, §8).

Legend: **[C]** confirmed, with the source number. **[L]** confirmed locally in this repo.
**[U]** unconfirmed (my understanding, or a single weak source). Research date 2026-11-28.

## 1. Sources

| # | URL | What it gave |
|---|---|---|
| S1 | https://github.com/OPCFoundation/UA-Nodeset (branch `latest`, MIT license) | NodeSet locations and license |
| S2 | https://github.com/OPCFoundation/UA-Nodeset/tree/latest/PackML | `Opc.Ua.PackML.NodeSet2.xml`, OPC 30050 v1.01 |
| S3 | https://raw.githubusercontent.com/OPCFoundation/UA-Nodeset/latest/PackML/Opc.Ua.PackML.NodeSet2.xml | model URI, required model, embedded dictionary, unit-mode enum |
| S4 | https://reference.opcfoundation.org/specs/OPC-30050/full and /6 | PackML object model, tables 3, 4, 5, 13, 62, profiles |
| S5 | https://github.com/node-opcua/node-opcua/tree/master/packages/node-opcua-nodesets/nodesets | nodesets bundled in `node-opcua-nodesets` |
| S6 | https://raw.githubusercontent.com/node-opcua/node-opcua/master/packages/node-opcua-nodesets/source/nodeset_catalog.ts | catalog keys and dependencies |
| S7 | https://raw.githubusercontent.com/node-opcua/node-opcua/master/packages/node-opcua-nodesets/source/nodeset_nodejs.ts | `nodesets` export shape |
| S8 | https://github.com/node-opcua/node-opcua/releases | versions 2.179 to 2.188, ESM, Node 22.13 floor, nodeset image changes |
| S9 | https://raw.githubusercontent.com/node-opcua/node-opcua/master/packages/node-opcua-server/source/server_capabilities.ts | default server capabilities and operation limits |
| S10 | https://reference.opcfoundation.org/specs/OPC-40600/6 , https://reference.opcfoundation.org/specs/OPC-40600/1.1 | Weihenstephan Standards OPC UA (OPC 40600) |
| S11 | https://en.wikipedia.org/wiki/Weihenstephan_Standards | WS history, WS Pack / Food / Bake / Brew |
| S12 | https://reference.opcfoundation.org/specs/OPC-40200/12 , https://reference.opcfoundation.org/Scales/ | OPC 40200 Weighing Technology, checkweigher facet |
| S13 | https://forum.inductiveautomation.com/t/opc-ua-alarms-and-conditions/25033 , https://forum.inductiveautomation.com/t/opc-ua-event-and-alarm/92915 | Ignition does not consume external A&C |
| S14 | https://forum.inductiveautomation.com/t/opc-ua-extensionobject-not-browsable-8-3/111814 , https://forum.inductiveautomation.com/t/opcua-and-extension-object-tag/16935 | Ignition and structures (DataTypeDictionary, Document tags) |
| S15 | https://community.ptc.com/t5/Kepware/Tag-generation-problem-OPC-UA-Client/m-p/902187 , https://support.ptc.com/help/kepware/drivers/en/kepware/drivers/OPCUACLIENT/Monitored_Items.html | Kepware UA Client: "UA data type not supported", monitored-item defaults |
| S16 | https://forum.prosysopc.com/forum/opc-ua-java-sdk/opcua-server-within-a-docker-container , https://issues.apache.org/jira/browse/PLC4X-157 | Docker endpoint-hostname failures (BadTcpEndpointUrlInvalid) |
| S17 | https://documentation.unified-automation.com/uasdkhp/1.7.1/html/example_connect.html , https://forum.inductiveautomation.com/t/opcua-certificate-rejected-with-error-bad-securitychecksfailed/84095 | rejected/trusted certificate workflow, BadSecurityChecksFailed |
| S18 | https://opcfoundation.org/forum/opc-ua-standard/question-determine-server-limitations | operation limits semantics, BadTooManyOperations |
| S19 | https://docs.legis.wisconsin.gov/document/administrativecodearchive/373/insert/Ag%2031.pdf , https://regulations.justia.com/states/new-york/title-1/appendices/appendix-3 , https://law.cornell.edu/regulations/california/3-CCR-585 , https://inspection.canada.ca/en/preventive-controls/dairy-products/htst | HTST legal limits, flow diversion, cut-in / cut-out |
| S20 | https://webarchive.library.unt.edu/eot2008/20080916121147/http://www.cfsan.fda.gov/~acrobat/pmo99-3.pdf | PMO (1999 archive): regenerator pressure principle |
| S21 | https://www.foodprocessing.com/on-the-plant-floor/plant-operations-and-engineering/article/11366398/mro-qa-how-do-you-calculate-cip-parameters , https://tractian.com/en/glossary/clean-in-place-cip | CIP phases and parameters |
| S22 | https://www.foodonline.com/doc/safeline-test-samples-0001 , https://www.sesotec.com/en/blog/blog-detail/testing-of-the-performance-of-foreign-body-detectors-according-to-brc-standards | metal detector test pieces and verification |
| S23 | https://node-opcua.github.io/api_doc/2.32.0/classes/node_opcua.uacertificateexpirationalarm.html , https://node-opcua.github.io/api_doc/2.68.0/classes/node_opcua.UALimitAlarmImpl.html | node-opcua A&C classes (`instantiateExclusiveLimitAlarm`) |
| S24 | https://reference.opcfoundation.org/specs/OPC-10000-9/5.5 , /5.8.19.3 | Part 9 condition model, ExclusiveLimitAlarmType, ConditionRefresh |
| L1 | `sim/src/opcua.mjs`, `ecoat/ecoat-sim.mjs`, `README.md` § Gateway sizing | local lessons against the Fuuz gateway |

## 2. Client behavior (shared by both OPC UA apps)

### 2.1 What a gateway client does on connect
Typical sequence (UaExpert, Kepware OPC UA Client, Ignition, node-opcua and asyncua clients) **[U, standard
OPC UA Part 4 flow]**:
1. **OpenSecureChannel (None)** then **GetEndpoints** on the discovery URL the user typed. Clients then
   pick an endpoint by security policy and mode and **reconnect to the endpointUrl the server
   returned**. If that URL holds a hostname the client cannot resolve (a container id, an internal
   Docker IP), the connection fails or the client reports a mismatch **[C S16]**. This is the
   number-one interop failure for servers in Docker.
2. **FindServers** sometimes (UaExpert's "Add server" dialog, discovery) **[U]**.
3. **CreateSession** (client nonce and certificate even under None in some clients), **ActivateSession**
   with Anonymous or UserName identity. With security None, a UserName password is sent encrypted
   with the server certificate if the user token policy says so; some clients refuse to send a
   password over None at all **[U]**.
4. Reads at session start: `Server_NamespaceArray` (i=2255) to map namespace URIs to indexes,
   `Server_ServerStatus` (i=2256, including `BuildInfo`), often `ServerCapabilities` /
   `OperationLimits` (i=11704 / i=11705), `ServerProfileArray`, `MaxBrowseContinuationPoints` **[U]**.
   Clients that store tags by `ns=<index>` break if the server's namespace order changes between
   runs, so **namespace order must be stable** (the repo already asserts its own namespace is
   index 1, L1).
5. **Browse** for tag import. Kepware's import and Ignition's browser walk the tree on demand;
   bulk import walks it deeply. Deep trees with many references cost Browse calls;
   `maxBrowseContinuationPoints` and `RequestedMaxReferencesPerNode` matter **[U]**.
6. **CreateSubscription** + **CreateMonitoredItems**. Kepware defaults: sample interval 500 ms,
   half the default 1000 ms publishing interval; the server may revise it, and Kepware logs that
   **[C S15]**. Kepware in Poll mode reads instead, in groups of up to 512 items **[U, PTC forum]**.
7. Keep-alives, and on loss, **TransferSubscriptions** or re-creating subscriptions. Kepware's
   lifetime count controls when the server drops an idle subscription **[C S15]**.

### 2.2 The Fuuz gateway (local evidence, the acceptance target)
- Opens **one OPC UA session and one connection per DeviceSubscription**, and each data point is its
  own DeviceSubscription. At 50 sessions only the first 49 points delivered **[L1]**.
- So every OPC UA sim must set `maxAllowedSessionNumber`, `maxConnectionsPerEndpoint` and
  `serverCapabilities.maxSessions / maxSubscriptions / maxSubscriptionsPerSession` well above the
  number of subscribable points. `sim/` uses 2000 / 1000 / 1000 per session / 20000 **[L1]**.
- Working pattern: `alternateHostname` list including the compose service name, `localhost`,
  `127.0.0.1`, `host.docker.internal`; anonymous + SecurityPolicy None; AnalogDataItem with a
  literal EUInformation; `timestamped_get` with a StatusCode **[L1]**.
- Unknown and untested: whether the Fuuz driver supports **method calls, event subscriptions (A&C),
  structured (ExtensionObject) values, arrays, or security other than None** **[U]**. There is no
  public Fuuz driver documentation (searched; none found).

### 2.3 node-opcua server defaults that bite
From `defaultServerCapabilities` **[C S9]**: `maxSessions 10`, `maxSubscriptions 100`,
`maxNodesPerRead / Browse / Write / TranslateBrowsePaths / RegisterNodes 10000`,
`maxNodesPerMethodCall 1000`, `maxMonitoredItemsPerCall 10000`, `maxBrowseContinuationPoints 0`,
`maxArrayLength 1 048 576`, `maxStringLength 16 MiB`, `minSupportedSampleRate 100`. The 10-session
default is the trap (L1). The `sim/` comment also notes 10 subscriptions per session by default **[L1]**.
Operation limits that are advertised must be non-zero, and servers may still return
`BadTooManyOperations` **[C S18]**; node-opcua's 10000 is generous, keep it.

## 3. Security, certificates, users
- Plan: None, plus Basic256Sha256 Sign and SignAndEncrypt, anonymous and username. Keep None +
  anonymous as the default endpoint because that is what works with the Fuuz gateway today **[L1]**.
- Certificate trust: clients put an untrusted server certificate in their own `rejected` folder,
  and servers do the same with client certificates; the fix is moving it to `trusted`. Typical
  error `BadSecurityChecksFailed` **[C S17]**. Clock skew and certificate validity dates also cause
  it **[U]**.
- The server certificate's SubjectAltName must contain the hostnames and IPs clients use
  (match `alternateHostname`), and the ApplicationUri in the certificate must equal the server's
  `applicationUri`; strict clients (UaExpert warns, .NET-stack clients may fail) check both **[U]**.
- node-opcua 2.188.0: "the default user certificate store only trusts certificates in its trusted
  folder" (X.509 user tokens) **[C S8]**. Whether the default server certificate manager
  auto-accepts unknown client certificates must be checked in the code for the pinned version
  **[U]**. For a sim, auto-accept on, with an env switch to turn it off, is the friendly default.
- node-opcua 2.187.3 enforces a namespace's `DefaultAccessRestrictions`, and 2.188.0 applies Browse
  permission and AccessRestrictions to Write and HistoryRead **[C S8]**. If a loaded companion
  nodeset declares access restrictions, reads over None may start failing. Check after loading
  (open question 1).

## 4. PackML companion spec (OPC 30050) model and loading

### 4.1 Where it is
- NodeSet: `PackML/Opc.Ua.PackML.NodeSet2.xml` in OPCFoundation/UA-Nodeset, branch `latest`, repo
  license **MIT** **[C S1, S2]**. Spec OPC 30050 v1.01 **[C S2]**.
- Model URI `http://opcfoundation.org/UA/PackML/`, version 1.01, requires base UA 1.04.6 only
  **[C S3]**.
- The NodeSet embeds a **binary TypeDictionary** (`TypeDictionary_BinarySchema`) and also has
  `<Definition>` on every DataType **[C S3]**. Good: 1.03-era clients (Ignition 8.1) need the
  dictionary, 1.04+ clients use DataTypeDefinition **[C S14 for Ignition's need]**.
- **node-opcua bundles it**: `node-opcua-nodesets` ships `Opc.Ua.PackML.NodeSet2.xml`, catalog key
  `packML`, no dependencies **[C S5, S6]**. Also bundled: `Opc.Ua.Weihenstephan.NodeSet2.xml`
  (key `weihenstephan`, deps `di`, `machinery`, `packML`), `Opc.Ua.Scales.NodeSet2.xml` (key
  `scales`, deps `di`, `ia`, `machinery`, `packML`), DI, Machinery, ISA95, ISA95 Job Control
  **[C S5, S6]**. The `nodesets` export maps key to absolute XML path, ordered so dependencies come
  first **[C S7]**.
- Loading: pass `nodeset_filename: [nodesets.standard, nodesets.packML]` to `OPCUAServer`. Since
  2.181 the package also ships precompiled nodeset images (faster startup), rebuilt on first use
  when the image schema changes (2.182, 2.183, 2.185) **[C S8]**.

### 4.2 Object model (what a client sees)
- Entry point: a **`PackMLObjects` folder under Objects** (ns=PackML;i=72) holding one or more
  `PackMLBaseObjectType` instances **[C S3, S4]**.
- `PackMLBaseObjectType` components **[C S4 Table 3]**: properties `TagID`, `PackMLVersion` (opt);
  objects `Admin` (PackMLAdminObjectType, M), `Status` (PackMLStatusObjectType, M),
  `BaseStateMachine` (PackMLBaseStateMachineType, M); methods `SetUnitMode(Int32 RequestedMode)`,
  `SetMachSpeed(Float RequestedMachineSpeed)`, `SetProduct(PackMLProductDataType[])` (the simulator answers it and `SetParameter` with `BadNotSupported`),
  `SetParameter(PackMLDescriptorDataType[])` (all M), `RemoteCommand(PackMLRemoteInterfaceDataType[])`
  and `SetInterlock(Int32 InterlockId, Boolean State)` (opt).
- **There is no `Command` object and no `Status.StateCurrent`.** State is a nested state machine:
  `BaseStateMachine` (Aborting, Aborted, Cleared) › `MachineState` (Stopped, Stopping, Clearing,
  Running) › `ExecuteState` (Idle, Starting, Execute, Holding, Held, …). Commands are methods on
  those machines: base `Abort`, `Clear`; machine `Stop`, `Reset`; execute `Start(PackMLDescriptorDataType[]
  Parameter)`, `Hold`, `Unhold`, `Suspend`, `Unsuspend`, `ToComplete`, `Reset` (all opt) **[C S4]**.
  A client reads the state from each machine's `CurrentState` (LocalizedText) and `CurrentState/Id`
  or `Number` (state machine pattern, Part 16) **[U for exact child names]**.
- State numbers (TR88.00.02 values) **[C S4]**: Clearing 1, Stopped 2, Starting 3, Idle 4,
  Suspended 5, Execute 6, Stopping 7, Aborting 8, Aborted 9, Holding 10, Held 11, Unholding 12,
  Suspending 13, Unsuspending 14, Resetting 15, Completing 16, Complete 17, plus Running 18 and
  Cleared 19 (super-states).
- Transitions follow ISA-TR88.00.02 **[U, standard PackML; not re-read]**: Reset Stopped→Resetting→Idle;
  Start Idle→Starting→Execute; Hold Execute→Holding→Held; Unhold Held→Unholding→Execute; Suspend
  (blocked or starved) Execute→Suspending→Suspended; Unsuspend back; Complete Execute→Completing→Complete,
  Reset Complete→Resetting→Idle; Stop from any Running state →Stopping→Stopped; Abort from any
  state →Aborting→Aborted; Clear Aborted→Clearing→Stopped. Acting states (…ing) end by "state
  complete" (SC) from the machine, not a command.
- `Status` variables **[C S4 Table 4]**: mandatory `UnitSupportedModes` (NodeId property pointing at
  the mode enumeration), `UnitModeCurrent` (Enumeration), `MachSpeed` and `CurMachSpeed`
  (Float AnalogItem), `EquipmentBlocked`, `EquipmentStarved` (Boolean); optional
  `UnitModeRequested`, `UnitModeChangeInProcess`, `StateRequested` (Int32), `StateChangeInProcess`,
  `MaterialInterlocked`, `MaterialInterlock` (Boolean[]), `Parameter`, `RemoteParameter`, `Product`.
- Unit mode enumeration in the NodeSet: `ProductionMaintenanceModeEnum` 0 Invalid, 1 Produce,
  2 Maintenance, 3 Manual **[C S3]**.
- `Admin` variables, all optional and read-only **[C S4 Table 5]**: `Parameter`, `Alarm`,
  `AlarmHistory`, `Warning` (PackMLAlarmDataType[]), `StopReason` (PackMLAlarmDataType) each with an
  `…Extent` Int32, `ModeCurrentTime`, `ModeCumulativeTime` (Int32[]), `StateCurrentTime`,
  `StateCumulativeTime` (Int32[][]), `ProdConsumedCount`, `ProdProcessedCount`,
  `ProdDefectiveCount` (**PackMLCountDataType[]**), `AccTimeSinceReset` (Int32, s since the last Reset), `MachDesignSpeed`
  (Float).
- `PackMLCountDataType` = { ID Int32, Name String, Unit EUInformation, Count Int32, AccCount Int32 }
  **[C S4 Table 13]**. `PackMLAlarmDataType` = { ID Int32, Value Int32, Message String, Category
  Int32, DateTime UtcTime, AckDateTime UtcTime, Trigger Boolean } **[C S4 Table 62]**.
- Profile: PackML Base Function Server facet; mandatory units are Base Functionality, Base Admin,
  Base Status, State Information; state methods, alarms, statistics are optional **[C S4]**.

### 4.3 Consequence for clients
Counts are **arrays of structures** and alarms are structure arrays, and `StateCurrentTime` is a 2-D
array. Kepware's UA client rejects unknown types at import ("UA data type not supported") **[C S15]**;
Ignition shows structures as Document/JSON tags and needs the DataTypeDictionary in 8.1 **[C S14]**;
the Fuuz driver is unknown. **Recommendation:** keep the PackML objects faithful, and add a flat
`Mirror` (or `Tags`) folder per machine with scalars: `StateCurrent` (Int32, TR88 number),
`StateCurrentText`, `UnitModeCurrent` (Int32), `ProdProcessedCount`, `ProdDefectiveCount`,
`ProdConsumedCount` (Int32 = Count), `CurMachSpeed`, `StopReasonId`, `StopReasonMessage`,
`AlarmActive` (Boolean), and a writable `CommandRequest` (Int32 TR88 command number: 1 Reset,
2 Start, 3 Stop, 4 Hold, 5 Unhold, 6 Suspend, 7 Unsuspend, 8 Abort, 9 Clear, 10 Complete, per PackTags
`Command.CntrlCmd` **[U]**) so a variable-only client can still drive it. This matches the plan's
"plain clients still see everything" rule and the PackTags naming people expect (`Status.StateCurrent`,
`Admin.ProdProcessedCount` are PackTags names from TR88.00.02, not the OPC 30050 browse names).

### 4.4 Public PackML OPC UA simulators
None found on public GitHub for OPC 30050 specifically (one search). Adjacent: Spruik
PackML-MQTT-Simulator (MQTT, not OPC UA) and umati Sample-Server (open62541, machine tools) **[U,
search only]**.

## 5. Alarms & Conditions

- **node-opcua support:** `addressSpace.instantiateExclusiveLimitAlarm(...)` exists and is shown in
  node-opcua API docs, with `UALimitAlarmImpl`, `UAExclusiveLimitAlarm`, `UACertificateExpirationAlarm`
  (subtype of SystemOffNormalAlarm), acknowledge methods on the conditions **[C S23]**.
  `instantiateOffNormalAlarm`, `instantiateNonExclusiveLimitAlarm`, `instantiateDiscreteAlarm`,
  Confirm, and the `ConditionRefresh` / `ConditionRefresh2` methods on ConditionType are present in
  node-opcua's address-space package as I know it, but I could not open the current source this
  session **[U]**.
- **Wiring a client needs** (Part 9, **[C S24]** for the model; node-opcua specifics **[U]**):
  the condition's `conditionSource` (the equipment object) and an `inputNode` (the hold-tube temp
  variable); an event-notifier chain `Server` → area folders → equipment via `HasNotifier`
  (or `HasEventSource`), with `EventNotifier = SubscribeToEvents` on each, so a client subscribing
  to the Server object (i=2253, what UaExpert's Event View and most gateways do) receives them;
  `Retain = true` while active or unacknowledged so `ConditionRefresh` replays it; `EventId` fresh
  per event; `Severity` 1–1000; `Message`; `SourceName`.
- **ExclusiveLimitAlarm** (one active limit at a time, HighHigh/High/Low/LowLow with a `LimitState`
  sub-machine) fits pasteurizer temp, cold-room temp, CIP conductivity. **OffNormalAlarm** (value ≠
  `NormalState` node) fits divert valve in Divert, metal detector verification failed, filler jam
  **[C S24 for the types]**.
- **Who consumes A&C:** UaExpert (Event View, Alarms view, calls ConditionRefresh, can Acknowledge)
  **[U]**; Ignition does **not** subscribe to external OPC UA events or A&C in 8.1 or 8.3;
  Inductive Automation moved event-stream support to a later version **[C S13]**; Kepware's UA Client
  driver: no evidence it imports A&C (Kepware sells a separate Alarms & Events plug-in for its own
  server side) **[U]**; Fuuz driver unknown **[U]**. **So most gateways read only variables.** Keep
  every alarm also as plain variables: `<Equip>/Alarms/<Name>/Active` (Boolean), `Acked`,
  `Severity`, `Message`, `LastChange` (DateTime).

## 6. Realistic food plant tag sets

### 6.1 HTST pasteurizer (milk)
- **Legal minimum: 161 °F (72 °C) for 15 s** for milk; 166 °F for cream and higher-fat or sweetened
  products **[C S19]**. Higher-heat-shorter-time alternatives exist (e.g. 191 °F for 1 s) **[U]**.
- **Flow diversion device (FDD)** is interlocked with the **recorder-controller**: below the cut-out
  temperature, product diverts back to the balance tank; the timing (metering) pump cannot run
  forward at sub-legal temperature **[C S19]**. **Cut-in** = temperature at which the valve moves to
  forward flow, **cut-out** = where it moves back to divert, both set at ≥161 °F and sealed, checked
  each shift **[C S19]**.
- **Regenerator:** the pasteurized side must stay at higher pressure than the raw side (commonly
  ≥1 psi differential, with a differential-pressure controller interlocked to the booster pump)
  **[C S20 for the principle; U for the 1 psi value]**.
- Hold-tube time is set by the timing pump flow and the hold tube volume; flow above the sealed max
  rate is a fault **[U]**. Recorder records STLR (safety thermal limit recorder) temp, FDD position,
  and the indicating thermometer is the legal reference **[U]**.
- Suggested tags: `HoldTubeTemp` (°F and/or °C), `RecorderTemp` (STLR), `IndicatingTemp`,
  `CutInSetpoint`, `CutOutSetpoint` (read-only, sealed), `FDDPosition` (Enum: Forward / Divert /
  Moving / Fault), `FDDForwardFlow` (Bool), `DivertCount`, `TimingPumpFlow` (gpm or L/h),
  `FlowAlarm`, `RegenRawPressure`, `RegenPastPressure`, `RegenDiffPressure`, `BoosterPumpRun`,
  `HeatingMediaTemp`, `CoolingSectionOutTemp` (≤ 45 °F target **[U]**), `BalanceTankLevel`,
  `Mode` (Production / CIP / Sterilize / Off), `ProductCode`, `LotId`.
- Native alarm (CCP): `HoldTubeTemp < CutOut` → FDD to Divert, OffNormal + ExclusiveLimit (Low)
  alarm, severity ~900.

### 6.2 CIP skid
- Phases **[C S21]**: pre-rinse (water, ~10 min, ambient to ~40–60 °C), caustic wash (1–2 % NaOH,
  ~70–80 °C / 165 °F, ~30 min), intermediate rinse (~5 min, conductivity checks caustic is gone),
  acid wash (0.5–1 %, ~150 °F / 65 °C, ~20 min), final rinse (5–10 min); sanitize step often added
  **[U]**. Flow (turbulent, ~1.5 m/s line velocity) is a key parameter **[C S21 for flow; U for 1.5 m/s]**.
- Tags: `Phase` (Enum + text), `PhaseTimeRemaining`, `SupplyTemp`, `ReturnTemp`, `SupplyFlow`,
  `ReturnConductivity` (mS/cm), `CausticConcentration`, `AcidConcentration`, `CircuitId`
  (which tank or line is being cleaned), `StepNumber`, `CycleId`, `CycleResult` (Pass / Fail),
  `ReturnPumpRun`, `SupplyPumpRun`, `TankLevels` for water / caustic / acid tanks.
- Native alarms: return temp below minimum during wash, conductivity low, flow low → step timer
  holds (time-at-temperature is not counted) **[U]**.

### 6.3 Checkweigher
- Real interface standard: **OPC 40200 Weighing Technology** (VDMA + OPC Foundation), covers
  checkweighers, a Checkweigher server facet and `CheckweigherStatisticType`; v2.00 (2025) changed
  accepted / rejected statistics types **[C S12]**. Bundled in node-opcua as `scales` **[C S5, S6]**.
- Tags: `ActualWeight`, `NominalWeight`, `TareWeight`, zone limits (`T1`, `T2` under-limits per
  EU average-quantity rules, `UpperLimit`) **[U for zone naming]**, `ZoneCountUnder2 / Under1 /
  Accept / Over`, `TotalCount`, `RejectCount`, `MeanWeight`, `StdDev`, `Giveaway`, `Throughput`
  (packs/min), `RejectConfirmed`, `RejectBinFull`, `ProductCode`, `BeltSpeed`.
- Native alarm: N consecutive under-weights → line stop (OffNormal) **[U]**.

### 6.4 Metal detector
- Verification with certified test pieces: ferrous (chrome), non-ferrous (brass), stainless (304 /
  316 / 440) spheres; sizes like Fe 1.5 mm, NFe 2.0 mm, SS 2.5 mm are typical **[C S22 for
  materials; U for sizes]**. Every test piece must be detected and rejected on every pass; tests run
  at a set frequency and the result is logged with product, piece, outcome, time, operator **[C S22]**.
- Tags: `SignalLevel`, `DetectCount`, `RejectCount`, `RejectConfirmed`, `RejectBinFull`,
  `LastTestResult` (Pass / Fail), `LastTestTime`, `TestDue` (Bool), `NextTestDue` (DateTime),
  `TestFe` / `TestNFe` / `TestSS` results, `ProductProfile`, `Phase`, `Sensitivity`, `Fault`,
  `BeltRunning`.
- Native alarms: reject (event), failed verification (OffNormal, line hold), test overdue.

### 6.5 Weihenstephan Standards (real food / beverage interface standard)
- Machine data acquisition interfaces developed under TUM Weihenstephan: **WS Pack** (bottling and
  packaging, beverage), **WS Food** (food machines), **WS Bake**, **WS Brew** **[C S10, S11]**.
- **OPC 40600** "OPC UA for Weihenstephan Standards" (released 1.00, 2021-08-04) maps the WS data
  points to OPC UA, built on OPC 40001 Machinery and OPC 30050 PackML **[C S10]**. Entry point: a
  `WSMachineType` instance in Machinery's `Machines` folder; types WSBaseObjectType,
  WSBaseStateMachineType (execute, held, suspended sub-machines), WSAlarmType, WSWarningType,
  WSAnalogUnitType, WSOperatingModeEnumerationType, WSProgramEnumerationType **[C S10]**.
- Data point categories: alarms, warnings, batch and article tracing, counters, measured values,
  operating modes, operating states, parameters, programs **[C S10]**. Browse names carry a `WS_`
  prefix in namespace `http://weihenstephan-standards.com/WS/`, e.g. `WS_Tot_Packages` **[C S10]**.
  The concrete per-machine point lists live in WS Templates published by the WS organization, not in
  the spec **[C S10]**. Names like `WS_Cur_State`, `WS_Good_Packages`, `WS_Bad_Packages`,
  `WS_Cur_Speed`, `WS_Cur_Prog` are what I recall from WS Pack **[U]**.
- WS also has its own non-OPC "WS Protocol" (TCP) interface **[C S10]**.
- NodeSet bundled in node-opcua (`weihenstephan`) **[C S5, S6]**. Option for later: expose the
  filler as a WS machine as well as PackML; out of scope for the first cut.

### 6.6 Other areas (plan's list)
Raw milk receiving (truck volume, temp ≤ 45 °F, antibiotic test result), silos (level %, temp,
agitator run), separator (speed, cream fat %), homogenizer (1st / 2nd stage pressure, bar or psi),
batch tanks, filler / capper (PackML), case packer, palletizer, cold storage (≤ 40 °F / 4 °C),
ammonia compressor (suction / discharge pressure, run), boiler (steam pressure). All **[U]**,
typical values from general knowledge; good enough for a sim.

## 7. Quirks and interop pitfalls (shared)

1. **Endpoint hostname**: GetEndpoints returns the server's own hostname; in Docker that is the
   container id. Use `alternateHostname` with every name a client may use, and make the compose
   service name match **[C S16, L1]**.
2. **Session limits**: node-opcua defaults to 10 sessions **[C S9]**; the Fuuz gateway needs one per
   point **[L1]**.
3. **Namespace index stability**: clients store `ns=2;s=…`. Load nodesets in a fixed order; the
   own namespace index moves when nodesets are added (sim/ pins its own as ns=1, L1). With PackML
   loaded, `ns=1` is PackML unless the own namespace is created first; check what node-opcua does
   and fix the expected indices in a test **[U]**.
4. **Structures**: Kepware rejects unknown types, Ignition 8.1 needs the binary dictionary
   **[C S14, S15]**. Mirror structure fields as scalars.
5. **Methods**: Ignition calls methods only from scripting, building complex inputs by hand
   **[C S14]**; Kepware has no method support in its UA client tag model **[U]**.
6. **A&C**: Ignition does not consume it **[C S13]**. Always mirror.
7. **Certificates**: rejected folders on both sides, SAN hostnames, ApplicationUri match **[C S17, U]**.
8. **node-opcua upgrades**: 2.183 requires Node ≥ 22.13; 2.184 made node-opcua ESM (CommonJS
   `require` still works on supported Node); 2.185 moved node-opcua-pki 7 / crypto 6; 2.187.3 and
   2.188 tighten access restrictions **[C S8]**. The repo pins three different versions today
   (sim 2.186.15, ecoat 2.153.0, collector ^2.134.0) **[L1]**; the new apps should pin one exact
   version for the workspace.
9. **Sampling interval**: node-opcua `minSupportedSampleRate` 100 ms **[C S9]**; a variable's
   `minimumSamplingInterval` must be set or clients get revised intervals.
10. **Status codes and timestamps**: gateways show sourceTimestamp; use real time (not only sim
    time) or say clearly in the UI which it is (sim/ uses sim time, L1).

## 8. Test clients
- **UaExpert** (Unified Automation, free, Windows/Linux): browse, Data Access view, Event View /
  Alarms, method calls with structure editors, Performance plugin. The reference manual check.
- **node-opcua client** (same library as the server, so not independent).
- **asyncua (Python, opcua-asyncio)**: independent stack; can load custom structures, call methods,
  subscribe to events. Good choice for the plan's "independent client library" rule (PLAN §2) **[U]**.
- **open62541 `ua` CLI / UA .NET Standard reference client** as further independents **[U]**.
- **Kepware and Ignition trial editions** if the acceptance target includes them (PLAN §8 Q2).
- The **Fuuz gateway** itself is the real acceptance test.

## 9. Open questions
1. Does node-opcua (pinned version) see `DefaultAccessRestrictions` in PackML / Machinery / DI
   nodesets and refuse reads over None after 2.187.3? Load and read over None in a test.
2. Fuuz driver: methods? events? structures? arrays? security policies? username login?
3. Does node-opcua's server auto-accept unknown client certificates by default in the pinned
   version?
4. Exact child browse names under the PackML state machines (`CurrentState`, `Id`, `Number`?) and
   whether node-opcua instantiates the nested sub-state machines with working `CurrentState` values
   (it has `UAStateMachine` helpers; sub-machines need checking).
5. Does the Weihenstephan model matter to the target users enough to add a WS face to the filler?
6. °F or °C as the primary unit (US PMO plant vs EU plant)? Suggest a per-site setting.
