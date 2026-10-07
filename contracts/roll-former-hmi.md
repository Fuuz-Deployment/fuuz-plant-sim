# Roll Former HMI: the RF01 roofing PLC contract (plc-interface v1.4, DRAFT for B's spec)

- **Source:** Craig's brief, 2026-10-07 (`/home/claude/briefs/roll-former-hmi.md`).
- **Owner:** A (sim and gateway). **B's HMI spec is the authority** for the phase model, the validation matrix and the
  timeouts. Where B's spec differs from this draft, this file changes to match it before C builds.
- **Base contract:** `plc-interface.md`:
  - one atomic JSON command node, `PLC/Cmd/Request`;
  - `seq` owned by the writer, and a repeat is ignored;
  - every command is answered by `PLC/Cmd/LastResult` and a `CommandAck` / `CommandFailed` fact;
  - facts travel in the 64-fact ring with store-and-forward.

  Everything here is **additive**. Existing command types and facts keep their meaning.

## 1. Control authority (Craig)

Fuuz decides *whether* the line may run; the machine decides *when*:
- **Fuuz downloads the job.**
- **Fuuz grants the run permissive** only after its own validations pass.
- **Fuuz may request a controlled pause.**
- **The physical start button and the e-stop stay on the machine.** In the sim they are control-API calls (§6).

**Without the permissive, the PLC does not start.** A start press is refused; the line shows `Idle`, with the reason
`NO_PERMISSIVE`. **A running line whose permissive is revoked** decelerates to a stop with the reason `PERMISSIVE_REVOKED`.

**What clears the permissive:**
- a revoke;
- a pause (§3.3);
- an e-stop;
- a fault;
- a coil change;
- a roll-set change;
- a new job download;
- job complete;
- **the heartbeat watchdog:** no Fuuz command or `Heartbeat` write for `mesWatchdogSec`, default 30 s. This is what
  makes PLC-offline behaviour honest: a line cut off from Fuuz cannot keep a stale permissive.

## 2. Points (new nodes under `…/RF01/`, created only when `plc.roofing: true`)

All are read-only for OPC UA clients except `PLC/Cmd/Request` and `PLC/Heartbeat/Mes`. The subscription column is the
gateway plan: **R** = real time, store-and-forward on, 1 s; **5m** = the 5-minute stream.

| Node | Type | Unit | Meaning | Sub |
|---|---|---|---|---|
| `PLC/Heartbeat/Plc` | UInt32 | | +1 every second while the PLC runs (wraps at 2^32) | R |
| `PLC/Heartbeat/Mes` | UInt32, **writable** | | Fuuz writes any increasing value; resets the watchdog | — |
| `PLC/Link/MesOnline` | Boolean | | false once the watchdog expires | R |
| `PackML/State` | Int32 | | PackML state number (§4) | R |
| `PackML/StateName` | String | | e.g. `Execute`, `Held`, `Suspended` | R |
| `PackML/Mode` | Int32 | | 1 Production, 2 Maintenance, 3 Manual | R |
| `Job/JobId` | String | | work order of the downloaded job ('' = none) | R |
| `Job/ProfileCode` | String | | profile the job needs (= product code) | R |
| `Job/RequiredRollSetId` | String | | roll set the job needs | R |
| `Job/CutListChecksum` | String | | checksum the PLC computed over the cut list it holds (§5) | R |
| `Job/CutListLines` / `Job/CutListPieces` | UInt32 | pcs | size of the held cut list | R |
| `Job/PiecesDone` | UInt32 | pcs | good pieces against this job (resets on download) | R |
| `Job/LengthDoneM` / `Job/WeightDoneKg` | Double | m / kg | produced against this job | R |
| `Tooling/RollSetId` | String | | **installed roll set, read by the RFID / tooling sensor** ('' while changing) | R |
| `Tooling/RollSetMatch` | Boolean | | `RollSetId = RequiredRollSetId` (PLC's own view) | R |
| `Control/Permissive` | Boolean | | permissive held by the PLC | R |
| `Control/PermissiveReason` | String | | why it is false (`NO_JOB`, `CHECKSUM`, `ROLLSET`, `NO_COIL`, `REVOKED`, `PAUSED`, `WATCHDOG`, `ESTOP`, `FAULT`, …) | R |
| `Control/StartReady` | Boolean | | permissive and no stop condition: the start button would work | R |
| `Control/PauseRequest` | Boolean | | a Fuuz pause request is pending or held | R |
| `Control/PauseState` | String | | `None`, `Requested`, `Pausing`, `Paused` | R |
| `Control/EStop` | Boolean | | e-stop pressed (sim: control API) | R |
| `Panel/LengthSetpointM` | Double | m | current panel length (= existing `CutLengthSetpoint`) | R |
| `Panel/LengthActualM` | Double | m | measured length of the last cut panel | 5m |
| `Bundle/Seq` | UInt32 | | bundle number on this job (1, 2, …) | R |
| `Bundle/Pieces` / `Bundle/Target` | UInt32 | pcs | pieces in the open bundle / pieces per bundle | R |
| `Bundle/WeightKg` / `Bundle/LengthM` | Double | kg / m | of the open bundle | R |
| `Bundle/Full` | Boolean | | the bundle reached its target and is waiting for Fuuz | R |
| `Coil/LotNumber` | String | | coil id read back (= `Status/UowId`) | R |
| `Coil/MaterialCode` / `Coil/Grade` / `Coil/Coating` / `Coil/Colour` | String | | coil identity read back from the mounted coil | R |
| `Coil/GaugeMm` / `Coil/WidthMm` | Double | mm | | R |
| `Tag/PrinterStatus` | String | | `Ready`, `Printing`, `OutOfLabels`, `Fault` | R |
| `Tag/LastTagId` / `Tag/LastBundleSeq` | String / UInt32 | | the last tag the line printer confirmed | R |
| `Tag/PrintedAck` | Boolean | | true from tag confirmation until the next bundle opens | R |

Existing nodes stay as they are: the `Status/*` nodes, `PLC/Facts/*`, `PLC/Cmd/*`, `LineSpeed`, `CoilLengthRemaining`,
`CoilLengthRun`, `CutLengthSetpoint`, `LubeFlow`, and the module signals. **The live production numbers the HMI shows**
(panels, length, weight, scrap, speed, state, phase) are `Job/*`, `Status/GoodCount` and `Status/ScrapCount`,
`Status/Speed`, `PackML/*` and `Control/PauseState`.

### 2.1 Equipment telemetry (new modules, machine-first codes per namespace.md)

| Module (EquipmentModule) | Archetype | Signals |
|---|---|---|
| `RF01-PAYOFF` (decoiler, existing) | coilPayoff | existing |
| `RF01-ENTRY` (existing) | stripEntryGuide | existing |
| `RF01-STANDS` (existing) | rollFormingStands | existing: `DriveMotorCurrent`, `DriveTorque` and the gearbox signals |
| `RF01-SHEAR` (existing) | cutoffShear | existing |
| `RF01-HPU` (existing) | hydraulicPowerUnit | existing |
| **`RF01-RUNOUT`** | **runoutStacker** (new) | `ConveyorSpeed` m/min, `StackCount` pcs, `StackHeightMm`, `StackWeightKg`, `DropGateCycles` |
| **`RF01-BUNDLER`** | **bundler** (new) | `StrapCycles`, `StrapTensionN`, `StrapFeedFault` (Boolean), `CycleTimeSec` |
| **`RF01-TAGPRINTER`** | **tagPrinter** (new) | `LabelsRemaining`, `PrintheadTempC`, `RibbonRemainingPct`, `Status` (the same value as `Tag/PrinterStatus`) |

Telemetry goes on the 5-minute stream, as for every other module (`push: "5m"`). Failure modes:
- the bundler strap feed (minor stop `STRAP_FEED`);
- the printer out of labels (`Tag/PrinterStatus = OutOfLabels`; Fuuz cannot confirm a tag, so the bundle stays full and
  the line blocks).

## 3. Commands (all through `PLC/Cmd/Request`, `RF01` must be `mesDriven`)

| type | payload | PLC behaviour | Refused (`Failed`, message names the reason) when |
|---|---|---|---|
| **`DownloadJob`** | `{jobId, productionExecutionCode?, profileCode, requiredRollSetId, units:"metric"\|"us", cutList:[{sequence, lengthMm, quantity}], bundle:{piecesPerBundle, maxWeightKg?}, checksum}` | Stores the job, computes §5 over what it received, sets the `Job/*` nodes, then emits **`JobDownloaded`**. The **Ack message carries the PLC's checksum**. Any previous permissive is cleared. | a job is running (permissive true and pieces in progress); **checksum mismatch** (the PLC keeps nothing); empty cut list; lengthMm outside the machine range (2,400-9,000 mm on RF01); quantity < 1 |
| **`GrantPermissive`** | `{jobId, checksum}` | `Control/Permissive = true`, then emits **`PermissiveChanged`** | jobId or checksum ≠ the held job; no coil mounted; `RollSetId ≠ RequiredRollSetId`; `Bundle/Full`; e-stop; an active fault; the PLC is paused and not yet `Paused` |
| **`RevokePermissive`** | `{reason}` | permissive false; a running line decelerates to stop (`PERMISSIVE_REVOKED`) | — (always Ack) |
| **`RequestPause`** | `{reason: "QualityCheck"\|…, triggerRef?}` | `PauseState` goes `Requested`, then `Pausing` (controlled deceleration, finishing the current panel), then **`Paused`**. Each step emits `PauseStateChanged`. On `Paused`, the permissive clears (`PAUSED`). | no job; already pausing or paused |
| **`ReleasePause`** | `{}` | `PauseState = None`. The line stays stopped until a **new `GrantPermissive`** and a start. | not paused |
| **`ConfirmBundle`** | `{bundleSeq, tagId, pieces, weightKg}` | Fuuz recorded the bundle and printed its tag. The PLC checks `bundleSeq = Bundle/Seq` and that `pieces` matches, then sets `Tag/LastTagId`, `Tag/LastBundleSeq` and `Tag/PrintedAck`, resets the open-bundle counters, increments `Bundle/Seq`, clears `Bundle/Full` and emits **`BundleCleared`**. A line blocked on the full bundle may restart (start button). | not full; wrong bundleSeq; pieces mismatch; printer status `Fault` |
| **`Heartbeat`** | `{}` | resets the watchdog (the same effect as writing `PLC/Heartbeat/Mes`) | — |
| existing `CoilOn` / `CoilOff` / `SelectTooling` / `CompleteJob` / `Pause` / `Resume` | as plc-interface.md | `CoilOn` **must** carry `grade`, `coating` and `colour` on roofing lines (read back on `Coil/*`). `SelectTooling` changes the roll set: `RollSetId` becomes '' during the changeover, then the new id (§3.1). `CompleteJob` clears the job and the permissive. | as before |

`LoadJob` and `LoadCutLine` stay valid for non-roofing lines. **On a roofing line they are refused** with
"use DownloadJob", so no job can reach the line without a checksum.

### 3.1 Roll sets (tooling proof)
- Each tooling code has physical roll sets with ids `RS-<toolingCode>-<nn>`, e.g. `RS-T-CORR-01`.
- `SelectTooling {toolingCode, rollSetId?}` installs the given set, or the first one. The sensor value appears only after
  the changeover time.
- **Fuuz matches `RollSetId` to the profile's roll set itself.** `Tooling/RollSetMatch` is the PLC's own view; Fuuz never
  relies on it.
- Control API `POST /nodes/RF01/rollset {rollSetId}` simulates a wrong set being installed. This is the negative test:
  no permissive.

### 3.2 Bundle full
- At `Bundle/Pieces = Bundle/Target`, or when the weight would exceed `maxWeightKg` with the next panel, the PLC sets
  `Bundle/Full` and emits **`BundleFull`** `{jobId, bundleSeq, pieces, lengthM, weightKg, cutLineSeqs}`.
- The line finishes the panel in the shear and then **blocks** (`Blocked`, reason `BUNDLE_FULL`, PackML `Suspended`)
  until `ConfirmBundle`.
- The PLC never resets the counter by itself.
- If Fuuz is offline, the operator uses manual mode (§7).

### 3.3 Quality-check pause
- Fuuz decides the trigger: first piece, every N pieces or feet, coil change, colour change (B's configuration).
- The PLC only executes `RequestPause` and reports the state.
- PackML: `Holding`, then `Held`. Resuming takes `ReleasePause` + `GrantPermissive` + start.

## 4. PackML mapping (sim state to PackML)

| Sim state / condition | PackML/StateName (number) |
|---|---|
| no job, Idle | Stopped (2) |
| job held, permissive false or waiting for start | Idle (4) |
| Starting (thread, accel) | Starting (3) |
| Running, Slow | Execute (6) |
| Pausing | Holding (10) |
| Paused | Held (11) |
| Starved, Blocked (incl. BUNDLE_FULL) | Suspended (5) |
| Fault | Aborted (9) |
| E-stop | Aborted (9) (`Control/EStop`) |
| Changeover, Maintenance | Stopped (2), PackML/Mode = 2 Maintenance |
| job complete, before the next download | Complete (17) |

## 5. Cut-list checksum (computed identically by the PLC and by a Fuuz flow)

```
canonical = jobId & "|" & profileCode & "|" & requiredRollSetId & "|" &
            join( cutList sorted by sequence, each as sequence & ":" & lengthMm & ":" & quantity , ";" )
checksum  = sha256(canonical) as BASE64
```

- **Integers only** (`lengthMm`, `quantity`, `sequence`), so float formatting cannot differ.
- **Base64, because the platform `$hash("sha256", s)` returns base64.** A Fuuz flow therefore computes:

  ```
  $hash("sha256", jobId & "|" & profileCode & "|" & rollSet & "|" & $join($map($sort(cutList, function($a,$b){$a.sequence > $b.sequence}), function($l){ $string($l.sequence) & ":" & $string($l.lengthMm) & ":" & $string($l.quantity) }), ";"))
  ```

  The sim computes `createHash('sha256').update(canonical, 'utf8').digest('base64')`.
- Test vector:
  - jobId `TEST-WO-RF-0001`, profile `CORR-042-ZN`, roll set `RS-T-CORR-01`;
  - cut list `[{1, 6000, 20}, {2, 4500, 12}]`;
  - canonical `TEST-WO-RF-0001|CORR-042-ZN|RS-T-CORR-01|1:6000:20;2:4500:12`;
  - checksum **`TQGLxj+eBE2OdovP9IEFJS617RIHR8dGfHnTCJkiCv0=`**.
  - Verified 2026-10-07: the JSONata expression above (JSONata 2.1.1, the platform version; `$hash` = sha256 base64,
    the platform's measured output form) and node:crypto give the same value, with the cut list given out of order.
    It still needs one live `$hash` check in a Fuuz flow before C builds on it.

## 6. Control API additions (sim only, the "machine side")

| Call | Simulates |
|---|---|
| `POST /nodes/RF01/start` | the operator's start button. Refused unless `Control/StartReady`. |
| `POST /nodes/RF01/estop {active}` | the e-stop |
| `POST /nodes/RF01/rollset {rollSetId}` | a different roll set installed (wrong-tooling test) |
| `POST /nodes/RF01/printer {status}` | printer out of labels or faulted |
| `POST /nodes/RF01/autostart {enabled}` | the "operator" presses start a few seconds after every permissive, for unattended demos (default **on** in autoMes, **off** otherwise) |

## 7. PLC offline: manual mode and reconciliation (the PLC side)

- **When the watchdog expires:**
  - `PLC/Link/MesOnline = false`, and the permissive clears;
  - the line finishes the current panel and stops;
  - the HMI shows offline (it sees the gateway and data age).
- **Manual mode:**
  - Control API `POST /nodes/RF01/manual {enabled}` simulates the key switch: PackML/Mode 3.
  - The line runs on the operator's start without a permissive.
  - The PLC **still counts everything**, and keeps emitting `Count`, `BundleFull` and `ManualRun` facts
    `{from, to, pieces, lengthM, weightKg}` into the ring and QuestDB.
- **When the link returns:**
  - store-and-forward drains the ring;
  - Fuuz reconciles its manual entries against `Job/PiecesDone` and the facts (dedupe on fact id, as today);
  - the manual-mode switch goes back and Fuuz re-grants the permissive.

## 8. New facts (into the ring; the ingest routes them, the HMI shows them)

| type | payload |
|---|---|
| `JobDownloaded` | `{jobId, checksum, lines, pieces, profileCode, requiredRollSetId}` |
| `PermissiveChanged` | `{granted, reason, jobId}` |
| `PauseStateChanged` | `{state, reason}` |
| `BundleFull` | `{jobId, bundleSeq, pieces, lengthM, weightKg, cutLineSeqs}` |
| `BundleCleared` | `{jobId, bundleSeq, tagId}` |
| `RollSetChanged` | `{rollSetId, toolingCode}` (alongside `ToolingChanged`) |
| `ManualRun` | `{from, to, pieces, lengthM, weightKg}` |
| `EStop` | `{active}` |

- Budget: these add at most about 6 facts per bundle. That is well inside 30 per sim-minute.
- The heartbeat is a node, not a fact (it would flood the ring).

## 9. Open points for B and Craig

1. **Timeouts:** the defaults are command ack 5 s, pause-to-Paused 60 s, and watchdog 30 s. B confirms them.
2. **The units flag:** the PLC holds metric. `units` only says what the HMI shows. The line is configurable per line
   (Craig), so the PLC never converts.
3. **Who prints the tag:**
   - The HMI prints through Label Designer, to the line printer via the gateway (`devicePrintDocument`), and then sends
     `ConfirmBundle`.
   - The printer telemetry is simulated.
   - A real printer's own "printed" signal would replace `ConfirmBundle`'s trust in Fuuz.
4. **Restart after the bundle block:** does it need a start press (current proposal), or is it automatic?
