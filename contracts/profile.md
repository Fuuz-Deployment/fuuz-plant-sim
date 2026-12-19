# Profile semantics

Machine-checked by `archetype.schema.json`, `profile.schema.json`, `binding.schema.json` and
`validate.mjs`. This file says what the fields **mean**, so the engine (agent A) and the profile
authors (agents D and E) agree on behaviour, not just on shape.

```
profiles/_archetypes/<id>.json    reusable machine (WorkUnit) and module (EquipmentModule) types
profiles/<plantType>/profile.json one plant type: tree, process models, unit of work, catalogue, sizes
hierarchy/bindings/<plantType>.json  node key → MES Equipment code (existing | proposed)
```

`node contracts/validate.mjs` must pass before anything is merged. The fixture in
`contracts/fixtures/` is the smallest complete example.

## Tree and levels
- Top-level nodes sit under the bound **Site**, so they are normally `Area`.
- Levels are the app's `EquipmentLevel` ids.
- A **machine** (`node.machine`) lives at `WorkUnit` / `Unit` / `ProductionUnit`. It owns the state
  machine, the process model, the unit of work and the PLC mailboxes.
- A **module** (`node.module`) lives at `EquipmentModule` / `ControlModule` **under a machine**. It is
  only a group of signals and failure modes. It shares its machine's state, speed and unit of work.
- Other levels (`ProductionLine`, `WorkCell`, `StorageUnit`, …) are folders in the namespace. A
  `ProductionLine`/`ProcessCell` can couple its machines with `line.sequence` and `line.buffers`
  (the upstream fault → downstream starved behaviour).
- `sizes.S/M/L.include`: the listed node keys, plus their ancestors and all their descendants.
  Use `"*"` for everything. **S should be small** (it is the first gateway test).

## Expression context
Any numeric field may be an expression (`contracts/lib/expr.mjs`). Each signal, effect and process
field is evaluated in its machine's (or module's) context:

| Name | Meaning |
|---|---|
| `speed` | machine speed in process units: m/min (strip), cycles/min (cyclic), rate/min (flow). 0 when not producing. |
| `speedPct` | `speed / nominal`, from 0 to about 1.1 |
| `running` | 1 when the state is Running or Slow, else 0 |
| `load` | defaults to `speedPct`. Archetypes use it as the thermal/electrical load. |
| `state` | state name string (`state == 'Fault'`) |
| `ambient` | plant ambient °C (profile `ambient`, with a daily sine) |
| `t`, `hour`, `shift` | sim epoch seconds, hour of day 0–23, shift index 0..n-1 |
| `phase` | current batch phase name (batch process), else `''` |
| `sp.<name>` | the current batch phase's setpoint |
| `uow.<attr>` | current unit of work attributes (`id`, `materialCode`, plus `unitOfWork.attributes`) |
| `job.<attr>` | `workOrderNumber`, `productCode`, `cutLineSeq`, `lengthM`, `quantity` (MES-driven), else empty |
| `cutLength` | current piece length in metres (strip process) |
| `param.<name>` | merged archetype + instance params |
| `sig.<Name>` | **previous-tick** value of a signal in the same scope (machine or module) |
| `wu.<Name>` | previous-tick value of a WorkUnit-level signal, or a standard one (`wu.GoodCount`), from a module |

| `peer.<KEY>.<Name>` | previous-tick value of a WorkUnit-level or standard signal on **another machine**. KEY is that machine's node key with `-` written as `_` (`peer.COMP_01.DischargePressure`). If the peer is not in the active size, it reads undefined, which is 0. |
| `product.<attr>` | attributes of the current job's or unit of work's product (`code`, `toolingCode`, `products[].attributes`). Undefined when there is none. |

Functions: `min max abs sqrt exp log pow sin cos floor ceil round clamp lerp step rand gauss`.
`rand()` is uniform on [0, 1); `gauss()` is standard normal N(0, 1). Both are the engine's **seeded**
generators. Comparisons and logic return 1/0. `hour` is fractional (14.5 = 14:30).

**Batch machines:**
- `speedPct` = 1 in a phase with `producing: true` and 0 otherwise.
- `speed` = `speedPct`; `load` = `speedPct` unless the archetype overrides it with its own signals.
- During turnaround, `phase` is `''` and every `sp.*` is undefined (0).

**Every expression is re-evaluated on each update.** That includes effect magnitudes, so
`running * 5` and `phase == 'Melt' ? … : …` work as written. **Modules receive every event of
their machine.**

## Behaviours (`signal.behavior.type`)
Each signal updates every `sampleMs` of sim time. Order within a tick: process and state first,
then signals in declaration order. `sig.*` always reads the previous tick, so declaration order
never changes results.

| type | Semantics |
|---|---|
| `constant` | `value` |
| `setpoint` | holds `value`. A Poisson process (`changePerHour`) jumps it to a random value in `range` (snapped to `step`) or to one of `choices`. |
| `expr` | `expr` evaluated each update, plus noise. Booleans: non-zero → true. Strings: result as a string. |
| `follow` | first-order lag toward `target`: `x += (target - x) * (1 - exp(-dt / lagSec))`, plus noise. `lagSec` 0 means it jumps. |
| `thermal` | target = `ambient + rise * load`. `tauSec` time constant (heats and cools at the same τ). |
| `counter` | `+= increment` (default 1) on each `on` event, **or** integrates `rate` per second. Resets to 0 on `resetOn`. Never decreases otherwise. `initial` (a number, or `{min,max}` drawn per seed) is the value at plant apply and at backfill start, so long-life usage counters (refractory heats, tooling) start part-worn. An unplanned PLC counter reset is a *sensor fault*, not a behaviour. |
| `perCycle` | latched `value` (plus noise) at each `on` event. Holds between events. |
| `integrate` | set to `start` on `resetOn`, then `+= rate * dt`, clamped to `min`/`max`. Coil OD at payoff is `rate` < 0; at a recoiler it is > 0. |
| `walk` | bounded random walk, reverting to the midpoint by `revert` per step |

**Noise**: `sigma` (absolute) or `sigmaPct` (% of hi-lo). `pink` gives correlated noise.
**Quantise** to `decimals`. The engine publishes the raw value. **Deadband** is applied by the
*collector/gateway*, never by the sim, so the sim stays a faithful PLC.

## Events
The engine emits these per machine. Behaviours, failure modes and counters subscribe by name.

| Event | When |
|---|---|
| `piece` | strip: each cut at `cutLength`. cyclic: each part (partsPerCycle per cycle). |
| `cycle` | cyclic: each machine cycle (stroke, shot, spindle cycle) |
| `stack` / `bundle` | every `stackParts` / `bundlePieces` |
| `uowStart` / `uowEnd` | coil on/off, heat start/tap, batch start/end, lot start/end |
| `changeoverStart` / `changeoverEnd` | tooling, pattern or product change |
| `toolChange` | tool or tooling replaced (also fired by `repair` with `event: toolChange`) |
| `cutLineDone` | MES-driven strip: the loaded cut line's quantity is complete |
| `jobStart` / `jobEnd` | MES-driven: LoadJob accepted / CompleteJob |
| `phaseStart:<Name>` / `phaseEnd:<Name>` | batch phases |
| `repair:<failureModeId>` | that failure mode was repaired (cleared) |
| `stateChange` | any state transition |
| `custom:<name>` | reserved for archetype-specific events the engine grows later |

## Process models
- **continuousStrip**: a coil (`uowWeightKg` → length = weight / (density × thickness × width)) runs
  at `nominalSpeed` m/min. The cycle per coil is: setup (`setupMin`, state Changeover with reason
  coil change) → thread at `threadSpeed` → ramp over `accelSec` → run → cut `piece` every
  `cutLength` m → tail out at coil end → `uowEnd`. Every `changeoverEveryUow` coils there is a
  tooling/pattern changeover (`changeoverMin`). Slitters set `multsPerPass`: one pass yields N mults.
- **cyclic**: `nominalCpm` cycles/min × `partsPerCycle`. A unit of work is `uowCycles` cycles.
  Setup and changeover work as above.
  - **`pitchM`** (v1.2): a coil-fed press consumes `pitchM` metres per cycle. A coil unit of work
    then runs length/pitch cycles; `uow.lengthM` and `uow.weightKg` deplete, so payoff signals work.
- **Slitting** (`continuousStrip.slitting`, v1.2): multi-job slit runs; see plc-interface.md § Slit
  runs. `uow.mults` is the current strand count.
- **batch**: phases run in order with sampled durations. While a phase runs, `phase` and `sp.*`
  are set. Only phases with `producing: true` count as Running. `turnaroundMin` runs between
  batches.
- **continuousFlow**: a constant `nominalRate` with time-sliced lots (`uowDurationMin`).
  Changeovers occur only when the product changes, or every `changeoverEveryUow` lots if that is
  set (v1.2).
- **batch** `turnaroundState` (v1.2): the state between batches (default Changeover; `Idle` for
  machines that wait on demand, like CIP).

**Reasons**:
- setup uses `process.setupReason` (default `SETUP`; coil lines `COIL_CHANGE`);
- changeover uses `process.changeoverReason` (default `CHANGEOVER`);
- batch turnaround uses `turnaroundReason` (default `SETUP`);
- starved uses `availability.starvedReason` (default `WAIT_MATERIAL`; coil lines `WAIT_COIL`).

**`reasonRoles` (v1.2)** maps the engine's reason *roles* to the plant's real codes, the app's
DowntimeReason codes. Steel, for example: `{"WAIT_MATERIAL": "WAIT-COIL", "CHANGEOVER":
"TOOL-CHANGE", "BREAKDOWN": "COIL-BREAKDOWN"}`.
- Roles: BREAK, OPERATOR, STARVED, BLOCKED, MINOR_STOP, WAIT_JOB, SETUP, CHANGEOVER, WAIT_MATERIAL,
  PLANNED_REPAIR, BREAKDOWN.
- Precedence: an explicit per-machine or per-mode reason, then `reasonRoles`, then the v1.1 coil
  defaults (COIL_CHANGE / WAIT_COIL on coil units of work), then the role name.
- `uow.lengthM` and `uow.weightKg` are what is **left** on the coil for strip lines and
  pitch-fed presses; they equal the full coil at `uowStart`.
- Planned repair applies to random and usage-driven episodes only. Manual and scenario injections
  always run to F. The repair point is p_P + atP × (1 − p_P).
- A flow machine without `changeoverEveryUow` keeps its product and never changes over.
- Phase F seeds DowntimeReason rows for any role code the app lacks (with approval).

Engine defaults, used when no profile reason applies:
- `BREAK`: shift planned down;
- `OPERATOR`: Pause command;
- `STARVED` / `BLOCKED`: line coupling;
- `MINOR_STOP`: a minor stop with no `minorStopReasons`.

Profiles should list the reasons they use in `reasons`.

**Buffers** (`line.buffers[].capacity`) are in `unit`, which must be one of:
- the upstream machine's rate unit;
- the downstream machine's rate unit;
- a unit-of-work word (batch, heat, slab, coil, …);
- the downstream piece.

The engine converts capacity to minutes of decoupling at the named side's nominal rate
(`sim/src/coupling.mjs`).

A batch phase's `state` overrides the default, which is Running if producing and Changeover
otherwise. **Changeovers do not fire `toolChange`**; only a repair with `event: toolChange` or a
`SelectTooling` command does. Machines with `followsShifts: false` (utilities) get no PlannedDown.

**Availability**: random minor stops (`minorStopMtbfMin`, Poisson while running) put the machine in
Fault with one of `minorStopReasons`. `starvedProb` makes a unit-of-work handoff wait (Starved,
reason WAIT_COIL or equivalent). Shifts add PlannedDown (`plannedDownMinPerShift`). Line coupling
adds Starved/Blocked.

**Quality**: each `characteristic` is measured per `per` (every `sampleEvery`th piece/cycle, or every
`everyMin`). The value is `target` + gauss(`sigma`) + failure-mode quality shifts. Each shift
follows its own `shape` over p, default `exp`. Results go to
`quality_measure`. Out of spec → scrap and a production_event `scrap`. `scrapRate` adds random scrap.

## Failure modes
Each failure mode has three phases: **onset** → (`onsetToPHours`) → **P**, detectable →
(`pfHours`) → **F**, functional failure.
- Progress `p` runs from 0 at onset to 1 at F. Time-driven modes advance only while **Running**
  (wear is a function of use).
- `usageDriven` modes advance with a counter instead: `p = 0` below `pAt × 0.5`, rising so that
  P is at `pAt` and F at `fAt`.
- Onsets are random with `mtbfHours` running hours, scaled by the `faultRate` tunable. Manual
  injection via the control API can start a mode at any `p`.
- **Effects** apply `f(p)` × `magnitude` to the named signal **in the same scope**, either `add`
  or `mul` (× (1 + m·f)).
  - `applyTo: 'value'` (default) changes the published value directly.
  - `applyTo: 'target'` changes the *target* of a `follow`/`thermal`/`integrate` behaviour, so the
    effect rises and decays with that signal's own lag or time constant. Use it for temperatures and
    pressures.
  - The `f` curves:
  - `linear`: `p`
  - `exp`: `(e^{4p} − 1)/(e^4 − 1)`, the classic P-F curve
  - `step`: 0 → 1 at P
  - `noise`: noise sigma × (1 + m·p)
- **At F**: the machine goes to `atFailure.state` (default Fault) with `reason`, for
  `durationMin`. It raises `alarm` if one is set (a severity-5 alarm is also a real-time
  CriticalAlarm fact).
- **Planned repair** (v1.2, `repair.atP` + `planProb`): with probability `planProb`, an episode is
  caught by condition-based maintenance at fraction `atP` of the P→F interval. The machine goes to
  **Maintenance** (reason role PLANNED_REPAIR) for `atFailure.durationMin` × 0.5, never reaches F,
  and truth records `cleared_ts` with a null `f_ts`. The other episodes run to F as before. This is
  what makes an early warning *worth* something in the demo: planned repairs are short and
  scheduled, failures are long and unplanned.
- After the repair: effects clear, `repair.resetsSignals` are zeroed, and `repair.event` and
  `repair:<id>` fire.
- Every onset writes `sim_truth` (onset, P time, F time, cleared time, affected tag paths). **The
  engine never lets the analytics read it.**

## Sensor faults and effects (engine-level, every plant type)
Each profile signal has a **chain** of sensor-quality effects between its true value and what is published
(`sim/src/sensor.mjs`). The chain runs in a fixed stage order whatever order effects were added in, and the
**worst quality wins** (Good < Uncertain < Uncertain_LastUsableValue < Bad_OutOfRange < Bad_NotConnected).
Timestamps follow contracts/timestamps.md.

| Effect | Stage | Effect | Source timestamp | Params (`params` on the API, fields in `signal.sensor`) |
|---|---|---|---|---|
| COUNTER_RESET | 0 | the counter jumps to 0 and counts on from there (one-shot) | moves | |
| DRIFT | 1 | the value creeps by `pctPerMin` (1) % of the span per minute; Bad_OutOfRange once outside lo–hi | moves | `pctPerMin` |
| NOISE | 1 | extra gaussian noise, × the `noise` tunable; Good | moves | `sigma` or `sigmaPct` (1) |
| OUTLIER | 1 | each sample is wild with probability `p` (0.01); Good | moves | `p` |
| SPIKE | 1 | one wild sample that is still Good (one-shot) | moves | |
| FLATLINE | 2 | Uncertain; the value is stuck at a plausible value | moves | |
| STUCK | 2 | the **silent** failure: the value is stuck, quality stays **Good** | moves | |
| QUANTIZE | 3 | the value snaps to `step` (span / 100) | moves | `step` |
| DEADBAND | 3 | a change within `abs` (or `pct` % of span, 1) is not reported at all | stays (nothing published) | `abs` or `pct` |
| STALE | 4 | Uncertain_LastUsableValue; the value freezes | **frozen** at the last good sample | |
| COMMS | 4 | Bad_NotConnected; the value freezes | **frozen** at the last good sample | |
| GAP | 5 | each sample is dropped with probability `p` (0.3): nothing is published | stays (nothing published) | `p` |

Random at a low rate (tunable `noise`/`faultRate`), injectable per tag or per machine (`POST /sensor-fault`,
contracts/control-api.md). An injection **replaces** the tag's injected effects unless `add: true`, which joins the
chain (e.g. DRIFT, then COMMS on top). The random process draws only the original six faults. SPIKE draws from the
engine's sensor stream as it always did; NOISE, OUTLIER and GAP each draw from their own stream forked by tag path,
type and start time, so a run stays a function of the seed. Effect state is plain data on the signal; the engine
does not persist sensor faults across a restart (neither did the single-fault engine).

**Instrument model in the profile** (`signal.sensor`, archetype.schema.json `$defs/sensorEffect`): a numeric signal
may list permanent NOISE, QUANTIZE, DEADBAND, GAP and OUTLIER effects, e.g.
`"sensor": [{ "type": "QUANTIZE", "step": 0.1 }, { "type": "DEADBAND", "abs": 0.2 }]`. They are always on, are not
reported as faults (`MachineSummary.sensorFaults`), survive `fault: NONE`, and draw nothing from the sensor stream.
`validate.mjs` rejects them on String / Boolean signals. Faults (COMMS, STALE, DRIFT, STUCK …) are runtime only.

These are
**data-quality** faults, separate from failure modes. They exist so the analytics learn not to
call a dead sensor a dying bearing.

## Resolved plant (`contracts/lib/resolve.mjs`)
`resolvePlant({profile, archetypes, binding, size})` returns the following. Everything downstream
reads this; nothing re-derives paths.
- `enterprise`, `site`: the bound codes
- `nodes[]`: key, code, status (existing | proposed | unbound), level, path, parentCode
- `machines[]`: code, path, areaCode, lineCode, params, process, mode, plc, availability,
  quality, signals, modules[], failureModes[] (flattened, with moduleCode), alarms[]
- `tags[]`: path, nodeId, site/area/line/workunit/module/signal, dataType, unit, lo, hi, class,
  sampleMs, deadband, push, subscription (A | B | none), writable, standard
- `counts`: machines, modules, tags, subscriptionA/B, push5m, estSamplesPerSec, proposed
