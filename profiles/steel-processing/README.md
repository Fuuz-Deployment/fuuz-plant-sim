# Steel coil processing (`steel-processing`), agent E

A light-gauge coil processing plant on the **real** mesIsa95 tree: `ENT-ACME / SITE-DETROIT /
AREA-ROLLFORM`. The four lines the app already has (RF01, RF02, CTL01, SL01) carry the coil
module's PLC mailboxes; a proposed blanking press (BL01) and the shared site utilities are added in
size M. Codes for materials, products, tooling and downtime reasons are the coil module's own
(`modules/coilProcessing/tools/seedTestPlant.mjs` and `setupDemoLine.mjs`). Contract **v1.2**.

- Profile: [profile.json](profile.json). Binding: [../../hierarchy/bindings/steel-processing.json](../../hierarchy/bindings/steel-processing.json).
- Archetypes written for this plant (in `../_archetypes/`): machines `rollFormer`, `cutToLengthLine`,
  `slitterLine`, `blankingPress`; modules `coilPayoff`, `stripEntryGuide`, `prePunch`,
  `rollFormingStands`, `cutoffShear`, `profileGauge`, `rollerLeveler`, `servoFeed`, `sheetStacker`,
  `slitterHead`, `edgeTrimWinder`, `loopingPit`, `tensionStand`, `recoiler`, `stripGauge`,
  `pressClutchBrake`, `pressCrown`, `blankingDie`. Each archetype's `description` justifies its
  ranges. Agent D's `hydraulicPowerUnit`, `airCompressor`, `plantPowerMeter` and `dustCollector`
  are reused unchanged.
- Tests: `npm test` here (needs `../../sim/node_modules`): [test/profile.test.mjs](test/profile.test.mjs)
  (validator, sizes, app codes, reason roles, slitter configuration, fact budget, code style) and
  [test/mes-run.test.mjs](test/mes-run.test.mjs) (the scripted MES run over OPC UA, ports 4950/4951).

## Operating model

- **Three shifts, 24/7** (06:00 / 14:00 / 22:00 America/Detroit, 30 min mid-shift break). Weekends
  are worked: a live demo started on a Saturday must show a running plant.
- **Every coil line starts `autonomous`** (the sim picks coils, cut lines, slit patterns and
  products), so the plant produces data before the MES drives it. Switch a line with
  `POST /machines/<code>/mode {"mode":"mesDriven"}` or at apply time with
  `POST /plant {..., "modes": {"RF02": "mesDriven"}}`. RF01, RF02, CTL01, SL01 and BL01 all have
  `plc.commands: true`.
- Unit of work: a **coil**. Its attributes mirror `CoilSpecification` (substrate, grade,
  coatingClass, colourCode, thicknessMm, widthMm, massKgPerM). `uow.lengthM` / `uow.weightKg` are
  what is left on the coil (the engine depletes them), and `uow.mults` is the running slit pattern's
  strand count.
- **Reason roles** (`reasonRoles`) map the engine's roles onto the app's hyphenated DowntimeReason
  codes: SETUP → `COIL-CHANGE`, CHANGEOVER → `TOOL-CHANGE`, WAIT_MATERIAL → `WAIT-COIL`, MINOR_STOP →
  `JAM`, BREAKDOWN → `COIL-BREAKDOWN`. Minor stops also use `ROLL-ADJUST` and `SHEET-QUALITY`
  explicitly.
- Count facts: RF01/RF02 every 10 pieces or 60 s, CTL01 every 20 pieces or 60 s, SL01 every 12
  strands or 30 s, BL01 every 50 blanks or 90 s. Worst case at nominal rate about 3 Count facts per
  sim-minute per line, plus at most about 5 slit facts a minute on SL01 (budget 30; checked in
  `test/profile.test.mjs`, because every nominal speed here is a gauge expression the validator
  cannot evaluate).

### Phase F: DowntimeReason rows to seed (roles and codes the app does not have)

| Code | Engine role / source | Meaning |
|---|---|---|
| `COIL-BREAKDOWN` | BREAKDOWN | breakdown stop (exists in the app only as an AndonReason code) |
| `PLANNED_REPAIR` | PLANNED_REPAIR | condition-based repair caught before F (state Maintenance) |
| `WAIT_JOB` | WAIT_JOB | MES-driven line waiting for a cut line / slit pattern |
| `BREAK` | BREAK | mid-shift break (PlannedDown) |
| `OPERATOR` | OPERATOR | Pause command |
| `HYDRAULIC`, `FILTER` | D's `hydraulicPowerUnit` failure modes on every line | hydraulic fault, blocked filter |
| `OVERTEMP`, `BREAKDOWN`, `ELECTRICAL`, `POWER_QUALITY` | D's utility archetypes | utilities only (they post no facts) |

STARVED / BLOCKED are unused (no line coupling here).

## Lines

### RF01 / RF02: roll formers (continuousStrip, metres)

| | RF01 (corrugated) | RF02 (trim) |
|---|---|---|
| Product / coil | CORR-042-ZN from COIL-042-ZN (0.42 x 940, 3.1 kg/m) | TRIM-048-CHAR / -WHITE from COIL-048-PM-CHAR / -WHITE (0.48 x 1200, 4.6 kg/m) |
| Tooling | T-CORR | T-TRIM |
| Speed | 55 m/min at <= 0.45 mm, else 42 | 32 m/min at <= 0.5 mm, else 26 |
| Coils | 2.6-5.6 t, coil change 8-15 min | 3.0-5.8 t, 9-16 min |
| Pieces | 2.4-9.0 m, 8-40 per cut line, bundles of 50 | 1.8-8.1 m, 12-40 per cut line, bundles of 40 |
| Roll set change | 40-80 min every 12-20 coils | 25-50 min every 6-12 coils |
| Minor stops | JAM / ROLL-ADJUST, MTBF 75 min, 1-6 min | MTBF 60 min |

Modules (machine-first codes): `-PAYOFF` (mandrel pressure 85 bar, coil OD falling to the 508 mm
core, remaining kg, payoff rpm, back tension 1-1.5 kN, drag brake temperature), `-ENTRY` (edge
deviation, guide correction), `-PUNCH` (hits, punch tonnage 16-26 kN, punch pressure), `-STANDS`
(drive torque 50-65 %, drive current, gearbox oil and bearing temperatures, gearbox vibration about
1.4 mm/s), `-SHEAR` (cut length, cut error, burr height, blade cuts), `-PROFILE` (laser profile
height 17 / 32 mm, cover width deviation), `-HPU`. WorkUnit signals: LineSpeed,
CoilLengthRemaining (= uow.lengthM), CoilLengthRun (length since coil on, for the module's
LengthSinceMount checks), CutLengthSetpoint, LubeFlow. Quality: profileHeight (+/-0.5 mm),
burrHeight (limit 10 % of thickness), cutLengthError (+/-2 mm).

### CTL01: cut-to-length (continuousStrip, pieces)

SHEET-060-GALV from COIL-060-GALV (0.60 x 1200, 5.7 kg/m), tooling T-FLAT. 45 m/min average strip
speed, 1.2-3.0 m sheets (13-37 strokes/min), 6-8 t coils, coil change 10-18 min, stacks of 100. No
tooling changeovers. Modules: `-PAYOFF`, `-LEVELER` (intermesh 1.3 mm, leveling force about
200 kN, torque, roll bearing temperature, roll vibration), `-FEED`, `-SHEAR` (guillotine: cut error,
burr, blade cuts), `-STACKER`, `-HPU`. Quality: sheetLengthError (+/-1 mm), squareness (<= 1.5 mm),
flatness (<= 10 I-units), burrHeight.

### SL01: slitter, multi-job slit runs (continuousStrip with `slitting`, coil module §12)

Master coil COIL-1250-GALV-060 (0.60 x 1250, 5.888 kg/m, 7-13 t), knives T-SLIT, products
SLIT-060-GALV-400/300/200/150 (`slitWidthMm`). The head matches the coil module's
`CoilLineConfiguration` for SL01: **12 knives (11 strands at most), 10 mm minimum edge trim**.

- A **slit run** cuts one master into strands for **several jobs at once** (one lane per job,
  coilsAcross strands per lane). MES-driven: coil module 351 sends `LoadSlitPattern`; autonomous:
  the sim plans 2-4 lanes from the product catalogue and fills the width with coils across.
- The master runs in **drops** of 600-900 m (a master gives floor(length / drop) drops; the last
  takes the remainder). Each drop emits one `SlitCoil` fact per strand (→ 352) and one `SlitTrim`
  (→ 353); `SlitRunDone` at the end of the master. Count facts during a run carry `slitRunCode`
  (the ingest must not post them to 320).
- 250 m/min (160 above 0.8 mm), thread at 15 m/min. Coil change (unload and band the slit coils,
  load and thread a master) 18-30 min; knife pattern change 30-50 min every 2-3 masters.
- Modules: `-PAYOFF`, `-LEVELER` (entry flattener), `-HEAD` (arbor speed about 345 rpm, arbor load
  rising with strands, knife clearance 8 % of t, burr height, KnifeCutKm, Mults = uow.mults), `-TRIM`
  (edge-trim winders), `-LOOP` (loop depth 2-3 m), `-TENSION` (strip tension about 10.5 kN),
  `-RECOILER` (recoil tension, recoil OD building per drop, motor current, gearbox vibration and
  bearing temperature), `-GAUGE` (thickness, width deviation), `-HPU`. Quality (every running
  minute): thickness (+/-0.04 mm), multWidthError (+/-0.15 mm), burrHeight (<= 60 um).
- KnifeCutKm counts **km of master strip slit**, not strand-km: every knife on the arbors sees the
  full strip length whatever the strand count, so strip-km is the per-knife wear measure; more
  strands load the arbor (ArborLoad), not each knife.

### BL01: blanking press (proposed; cyclic, pitch-fed, 42-46 SPM)

Coil-fed 250 t straight-side mechanical press on COIL-060-GALV with **`pitchM` 0.6**: each stroke
draws 0.6 m, so the coil depletes (a 6-8 t coil is 1700-2300 strokes) and the CoilOn weight is
honoured. Products are **proposed, not in the app**: BLANK-060-GALV-A (600 x 1200, die T-BLK-A,
42 SPM) and BLANK-060-GALV-B (600 x 1150 notched, die T-BLK-B, 46 SPM); both run on the same 600 mm
pitch because `pitchM` is one number per machine. Coil change 8-15 min, die change (SMED) 12-25 min
every 2-4 coils, stacks of 100, misfeed JAM stops. WorkUnit: Spm, StrokeCounter, MainMotorCurrent,
FlywheelSpeed. Modules: `-PAYOFF` (with coil OD, remaining kg and payoff rpm again), `-FEED`,
`-CLUTCH` (clutch/brake air, **brake stopping time** about 178 ms latched at every stop, brake
actuations), `-CROWN` (crown bearing temperatures L/R, crown lube flow), `-DIE` (tonnage reference,
**total and 4-corner tonnage per hit** about 74 t / 18-19 t, corner imbalance about 5 %, burr, shut
height per die, DieId, DieHits), `-STACKER`. Quality per stroke (`per: cycle`, every 50th):
burrHeight, blankLengthError.

### Utilities (size M: COMP-01, COMP-02, PWR-MAIN; size L adds DC-01)

Exactly the codes, levels, parents and parameters the metal-fab binding uses (same physical site
equipment). `plc.facts: false`, `followsShifts: false`. No central HPU: every coil line has its own
machine-mounted HPU module.

## Failure modes (for detector design)

Effects use the contract curves (`exp` = the P-F curve, most change near F; `noise` = scatter x
(1 + m p)). "target" = `applyTo: 'target'` (the effect rides the signal's own lag / time constant).
Intervals are **running hours**. MTBFs are **compressed for demo density**; P-F intervals are
realistic for the mechanism. **Planned repair** (v1.2): with probability `planProb` an episode is
caught at `atP` of the P→F interval and repaired as Maintenance / PLANNED_REPAIR for half the
failure duration; the rest run to F. No truth timings here.

| Where | Mode | Driver | Signals that move (at F) | Shows up as | Planned repair | At F |
|---|---|---|---|---|---|---|
| RF01, RF02, CTL01 `-SHEAR` | `shearBladeWear` | usage: BladeCuts, P@200k F@250k (CTL01 P@480k F@600k), part-worn at start | BurrHeight +38 um (CTL01 +40) exp; CutError scatter | burr trend vs blade cuts; burrHeight (CTL01 squareness) out of spec near F | atP 0.4, planProb 0.7 (scheduled regrind) | Fault TOOL-CHANGE 30-90 min, BladeCuts reset |
| SL01 `-HEAD` | `knifeWear` | usage: KnifeCutKm, P@260 F@400 km | BurrHeight +48 um exp (target); ArborLoad +12 % exp (target) | burr and arbor load climb with cut-km | atP 0.4, planProb 0.7 | Fault TOOL-CHANGE 45-90 min, KnifeCutKm reset |
| BL01 `-DIE` | `dieWear` | usage: DieHits, P@250k F@380k | TonnageTotal x1.12; LF +24 %, LR +18 %, RF +3 % of a corner (exp); BurrHeight +42 um | CornerImbalance from about 5 % to over 20 %; burr out of spec near F | atP 0.5, planProb 0.6 (die sharpening) | Fault TOOL-CHANGE 60-150 min, DieHits reset |
| BL01 `-CLUTCH` | `brakeFade` | MTBF 400 h, onset->P 50-120 h, P-F 60-160 h | BrakeStoppingTime +95 ms exp (base 178 ms, one reading per stop) | slow upward trend; BRAKE_STOP_TIME_HIGH (severity 3) above 220 ms | **none: run to failure** | **BRAKE_STOP_TIME_TRIP severity 5** (CriticalAlarm fact), Fault COIL-BREAKDOWN 4-10 h |
| BL01 `-CROWN` | `crownLubeStarvation` | MTBF 700 h, onset->P 10-40 h, P-F 20-60 h | CrownLubeFlow x(1-0.6) (target); CrownBearingTempL +30 K exp (target) | flow falls first; L runs away from R | atP 0.4, planProb 0.4 | Fault COIL-BREAKDOWN 2-6 h, CROWN_BEARING_OVERTEMP severity 4 |
| RF01, RF02 `-STANDS` | `gearboxBearingWear` | MTBF 600 h, onset->P 40-120 h, P-F 60-180 h | GearboxVibration +6 mm/s exp (target) + scatter; GearboxBearingTemp +22 K; GearboxOilTemp +6 K | vibration into ISO zone C/D at speed; bearing temperature rise per unit load | atP 0.5, planProb 0.5 | Fault COIL-BREAKDOWN 4-10 h |
| SL01 `-RECOILER` | `recoilerGearboxBearingWear` | MTBF 200 h, onset->P 10-30 h, P-F 20-50 h (the slitter runs about 14 % of the time: 1-3 calendar weeks) | GearboxVibration +7 mm/s exp (target) + scatter; GearboxBearingTemp +26 K; MotorCurrent x1.05 | as above, only while the slitter runs | atP 0.5, planProb 0.5 | Fault COIL-BREAKDOWN 5-12 h |
| CTL01, SL01 `-LEVELER` | `levelerRollBearingWear` | MTBF 500 h, onset->P 30-100 h, P-F 50-150 h | RollBearingTemp +20 K exp (target); RollVibration +4.5 mm/s exp (target); LevelingForce scatter | temperature leads, vibration follows; CTL01 flatness +6 I-units near F | atP 0.5, planProb 0.5 | Fault COIL-BREAKDOWN 3-8 h |
| RF01, RF02 (WorkUnit) | `lubePumpWear` | MTBF 800 h, onset->P 24-72 h, P-F 40-120 h | LubeFlow x(1-0.6) exp (target) | flow vs the running set point | atP 0.5, planProb 0.5 | Fault COIL-BREAKDOWN 1-3 h, LUBE_LOW severity 4 |
| RF01, RF02 `-PROFILE` | `rollGapDrift` | MTBF 250 h, onset->P 4-12 h, **P-F 8-24 h** | ProfileHeight -0.45 mm; CoverWidthDev +1.6 mm (linear) | profile SPC drift | none (short P-F) | Fault ROLL-ADJUST 15-45 min |
| RF01, RF02 `-ENTRY` | `stripMistrack` | MTBF 120 h, onset->P 0.5-2 h, **P-F 1-5 h** | EdgeDeviation scatter x(1+5p) and +3.5 mm; GuideCorrection +14 mm exp (target) | edge wander for an hour or two before a jam | none (short P-F) | Fault JAM 4-15 min |
| every `-HPU` (D) | `returnFilterLoading`, `pumpWear`, `externalSealLeak` | D's archetype | see profiles/README.md | | D's (none) | FILTER / HYDRAULIC |
| COMP-01/02, PWR-MAIN, DC-01 (D) | compressor, meter, collector modes | D's archetypes | see profiles/README.md | | | |

22 distinct modes, 41 instances at size L. `stripMistrack` and `rollGapDrift` cannot honestly be
caught 24 h before F; score them separately.

## Code binding

| Status | Codes |
|---|---|
| **existing** (16) | AREA-ROLLFORM; LINE-RF / WC-RF01 / RF01 / RF01-DECOILER; WC-RF02 / RF02 / RF02-DECOILER; LINE-CTL / WC-CTL01 / CTL01 / CTL01-DECOILER; LINE-SLIT / WC-SL01 / SL01 / SL01-DECOILER |
| proposed EquipmentModules (machine-first) | RF0x-PAYOFF, -ENTRY, -PUNCH, -STANDS, -SHEAR, -PROFILE, -HPU; CTL01-PAYOFF, -LEVELER, -FEED, -SHEAR, -STACKER, -HPU; SL01-PAYOFF, -LEVELER, -HEAD, -TRIM, -LOOP, -TENSION, -RECOILER, -GAUGE, -HPU; BL01-PAYOFF, -FEED, -CLUTCH, -CROWN, -DIE, -STACKER |
| proposed blanking line | LINE-BL / WC-BL01 / BL01 (WorkUnit) / BL01-DECOILER (StorageUnit) |
| proposed utilities (identical to metal-fab) | AREA-UTIL / LINE-UTIL / WC-UTIL-AIR / COMP-01, COMP-02; WC-UTIL-PWR / PWR-MAIN; WC-UTIL-DUST / DC-01 |

The `<WU>-DECOILER` StorageUnits are empty folders (the coil module's feed storage units); the
payoff signals live on the proposed `<WU>-PAYOFF` module.

## Tag counts

| Size | Content | Machines | Modules | Tags | Push 5m | Sub B | ~samples/s | Proposed nodes |
|---|---|---|---|---|---|---|---|---|
| S | RF01, RF02, CTL01, SL01 | 4 | 29 | **211** | 71 | 8 | 150 | 29 |
| M | S + BL01 + COMP-01/02 + PWR-MAIN | 8 | 35 | 332 | 107 | 10 | 231 | 46 |
| L | M + DC-01 | 9 | 35 | 351 | 113 | 10 | 244 | 48 |

Per WorkUnit (tags / pushed): RF01 52/18, RF02 52/18, CTL01 50/15, SL01 57/20, BL01 52/17,
COMP-0x 23/6, PWR-MAIN 23/7, DC-01 19/6.

## 7-day sanity read (size M, seed 20261004, contract v1.2)

`POST /backfill {"days":7}` into a private QuestDB 10.0.1 (2026-09-27 to 10-04: 30.9 M signal rows,
3,858 state changes, 22,758 production events, 79,013 quality measurements, 30,779 facts, 159 s
wall, no NaN, no engine warnings), read back with SQL.

**Throughput**

| Line | Gauge | Coils / day | t / day | Avg speed while running | Output / day |
|---|---|---|---|---|---|
| RF01 | 0.42 | 30.4 | 125 | 54.7 m/min | 6,984 sheets (40 km) |
| RF02 | 0.48 | 26.0 | 114 | 32.0 m/min | 5,061 trims (25 km) |
| CTL01 | 0.60 | 30.0 | 212 | 45.0 m/min | 17,748 sheets |
| SL01 | 0.60 x 1250 | 27.4 masters | 274 | 240 m/min | 243 slit coils |
| BL01 | 0.60 | 20.0 | 135 (coil consumed) | 44 SPM (26 m/min) | 39,681 blanks |

**SL01 slit runs**: 27.4 runs a day, 2.9 jobs (lanes) and 5.0 strands a run, 1.76 drops a run (48
drops/day); **243 slit coils a day** (by lane position: lane 1 101, lane 2 90, lane 3 38, lane 4 14;
by width: 150 mm 88, 200 mm 72, 300 mm 46, 400 mm 36); slit coils 600-1750 m, 1.05 t on average;
254 t slit + **19.7 t trim a day = 7.2 % trim** (the autonomous planner cannot always fill the
1230 mm usable width with the four catalogue widths).

**State time split (% of 168 h)**

| Line | Running | Changeover | Starved (WAIT-COIL) | Fault | Maintenance (planned) | PlannedDown | Starting |
|---|---|---|---|---|---|---|---|
| RF01 | 51.2 | 32.2 | 6.0 | 2.5 | 0.4 | 6.3 | 1.6 |
| RF02 | 54.7 | 29.4 | 4.6 | 3.2 | - | 6.2 | 1.8 |
| CTL01 | 58.1 | 29.2 | 3.4 | 1.4 | 0.4 | 6.3 | 1.3 |
| SL01 | **13.5** | 75.0 | 3.5 | 0.7 | 0.3 | 6.3 | 0.8 |
| BL01 | 63.1 | 23.9 | 3.2 | 3.8 | - | 6.0 | - |

**Changeovers per shift (mean duration)**: RF01 10.6 coil changes (11.0 min) + 0.6 roll set
changes (61 min); RF02 8.9 (12.2 min) + 1.0 (33 min); CTL01 10.2 (13.7 min); SL01 9.5 master
changes (23.3 min) + 4.0 knife pattern changes (35 min); BL01 6.8 coil changes (11.4 min) + 2.1 die
changes (17.6 min).

**Planned vs unplanned maintenance (7 days)**: planned **1.8 h** in 3 repairs caught at P (RF01
blade 0.6 h, CTL01 blade 0.7 h, SL01 knife 0.5 h); unplanned failure stops **2.1 h** (BL01 die worn
to F: 1.9 h TOOL-CHANGE; RF01 strip mistrack jam 0.2 h). Brake fade on BL01 reached P but neither F
nor a planned repair (it is run-to-failure). Minor stops are separate: JAM / ROLL-ADJUST /
SHEET-QUALITY 20-40 min a day per line (BL01 38 min, 103 misfeeds).

**Scrap (% of pieces)**: RF01 0.81 (startup 0.44, defect 0.38); RF02 1.01; CTL01 0.45; SL01 1.41 %
of slit coils; BL01 0.41 (startup 0.10, defect 0.31, out-of-spec from the worn die about 0.003).
Out-of-spec measurements: BL01 burrHeight 0.07 %; everything else 0.

**Facts to the MES**: about 4,400 a day (RF01 1,012, RF02 921, CTL01 1,146, SL01 427 of which 243
SlitCoil, 48 SlitTrim, 27 SlitRunDone, BL01 891), within the 3-6 k/day of contracts/data-classes.md.

**Failure-mode episodes in 7 days**: 9 (all usage counters active from the start, plus brake fade,
strip mistrack and roll gap drift). In a 14-day run more bearing and brake episodes appear (the
earlier v1.1 14-day run had 15 episodes, 7 to F, including the brake-fade trip).

**What still looks off, honestly**
- **Coil changes dominate the roll formers and CTL01** (about 10 a shift, 30 % of the time): the
  physics of the app's small coils (2.6-5.8 t) at 32-55 m/min, with no "no orders" idle in
  autonomous mode, so the lines are busier than a typical roofing line.
- **SL01 runs 13.5 % of the time** (75 % changeover). Real busy light-gauge slitters run 20-30 %;
  this one does 9-10 masters a shift, already at the high end, so setups were not shortened.
- **SL01 edge-trim winder signal is nominal**: `-TRIM/TrimScrapWeight` assumes 2 x 25 mm (4 %),
  but the run's real trim (7.2 % on average) is only in the SlitTrim facts, because the running
  pattern's trim width is not in the expression context (gap reported).
- BL01's two products share one 600 mm pitch (`pitchM` is a number, not an expression).
- Scrap is low (0.4-1.4 %): head-end crop is one piece and coil-end tails on RF/CTL are not scrapped.
- MTBFs are compressed (bearing onsets within weeks).

## MES-driven run (test/mes-run.test.mjs)

The sim runs size S on 4950/4951 with `faultRate 0`. RF02 and SL01 are switched with
`POST /machines/<code>/mode`, then driven only by OPC UA writes of `PLC/Cmd/Request`
(`{seq: LastSeq + 1, code, type, payload}`), facts read from a subscription on `PLC/Facts/Ring`:

- **RF02**: CoilOff (the autonomous coil) → SelectTooling T-TRIM → CoilOn TEST-048CH-001 → LoadJob
  TEST-WO-2101 → LoadCutLine 1 (6.5 m x 18) with a jam injected mid-line (Stop JAM / Resume) →
  CutLineDone → LoadCutLine 2 (4.2 m x 22) → CutLineDone → CompleteJob → CoilOff → CoilEnd.
  Count pieces per cut line = 18 / 22, GoodCount growth = 40.
- **SL01, two slit runs** (coil module 351 → `LoadSlitPattern`):
  1. TEST-1250GV-001 (7400 kg): TEST-WO-2301 2 x 300, TEST-WO-2302 1 x 200, TEST-WO-2303 2 x 150
     (1100 mm, 150 mm trim, 5 strands);
  2. a 12 t sim master: TEST-WO-2304 1 x 400, TEST-WO-2305 2 x 300 (1000 mm, 250 mm trim,
     3 strands), at least 2 drops.

  Asserted per run: one SlitCoil per strand per drop with the right lane, job and width, all
  strands of a drop the same length, the SlitTrim after its drop, postingKey = fact id;
  **slit + trim kg = the master** and each lane's kg = its width share; SlitRunDone lane coils and
  kg match; Count facts carry `slitRunCode`, Count pieces + scrap = slit coils, good pieces = good
  slit coils; CoilEnd with about 0 kg left (the run uses the master up), then CoilOff acknowledged as
  a no-op.
- Both: one CommandAck per command (code and seq echoed), fact ids `<WU>:<seq>` contiguous and
  ordered, occurredAt never going back.

## Known gaps (reported to the lead)

- **Slit trim width not in the expression context.** Only `uow.mults` is exposed; proposal: also
  set `uow.trimWidthMm` and `uow.usedWidthMm` in `_loadSlitRun` so trim signals follow the pattern.
- **`pitchM` is a number**: blanks of a different length on the same press cannot change the pitch;
  proposal: allow an expression (`product.blankLengthMm / 1000`).
- D's HPU failure modes on these lines have no planned repair and use FILTER / HYDRAULIC reasons
  (not app codes); they are listed in the Phase F seed table above.
