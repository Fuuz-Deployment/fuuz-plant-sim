# opcua-mes: protocol research (client's point of view)

Research for PLAN.md §4.2. No code. **Shared OPC UA client behaviour** (connect sequence, the Fuuz
gateway's one-session-per-point behaviour, node-opcua defaults, certificates, endpoint hostnames,
structures, test clients) is in `sims/apps/opcua-food-plant/PROTOCOL.md` §2, §3, §7, §8. Read that first.

Legend: **[C]** confirmed, with source. **[L]** confirmed locally in the repo. **[U]** unconfirmed.
Research date 2026-11-28.

## 1. Sources

| # | URL | What it gave |
|---|---|---|
| M1 | https://github.com/OPCFoundation/UA-Nodeset/tree/latest/ISA95-JOBCONTROL | NodeSet files, OPC 10031-4 v2.0.0, 2024-01-31 |
| M2 | https://raw.githubusercontent.com/OPCFoundation/UA-Nodeset/latest/ISA95-JOBCONTROL/opc.ua.isa95-jobcontrol.nodeset2.xml | model URI, methods, arguments, data types, states, transitions |
| M3 | https://reference.opcfoundation.org/specs/OPC-10031-4/full | object types, ReturnStatus (Annex B.2, Table 95), profiles, state semantics |
| M4 | https://reference.opcfoundation.org/specs/OPC-10031-4/6.2.6 | ISA95JobOrderStatusEventType is abstract |
| M5 | https://reference.opcfoundation.org/specs/OPC-10031-4/6.2.1.4 | StoreAndStart semantics |
| M6 | https://reference.opcfoundation.org/specs/OPC-40001-3/8 , https://reference.opcfoundation.org/specs/OPC-40001-3/6 | Machinery Job Management: `JobManagement` with `JobOrderControl` and `JobOrderResults` |
| M7 | https://github.com/OPCFoundation/UA-Nodeset/tree/latest/ISA-95 | OPC 10030 ISA-95 Common Object Model v1.00 (2013) |
| M8 | https://github.com/node-opcua/node-opcua/tree/master/packages/node-opcua-nodesets/nodesets , https://raw.githubusercontent.com/node-opcua/node-opcua/master/packages/node-opcua-nodesets/source/nodeset_catalog.ts | node-opcua bundles `opc.ua.isa95-jobcontrol.nodeset2.xml` (key `isa95JobControl`, no deps), `Opc.ISA95.NodeSet2.xml`, `Opc.Ua.Machinery.Jobs.Nodeset2.xml` |
| M9 | https://github.com/OPCFoundation/UA-Nodeset (MIT) | licence |
| M10 | https://forum.inductiveautomation.com/t/opc-ua-method-call-with-complex-input-values/31205 , https://forum.inductiveautomation.com/t/passing-a-node-id-datatype-on-opc-method-call/71403 | Ignition method calls with structures: scripting only |

## 2. Client behaviour specific to the MES

- The client here is a **job order sender** (ERP, cloud MES, Fuuz) calling methods. Spec roles are
  functional: "Job Order Receiver: an OPC UA server that implements methods to receive Job Orders";
  orders "are often sent from Level 3 MES/MOM systems to batch execution systems" **[C M3]**. So an
  MES being the *server* is fine for an L4 → L3 dispatch, but the spec's main picture is L3 → L2;
  say so in the UI copy **[C M3 for the wording]**.
- Method calls with **structure inputs** (`ISA95JobOrderDataType`) need the client to encode an
  ExtensionObject. UaExpert has a structure editor **[U]**; Ignition only from scripting, by building
  the structure by hand **[C M10]**; Kepware's UA client has no method-call tag model **[U]**; the Fuuz
  driver is unknown **[U]**. Simple methods (`Start(JobOrderID String, Comment LocalizedText[])`) are
  much easier for every client.
- A client reads `JobOrderList` (an array of `ISA95JobOrderAndStateDataType`): again structures.
- Event subscription: the spec's events need A&C-capable / event-capable clients; Ignition does not
  subscribe to external events **[C, food-plant S13]**.
- **Consequence:** keep the plan's plain-variable work-order folder, and also add a **variable
  dispatch path** (see §6) so a variable-only gateway can dispatch.

## 3. Companion spec model and how to load it

### 3.1 NodeSet
- `ISA95-JOBCONTROL/opc.ua.isa95-jobcontrol.nodeset2.xml`, plus `.types.bsd`, `.types.xsd`,
  `.nodeids.csv`, `.documentation.csv` **[C M1]**. Repo licence MIT **[C M9]**.
- Model URI **`http://opcfoundation.org/UA/ISA95-JOBCONTROL_V2/`**, version 2.0.0, 2024-01-31;
  requires only base UA 1.04.11 (2022-03-29) **[C M2]**. So the node-opcua base nodeset must be at
  least 1.04.11 (current node-opcua ships 1.05.x, fine **[U]**).
- **Bundled in node-opcua-nodesets** as `opc.ua.isa95-jobcontrol.nodeset2.xml`, catalog key
  `isa95JobControl`, package name `isa-95-jobcontrol-v-2`, dependencies none **[C M8]**. Load with
  `nodeset_filename: [nodesets.standard, nodesets.isa95JobControl]`.
- Does not depend on OPC 10030 (ISA-95 Common Object Model, `Opc.ISA95.NodeSet2.xml`, v1.00 2013)
  **[C M2, M7]**. OPC 10030 is bundled too (file present **[C M8]**; its catalog key not confirmed
  **[U]**). It gives EquipmentType, PhysicalAssetType, PersonnelType, MaterialLotType etc. **[U]**;
  optional for the "equipment, material lots and personnel" part of §4.2.
- **Machinery Job Management (OPC 40001-3)** wraps it: `JobManagementType` (default BrowseName
  `JobManagement`) has mandatory `JobOrderControl` (ISA95JobOrderReceiverObjectType) and
  `JobOrderResults` (ISA95JobResponseProviderObjectType) **[C M6]**. That is where the plan's
  "JobOrderResults" name comes from. Constraint: each JobOrderResponseList entry matches a
  JobOrderList entry by JobOrderID, and every job past AllowedToStart has a response entry
  **[C M6]**. `Opc.Ua.Machinery.Jobs.Nodeset2.xml` is bundled in node-opcua **[C M8]** (key and deps
  not confirmed, likely `di`, `machinery`, `isa95JobControl` **[U]**). Using the Machinery layout
  gives clients a known entry point; the ISA-95 spec itself defines no entry point object **[C M3]**.

### 3.2 Object types and methods (NodeIds in the Job Control namespace)
**ISA95JobOrderReceiverObjectType** (ns=JC;i=1002), subtype of **FiniteStateMachineType**, not
abstract **[C M3]**. Property `MaxDownloadableJobOrders` (UInt16, M; max UInt16 = no limit). Variables
(M, read-only): `JobOrderList` (ISA95JobOrderAndStateDataType[]), `WorkMaster`
(ISA95WorkMasterDataType[]), `MaterialClassID`, `MaterialDefinitionID`, `EquipmentID`,
`PhysicalAssetID`, `PersonnelID` (String[]) **[C M2, M3]**. Methods, all optional in the type
**[C M2, M3]**:

| Method | NodeId | Inputs | Output |
|---|---|---|---|
| Store | 7001 | JobOrder (ISA95JobOrderDataType), Comment (LocalizedText[]) | ReturnStatus |
| StoreAndStart | 7004 | JobOrder, Comment | ReturnStatus |
| Start | 7005 | JobOrderID (String), Comment | ReturnStatus |
| Stop | 7006 | JobOrderID, Comment | ReturnStatus |
| Pause | 7007 | JobOrderID, Comment | ReturnStatus |
| Resume | 7008 | JobOrderID, Comment | ReturnStatus |
| Update | 7009 | JobOrder, Comment | ReturnStatus |
| Abort | 7010 | JobOrderID, Comment | ReturnStatus |
| Cancel | 7011 | JobOrderID, Comment | ReturnStatus |
| Clear | 7012 | JobOrderID, Comment | ReturnStatus |
| RevokeStart | 7013 | JobOrderID, Comment | ReturnStatus |

`ReturnStatus` is **UInt64** (i=9) **[C M2, M3]**. The Store output argument was cut off in my read;
spec form is ReturnStatus too **[U]**.

**ISA95JobResponseProviderObjectType** (BaseObjectType subtype): mandatory
`RequestJobResponseByJobOrderID(JobOrderID String) → JobResponse ISA95JobResponseDataType, ReturnStatus UInt64`
and `RequestJobResponseByJobOrderState(JobOrderState ISA95StateDataType[]) → JobResponses
ISA95JobResponseDataType[], ReturnStatus UInt64`; optional `JobOrderResponseList`
(ISA95JobResponseDataType[]); generates ISA95JobOrderStatusEventType events **[C M2, M3]**. (The spec
text misspells the second as "RequestJobResonseByJobOrderState" in one place **[C M3]**.)

**ISA95JobResponseReceiverObjectType**: `ReceiveJobResponse(JobResponse) → ReturnStatus` for
unsolicited responses **[C M2, M3]**. A gateway cannot host this, so the sim does not need it.

### 3.3 Data types **[C M2]**
- `ISA95JobOrderDataType`: JobOrderID String; Description LocalizedText[] (opt); WorkMasterID
  ISA95WorkMasterDataType[] (opt); StartTime, EndTime DateTime (opt); Priority Int16 (opt);
  JobOrderParameters ISA95ParameterDataType[] (opt); PersonnelRequirements, EquipmentRequirements,
  PhysicalAssetRequirements, MaterialRequirements (arrays of the matching types, opt).
- `ISA95JobOrderAndStateDataType`: JobOrder, State ISA95StateDataType[].
- `ISA95JobResponseDataType`: JobResponseID String; Description LocalizedText (opt); JobOrderID;
  StartTime, EndTime (opt); JobState ISA95StateDataType[]; JobResponseData ISA95ParameterDataType[]
  (opt); PersonnelActuals, EquipmentActuals, PhysicalAssetActuals, MaterialActuals (opt).
- `ISA95StateDataType`: BrowsePath RelativePath; StateText LocalizedText; StateNumber UInt32.
- `ISA95WorkMasterDataType`: ID, Description (opt), Parameters (opt).
- `ISA95ParameterDataType`: ID String; Value **BaseDataType (Variant)**; Description LocalizedText[];
  EngineeringUnits EUInformation; Subparameters (recursive). `ISA95PropertyDataType` likewise.
- `ISA95MaterialDataType`: MaterialClassID, MaterialDefinitionID, MaterialLotID, MaterialSublotID,
  Description, MaterialUse, **Quantity DecimalString**, EngineeringUnits, Properties.
  Equipment / Personnel / PhysicalAsset types: ID, Description, …Use, Quantity DecimalString, EU,
  Properties.
- Pitfalls: Variant fields, optional-field structures (encoding mask), recursive types, and
  `DecimalString` quantities are the parts most likely to break a client's decoder **[U]**.

### 3.4 State machine **[C M2, M3]**
Top states (StateNumber): NotAllowedToStart 1, AllowedToStart 2, Running 3, Interrupted 4, Ended 5,
Aborted 6. Substates: Interrupted › Held 1 ("due to a constraint"), Suspended 2 ("deliberate
decision"); Ended › Completed 1, Closed 2 (post-processing done). Optional Prepare machine
(ISA95PrepareStateMachineType): Waiting 1, Ready 2, Loaded 3.

Transitions and the method that causes them:

| # | From → To | Cause |
|---|---|---|
| 1 | NotAllowedToStart → NotAllowedToStart | Update |
| 2 | NotAllowedToStart → AllowedToStart | Start |
| 3 | AllowedToStart → NotAllowedToStart | RevokeStart |
| 4 | AllowedToStart → AllowedToStart | Update |
| 5 | AllowedToStart → Running | **none: the server starts it** when resources allow; it "may automatically start" by priority |
| 6 | Running → Interrupted | Pause |
| 7 | Running → Ended | Stop (or normal completion) |
| 8 | Running → Aborted | Abort |
| 9 | Interrupted → Aborted | Abort |
| 10 | Interrupted → Running | Resume |
| 11 | Interrupted → Ended | Stop |
| 12 | NotAllowedToStart → Aborted | Abort |
| 13 | AllowedToStart → Aborted | Abort |

Within Interrupted: Held → Suspended linked to Pause, Suspended → Held to Resume **[C M3]**.
Cancel removes a job not yet started, Clear removes an ended or aborted one **[U for exact
preconditions; read §6.2.1 before coding]**. StoreAndStart = Store then start "as soon as the Job
Order receiver is ready" **[C M5]**.

### 3.5 ReturnStatus (Annex B.2, Table 95) **[C M3]**
UInt64 bitmap: bit 0 **No error** (value 1, on every success); bit 1 **Unknown Job Order ID**; bit 3
**Invalid Job Order Status**; bit 4 **Unable to accept Job Order**; bits 5–31 reserved; bit 32
**Invalid request**; bits 33–63 implementation-specific. Bit 2 is not listed in the table I read (an
open question). Note: the *method call itself* returns `Good` with ReturnStatus carrying the
business error; transport errors (`BadInvalidArgument`, `BadTypeMismatch`, `BadArgumentsMissing`)
are for malformed calls **[U, normal OPC UA practice]**. Use bits 33+ for sim-specific reasons
(material shortage, work center down) and document them.

### 3.6 Events **[C M3, M4]**
`ISA95JobOrderStatusEventType` is **abstract** (subtype of BaseEventType) with mandatory JobOrder,
JobState (ISA95StateDataType[], first entry the top state with null BrowsePath), JobResponse (its
state identical to JobState). Because it is abstract, the server must raise a **concrete subtype it
defines** in its own namespace (e.g. `MesJobOrderStatusEventType`) **[U on whether clients expect a
particular one; the spec names none]**. The "Job Order Status Events Server" facet needs the
Standard Event Subscription Server facet **[C M3]**. Raise on the JobOrderResults (response provider)
object and let it notify up to Server **[C M3 "shall generate the Events on status changes"]**.

### 3.7 Profiles (minimum to claim) **[C M3]**
Job Order Receiver Server V2: mandatory Starting (at least one of StoreAndStart, or Store + Start +
RevokeStart), Job Order Receiver V2, **Clear**, **Cancel**; optional StoreAndStart, Update,
Pause/Resume, Stop, Abort, SubStates. Job Response Provider Server V2: both Request methods;
JobOrderResponseList optional. The plan's full list (all eleven methods + both requests + events)
covers every facet.

## 4. Alarms
The Job Control spec defines no alarms. For "material shortage" and "database offline", use plain
variables plus optional A&C (OffNormalAlarm on the work center) as in the food plant file §5, and
`BadResourceUnavailable` / `BadNotConnected` status codes on values for "database offline". Check
that gateways keep the bad status rather than the last value **[U]**.

## 5. Realistic MES data
- Job order fields map cleanly: JobOrderID (e.g. `WO-24-000123`), WorkMasterID (routing / recipe id
  and revision), Priority, StartTime / EndTime (scheduled), EquipmentRequirements (work center id,
  EquipmentUse "Production"), MaterialRequirements (MaterialDefinitionID = item, MaterialUse
  "Produced" / "Consumed", Quantity DecimalString, EU), JobOrderParameters (batch size, line speed).
- JobResponse: actuals per material (produced good, scrap as a second "Produced" entry with a
  property or a separate MaterialUse value **[U]**), EquipmentActuals with durations, JobResponseData
  for OEE inputs (run time, downtime, ideal rate).
- Mirror folder per job (the plan's plain variables) plus per work center: `CurrentJobOrderID`,
  `State`, `StateText`, `QtyPlanned`, `QtyGood`, `QtyScrap`, `RunTime`, `DownTime`, `Availability`,
  `Performance`, `Quality`, `OEE`, `CurrentOperator`, `CurrentLot`.

## 6. Quirks, interop pitfalls, and recommended additions
1. **Variable dispatch path** for clients that cannot call methods with structures: a writable
   `Dispatch/Request` String (JSON of the job order) + `Dispatch/Result` (UInt64 ReturnStatus and text),
   and simple `Dispatch/StartJobOrderID` / `StopJobOrderID` String writes. Same pattern as `sim/`'s
   `PLC/Cmd/Request` mailbox **[L, sim/src/opcua.mjs]**. Keep the real methods as the faithful path.
2. `JobOrderList` and `JobOrderResponseList` are arrays of structures that grow; keep them bounded
   (`MaxDownloadableJobOrders`, e.g. 50) and keep finished jobs only until Clear, or ERP-side lists
   get huge **[U]**.
3. Raise events with a **concrete** subtype (the spec type is abstract) **[C M4]**.
4. Optional fields in structures: node-opcua supports optional-field structures from DataTypeDefinition
   in recent versions **[U]**; test encode/decode with an independent client (asyncua).
5. The binary dictionary is a separate `.types.bsd` in the UA-Nodeset folder **[C M1]**; whether the
   NodeSet2.xml embeds the TypeDictionary nodes was not checked. Ignition 8.1 needs it for
   structures **[C, food-plant S14]**. Open question 2.
6. Namespace order: base, Job Control (optionally DI, Machinery, Machinery Jobs, ISA-95 2013), then
   own namespace. Pin and test the indices.
7. Session limits as in the food plant (one session per point for Fuuz) **[L]**.
8. "Slow method responses" fault: node-opcua method handlers are async, so a delay is easy;
   clients' default request timeouts (often 10–60 s) **[U]** set the ceiling; keep the fault below
   or deliberately above to show a timeout.

## 7. Test clients
UaExpert (method calls with structure editor, event view), asyncua (independent, can build
ISA95JobOrderDataType after `load_data_type_definitions()`) **[U]**, node-opcua client (same stack),
the Fuuz gateway. See food-plant file §8.

## 8. Open questions
1. Public implementations: none found on GitHub for ISA95JobOrderReceiverObjectType or Machinery
   JobOrderControl (two searches). Interop has not been proven by others with node-opcua.
2. Does `opc.ua.isa95-jobcontrol.nodeset2.xml` embed a binary TypeDictionary, and does node-opcua
   generate one from DataTypeDefinition for 1.03 clients?
3. Expose under Machinery `JobManagement` (Machines folder, needs DI + Machinery + Machinery Jobs)
   or a plain `Objects/MES/JobOrderControl` + `JobOrderResults`? Recommend Machinery layout,
   decided after a load test.
4. Bit 2 of ReturnStatus, and Store's output arguments: re-read Annex B.2 and §6.2.1.2.
5. Can the Fuuz gateway call methods at all? If not, the variable dispatch path is the only way it
   dispatches, and that should be stated as the Fuuz path.
6. Exact Cancel / Clear preconditions per state.
