# PLC interface: the contract with the Coil Processing module

The simulator plays the PLC for a coil line in the mesIsa95 app (isa95-pure-mes, module
`coilProcessing`). The module already designs **Online** lines:
- `CoilLineConfiguration.interfaceModeId = Online`, `deviceId` = a gateway device,
  `commandTemplates` = commandType → JSONata over the payload;
- `coilCommandDispatch` sends commands to the gateway device function;
- PLC facts come back through `coilLineRouter`.

This file fixes both directions so the sim (agent A/E), the cloud ingest flow (agent G) and the
Phase F coil-module changes are built against the same thing.

The mailboxes are on every WorkUnit with `plc.facts` (facts) or `plc.commands` (commands); see
namespace.md. They are generic: any plant type can emit facts. Only MES-driven machines take
commands.

## Commands: MES → PLC

**One writable node, one atomic write.** `PLC/Cmd/Request` (String) holds one JSON object:

```json
{ "seq": 42, "code": "CMD-000917", "type": "LoadCutLine",
  "payload": { "workOrderNumber": "TEST-WO-2101", "sequence": 1, "lengthM": 3.6, "quantity": 120 } }
```

- `seq` is a whole number from 1 to 4294967295 (`LastSeq` is a UInt32 that starts at 0), strictly increasing per
  WorkUnit; the writer owns it. Any other `seq` is refused (BadInvalidArgument) and not processed. The sim processes a request when
  `seq > PLC/Cmd/LastSeq` and **ignores a repeat** (same or lower seq) with a line in its
  log. A gateway retry is therefore harmless.
- The sim answers by setting `PLC/Cmd/LastSeq` = seq and `PLC/Cmd/LastResult` =
  `{"seq","code","status":"Acknowledged"|"Failed","message"}`, **and** by emitting a `CommandAck` or
  `CommandFailed` fact (below). The fact is the path that reaches the MES (router 328).
- Why one JSON node rather than one node per field: `opcuaWrite` of several nodes is not atomic,
  and a PLC that reads a half-written command (new type, old payload) is a real-world bug class.

| type | payload | Sim behaviour | Refused (`Failed`) when |
|---|---|---|---|
| `SelectTooling` | `{toolingCode}` | changeover state for changeoverMin, then the tooling is set and a `ToolingChanged` fact is emitted | a coil is mounted |
| `CoilOn` | `{lotNumber, materialCode, weightKg, thicknessMm, widthMm, lengthM?}` | setup/thread with this coil as the unit of work | a coil is already mounted, a weight or size is not above 0, or `mults` is not 1 to 64 on a strip line |
| `CoilOff` | `{}` | tails out, `uowEnd`, emits `CoilEnd` | a job is running |
| `LoadJob` | `{workOrderNumber, productCode, productionExecutionCode?}` | job context set, `jobStart` | another job is loaded |
| `LoadCutLine` | `{workOrderNumber, sequence, lengthM, quantity}` | runs pieces of lengthM until quantity, posting `Count` facts, then `CutLineDone` and waits (Starved) | no job / no coil / wrong job, `quantity` is not a whole number above 0, or `lengthM` is under 0.01 on a strip line |
| `CompleteJob` | `{workOrderNumber}` | `jobEnd`, job context cleared | not the loaded job |
| `Pause` | `{}` | decelerate to stop (Idle, reason Operator) | — |
| `Resume` | `{}` | back to Running | not paused |
| `LoadPackingRun` | `{pieces, pieceLengthM}` | interrupts: runs packing pieces, then waits for `RestoreJob` | `pieces` is not a whole number above 0, or `pieceLengthM` is under 0.01 on a strip line |
| `RestoreJob` | `{workOrderNumber, sequence}` | resumes the interrupted cut line | nothing interrupted |

### Slit runs (v1.2, matching the coil module's §12)
A slitter loads one wide master coil and slits it for **several jobs at once**. That is a slit run
(`CoilSlitRun`) with one lane per job (`CoilSlitLane`). The MES flow is 350 plan → 351 start (sends
`LoadSlitPattern`) → 352 record each slit coil → 353 trim → 354 complete. The PLC side:

| type | payload | Sim behaviour | Refused when |
|---|---|---|---|
| `LoadSlitPattern` | `{runCode, masterWidthMm, usedWidthMm, trimWidthMm, lanes:[{sequence, workOrderNumber, widthMm, coilsAcross}]}` | sets knives: **strands = Σ coilsAcross**, `uow.mults` = strands. It runs the master in drops of `slitting.dropLengthM` and emits a `SlitCoil` fact per strand per drop, a `SlitTrim` fact per drop, and `SlitRunDone` when the master is used up. | no coil mounted; strands > `maxKnives − 1`; usedWidth + 2 × minEdgeTrim > master width; another run active |

Slit facts:

| type | payload | → coilLineRouter |
|---|---|---|
| `SlitCoil` | `{runCode, laneSequence, workOrderNumber, strand, widthMm, lengthM, weightKg, postingKey}` | **352** `coilSlitCoilRecord` (`postingKey` = fact id, `occurredAt`) |
| `SlitTrim` | `{runCode, weightKg, postingKey}` | **353** `coilSlitTrim` |
| `SlitRunDone` | `{runCode, lanes:[{sequence, producedCoils, producedKg}]}` | informational. The operator completes **354** in the Slitter Panel. |

**Count facts during a slit run carry `slitRunCode`.** They keep `Status/GoodCount` reconcilable.
The ingest must **not** route them to 320, because the slit coils are already posted by 352, and
routing both would count production twice.

Drops: a master yields floor(remaining ÷ dropLengthM) drops; the last drop takes the leftover, so
weights sum exactly. Each drop emits strands + 1 facts at once. Defaults: `usedWidthMm` = Σ width ×
coilsAcross, `trimWidthMm` = master − used, `masterWidthMm` = the coil width, `maxKnives` = 16.
`SlitCoil` also carries `good`.

Weights: slit coil kg = master kg/m × (widthMm / masterWidthMm) × lengthM. Trim kg likewise uses
trimWidthMm. `CoilOn` accepts an optional `mults` for a single-job slit (the older path).
**Autonomous** slitters plan their own runs from `slitting.lanesPerRun` and the product catalogue.

Line states the MES drives: a MES-driven line with no cut line loaded is **Starved** (reason
`WAIT_JOB`), not Idle, so starvation shows in OEE.

## Facts: PLC → MES (real time, store-and-forward)

The mailbox is `PLC/Facts/Seq` (UInt32, monotonic, never resets while the plant is active) and
`PLC/Facts/Ring` (String: a JSON array of the **last 64 facts**, oldest first):

```json
[{ "id": "RF02:1187", "seq": 1187, "type": "Count", "occurredAt": "2026-10-04T14:03:11.250Z",
   "workUnit": "RF02",
   "payload": { "workOrderNumber": "TEST-WO-2101", "sequence": 1, "pieces": 10, "pieceLengthM": 3.6,
                "scrapPieces": 0, "postingKey": "RF02:1187" } }]
```

- `id` = `<WorkUnit code>:<seq>` is deterministic and globally unique for the active plant. **The
  consumer dedupes on it.** Store-and-forward publishes a snapshot of the ring every second
  (timer-driven), so the same fact arrives in up to 64 snapshots. Only the first application
  counts.
- `occurredAt` is **source time** (sim time, ms precision, ISO-8601 Z). The MES must record this,
  not its own receive time. That is what makes replay after an outage honest (Phase F coil-module
  change).
- Consumer rule: per WorkUnit, apply facts in `seq` order and skip ids already applied. If the first
  seq in a snapshot is more than (last applied + 1), facts were lost: the ring wrapped. Raise a
  `FactGap` event with the missing range. **It never happens at 1 s publishing unless more than 64
  facts occur in one second.** A gap is a loud error, never silent.
- Every fact is also written to QuestDB `plc_fact` (by the collector locally, or by the edge flow
  in Phase F). That is the reconciliation source.

| type | payload | → coilLineRouter |
|---|---|---|
| `Count` | `{workOrderNumber, sequence, pieces, pieceLengthM, scrapPieces, postingKey}` | **320** `coilProductionCount` (`postingKey` = fact id, `occurredAt`) |
| `Stop` | `{reasonHint, state}` (reasonHint = what the PLC can know: JAM, BREAKDOWN, … or null) | **321** `coilStop` `source: PLC` |
| `Resume` | `{}` | **323** `coilResume` `source: PLC` |
| `ToolingChanged` | `{toolingCode}` | **314** `coilToolingChange` `source: PLC` |
| `CommandAck` / `CommandFailed` | `{commandCode, commandSeq, message}` | **328** `coilCommandAck` |
| `CriticalAlarm` | `{code, severity, text, active, module}` | `OperationalSignal` severity 5 (and an optional Andon breakdown) |
| `CutLineDone` | `{workOrderNumber, sequence, pieces}` | informational. The operator confirms 319 in the panel. |
| `CoilEnd` | `{lotNumber, remainingKg, lengthRunM}` | informational. It pre-fills the coil-off weight. |

**Count batching**: a `Count` fact every `plc.countBatchPieces` pieces or `plc.countBatchSec`
seconds, whichever comes first, plus a final partial batch at `cutLineDone`. **Facts are for
machines the MES tracks production on.**
- **Utilities** (compressors, meters, HVAC, dust collectors, HPU stations) set **`plc.facts:
  false`**. Their data is analysis, so it goes through the 5-minute stream only.
- `continuousFlow` machines that keep facts set `countBatchPieces` to a lot-sized number.
- Budget: **≤ 30 facts per sim-minute per WorkUnit**, so the 64-fact ring holds at least 2 s of
  wall time at the maximum time factor of 60x with 1 s publishing. The validator warns above it. The sum of
`pieces` over Count facts must equal `Status/GoodCount` growth. The integration test checks this.

**Autonomous machines** emit the same facts (Stop/Resume/Count/CriticalAlarm) with
`workOrderNumber: null`, which is useful for non-coil plant types. The ingest flow routes those to
core `EquipmentStateHistory`/production posting rather than to coilLineRouter (Phase F).

## Changes needed in the coil module (Phase F, with approval)
1. 320, 321 and 323 accept **`occurredAt`** and write it as the event time (EquipmentStateHistory
   start/end, posting time).
2. 321 and 323 accept an idempotency key (fact id). A repeated key is a success with no write. 320
   already has `postingKey`.
3. RF01, RF02 and CTL01: `interfaceModeId: Online`, `deviceId: plantSimOpcua`, and `commandTemplates`
   rendering each command type into the `PLC/Cmd/Request` JSON above. The `seq` comes from a module
   sequence per line.
4. A cloud flow `psPlcFactIngest` (DeviceSubscription B → dedupe → route) lives in a new module, not
   inside coilProcessing, and calls the router with `executeFlow`.
5. The ingest keeps a **per-WorkUnit cursor**: last applied fact seq, applied-at time, gap count.
   It is stored in the new module (e.g. `EdgeFactCursor`) and readable through a small status flow.
   That cursor is how the dedupe skips replays. It is also the "Fuuz confirmed seq" the console's
   Link & buffer tab subtracts from the sim's `factsSeq` to show the real store-and-forward backlog
   during the WAN-cut demo.

## v1.4: roofing lines (Roll Former HMI)
A WorkUnit with `plc.roofing` (RF01) adds the job download with a cut-list checksum, the run permissive, Fuuz pause
requests, the bundle latch, tooling and coil read-back, PackState / PackMode, the heartbeat and the Fuuz watchdog. Every
NACK now also carries `reasonCode` (LastResult and the CommandFailed fact). The contract is
[roll-former-hmi.md](roll-former-hmi.md) (B's HMI-SPEC is the authority).
