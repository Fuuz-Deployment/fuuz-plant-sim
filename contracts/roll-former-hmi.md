# Roll Former HMI: the RF01 roofing PLC (plc-interface v1.4)

- **Authority.** B's Roll Former HMI spec is the authority for points, commands, facts, state codes and the checksum: HMI-SPEC §1.2-§5 and §12.4 (`modules/coilProcessing/design/roll-former-hmi/HMI-SPEC.md`, branch `cmms/b-reliability`, 4add42b98).
- **What this file adds.** It records what the sim PLC implements (`sim/src/roofing.mjs`), and the 10 interpretation points B and C need to confirm (§7).
- **Supersedes** A's first draft (95a1fa18f): its own point names, a sha256 checksum, and a watchdog that dropped the permissive at once.
- **Base contract** (`plc-interface.md`):
  - one atomic JSON command node, `PLC/Cmd/Request` = `{seq, code, type, payload}`;
  - a repeat seq is ignored;
  - every command is answered in `PLC/Cmd/LastSeq` / `LastResult` and by a `CommandAck` / `CommandFailed` fact;
  - facts travel in the 64-fact ring with store-and-forward.
- **Enabled by** `plc.roofing` on a WorkUnit (RF01 in `profiles/steel-processing`). Defaults are `ROOFING_DEFAULTS` in `contracts/lib/resolve.mjs`.

## 1. Points (HMI-SPEC §3.1, exactly)

Prefix `ns=1;s=ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/`.

**Subscription class `R`** (new):
- what it is: real time, store-and-forward on, one `createDeviceSubscription` each;
- update frequency: the point's sample rate (1 s; `Coil/GaugeMm` 5 s);
- `tools/fuuz-connect.mjs` builds these rows.

| Point | Type | Notes |
|---|---|---|
| `Roof/ProfileCode` | String | the downloaded job's profile; otherwise the product the line is set up for |
| `Tooling/RollSetId` | String | the installed roll set. It is the mesIsa95 `CoilLineTooling.code` (`T-CORR`, spare `T-CORR-2`). It is '' while a SelectTooling changeover swaps the sets, or when the tag is unreadable (scenario) |
| `Roof/PanelLengthSp` / `Roof/PanelLengthAct` | Double, mm | setpoint = cut length × 1000; actual = the shear's measured `CutLength` of the last panel |
| `Bundle/Number`, `Bundle/Pieces` | UInt32 | the bundle number restarts at 1 per job |
| `Bundle/Full` | Boolean | latched; cleared only by BundleAck (or the machine-panel reset when offline) |
| `Bundle/WeightKg` | Double, kg | pieces × length × the coil's kg/m |
| `Coil/Id`, `Coil/ColorCode`, `Coil/Coating` | String | the tag read at the decoiler: lot number, the material's `colourCode` / `coatingClass` |
| `Coil/GaugeMm` | Double, mm | thickness sensor: the coil's thickness ± 0.003 mm |
| `Tag/PrintedSeq` | UInt32 | the last bundle number confirmed printed. It restarts per job |
| `Permissive/Granted` | Boolean | |
| `Permissive/Seq` | UInt32 | the command seq of the grant / revoke in force. A drop the PLC makes itself (download, e-stop, watchdog, job complete) keeps the seq |
| `Permissive/LimitRemaining` | Int32 | −1 = no limit. Counts **good** panels (§7.1) |
| `Pause/Requested`, `Pause/State` | Boolean, Int32 | 0 None, 1 Requested, 2 Holding, 3 Paused, 4 ResumeRequested |
| `Job/Id`, `Job/Checksum` | String, UInt32 | the checksum the PLC computed from what it received (§3) |
| `Status/PackState`, `Status/PackMode` | Int32 | codes from HMI-SPEC §1.2 (§4); modes 1 Production, 2 Maintenance, 3 Manual |
| `PLC/Heartbeat` | UInt32 | +1 per **wall-clock** second (the live sim uses `Date.now`; headless runs use sim time) |
| `PLC/Cmd/MesWatchdog` | UInt32, **writable** | Fuuz writes any changing value. It is not subscribed (`subscription: none`) |

**Telemetry**, on subscription class `A` (1 s, no store-and-forward), as HMI-SPEC §3.1 and §10:

| Module | Signals |
|---|---|
| `RF01-STACKER` (runoutStacker) | `TableSpeed`, `PiecesOnTable`, `StackerState` (0 Idle, 1 Stacking, 2 Full, 3 Fault), `DropCount` |
| `RF01-BUNDLER` (bundler) | `BundlerState` (0 Idle, 1 Strapping, 2 Done, 3 Fault), `StrapCount`, `ScaleKg` |
| `RF01-TAGPRN` (tagPrinter) | `PrinterStatus` (0 Ready, 1 Printing, 2 OutOfLabels, 3 RibbonOut, 4 Fault, 5 Offline), `LabelsRemaining`, `LastPrintSeq` |

The existing RF01 modules (PAYOFF, ENTRY, PUNCH, STANDS, SHEAR, PROFILE, HPU) are unchanged. Module expressions read the roofing state through the new root `roof.*`.

## 2. Commands (HMI-SPEC §3.2), as implemented

Every NACK carries `reasonCode`, in `LastResult` and in the `CommandFailed` fact. The status word stays `Failed`; 328 maps it to `Rejected` (§7.8).

| type | payload | ACK effect | NACK `reasonCode` |
|---|---|---|---|
| `DownloadJob` | `{workOrderNumber, profileCode, checksum?, lines:[{sequence, lengthMm, quantity}], bundle:{pieces?, maxKg?}, coil?}` | stores the job; `Job/Id` and `Job/Checksum` are set; the permissive drops; the PLC job context is set (as LoadJob: `Status/JobId`, jobStart); `JobLoaded` fact. The ACK message gives the PLC checksum and whether it matches the sent one | `NOT_IN_PRODUCTION_MODE`, **`WATCHDOG_LOST`** (D6), `BAD_PAYLOAD` (missing fields, non-integer or duplicate values, a length outside 300-15000 mm, a bad bundle rule), `TOO_MANY_LINES` (> 64), `PROFILE_UNKNOWN` (not in the line's profile library = the RF01 products), `JOB_ACTIVE` (another uncompleted job, or this job while a cut line runs) |
| `PermissiveGrant` | `{workOrderNumber, checksum, limitPieces}` | `Granted` true, `Seq` = seq, `LimitRemaining` = limit; `PermissiveChanged` fact | `NOT_IN_PRODUCTION_MODE`, `FAULT_ACTIVE` (e-stop or Fault), `JOB_MISMATCH` (job or checksum ≠ held), `PAUSE_ACTIVE` (Requested / Holding / Paused), `BUNDLE_FULL`, `BAD_PAYLOAD` (limit not −1 or ≥ 1) |
| `PermissiveRevoke` | `{reason}` | `Granted` false. A cutting line goes Holding → Held (`PERMISSIVE_REVOKED`), never an abort | never refused |
| `PauseRequest` | `{reason: QualityCheck \| Operator \| Smartcut, checkCode?, atPieces?}` | `Pause/State` 1. It holds at the next cut, or at `atPieces` (§7.2): 2 Holding, then 3 Paused together with PackState Held | `NOT_RUNNING`. A repeat is answered with an ACK: `ALREADY_STOPPED` when Paused, "pause already …" otherwise |
| `PauseRelease` | `{checkCode?}` | `Pause/State` 4, then 0 at Execute, or at once when nothing is left to resume (the cut line ended at the pause panel) | `NOT_PAUSED` |
| `BundleAck` | `{bundleNumber, bundleCode?, pieces?}` | `Bundle/Full` false, `Pieces` 0, `Number` + 1; the bundler straps (`StrapCount` + 1); a line blocked on the full bundle restarts by itself | `NOT_FULL`, `BUNDLE_MISMATCH` (number) |
| `TagPrintedAck` | `{bundleNumber, bundleCode?}` | `Tag/PrintedSeq` = n; printer labels − 1; `TagPrinted` fact | `BUNDLE_MISMATCH` (not the full or the just-released bundle) |
| `LoadCutLine` (existing) | as before | — | **added** `CUTLINE_MISMATCH` when the job was downloaded and the line is not one of its lines (sequence, ± 1 mm, quantity) |
| `CompleteJob` (existing) | as before | also: the permissive drops (`JOB_COMPLETE`), the pause clears, PackState Complete (16) until the next download | as before |
| `CoilOn` (existing) | as before | also: a `CoilRead` fact | as before |

`LoadJob` stays valid. With a downloaded job of the same work order it answers "already loaded" (HMI-SPEC D1: 317 skips it).

## 3. Cut-list checksum (HMI-SPEC §2 group 1)

- **Algorithm:** FNV-1a 32-bit over the UTF-8 string `"<workOrderNumber>|<profileCode>|"` + the lines in numeric sequence order, as `sequence:lengthMm:quantity` joined with `;`. It is shown as `0x` + 8 hex digits.
- **Accepted `checksum` forms:** a number, `"0x…"`, or a decimal string.
- **Shared vectors:** `contracts/fixtures/rollFormer-checksum.json`, with 6 cases plus the published FNV-1a reference values. The sim tests pass all of them; C's `_logic.mjs` must pass the same file.

## 4. PackState (HMI-SPEC §1.2 codes)

| Condition (first that applies) | PackState |
|---|---|
| e-stop pressed, or Fault | 8 Aborted |
| PackMode Maintenance, Changeover, Maintenance, PlannedDown | 1 Stopped |
| a hold over the running line (bundle full, pause, limit reached, revoke, operator stop): for `holdDecelMs` (3 s), then held | 9 Holding, then 10 Held |
| Running / Slow: for `unholdMs` (3 s) after a hold cleared, then producing | 11 Unholding, then 5 Execute |
| Starting (threading) | 2 Starting |
| Starved / Blocked while started (no cut line loaded, waiting for coil) | 4 Suspended |
| job completed | 16 Complete |
| a job is held, not running (no permissive, or waiting for the start button) | 3 Idle |
| no job | 1 Stopped |

- **PackMode:**
  - 3 Manual in autonomous mode, or with the manual key switch;
  - 2 Maintenance with the maintenance key;
  - 1 Production otherwise.
- **The OEE state stays separate:** `Status/State` and `Reason` keep their OEE meaning. The reasons are `NO_PERMISSIVE`, `WAIT_START`, `FIRST_ARTICLE`, `QC_PAUSE`, `PERMISSIVE_REVOKED`, `OPERATOR_STOP`, `BUNDLE_FULL` (Blocked) and `ESTOP` (Fault).

## 5. Watchdog and heartbeat (HMI-SPEC §3.4, D6)

- **Fuuz is gone** when `PLC/Cmd/MesWatchdog` has not changed for `watchdogSec` (30 s), measured on the wall clock. It never having been written counts as gone.
- **While Fuuz is gone:**
  - `DownloadJob` is refused (`WATCHDOG_LOST`);
  - **a running cut line runs on**;
  - the permissive drops (`PermissiveChanged`, reason `WATCHDOG`) at the end of that cut line, or once the line is Held.
- **The PLC never stops a running line because Fuuz went quiet.** The OPC UA write of a non-number is refused (`BadTypeMismatch`).

## 6. Facts (HMI-SPEC §3.5) and the machine side

**Facts:**

| Fact | Payload |
|---|---|
| `JobLoaded` | `{workOrderNumber, checksum, checksumHex, profileCode}` |
| `BundleFull` | `{bundleNumber, pieces, lengthM, weightKg, workOrderNumber, cutLineSeqs}` |
| `TagPrinted` | `{bundleNumber, bundleCode}` |
| `PermissiveChanged` | `{granted, seq, limitRemaining, reason?}`. `reason` is set on drops and `LIMIT_REACHED` |
| `PauseStateChanged` | `{state, stateName, checkCode, reason}` |
| `CoilRead` | `{coilId, colorCode, coating, gaugeMm}` |
| `ToolingChanged` | as before; the roll-set scenario emits it too |
| `CommandAck` / `CommandFailed` | `+ reasonCode` |

- **Rate:** an 8-hour autoMes run averages about 3 facts per sim-minute on RF01, within the 30-per-minute budget.
- **Autonomous mode** (no Fuuz): bundles fill and clear by themselves (`BundleFull`, then strapping), and no permissive is needed.

**Control API `POST /machines/RF01/roof {action, value}`**, the machine side Fuuz never controls:

| action | Simulates |
|---|---|
| `start` | the start button; it does nothing without the permissive (Production mode) |
| `stop` | the stop button (controlled) |
| `estop` `{value: true \| false}` | the e-stop |
| `reset` | reset after an e-stop |
| `rollset` `{value: id \| ""}` | a roll set installed, with a ToolingChanged fact; `""` = the tag is unreadable |
| `coilTag` `{value: id \| null}` | a wrong coil tag read |
| `printer` `{value: OutOfLabels \| RibbonOut \| Fault \| Offline \| Ready}` | printer states |
| `manual` / `maintenance` `{value}` | the key switches |
| `autostart` `{value}` | the simulated operator presses start 5 s after a grant. It is on with autoMes |
| `bundleReset` | the machine-panel bundle reset used offline (HMI-SPEC §4.2) |

**autoMes** (headless Fuuz stand-in, `roofing.mjs autoMes`):
- it writes the watchdog every 5 s;
- for each job it sends DownloadJob → CoilOn → PermissiveGrant (limit 1) → LoadCutLine → (first article) PermissiveGrant −1;
- it raises a QC PauseRequest every 30 panels, then PauseRelease;
- at a full bundle it sends TagPrintedAck → BundleAck;
- it finishes with CompleteJob.

## 7. Interpretation points (A's reading of HMI-SPEC; B and C please confirm or correct)

1. **`LimitRemaining` counts good panels.** RF01's startup scrap panel (the threading head) does not use the first-article permissive, so the line holds after the first *good* panel.
2. **`atPieces`** is the job's good-panel count at which to pause (absolute, not "N more").
3. **Held → Unholding → Execute happens without a new start press** once the cause is gone and the permissive is held: after a re-grant (following a revoke or the limit), a PauseRelease, or a BundleAck. Only Idle → Starting needs the start button.
4. **DownloadJob does not NACK a checksum difference.** The PLC stores what it received, publishes its own checksum, and says in the ACK message whether it matches. Fuuz decides (303 `CUTLIST_CHECKSUM_MISMATCH`), as HMI-SPEC §2 intends.
5. **Re-downloading the same work order** while no cut line runs replaces its lines and keeps the bundle numbering. A different work order while a job is uncompleted gets `JOB_ACTIVE`.
6. **`TagPrintedAck`** is accepted for the full bundle or the one just released, so the tag can print before or after BundleAck.
7. **A PLC-made permissive drop** (download, e-stop, watchdog, job complete, key switch) keeps `Permissive/Seq`. Only grant and revoke commands set it.
8. **The NACK status word stays `Failed`** in LastResult and the fact. The 328 extension maps `Failed` + `reasonCode` to `Rejected` (HMI-SPEC §3.3).
9. **A watchdog that was never written counts as lost.** The first DownloadJob after a sim start therefore needs one watchdog write first.
10. **Pause and bundle holds act at the panel boundary.** The panel in the shear is always finished: "the next cut".

## 8. Gateway (A; tenant writes need Craig)

- **New subscriptions:** 33 on RF01, made with `node tools/fuuz-connect.mjs --from-profile steel-processing --only RF01`:
  - 23 roofing points of class `R`, with store-and-forward;
  - 10 telemetry points of class `A`.

  They are created, never upserted, and each topic is checked in the create response.
- **Order:** rebuild the PC sim image **first**, so the nodes exist. A subscription to a node the running sim does not serve only reports BadNodeIdUnknown.
- **D2 (how Fuuz writes `PLC/Cmd/Request` and `PLC/Cmd/MesWatchdog`):** a device function or the OPC UA write node. It is the live check L-RF-1, still open.
- **Equipment:** 10 EquipmentModule rows under RF01 (the 7 existing sim modules, which mesIsa95 does not have yet, plus STACKER, BUNDLER and TAGPRN). The Edge Data Explorer already groups module points under the unit, so the rows are for module-level mapping (HMI-SPEC §10) and CMMS meters.
