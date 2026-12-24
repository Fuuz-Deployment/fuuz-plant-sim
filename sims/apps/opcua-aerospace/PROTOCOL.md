# opcua-aerospace — design and research notes

How the simulated aerostructures plant is built, and where every number comes from. **[C]** means
the number is confirmed by the source cited, **[A]** means it is assumed (typical industry practice or a
plausible choice for the simulation, not checked against a source).

## 1. The plant being modelled

**ACME Aerostructures, site Wichita** (fictional), a Tier-1/Tier-2 aerostructures supplier working to
AS9100: carbon-fibre composite skins laid up, autoclave cured, trimmed and drilled, inspected
(ultrasonic NDT and CMM) and assembled in jigs. All part numbers, specs (`ACM-PS-…`), work orders and
serials are fictional. Plants like this run:

| Area | Real equipment | Control / data |
|---|---|---|
| Composite cleanroom (controlled contamination area) | AFP / ATL cells (Electroimpact, MTorres, Fives), hand layup with laser ply projectors, prepreg freezers, environmental monitoring | Siemens / Fanuc CNC on the AFP, environmental monitoring system, MES out-time tracking |
| Autoclave cure | Gas-heated or electric autoclaves (ASC Process Systems, Melco, Scholz), N₂ pressurant, 16–48 part thermocouples, vacuum ports | Autoclave controller (ASC CPC, PLC-based), cure records per load |
| Machining | 5-axis gantry routers / machining centers with PCD routers and dust extraction | Siemens 840D / Fanuc 30i, OPC UA per OPC 40501 (umati) |
| NDT | Through-transmission ultrasonic squirter C-scan gantries | Scan software, accept/reject per a C-scan standard |
| CMM | Bridge CMMs, laser trackers | PC-DMIS / Calypso, AS9102 FAI reports, SPC on key characteristics |
| Assembly | Assembly jigs, automated drilling, fastener installation with torque / grip checks | PLC jigs, torque tools, MES |
| MES / quality | Travelers / routers, serial-number traceability, NCR, MRB, FAI | MES, QMS |

The simulator publishes everything through one OPC UA server, the way a site SCADA or MES aggregation
server would.

## 2. OPC UA surface

* Endpoint `opc.tcp://<host>:4840/UA/Aerospace`, security None + anonymous by default (settings add
  Basic256Sha256 Sign / SignAndEncrypt and a user name). Under the fuuz-sim app it listens on
  port 4891 (`PROTOCOL_PORT`); the Fuuz gateway reaches it at `host.docker.internal:4891`. Extra endpoint
  URLs can be advertised (`OPCUA_ADVERTISED_ENDPOINTS`) because clients reconnect to the URL the server
  returns.
* ns=1 is `urn:plant-sims:opcua-aerospace` (device.identity.applicationUri). Every tag is a variable
  `Objects/ENT-ACME/SITE-WICHITA/<area>/<line>/<unit>/<signal>` with the **string node id
  `ns=1;s=<that path>`** (no `Objects/`). Numeric tags with a unit are AnalogItemType (EURange,
  EngineeringUnits). StatusCode follows the tag quality. SourceTimestamp is when the value changed.
* Alarms: a mirror folder `…/Alarms/<name>/` (Active, Acked, Severity, Message, Code, LastChange,
  Acknowledge) for each catalog alarm and limit alarm, plus Alarms & Conditions events at the Server object.
  The server code is the opcua-food-plant server without PackML (nodes.ts and alarms.ts copied).
* CNC tags use the OPC 40501-1 names in a flat mirror: `Monitoring/MachineTool/OperationMode`
  (MachineOperationMode), `Monitoring/Channel1/ChannelState` and `FeedOverride`,
  `Monitoring/Spindle1/IsRotating` / `Speed` / `Load`, `Production/ActiveProgram/State`
  (ProductionProgramStateMachine numbers), `Equipment/ActiveTool/ToolLife`. These are plain variables,
  not instances of the umati ObjectTypes (the companion nodeset is not loaded).
* Faults (core): power off closes the endpoint, comm loss / flap drop the sockets, refuse suspends the
  listener, latency delays every service request, protocol errors answer BadCommunicationError.

## 3. Process design and sources

### 3.1 Cleanroom and prepreg

| Value | Simulated | Basis |
|---|---|---|
| Room temperature | 20.3–22.8 °C, alarms < 18 / > 24 °C | [A] typical CCA layup room limits (≈ 65–75 °F) |
| Relative humidity | 38–52 %RH, alarm > 60 %RH | [A] typical CCA limit; the DOT/FAA composite fabrication report has a "typical clean room temperature/humidity requirements" figure (values not read) |
| Particles ≥ 0.5 µm | ~380,000 /m³, alarm > 3,520,000 /m³ | [C] ISO 14644-1 Class 8 limit 3,520,000 /m³ (≥ 0.5 µm), 29,300 /m³ (≥ 5 µm) |
| Room differential pressure | 10–15 Pa, alarm < 5 Pa | [A] |
| Freezer | −21 °C, alarm > −18 °C | [C] HexPly 8552 storage −18 °C, shelf life 12 months |
| Out-life | 720 h at room temperature; alarm at 90 % (648 h) and at expiry | [C] HexPly 8552 out life 30 days at 23 °C, tack life 10 days |
| Lot size before a new lot is issued | 400 kg | [A] |
| AFP ply time / deposition | 90 s per ply, ~24 kg/h, head heater ~38 °C, compaction ~500 N, 16 tows | [A] |
| Hand layup | 220 s per ply, 15 min vacuum debulk at ~27 inHg every 4 plies | [A] common practice |

Layup cells **hold** while a cleanroom limit alarm is active or the prepreg lot is expired. A part being laid
up when the lot expires gets an NCR ("prepreg out-life exceeded") at the end of layup.

### 3.2 Autoclave cure

Two recipes:

| | `ACM-CURE-8552-B` (IM7/8552, spec `ACM-PS-1052 Rev C`) | `ACM-CURE-350F-A` (350 °F toughened epoxy, `ACM-PS-1040 Rev F`) |
|---|---|---|
| Vacuum | full vacuum (28 inHg), reduced to 0.2 bar (6 inHg) when the autoclave reaches ~1 bar (15 psig) **[C]** | full vacuum throughout **[A]** |
| Pressure | 7 bar ≈ 100 psig **[C]** | 85 psig **[A]** |
| Heat-up | 1–3 °C/min (sim 2 °C/min) to 110 °C, hold 60 min, 1–3 °C/min to 180 °C **[C]** | 2 °C/min to 177 °C (350 °F) **[A]** |
| Dwell | 180 ± 5 °C for 120 ± 5 min **[C]** | 177 ± 5.5 °C (± 10 °F) for 120 min **[A]** |
| Cool-down | 2–5 °C/min (sim 3), vent below 60 °C **[C]** | same **[A]** |

Sources for [C]: Hexcel HexPly 8552 product data sheets (EU and US), the NCAMP 8552 process specification.

Phases (`AC0n/Phase`): 0 Idle, 1 Loading (15 min), 2 LeakCheck (draw down, then a 5 min hold measuring
the vacuum loss), 3 Rebag (30 min, after a failed leak check), 4 Pressurize (5 psi/min **[A]**),
5 Ramp1, 6 IntermediateHold, 7 Ramp2, 8 CureDwell, 9 Cooldown, 10 Vent (10 psi/min, ≥ 5 min),
11 Unload (15 min). A full 8552 cycle takes about 6.5 simulated hours.

* **Leak check**: pass at ≤ 2.0 inHg loss over 5 min (`settings.plant.leakLimitInHg`). [C] for this being
  one spec's limit: published limits vary (≤ 2 inHg / 5 min in one composite cure example, ≤ 5 inHg / 5 min
  in a U.S. Army repair manual, < 1 inHg / 10 min in vacuum infusion guidance). The real limit comes from
  the governing process spec. A healthy bag loses 0.3–1.2 inHg **[A]**, a leaking bag 4–7.
* **Thermocouples**: the air temperature follows the heater demand (τ 60 s), the leading part TC follows
  air (τ 240 s) and the lagging TC follows air (τ 600 s). These are first-order lags **[A]**: a thick laminate
  section on a heavy tool lags ~20 °C during a 2 °C/min ramp. They are core `follow` tags, so tag faults
  (offset, drift, spike) reach the cure-spec logic.
* **Holds and dwells are timed only while both lead and lag TCs are in the band** (common practice: the
  dwell starts when the lagging TC enters the band) **[A]**.
* **Out of specification** (`OutOfSpec`, alarm `AC0n_CURE_OOS`), checked continuously:
  part TC outside the band during the dwell; leading TC heat-up rate (10-minute window) above the
  recipe maximum + 0.3; bag vacuum below the recipe minimum (3 inHg for 8552 after venting the bag to
  0.2 bar, 22 inHg for the 350F recipe); pressure more than 10 psi below the setpoint. Any of these latches
  `CureDeviation` and its text for the load, and every part in the load gets an NCR at unload.
* Heater fault (catalog alarm `AC0n_HEATER_FAULT`): the cycle is **Held**, the heater demand drops to
  ambient, and the temperatures fall. In a dwell this becomes a deviation within minutes. A bag leak
  (`AC0n_BAG_LEAK`) is not a hold: the next leak check fails, or during cure the bag vacuum falls toward 0.
* Loads: up to 4 parts of one recipe; the autoclave waits up to `loadWaitS` (3 h) to fill a load.
* Heater power and plant demand are illustrative **[A]**.

### 3.3 5-axis machining (OPC 40501-1 vocabulary)

[C] OPC 40501-1 (reference.opcfoundation.org): ChannelState Active 0 / Interrupted 1 / Reset 2;
MachineOperationMode Manual 0 / Automatic 1 / Setup 2 / AutoWithManualIntervention 3 / Service 4 / Other 5;
ProductionProgramStateMachine Initializing 0 / Running 1 / Ended 2 / Interrupted 3 / Aborted 4;
ChannelMonitoring FeedOverride; SpindleMonitoring IsRotating / Override; ToolLife with Indication
(0 Time …). The simulation runs Setup and probing (5 min), perimeter trim (20 min, PCD router at 16,000 rpm),
drilling (11.7 min, 6,000 rpm), in-process probing (3.3 min) and unload (2.5 min), about 42.5 min per part
**[A]**. Spindle load is 52 % trimming and 36 % drilling, plus up to 14 % from router wear (alarm > 90 %)
**[A]**. Router life is 60 min in cut, with a 2 min tool change **[A]**. Dust extraction is ~1,900 m³/h
while cutting, with an alarm if it is low while the spindle turns **[A]**. `FeedOverride` (writable)
scales the cutting phases. `FixtureOffset` (writable, mm) shifts the trim edge measured at the CMM. OEE =
availability (Down time is the loss; starvation is not) × performance (ideal 42.5 min per part) ×
quality (CMM KC failures attributed to the machine).

### 3.4 Ultrasonic C-scan

Through-transmission squirter C-scan: load 5 min, calibration on the reference standard 3 min, scan
25 min (8552 skin) or 18 min, evaluation 3 min, unload 2 min **[A]**. Reject rate is 3 %
(`ndtRejectRate`) for good cures and 45 % for parts from a deviated cure **[A]**. Rejects show 1–5
indications, and accepts sometimes show 1 below the acceptance limit. Attenuation is ~2.9 dB normally and
~5.8 dB on a reject, at 42 dB gain **[A]**.

### 3.5 CMM, FAI, Cpk

* Sampling program 186 / 142 features, FAI (all features) 412 / 318, at 4.5 s per feature **[A]**.
* AS9102: the first serial of each work order is a first article. `TRACE_FAIRequired` stays true until it
  passes the CMM. If the FAI part is scrapped, the next part of that work order to reach the CMM becomes the
  first article.
* KC-07 trim edge position: tolerance ± 0.76 mm (± 0.030 in) **[A]**, process N(0.04 mm + shift, 0.12 mm)
  **[A]**, so Cpk ≈ 1.9 when healthy. The shift is the CNC fixture offset plus router wear (≤ 0.12 mm).
  Cpk is over the last 30 parts, with an alarm below 1.33 (a common minimum for key characteristics,
  AS9103 variation management) **[A]**.
* Room 20 ± 0.5 °C (ISO 1 reference temperature 20 °C **[C]**), and measurement holds outside 19–21 °C
  **[A]**.

### 3.6 Assembly jigs

Load 15 min, drill 412 / 296 holes at 5 s, install 380 / 270 fasteners at 4 s with a 6.8–8.5 N·m install
torque window (out-of-window fasteners are removed and reinstalled), inspect 30 min, release 5 min **[A]**.
Clamp pressure is ~6 bar **[A]**.

### 3.7 Traceability, NCR, MRB

Serial `ACW26-nnnn` and work order `WO-26-nnnn` (40 parts). Part numbers `ACM-57110-301` (inboard flap
lower skin, 8552, 32 plies) and `ACM-57240-105` (spoiler upper skin, 350F, 24 plies) alternate between work
orders. Queues between operations hold up to 6 parts (`queueCap`). A unit whose downstream queue is
full is **Blocked**, and one with no input is **Idle**. NCR numbers are `NCR-26-nnnn`. MRB holds a part 4 h
(`mrbHoldS`), then scraps it (30 % for cure and layup NCRs, 50 % for UT rejects, 40 % for CMM failures)
or returns it to the next operation (use-as-is or rework) **[A]**. First-pass yield = parts through the
CMM with no NCR ÷ (parts through the CMM + parts scrapped before it). At start-up the plant has
WIP in every queue, as if it had been running.

### 3.8 Breakdowns (MTBF)

The exponential clock runs only while the unit is Running. MTBF / MTTR (× 0.5–1.5): AFP tow jam 10 h / 25 min,
projector 40 h / 30 min, CNC tool break 16 h / 35 min, UT squirter 30 h / 45 min, CMM probe crash 60 h /
60 min, jig drill 20 h / 40 min **[A]**. `settings.plant.breakdowns` turns them off and `mtbfScale`
scales them. Core random faults: cleanroom particle bursts (MTBF 8 h, on), an AC01 lead TC spike (off)
and device comm loss (off).

## 4. Runtime architecture

`src/plant.ts` is an app-level runtime, like the food plant's PackML runtime. Every 250 ms (real time) it
advances by the simulated time elapsed (`timeFactor`), in sub-steps of at most 5 simulated seconds,
and every 500 ms it writes the unit tags with source `model`, only when a value changed. It reads back
only the tags others write (FeedOverride, FixtureOffset, PREPREG_OutTimeH / MaterialLot, the
thermocouples) and catalog alarms. The plant model state (`Production` / `Maintenance`) gates new
starts: units finish what they are doing and then stand.

## 5. Sources

* Hexcel HexPly 8552 product data sheet (EU): https://hexcel.com/wp-content/uploads/2025/12/HexPly_8552_eu_DataSheet1.pdf ; copy: https://energy.ornl.gov/CFCrush/materials/uou/8552_eu.pdf
* Hexcel HexPly 8552 product data sheet (US): https://hexcel.com/wp-content/uploads/2026/01/HexPly_8552_us_DataSheet.pdf
* NCAMP 8552 process specification (NIAR / Wichita State): https://wichita.edu/industry_and_defense/NIAR/Research/hexcel-8552/8552-NCAMP-Process-Specification.pdf
* Vacuum bag leak check limits: TM 1-1500-204-23-11 (aviationmaintenance.tpub.com, …/TM-1-1500-204-23-1100319.html); CompositesWorld "Avoiding the pitfalls of vacuum infusion processing": https://compositesworld.com/articles/avoiding-the-pitfalls-of-vacuum-infusion-processing
* OPC 40501-1 Machine Tools: https://reference.opcfoundation.org/specs/OPC-40501-1/12 (enumerations), /8.3 (monitoring types), /8.4.8 (production state machine), /11.1 (ToolLifeType)
* ISO 14644-1:2015 cleanroom classes (Class 8 particle limits) and ISO 1 (20 °C reference temperature): standard values
* SAE AS9100, AS9102 (first article inspection), AS9103 (variation management of key characteristics): structure only, no numbers taken
