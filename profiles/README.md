# Plant-type profiles (agent D)

Five plant types and the shared archetypes they use. All of it is data, checked by
`node contracts/validate.mjs`: schema, references, expression names, and bindings against the
mesIsa95 snapshot. Semantics follow [contracts/profile.md](../contracts/profile.md) v1.1. Every profile has been
run through the engine at S/M/L (`node sim/test/lib/profile-run.mjs <type> <size> 24`, plus 14-day
runs at M and runs with every mode forced to F) with no NaNs, no warnings and no pinned or dead signals.

- `_archetypes/`: the shared utilities and generic modules (listed below) and the archetypes for these
  five types. The coil / steel-processing archetypes are agent E's.
- `<plantType>/profile.json` and `../hierarchy/bindings/<plantType>.json` for metal-fab, steel-mill,
  plastics-molding, food-beverage, aerospace.

**This file is written for detector design (agent F).** It says which signals move for each
failure mode and how, so you never need to read `sim_truth`. Effects use the contract curves:
`linear` = p, `exp` = the P-F curve (most of the change near F), `step` = 0 -> 1 at P,
`noise` = scatter x (1 + m*p). Effects on `follow`/`thermal` signals use `applyTo: target` (marked
"(target)" below): they rise and fade with the signal's own lag or time constant. Most are written
as `running * m`, so they are present only while the machine runs.

## v1.1 features in use
- `applyTo: target` on every non-noise effect on a follow/thermal signal (generated); one deliberate
  integrate-rate effect (autoclave heater bank).
- `counter.initial` on every usage counter, so usage modes start part-worn and are reachable inside a
  14-day backfill (EAF hearth 450-1000 heats, ladle 0-60, nests, sockets, brake tooling, slicer blades,
  capper chucks, CMM stylus, ...).
- `peer.*`: every main meter is base load + the live draw of the plant's machines; LF -> caster
  temperature chain; dryer -> press splay; glycol chiller -> HTST outlet; plant chiller -> cleanroom.
- `product.*`: moulding cycle time, injection pressure and quality targets; bakery pack weight; dairy fill
  volume.
- `disableFailureModes`: ClampForce and drawbar fatigue are back on `cncSpindle`; lathe and grinder
  spindles disable both.
- `phases[].state`, `turnaroundReason`, `setupReason`, `changeoverReason`, `starvedReason`; utilities
  have `plc.facts: false` and `followsShifts: false`.

## Shared archetypes (reuse these)

| Archetype | Kind | Use for | Failure modes |
|---|---|---|---|
| `airCompressor` | machine | compressor room (continuousFlow, rateUnit m3) | oilCoolerFouling, separatorLoading, motorBearingWear |
| `plantPowerMeter` | machine | main incomer (continuousFlow, rateUnit kWh, uowDurationMin 1440); override ActivePower with base + peer.* loads | capacitorBankDegradation, incomerHotJoint |
| `chiller` | machine | process / glycol chiller (continuousFlow) | refrigerantLeak, condenserFouling |
| `coolingTower` | machine | open cooling tower + pump (continuousFlow) | fanGearboxBearingWear, fillScaling |
| `dustCollector` | machine | baghouse / fume / dust collector (continuousFlow) | bagBlinding, bagRupture, fanBearingWear |
| `hydraulicStation` | machine | host WorkUnit for a central HPU (put hydraulicPowerUnit modules under it) | accumulatorBladderLeak |
| `hydraulicPowerUnit` | module | any machine-mounted HPU (presses, levelers, EAF regulation, caster segments); reads only running + params | returnFilterLoading, pumpWear, externalSealLeak |
| `gearDrive` | module | main drive motor + gearbox under any machine | gearboxBearingWear, gearToothWear |
| `centrifugalPump` | module | pumps under any machine (descaler, CIP, booster) | pumpBearingWear, impellerWear |
| `conveyor` | module | belt/chain drives under cyclic or flow machines (reads speedPct) | gearboxBearingWear, beltMistracking |
| `robot` | module | robots under cyclic machines (per-cycle torque) | axis2ReducerWear |
| `cncSpindle` | module | milling/turning/grinding spindles (disable ClampForce + drawbarSpringFatigue where there is no drawbar) | spindleBearingWear, drawbarSpringFatigue |
| `coolantSystem` | module | machine-tool coolant | concentrationDrift, bacterialDegradation, coolantFilterClogging |
| `cncControl` | module | CNC cabinet (ControlModule) | cabinetCoolerFailure, encoderBatteryDepletion |

## Tag counts (from the validator)

| Plant type | S | M | L |
|---|---|---|---|
| metal-fab | 6 machines, 169 tags (45 push, 12 B), ~103/s | 17 machines, 437 tags (117 push, 26 B), ~276/s | 20 machines, 518 tags (139 push, 32 B), ~330/s |
| steel-mill | 4 machines, 127 tags (34 push, 6 B), ~84/s | 10 machines, 278 tags (74 push, 10 B), ~179/s | 14 machines, 409 tags (109 push, 16 B), ~264/s |
| plastics-molding | 5 machines, 191 tags (40 push, 10 B), ~121/s | 14 machines, 468 tags (103 push, 20 B), ~297/s | 22 machines, 808 tags (173 push, 36 B), ~519/s |
| food-beverage | 7 machines, 180 tags (44 push, 14 B), ~115/s | 11 machines, 265 tags (68 push, 14 B), ~172/s | 17 machines, 417 tags (105 push, 26 B), ~268/s |
| aerospace | 5 machines, 134 tags (35 push, 10 B), ~78/s | 10 machines, 244 tags (66 push, 12 B), ~151/s | 13 machines, 331 tags (87 push, 18 B), ~203/s |

`push` counts include the four standard pushed tags per WorkUnit (Speed, GoodCount, ScrapCount,
RunHours), which alone are 11-15 % of all tags. Archetype signals push only what an engineer wants
trended in the MES (about 10 % of all tags), so the total is 21-27 %. Everything else stays at the
edge (QuestDB) for the detectors.

## State split at size M (engine, 24 sim-hours from Mon 2026-09-28 04:00 UTC, seed 20261004)

Percent of time per state, per machine. Utilities run around the clock (about 99 % Running) and are left out. The run starts on Sunday evening in Los Angeles, so the aerospace PlannedDown figures include the weekend.

| Plant type | Machine | State split |
|---|---|---|
| metal-fab | MILL-01 | Running 74.6, Changeover 14.7, PlannedDown 6.3, Fault 3.8, Idle 0.6 |
| metal-fab | MILL-02 | Running 70.7, Changeover 20, PlannedDown 6.3, Fault 2.4, Idle 0.6 |
| metal-fab | LATHE-01 | Running 80.8, Changeover 9.5, PlannedDown 6.3, Fault 3, Idle 0.5 |
| metal-fab | GRINDER-01 | Running 78.1, Changeover 14.2, PlannedDown 6.3, Fault 1 |
| metal-fab | PRESS-01 | Running 74.2, Changeover 9.2, Blocked 6.5, PlannedDown 6.3, Fault 3.8 |
| metal-fab | TORQUE-STN-01 | Running 74.1, Starved 8.8, Changeover 7.6, PlannedDown 6.3, Fault 2.8, Idle 0.5 |
| metal-fab | LASER-01 | Running 80.2, Changeover 12.1, PlannedDown 6.3, Fault 0.9, Idle 0.6 |
| metal-fab | LASER-02 | Running 78.3, Changeover 13.2, PlannedDown 6.3, Fault 1.7, Idle 0.6 |
| metal-fab | BRAKE-01 | Running 67.2, Changeover 24.2, PlannedDown 6.3, Fault 2.1 |
| metal-fab | BRAKE-02 | Running 69.4, Changeover 20.1, PlannedDown 6.3, Fault 3.2, Idle 0.6 |
| metal-fab | WELD-01 | Running 75.2, Changeover 14.6, PlannedDown 6.3, Fault 2.1, Starved 1.3, Idle 0.5 |
| metal-fab | WELD-02 | Running 75.7, Changeover 14.9, PlannedDown 6.3, Fault 2.6, Idle 0.5 |
| metal-fab | PCOAT-01 | Running 83.3, Changeover 6.5, PlannedDown 6.3, Fault 3.3, Idle 0.7 |
| steel-mill | EAF-1 | Running 82.8, Changeover 13.2, Fault 2.1, Blocked 1.5, Idle 0.5 |
| steel-mill | LF-1 | Running 81.5, Changeover 13.1, Fault 2.4, Blocked 2.3, Idle 0.6 |
| steel-mill | CCM-1 | Running 83.2, Changeover 11.9, Starved 3.1, Fault 1.3, Idle 0.6 |
| steel-mill | RHF-1 | Running 89.7, Blocked 7.3, Fault 2.5, Idle 0.5 |
| steel-mill | HSM-1 | Running 87.8, Fault 7, Changeover 5.1 |
| plastics-molding | IMM-01 | Running 90.2, PlannedDown 3.9, Fault 3.6, Changeover 2.2 |
| plastics-molding | IMM-02 | Running 91, PlannedDown 4.2, Fault 2.9, Changeover 1.5, Idle 0.5 |
| plastics-molding | IMM-03 | Running 91, PlannedDown 4.2, Fault 2.9, Changeover 1.4, Idle 0.5 |
| plastics-molding | IMM-04 | Running 91.3, PlannedDown 4.2, Fault 2.5, Changeover 2 |
| plastics-molding | IMM-05 | Running 90.4, PlannedDown 4.2, Fault 3.6, Changeover 1.3, Idle 0.6 |
| plastics-molding | IMM-06 | Running 90, PlannedDown 4.2, Fault 3.5, Changeover 2 |
| plastics-molding | IMM-07 | Running 90.1, PlannedDown 4.2, Fault 3.9, Changeover 1.7 |
| plastics-molding | IMM-08 | Running 89.2, Fault 5, PlannedDown 4.2, Changeover 1.5 |
| plastics-molding | DRYER-01 | Running 95.5, PlannedDown 4.2 |
| plastics-molding | DRYER-02 | Running 95.8, PlannedDown 4.2 |
| food-beverage | MIXER-1 | Running 80.5, Changeover 9.6, PlannedDown 4.2, Blocked 2.7, Starved 2.5 |
| food-beverage | OVEN-1 | Running 81.4, Blocked 10.7, PlannedDown 4.2, Changeover 2.6, Fault 0.7 |
| food-beverage | COOLER-1 | Running 81.4, Blocked 5.7, Changeover 4.5, PlannedDown 4.2, Starved 3.7 |
| food-beverage | BAGGER-1 | Running 81, Fault 6, Changeover 5.2, PlannedDown 4.1, Starved 3.4 |
| food-beverage | HTST-1 | Running 82, Fault 5.4, Blocked 4.9, PlannedDown 4.2, Changeover 1.9, Starved 1.2 |
| food-beverage | FILLER-1 | Running 81.4, Changeover 7.7, Fault 4.3, PlannedDown 4.2, Starved 1.8, Idle 0.6 |
| food-beverage | CIP-1 | Idle 75.5, Running 19, PlannedDown 4.2, Changeover 1.3 |
| aerospace | HMC-5AX-01 | Running 57.9, Changeover 19.6, PlannedDown 18.7, Starved 1.9, Fault 1.3, Idle 0.6 |
| aerospace | HMC-5AX-02 | Running 61.1, PlannedDown 18.7, Changeover 14.7, Fault 4.8, Idle 0.7 |
| aerospace | LAYUP-CR-01 | Running 69.9, PlannedDown 18.7, Changeover 9.6, Fault 1.7 |
| aerospace | AUTOCLAVE-01 | Running 61.1, PlannedDown 18.7, Changeover 17.8, Starved 1.8, Idle 0.6 |
| aerospace | AUTOCLAVE-02 | Running 62.9, PlannedDown 18.7, Changeover 16.2, Starved 2.1 |
| aerospace | CMM-01 | Running 66.7, PlannedDown 18.7, Changeover 14 |

## Metal fabrication & machining (Detroit) (`metal-fab`)

Binds to the real **SITE-DETROIT**. AREA-MACHINING and AREA-ASSEMBLY mirror mesIsa95 exactly: MILL-01 with its existing SPINDLE-MILL-01, COOLANT-MILL-01 and PLC-MILL-01; MILL-02; LATHE-01; GRINDER-01; and PRESS-01 -> TORQUE-STN-01, coupled with a 20-part buffer. OSP-HEATTREAT is outside processing and is not modelled. Proposed: the modules under the existing WorkUnits, named part-first like the area (SPINDLE-MILL-02, COOLANT-LATHE-01, HPU-PRESS-01, ...); AREA-FAB (2 fiber lasers, 3 press brakes, 4 robotic MIG cells, a powder-coat line; modules machine-first, BRAKE-01-HPU); and AREA-UTIL (2 compressors, the main meter, a fume collector), with codes shared with steel-processing. Unit of work: work order. Every machine is autonomous `cyclic` except the powder line and the utilities (`continuousFlow`).

Sizes: S = Existing app equipment only (6 WorkUnits): the first gateway test; M = Existing machining + assembly, one laser, two brakes, two weld cells, powder coat, utilities; L = Everything: two lasers, three brakes, four weld cells.

Binding: site SITE-DETROIT (existing); 19 existing and 47 proposed nodes at size L.

### Failure modes

| Where | Mode | Category | Driver | Signals that move (at F) | Quality shift | At F |
|---|---|---|---|---|---|---|
| cncMachiningCenter (2x) | `toolWear` Critical cutting tool wear | tooling | usage: ToolCutMinutes P@360 F@540 | ToolMonitorLoad +45 exp; MachinePower running * 0.25 * param.cutKw exp (target) | featureDeviation +18 | Fault TOOLING |
| cncMachiningCenter (2x) | `zAxisBallScrewWear` Z-axis ball screw / support bearing wear | wear | MTBF 15000 h, onset->P 500-1500 h, P-F 500-2000 h | AxisZLoad running * 10 exp (target); AxisZLoad scatter x(1+2p) | featureDeviation +12 | Fault BREAKDOWN |
| cncSpindle (4x) | `spindleBearingWear` Spindle bearing wear | bearing | MTBF 10000 h, onset->P 300-1200 h, P-F 300-1000 h | SpindleVibration running * 4.5 exp (target); SpindleBearingTemp running * 14 exp (target) | - | Fault BREAKDOWN |
| cncSpindle (2x) | `drawbarSpringFatigue` Drawbar disc-spring fatigue (clamp force loss) | wear | MTBF 6000 h, onset->P 500-1500 h, P-F 300-900 h | ClampForce x(1-0.38) exp; SpindleVibration scatter x(1+1.5p) | featureDeviation +10 | Fault BREAKDOWN |
| coolantSystem (4x) | `concentrationDrift` Coolant concentration drift (over-dilution) | process | MTBF 700 h, onset->P 24-96 h, P-F 48-168 h | Concentration -3.2 linear (target) | - | Fault COOLANT |
| coolantSystem (4x) | `bacterialDegradation` Bacterial degradation of the fluid (pH loss) | process | MTBF 3000 h, onset->P 100-300 h, P-F 100-400 h | CoolantPh -1.4 linear (target); Concentration -0.8 linear (target) | - | Fault COOLANT |
| coolantSystem (4x) | `coolantFilterClogging` Coolant filter clogging | process | MTBF 1500 h, onset->P 24-120 h, P-F 48-200 h | FilterDp running * 1.4 exp (target); CoolantPressure x(1-0.35) exp (target) | - | Fault FILTER |
| cncControl (2x) | `cabinetCoolerFailure` Cabinet cooler degradation | thermal | MTBF 15000 h, onset->P 48-200 h, P-F 48-240 h | CabinetTemp +18 exp (target) | - | Fault ELECTRICAL + alarm |
| cncControl (2x) | `encoderBatteryDepletion` Absolute encoder battery depletion | electrical | MTBF 9000 h, onset->P 500-1500 h, P-F 300-1000 h | EncoderBatteryV -1.8 linear (target) | - | Fault ELECTRICAL |
| cncLathe (1x) | `insertWear` Turning insert wear | tooling | usage: ToolCutMinutes P@400 F@600 | ToolMonitorLoad +40 exp; MachinePower running * 0.2 * param.cutKw exp (target) | featureDeviation +15 | Fault TOOLING |
| cncLathe (1x) | `turretIndexWear` Turret clamp / Hirth coupling wear | wear | MTBF 12000 h, onset->P 500-1500 h, P-F 300-1000 h | TurretIndexTime +0.6 exp | featureDeviation +8 | Fault BREAKDOWN |
| cncLathe (1x) | `chuckCylinderLeak` Chuck cylinder / rotary union leak | hydraulic | MTBF 8000 h, onset->P 24-200 h, P-F 24-200 h | ChuckPressure -10 exp (target) | featureDeviation +20 | Fault HYDRAULIC + alarm |
| cncGrinder (1x) | `wheelLoading` Wheel loading / glazing between dresses | tooling | usage: PartsSinceDress P@220 F@320 | GrindPower param.grindKw * 0.4 exp | surfaceRa +0.35, featureDeviation +6 | Fault TOOLING |
| cncGrinder (1x) | `wheelImbalance` Wheel imbalance (coolant soak / uneven wear) | process | MTBF 1500 h, onset->P 12-72 h, P-F 24-120 h | WheelImbalance running * 1.6 exp (target) | surfaceRa +0.2 | Fault TOOLING |
| assemblyPress (1x) | `nestWear` Press nest / pilot pin wear | tooling | usage: NestCycles P@30,000 F@45,000 | FinalPosition +0.15 linear; PeakForce scatter x(1+2p) | pressDepth +0.12 | Fault TOOLING |
| assemblyPress (1x) | `cylinderSealBypass` Press cylinder seal bypass | hydraulic | MTBF 6000 h, onset->P 100-400 h, P-F 200-700 h | ApproachTime +0.5 exp; PeakForce x(1-0.06) exp | pressForce -3 | Fault HYDRAULIC |
| hydraulicPowerUnit (4x) | `returnFilterLoading` Return filter loading | hydraulic | MTBF 2500 h, onset->P 50-200 h, P-F 200-600 h | FilterDp running * 3.2 exp (target) | - | Fault FILTER + alarm |
| hydraulicPowerUnit (4x) | `pumpWear` Hydraulic pump internal wear | hydraulic | MTBF 8000 h, onset->P 200-600 h, P-F 300-900 h | CaseDrainFlow running * param.caseDrainLpm * 2.5 exp (target); OilTemp +7 exp (target); SystemPressure x(1-0.06) exp (target); PumpVibration running * 2.5 exp (target) | - | Fault HYDRAULIC |
| hydraulicPowerUnit (4x) | `externalSealLeak` External seal / hose leak | hydraulic | MTBF 5000 h, onset->P 24-120 h, P-F 48-240 h | ReservoirLevel -30 linear (target) | - | Fault HYDRAULIC + alarm |
| torqueStation (1x) | `socketWear` Socket / bit wear (cam-out) | tooling | usage: SocketCycles P@25,000 F@36,000 | FinalAngle +8 exp; FinalAngle scatter x(1+3p); FinalTorque scatter x(1+1.5p) | jointTorque -1 | Fault TOOLING |
| torqueStation (1x) | `nutrunnerGearboxWear` Nutrunner planetary gearbox wear | wear | MTBF 8000 h, onset->P 300-900 h, P-F 300-900 h | RundownTime +0.6 exp; FinalTorque scatter x(1+1.2p) | jointTorque -0.8 | Fault BREAKDOWN |
| fiberLaser (2x) | `windowContamination` Protective window contamination (spatter) | process | MTBF 150 h, onset->P 2-12 h, P-F 6-36 h | WindowContamination running * 70 exp (target); CuttingHeadTemp running * 25 exp (target) | edgeDross +0.12 | Fault CONSUMABLE |
| fiberLaser (2x) | `nozzleWear` Cutting nozzle wear | tooling | usage: PierceCount P@3,000 F@4,500 | AssistGasFlow x(1+0.3) exp (target) | edgeDross +0.15 | Fault TOOLING |
| fiberLaser (2x) | `diodeDegradation` Laser pump-diode degradation | electrical | MTBF 30000 h, onset->P 1000-3000 h, P-F 1000-3000 h | DiodeCurrentPct running * 18 linear (target); LaserPower x(1-0.08) exp (target) | - | Fault ELECTRICAL |
| pressBrake (3x) | `toolingWear` Punch / die shoulder wear and galling (stainless, abrasive jobs) | tooling | usage: BendCount P@80,000 F@120,000 | BendAngle +0.9 exp; PeakTonnage +6 exp | bendAngle +0.9 | Fault TOOLING |
| pressBrake (3x) | `proportionalValveDrift` Y1/Y2 proportional valve wear (sync drift) | hydraulic | MTBF 8000 h, onset->P 200-800 h, P-F 300-900 h | RamParallelism +0.35 exp; BendAngle scatter x(1+3p) | bendAngle +0.5 | Fault HYDRAULIC |
| pressBrake (3x) | `safetyValveDegradation` Safety valve block degradation (stopping time) | hydraulic | MTBF 20000 h, onset->P 200-1000 h, P-F 200-700 h | StoppingTime +70 exp | - | Fault SAFETY + alarm |
| weldCell (4x) | `contactTipWear` Contact tip wear (bore ovality) | tooling | usage: TipArcStarts P@2,000 F@3,000 | ArcVoltage scatter x(1+5p); WeldCurrent scatter x(1+5p) | weldLegSize -0.3 | Fault TOOLING |
| weldCell (4x) | `wireFeederSlip` Wire feeder drive-roll wear / liner drag | wear | MTBF 3000 h, onset->P 48-200 h, P-F 48-200 h | WireFeedSpeed scatter x(1+8p); WireFeedSpeed running * -0.6 exp (target); WireFeedMotorCurrent running * 1.2 exp (target) | weldLegSize -0.4 | Fault BREAKDOWN |
| weldCell (4x) | `gasCoverageLoss` Shielding gas coverage loss (leak / spatter in nozzle) | process | MTBF 1500 h, onset->P 1-12 h, P-F 4-48 h | GasFlow x(1-0.45) exp (target) | porosityIndex +1.2 | Fault QUALITY |
| robot (4x) | `axis2ReducerWear` J2 RV-reducer wear | wear | MTBF 20000 h, onset->P 500-1500 h, P-F 500-1500 h | Axis2TorqueRms +10 exp; Axis2ReducerTemp running * 12 exp (target); GreaseIronPpm +650 exp (target) | - | Fault BREAKDOWN |
| powderCoatLine (1x) | `cureBurnerDegradation` Cure oven burner degradation | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 200-600 h | CureBurnerOutput +40 exp (target); CureOvenTemp -14 exp (target) | partMetalTemp -12 | Fault BREAKDOWN |
| powderCoatLine (1x) | `pretreatContamination` Final rinse contamination (DI exhaustion / drag-in) | process | MTBF 800 h, onset->P 24-96 h, P-F 24-96 h | RinseConductivity +120 linear (target) | - | Fault QUALITY |
| powderCoatLine (1x) | `powderPumpWear` Powder pump venturi / throat wear | wear | MTBF 1500 h, onset->P 48-200 h, P-F 100-400 h | PowderFlow x(1-0.28) linear (target) | filmThickness -18 | Fault TOOLING |
| conveyor (1x) | `gearboxBearingWear` Conveyor gearbox bearing wear | bearing | MTBF 10000 h, onset->P 300-1000 h, P-F 200-700 h | GearboxVibration running * 6 exp (target); GearboxTemp running * 15 exp (target) | - | Fault BREAKDOWN |
| conveyor (1x) | `beltMistracking` Belt mistracking (worn lagging / misaligned idler) | structural | MTBF 3000 h, onset->P 12-72 h, P-F 24-120 h | BeltTracking +30 linear (target); DriveCurrent x(1+0.1) linear (target) | - | Fault JAM |
| airCompressor (2x) | `oilCoolerFouling` Oil cooler fouling (airend runs hot) | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 300-900 h | AirendTemp running * 35 exp (target) | - | Fault OVERTEMP + alarm |
| airCompressor (2x) | `separatorLoading` Air/oil separator element loading | pneumatic | MTBF 4000 h, onset->P 200-800 h, P-F 300-1000 h | SeparatorDp running * 0.8 exp (target); Power x(1+0.07) exp | - | Fault FILTER |
| airCompressor (2x) | `motorBearingWear` Drive motor bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 200-700 h | MotorVibration running * 7 exp (target); MotorBearingTemp running * 18 exp (target) | - | Fault BREAKDOWN |
| plantPowerMeter (1x) | `capacitorBankDegradation` PF-correction capacitor bank degradation | electrical | MTBF 20000 h, onset->P 500-1500 h, P-F 700-2000 h | PowerFactor -0.12 linear (target) | - | Slow POWER_QUALITY |
| plantPowerMeter (1x) | `incomerHotJoint` Loose / oxidised incomer busbar joint | electrical | MTBF 30000 h, onset->P 200-1000 h, P-F 300-1500 h | IncomerJointTemp +45 exp (target); CurrentImbalance +4 exp (target) | - | Fault ELECTRICAL + alarm |
| dustCollector (1x) | `bagBlinding` Filter bag blinding | process | MTBF 6000 h, onset->P 200-800 h, P-F 300-900 h | DifferentialPressure running * 1100 exp (target); Airflow x(1-0.3) exp (target); FanMotorCurrent x(1-0.12) exp (target) | - | Slow FILTER |
| dustCollector (1x) | `bagRupture` Filter bag rupture (emissions) | process | MTBF 5000 h, onset->P 1-12 h, P-F 4-48 h | Emissions running * 25 exp (target); DifferentialPressure running * -120 linear (target) | - | Fault FILTER + alarm |
| dustCollector (1x) | `fanBearingWear` ID fan bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-900 h | FanVibration running * 8 exp (target) | - | Fault BREAKDOWN |

### Detector notes

- Tool / insert / nest / socket / nozzle / tip / wheel wear are **usage-driven**: watch the per-cycle signal (ToolMonitorLoad, FinalPosition, FinalAngle scatter, AssistGasFlow, ArcVoltage scatter, GrindPower) against its counter (ToolCutMinutes, NestCycles, SocketCycles, PierceCount, TipArcStarts, BendCount, PartsSinceDress). Counters start part-worn (`counter.initial`); the cutting-tool, tip, nozzle and dress counters reset at every changeover, so most lots end before P and only long lots reach F.
- Bearing modes: vibration (mm/s RMS) and bearing temperature rise together on an exp curve over weeks. Effects act on the behaviour target (`applyTo: target`), so they fade with the signal's own lag or time constant when a machine stops; compare running samples.
- Press brake **StoppingTime** is a safety trend: an exp rise of up to +70 ms over 200-700 h ends in a severity-5 critical alarm. Detect it on the trend, never by waiting for the alarm.
- Coolant concentration and pH drift linearly (fluid degradation, not sensor drift); a sensor DRIFT fault creeps at 1 % of span per minute, much faster, and goes Bad_OutOfRange. Drawbar fatigue (on the spindle module): ClampForce falls up to 38 % and SpindleVibration scatter grows.
- PWR-MAIN ActivePower is base load plus the live draw of every machine (peer.*), so it dips with breaks, changeovers and weekends; IncomerJointTemp follows I^2.

## Steel mini-mill (EAF, LF, caster, hot strip mill) (`steel-mill`)

Proposed **SITE-MILL**. The melt line(s) use ProcessCell/Unit: **EAF** (`batch`: Charge1, Bore, Melt1, Charge2, Melt2, Refine, Tap; 40-50 min tap-to-tap, about 420 kWh/t) -> **ladle furnace** (`batch`: Arrive, Heat1, Alloy, Heat2, Trim, Depart) -> **slab caster** (`continuousFlow`, t/min, one heat per unit of work), coupled with one-heat buffers. Charging, tapping and ladle arrival/departure are `state: Running` with `producing: false`: power-off time is furnace operating time, not a changeover. Between heats the EAF is in turnaround FETTLING and the LF in LADLE_EXCHANGE. **Temperatures chain through peer.***: the LF starts each heat at the EAF's last TapTemp - 50 C, latches a DepartTemp at the end of Trim, and the caster's TundishTemp follows that DepartTemp - 45 C. Hot rolling: a **walking-beam reheat furnace** (`continuousFlow`) -> **hot strip mill** (`cyclic`: one slab per cycle; a unit of work is a rolling schedule; a changeover is a work-roll change), with a 10-slab buffer. Utilities: cooling tower, EAF baghouse, compressors, the 34.5 kV mill-bus meter (excludes the EAF/LF furnace bus) and a central hydraulic station (L). Unit of work: heat.

Sizes: S = Melt line 1 (EAF, LF, caster) and the EAF baghouse; M = One melt line, reheat furnace, hot strip mill, utilities; L = Two melt lines, hot mill, utilities with a central hydraulic station.

Binding: site SITE-MILL (proposed); 0 existing and 46 proposed nodes at size L.

### Failure modes

| Where | Mode | Category | Driver | Signals that move (at F) | Quality shift | At F |
|---|---|---|---|---|---|---|
| eafFurnace (2x) | `hearthRefractoryWear` Hearth / bottom refractory wear | wear | usage: HearthHeats P@900 F@1,300 | BottomShellTemp +180 exp (target) | - | Fault RELINE + alarm |
| furnaceTransformer (4x) | `insulationDegradation` Winding insulation degradation (DGA) | electrical | MTBF 40000 h, onset->P 300-1000 h, P-F 500-2000 h | DgaHydrogen +600 exp (target); WindingHotSpot +8 exp (target) | - | Fault ELECTRICAL + alarm |
| furnaceTransformer (4x) | `oilCoolerFouling` Oil-water cooler fouling | thermal | MTBF 10000 h, onset->P 200-800 h, P-F 300-1000 h | TopOilTemp +16 exp (target); CoolingWaterFlow x(1-0.3) exp (target) | - | Slow POWER_LIMIT |
| waterCooledPanels (2x) | `panelLeak` Water-cooled panel leak | structural | MTBF 4000 h, onset->P 2-24 h, P-F 3-24 h | FlowImbalance +18 exp (target); OffgasH2 +4 exp (target) | - | Fault WATER_LEAK + alarm |
| hydraulicPowerUnit (6x) | `returnFilterLoading` Return filter loading | hydraulic | MTBF 2500 h, onset->P 50-200 h, P-F 200-600 h | FilterDp running * 3.2 exp (target) | - | Fault FILTER + alarm |
| hydraulicPowerUnit (6x) | `pumpWear` Hydraulic pump internal wear | hydraulic | MTBF 8000 h, onset->P 200-600 h, P-F 300-900 h | CaseDrainFlow running * param.caseDrainLpm * 2.5 exp (target); OilTemp +7 exp (target); SystemPressure x(1-0.06) exp (target); PumpVibration running * 2.5 exp (target) | - | Fault HYDRAULIC |
| hydraulicPowerUnit (6x) | `externalSealLeak` External seal / hose leak | hydraulic | MTBF 5000 h, onset->P 24-120 h, P-F 48-240 h | ReservoirLevel -30 linear (target) | - | Fault HYDRAULIC + alarm |
| ladleFurnace (2x) | `ladleRefractoryWear` Ladle working-lining wear (slag line) | wear | usage: LadleHeats P@65 F@95 | LadleShellTempMax +200 exp (target) | - | Fault LADLE_CHANGE + alarm |
| ladleFurnace (2x) | `porousPlugBlockage` Porous plug blockage (poor stirring) | process | MTBF 400 h, onset->P 6-24 h, P-F 6-48 h | ArgonFlow x(1-0.75) exp (target); ArgonPressure +3 exp (target) | sulphurPpm +60 | Fault LADLE_CHANGE |
| slabCaster (2x) | `segmentRollBearing` Segment roll bearing seizure | bearing | MTBF 3000 h, onset->P 100-400 h, P-F 100-400 h | StrandDriveTorque running * 25 exp (target) | cornerCrackIndex +0.8 | Fault SEGMENT_CHANGE |
| casterMould (2x) | `senClogging` SEN / nozzle clogging | process | MTBF 60 h, onset->P 2-8 h, P-F 3-10 h | StopperPosition running * 30 exp (target); MouldLevel scatter x(1+2.5p) | inclusionIndex +1.5 | Fault SEN_CHANGE |
| casterMould (2x) | `oscillatorBearingWear` Oscillator bearing / guide wear | bearing | MTBF 6000 h, onset->P 300-1000 h, P-F 300-900 h | OscillatorVibration running * 5 exp (target); MouldLevel scatter x(1+0.5p) | - | Fault BREAKDOWN |
| secondaryCooling (2x) | `sprayNozzleClogging` Spray nozzle clogging | process | MTBF 2000 h, onset->P 72-240 h, P-F 72-240 h | Zone1Flow x(1-0.3) linear (target); SprayHeaderPressure running * 1.2 linear (target); SurfaceTempExit running * 45 linear (target) | cornerCrackIndex +1.5 | Slow SPRAY_MAINT |
| reheatFurnace (1x) | `skidInsulationLoss` Skid-pipe insulation loss | structural | MTBF 4000 h, onset->P 300-1000 h, P-F 500-1500 h | SkidWaterDeltaT running * 6 linear (target); HeatingZoneGasFlow x(1+0.1) linear (target) | skidMarkDelta +20 | Slow SKID_REPAIR |
| reheatFurnace (1x) | `combustionFanBearingWear` Combustion air fan bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-900 h | CombustionFanVibration +7 exp (target); CombustionFanBearingTemp +20 exp (target) | - | Fault BREAKDOWN |
| hotStripMill (1x) | `workRollWear` Finishing work-roll wear (banding / spalling) | wear | usage: WorkRollTonnes P@2,000 F@2,800 | FinishingForce +2.5 exp; ExitThicknessDev scatter x(1+2p) | crownUm +15 | Fault ROLL_CHANGE |
| hotStripMill (1x) | `agcServoValveWear` AGC servo-valve wear | hydraulic | MTBF 6000 h, onset->P 200-800 h, P-F 200-700 h | ExitThicknessDev scatter x(1+3p) | thicknessDevUm +12 | Fault HYDRAULIC |
| hotStripMill (1x) | `laminarHeaderBlockage` Laminar cooling header blockage | process | MTBF 3000 h, onset->P 100-400 h, P-F 100-400 h | CoilingTemp +25 linear | coilingTempDev +25 | Slow COOLING_CAPACITY |
| centrifugalPump (1x) | `pumpBearingWear` Pump bearing wear | bearing | MTBF 12000 h, onset->P 300-1000 h, P-F 200-700 h | BearingVibration running * 6 exp (target); BearingTemp running * 20 exp (target) | - | Fault BREAKDOWN |
| centrifugalPump (1x) | `impellerWear` Impeller / wear-ring wear | wear | MTBF 15000 h, onset->P 500-1500 h, P-F 700-2000 h | DischargePressure x(1-0.18) linear (target); Flow x(1-0.12) linear (target); MotorCurrent x(1-0.08) linear (target) | - | Slow BREAKDOWN |
| gearDrive (1x) | `gearboxBearingWear` Gearbox bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-1000 h | GearboxVibration running * 8 exp (target); GearboxOilTemp running * 15 exp (target) | - | Fault BREAKDOWN |
| gearDrive (1x) | `gearToothWear` Gear tooth pitting / wear | wear | MTBF 30000 h, onset->P 1000-3000 h, P-F 1000-3000 h | GearboxVibration running * 3 linear (target); GearboxVibration scatter x(1+1p) | - | Fault BREAKDOWN |
| coolingTower (1x) | `fanGearboxBearingWear` Fan gearbox bearing wear | bearing | MTBF 12000 h, onset->P 300-1200 h, P-F 300-1000 h | GearboxVibration running * 7 exp (target) | - | Fault BREAKDOWN + alarm |
| coolingTower (1x) | `fillScaling` Fill scaling / fouling (approach widens) | thermal | MTBF 20000 h, onset->P 500-2000 h, P-F 1000-3000 h | SupplyTemp +4 linear (target); FanSpeed +15 linear (target) | - | Slow COOLING_CAPACITY |
| dustCollector (1x) | `bagBlinding` Filter bag blinding | process | MTBF 6000 h, onset->P 200-800 h, P-F 300-900 h | DifferentialPressure running * 1100 exp (target); Airflow x(1-0.3) exp (target); FanMotorCurrent x(1-0.12) exp (target) | - | Slow FILTER |
| dustCollector (1x) | `bagRupture` Filter bag rupture (emissions) | process | MTBF 5000 h, onset->P 1-12 h, P-F 4-48 h | Emissions running * 25 exp (target); DifferentialPressure running * -120 linear (target) | - | Fault FILTER + alarm |
| dustCollector (1x) | `fanBearingWear` ID fan bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-900 h | FanVibration running * 8 exp (target) | - | Fault BREAKDOWN |
| airCompressor (2x) | `oilCoolerFouling` Oil cooler fouling (airend runs hot) | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 300-900 h | AirendTemp running * 35 exp (target) | - | Fault OVERTEMP + alarm |
| airCompressor (2x) | `separatorLoading` Air/oil separator element loading | pneumatic | MTBF 4000 h, onset->P 200-800 h, P-F 300-1000 h | SeparatorDp running * 0.8 exp (target); Power x(1+0.07) exp | - | Fault FILTER |
| airCompressor (2x) | `motorBearingWear` Drive motor bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 200-700 h | MotorVibration running * 7 exp (target); MotorBearingTemp running * 18 exp (target) | - | Fault BREAKDOWN |
| plantPowerMeter (1x) | `capacitorBankDegradation` PF-correction capacitor bank degradation | electrical | MTBF 20000 h, onset->P 500-1500 h, P-F 700-2000 h | PowerFactor -0.12 linear (target) | - | Slow POWER_QUALITY |
| plantPowerMeter (1x) | `incomerHotJoint` Loose / oxidised incomer busbar joint | electrical | MTBF 30000 h, onset->P 200-1000 h, P-F 300-1500 h | IncomerJointTemp +45 exp (target); CurrentImbalance +4 exp (target) | - | Fault ELECTRICAL + alarm |
| hydraulicStation (1x) | `accumulatorBladderLeak` Accumulator bladder / pre-charge loss | hydraulic | MTBF 10000 h, onset->P 100-500 h, P-F 300-1000 h | AccumulatorPrecharge x(1-0.45) linear (target); HeaderPressure scatter x(1+3p) | - | Slow HYDRAULIC |

### Detector notes

- EAF, LF and caster signals are phase-shaped: compare like with like (for example ActivePower only inside the Melt phases; Status/Phase tells you which). TapTemp and DepartTemp are one value per heat.
- **Refractory** wear is usage-driven per heat and now reachable in 14 days: hearth via BottomShellTemp against HearthHeats (starts 450-1000 heats, P at 900), ladle via LadleShellTempMax against LadleHeats (P at 65, about 2.5 days).
- **Panel leak** is short (P-F 3-24 h): FlowImbalance and OffgasH2 rise together, and catching it 24 h ahead is impossible by design. **SEN clogging** (P-F 3-10 h) shows as StopperPosition creeping up and MouldLevel scatter growing; it is a process degradation, not a level-sensor fault.
- Transformer insulation: DgaHydrogen (1-min samples) rises exp to +600 ppm over 500-2000 h with a small WindingHotSpot rise. Cooler fouling: TopOilTemp up with CoolingWaterFlow down, ending in Slow (power limited).
- Work-roll wear resets at every roll change (changeoverEnd), so only schedules over about 100 slabs reach P. Skid insulation loss and laminar-header blockage are linear and slow. A cold or hot heat travels: an EAF TapTemp outlier shows up in LF SteelTemp and the caster TundishTemp.

## Injection moulding plant (`plastics-molding`)

Proposed **SITE-MOLDING**. Lines of four presses each: 150 t and 250 t hydraulic, 350 t all-electric, and 500 t hydraulic with a take-out robot. Every press is `cyclic` with barrel (4 heater zones + screw), mould-TCU and (hydraulic presses) HPU modules. **Moulds fit a press class** (tonnage and cavitation), not a press: each class runs two products. Cycle time, injection pressure and the part-weight / dimension quality targets come from **product.*** (partWeightG, criticalDimMm, cycleSec, injPressureBar). Barrel and TCU setpoints follow the lot's resin (uow.meltTempC / uow.moldTempC). **Splay follows the dryer through peer.***: `splayIndex` on every press rises once the dryer feeding its resin (PC -> DRYER-02; PA66, POM, ABS -> DRYER-01; PP is not dried) reads a dew point above about -25 C, and it goes out of spec (scrap) near -17 C. Auxiliaries: desiccant dryers, process chiller, cooling tower, compressor, main meter. Setup reason PURGE, changeover reason MOULD_CHANGE. Unit of work: moulding lot.

Sizes: S = One line (4 presses) and the resin dryer; M = Two lines (8 presses), drying, chiller, cooling tower, air, power; L = Four lines (16 presses) and full auxiliaries.

Binding: site SITE-MOLDING (proposed); 0 existing and 89 proposed nodes at size L.

### Failure modes

| Where | Mode | Category | Driver | Signals that move (at F) | Quality shift | At F |
|---|---|---|---|---|---|---|
| injectionMoldingMachine (16x) | `checkRingWear` Check ring (non-return valve) wear | wear | MTBF 4000 h, onset->P 100-300 h, P-F 200-600 h | Cushion -2.5 exp; Cushion scatter x(1+3p); RecoveryTime +0.6 exp | partWeight -0.8 | Fault SCREW_REPAIR |
| injectionMoldingMachine (16x) | `screwBarrelWear` Screw flight / barrel wear | wear | MTBF 20000 h, onset->P 500-1500 h, P-F 1000-3000 h | RecoveryTime +3 linear; Cushion scatter x(1+1.5p) | partWeight -0.4 | Fault SCREW_REPAIR |
| injectionMoldingMachine (16x) | `mouldVentClogging` Mould vent clogging (outgassing deposits) | tooling | usage: MouldShots P@12,000 F@18,000 | InjectionPressurePeak +140 exp | partWeight -0.5 | Fault MOULD_MAINT |
| imBarrel (16x) | `heaterBandFailure` Zone 3 heater band failure | electrical | MTBF 6000 h, onset->P 4-48 h, P-F 4-48 h | Zone3Output +55 exp (target); Zone3Temp -12 exp (target) | partWeight -0.3 | Fault HEATER + alarm |
| imBarrel (16x) | `nozzleHeaterFailure` Nozzle heater / thermocouple-well degradation | electrical | MTBF 5000 h, onset->P 4-48 h, P-F 4-24 h | NozzleOutput +50 exp (target); NozzleTemp -15 exp (target) | - | Fault HEATER + alarm |
| moldTcu (16x) | `coolingChannelScaling` Mould cooling-channel scaling | thermal | MTBF 5000 h, onset->P 300-1000 h, P-F 500-1500 h | Flow x(1-0.4) linear (target); ReturnTemp running * 4 linear (target) | criticalDim +0.06 | Fault MOULD_MAINT |
| hydraulicPowerUnit (12x) | `returnFilterLoading` Return filter loading | hydraulic | MTBF 2500 h, onset->P 50-200 h, P-F 200-600 h | FilterDp running * 3.2 exp (target) | - | Fault FILTER + alarm |
| hydraulicPowerUnit (12x) | `pumpWear` Hydraulic pump internal wear | hydraulic | MTBF 8000 h, onset->P 200-600 h, P-F 300-900 h | CaseDrainFlow running * param.caseDrainLpm * 2.5 exp (target); OilTemp +7 exp (target); SystemPressure x(1-0.06) exp (target); PumpVibration running * 2.5 exp (target) | - | Fault HYDRAULIC |
| hydraulicPowerUnit (12x) | `externalSealLeak` External seal / hose leak | hydraulic | MTBF 5000 h, onset->P 24-120 h, P-F 48-240 h | ReservoirLevel -30 linear (target) | - | Fault HYDRAULIC + alarm |
| robot (4x) | `axis2ReducerWear` J2 RV-reducer wear | wear | MTBF 20000 h, onset->P 500-1500 h, P-F 500-1500 h | Axis2TorqueRms +10 exp; Axis2ReducerTemp running * 12 exp (target); GreaseIronPpm +650 exp (target) | - | Fault BREAKDOWN |
| resinDryer (2x) | `desiccantDegradation` Desiccant degradation | process | MTBF 8000 h, onset->P 300-1000 h, P-F 500-1500 h | DewPoint +25 linear (target) | - | Slow MATERIAL_WET |
| resinDryer (2x) | `regenHeaterFailure` Regeneration heater failure | electrical | MTBF 6000 h, onset->P 24-120 h, P-F 24-120 h | RegenTemp -90 exp (target); DewPoint +30 exp (target) | - | Fault HEATER |
| resinDryer (2x) | `processFilterClogging` Process air filter clogging | process | MTBF 2000 h, onset->P 48-200 h, P-F 100-300 h | ProcessAirflow x(1-0.35) exp (target); FilterDp running * 25 exp (target) | - | Fault FILTER |
| chiller (1x) | `refrigerantLeak` Refrigerant leak (undercharge) | thermal | MTBF 15000 h, onset->P 200-1000 h, P-F 300-1200 h | SuctionPressure running * -0.9 exp (target); Superheat running * 9 exp (target); SupplyTemp running * 3.5 exp (target) | - | Fault REFRIGERATION + alarm |
| chiller (1x) | `condenserFouling` Condenser coil fouling | thermal | MTBF 8000 h, onset->P 300-1000 h, P-F 500-1500 h | CondenserPressure running * 3.5 exp (target); CompressorCurrent x(1+0.12) exp (target) | - | Fault REFRIGERATION + alarm |
| coolingTower (1x) | `fanGearboxBearingWear` Fan gearbox bearing wear | bearing | MTBF 12000 h, onset->P 300-1200 h, P-F 300-1000 h | GearboxVibration running * 7 exp (target) | - | Fault BREAKDOWN + alarm |
| coolingTower (1x) | `fillScaling` Fill scaling / fouling (approach widens) | thermal | MTBF 20000 h, onset->P 500-2000 h, P-F 1000-3000 h | SupplyTemp +4 linear (target); FanSpeed +15 linear (target) | - | Slow COOLING_CAPACITY |
| airCompressor (1x) | `oilCoolerFouling` Oil cooler fouling (airend runs hot) | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 300-900 h | AirendTemp running * 35 exp (target) | - | Fault OVERTEMP + alarm |
| airCompressor (1x) | `separatorLoading` Air/oil separator element loading | pneumatic | MTBF 4000 h, onset->P 200-800 h, P-F 300-1000 h | SeparatorDp running * 0.8 exp (target); Power x(1+0.07) exp | - | Fault FILTER |
| airCompressor (1x) | `motorBearingWear` Drive motor bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 200-700 h | MotorVibration running * 7 exp (target); MotorBearingTemp running * 18 exp (target) | - | Fault BREAKDOWN |
| plantPowerMeter (1x) | `capacitorBankDegradation` PF-correction capacitor bank degradation | electrical | MTBF 20000 h, onset->P 500-1500 h, P-F 700-2000 h | PowerFactor -0.12 linear (target) | - | Slow POWER_QUALITY |
| plantPowerMeter (1x) | `incomerHotJoint` Loose / oxidised incomer busbar joint | electrical | MTBF 30000 h, onset->P 200-1000 h, P-F 300-1500 h | IncomerJointTemp +45 exp (target); CurrentImbalance +4 exp (target) | - | Fault ELECTRICAL + alarm |

### Detector notes

- Per-shot signals (Cushion, InjectionPressurePeak, RecoveryTime, CycleTime) latch once per cycle; use per-cycle statistics, normalised per product (cycle time and pressure change with the product). **Check ring wear**: the Cushion mean drops (exp, -2.5 mm) and its scatter triples. **Screw/barrel wear**: RecoveryTime rises linearly (+3 s) over 1000-3000 h.
- **Heater band** (zone 3) and **nozzle heater**: the zone output climbs to near 100 % while the zone temperature sags 12-15 C; P-F 4-48 h. Zone setpoints change with the resin at lot changes; normalise to the lot.
- **Vent clogging** is usage-driven on MouldShots (reset when a mould is hung): injection pressure +140 bar on an exp curve from 12k shots.
- Dryer: a DewPoint creep (desiccant, linear over weeks) against a fast RegenTemp collapse plus a DewPoint jump (regen heater). The **consequence** shows in the presses: the quality characteristic splayIndex (quality events) rises on the presses running dried resins. Chiller refrigerant leak: SuctionPressure down and Superheat up together.

## Food & beverage (bakery + dairy) (`food-beverage`)

Proposed **SITE-FOODS**.
- **Bakery:** spiral mixer (`batch`; Load and Discharge are producing phases of the mix cycle) -> tunnel oven (`continuousFlow`, loaves/min) -> spiral cooler (`continuousFlow`) -> slicer/bagger (`cyclic`) with metal-detector and checkweigher modules. They are coupled with a 2-batch dough buffer and a 400-loaf accumulation. The checkweigher follows product.packG.
- **Dairy** (ProcessCell/Unit): HTST (`continuousFlow`, L/min) -> rotary jug filler (`cyclic`, 24 valves; fill from product.fillMl), with an 8000 L surge tank, plus a CIP skid (`batch`: PreRinse, Caustic, IntRinse, Acid, FinalRinse, Sanitise, Drain, then a `Standby` phase in state Idle while it waits for the next circuit). The HTST cooling-section outlet follows the glycol chiller's supply temperature through peer.*.
- **Utilities:** glycol chiller, compressor, flour dust collector, meter.
- **Unit of work:** batch (the recipe drives the bake set and the HTST hold set).

Sizes: S = Bread line 1 and the HTST / filler cell with CIP; M = Bread line 1, dairy cell 1 with CIP, utilities; L = Two bread lines, two dairy cells, utilities.

Binding: site SITE-FOODS (proposed); 0 existing and 51 proposed nodes at size L.

### Failure modes

| Where | Mode | Category | Driver | Signals that move (at F) | Quality shift | At F |
|---|---|---|---|---|---|---|
| spiralMixer (2x) | `driveBeltSlip` Bowl / spiral drive belt slip | wear | MTBF 3000 h, onset->P 48-200 h, P-F 48-240 h | MotorPower x(1-0.18) exp (target); MixerSpeed x(1-0.06) exp (target) | doughTemp -1.5 | Fault BREAKDOWN |
| gearDrive (2x) | `gearboxBearingWear` Gearbox bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-1000 h | GearboxVibration running * 8 exp (target); GearboxOilTemp running * 15 exp (target) | - | Fault BREAKDOWN |
| gearDrive (2x) | `gearToothWear` Gear tooth pitting / wear | wear | MTBF 30000 h, onset->P 1000-3000 h, P-F 1000-3000 h | GearboxVibration running * 3 linear (target); GearboxVibration scatter x(1+1p) | - | Fault BREAKDOWN |
| tunnelOven (2x) | `zone2BurnerFouling` Zone 2 burner / heat-exchanger fouling | thermal | MTBF 3000 h, onset->P 100-400 h, P-F 100-400 h | Zone2BurnerOutput +35 exp (target); Zone2Temp -12 exp (target) | coreTemp -3, crustColour +4 | Slow OVEN_TEMP |
| tunnelOven (2x) | `bandDriveBearingWear` Band drive drum bearing wear | bearing | MTBF 10000 h, onset->P 300-1000 h, P-F 300-800 h | BandDriveVibration running * 6 exp (target); BandDriveCurrent x(1+0.15) exp (target) | - | Fault BREAKDOWN |
| tunnelOven (2x) | `bandMistracking` Oven band mistracking | structural | MTBF 2000 h, onset->P 12-72 h, P-F 24-96 h | BandTracking +35 linear (target) | - | Fault JAM |
| spiralCooler (2x) | `defrostFailure` Evaporator defrost failure (frost build-up) | thermal | MTBF 1500 h, onset->P 12-48 h, P-F 24-72 h | CoilDp +180 linear (target); AirTemp +6 linear (target); ProductExitTemp running * 8 linear (target) | exitTemp +8 | Slow DEFROST |
| conveyor (2x) | `gearboxBearingWear` Conveyor gearbox bearing wear | bearing | MTBF 10000 h, onset->P 300-1000 h, P-F 200-700 h | GearboxVibration running * 6 exp (target); GearboxTemp running * 15 exp (target) | - | Fault BREAKDOWN |
| conveyor (2x) | `beltMistracking` Belt mistracking (worn lagging / misaligned idler) | structural | MTBF 3000 h, onset->P 12-72 h, P-F 24-120 h | BeltTracking +30 linear (target); DriveCurrent x(1+0.1) linear (target) | - | Fault JAM |
| slicerBagger (2x) | `slicerBladeWear` Slicer band-blade wear | tooling | usage: BladeCycles P@300,000 F@420,000 | SlicerMotorCurrent running * 3 exp (target) | sliceThickness +0.6 | Fault TOOLING |
| metalDetector (2x) | `headBalanceDrift` Detector head balance drift | electrical | MTBF 4000 h, onset->P 48-200 h, P-F 100-400 h | BalanceDrift +45 linear (target); RejectRate running * 2.5 exp (target) | - | Fault QUALITY |
| checkweigher (4x) | `weighBeltWear` Weigh-belt / bearing wear (vibration scatter) | wear | MTBF 3000 h, onset->P 100-300 h, P-F 200-500 h | NetWeight scatter x(1+2p); UnderweightRate +1.5 exp (target) | - | Fault QUALITY |
| htstPasteurizer (2x) | `heatingPlateFouling` Heating-section protein fouling | process | MTBF 14 h, onset->P 2-5 h, P-F 3-6 h | HotWaterTemp +6 exp (target); HeatingSectionDp running * 0.9 exp (target); HoldTubeTemp -2.5 exp (target) | holdTempMin -2.5 | Fault CIP_DUE |
| htstPasteurizer (2x) | `regenPlatePinhole` Regenerator plate pinhole / gasket leak | structural | MTBF 8000 h, onset->P 200-800 h, P-F 200-800 h | RegenDiffPressure running * -0.4 linear (target) | - | Fault REGEN_LEAK + alarm |
| centrifugalPump (3x) | `pumpBearingWear` Pump bearing wear | bearing | MTBF 12000 h, onset->P 300-1000 h, P-F 200-700 h | BearingVibration running * 6 exp (target); BearingTemp running * 20 exp (target) | - | Fault BREAKDOWN |
| centrifugalPump (3x) | `impellerWear` Impeller / wear-ring wear | wear | MTBF 15000 h, onset->P 500-1500 h, P-F 700-2000 h | DischargePressure x(1-0.18) linear (target); Flow x(1-0.12) linear (target); MotorCurrent x(1-0.08) linear (target) | - | Slow BREAKDOWN |
| rotaryFiller (2x) | `fillValveSealWear` Fill-valve seal wear | wear | MTBF 3000 h, onset->P 100-300 h, P-F 200-600 h | FillVolume -8 exp; FillVolume scatter x(1+2p) | fillVolume -8 | Fault BREAKDOWN |
| rotaryFiller (2x) | `capperChuckWear` Capper chuck / clutch wear | tooling | usage: CapperChuckCycles P@1,200,000 F@1,800,000 | CapTorque -45 exp; CapTorque scatter x(1+2p) | capTorque -40 | Fault TOOLING |
| cipSkid (1x) | `heatExchangerFouling` CIP heat-exchanger fouling | thermal | MTBF 3000 h, onset->P 200-600 h, P-F 300-900 h | SteamValve +35 exp (target); SupplyTemp phase == 'Caustic' ? -6 : 0 exp (target) | causticTempMin -5 | Fault CIP_FAIL |
| cipSkid (1x) | `sprayDeviceBlockage` Spray device / return blockage | process | MTBF 2000 h, onset->P 24-120 h, P-F 48-200 h | SupplyPressure running * 1.2 linear (target); SupplyFlow x(1-0.3) linear (target) | - | Fault CIP_FAIL |
| chiller (1x) | `refrigerantLeak` Refrigerant leak (undercharge) | thermal | MTBF 15000 h, onset->P 200-1000 h, P-F 300-1200 h | SuctionPressure running * -0.9 exp (target); Superheat running * 9 exp (target); SupplyTemp running * 3.5 exp (target) | - | Fault REFRIGERATION + alarm |
| chiller (1x) | `condenserFouling` Condenser coil fouling | thermal | MTBF 8000 h, onset->P 300-1000 h, P-F 500-1500 h | CondenserPressure running * 3.5 exp (target); CompressorCurrent x(1+0.12) exp (target) | - | Fault REFRIGERATION + alarm |
| airCompressor (1x) | `oilCoolerFouling` Oil cooler fouling (airend runs hot) | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 300-900 h | AirendTemp running * 35 exp (target) | - | Fault OVERTEMP + alarm |
| airCompressor (1x) | `separatorLoading` Air/oil separator element loading | pneumatic | MTBF 4000 h, onset->P 200-800 h, P-F 300-1000 h | SeparatorDp running * 0.8 exp (target); Power x(1+0.07) exp | - | Fault FILTER |
| airCompressor (1x) | `motorBearingWear` Drive motor bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 200-700 h | MotorVibration running * 7 exp (target); MotorBearingTemp running * 18 exp (target) | - | Fault BREAKDOWN |
| dustCollector (1x) | `bagBlinding` Filter bag blinding | process | MTBF 6000 h, onset->P 200-800 h, P-F 300-900 h | DifferentialPressure running * 1100 exp (target); Airflow x(1-0.3) exp (target); FanMotorCurrent x(1-0.12) exp (target) | - | Slow FILTER |
| dustCollector (1x) | `bagRupture` Filter bag rupture (emissions) | process | MTBF 5000 h, onset->P 1-12 h, P-F 4-48 h | Emissions running * 25 exp (target); DifferentialPressure running * -120 linear (target) | - | Fault FILTER + alarm |
| dustCollector (1x) | `fanBearingWear` ID fan bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-900 h | FanVibration running * 8 exp (target) | - | Fault BREAKDOWN |
| plantPowerMeter (1x) | `capacitorBankDegradation` PF-correction capacitor bank degradation | electrical | MTBF 20000 h, onset->P 500-1500 h, P-F 700-2000 h | PowerFactor -0.12 linear (target) | - | Slow POWER_QUALITY |
| plantPowerMeter (1x) | `incomerHotJoint` Loose / oxidised incomer busbar joint | electrical | MTBF 30000 h, onset->P 200-1000 h, P-F 300-1500 h | IncomerJointTemp +45 exp (target); CurrentImbalance +4 exp (target) | - | Fault ELECTRICAL + alarm |

### Detector notes

- **HTST fouling** builds in every 12-16 h run (P-F 3-6 h): HotWaterTemp and HeatingSectionDp climb while HoldTubeTemp sags. At F the hold drops under 72.0 C, FlowDiverted goes true (it returns to forward flow 0.3 C above the limit, so it does not chatter) and the unit stops for CIP. **Regen pinhole**: RegenDiffPressure falls linearly toward the 0.14 bar legal minimum; F is a severity-5 critical alarm. A weak glycol chiller (refrigerant leak) shows up as a warmer HTST CoolingOutletTemp.
- Bakery: the Zone 2 burner output rises while Zone2Temp sags (Slow at F, under-baked coreTemp). Band-drive bearing shows as vibration plus current; mistracking as a linear BandTracking drift. Spiral-cooler defrost failure: CoilDp, AirTemp and ProductExitTemp rise linearly.
- Usage: slicer blades (BladeCycles, start part-worn, P at 300k loaves) raise SlicerMotorCurrent; capper chucks (CapperChuckCycles, P at 1.2 M caps) drop CapTorque. Fill-valve seal wear lowers FillVolume, and the filler checkweigher NetWeight follows it through wu.FillVolume.
- Metal-detector head drift: BalanceDrift linear, with an exp rise in RejectRate (false rejects). CIP: the heat exchanger opens the SteamValve and misses the caustic temperature, but only in the Caustic phase.

## Aerospace structures (5-axis machining + composites) (`aerospace`)

Proposed **SITE-AERO**. 5-axis machining centres (`cyclic`, one op of 25-40 min per cycle) for aluminium (24k rpm) and titanium (high torque), each with spindle (with drawbar clamp force), 70 bar coolant and CNC-control modules and an extra rotary-table torque signal; an ISO 8 lay-up **cleanroom** (`continuousFlow`, plies/min) whose RoomTemp follows the plant chiller through peer.*; cure **autoclaves** (`batch`: Load, LeakCheck, Pressurise, Ramp, Dwell, Cool, Vent, Unload; temperature and pressure integrate at limited ramp rates; Load/Unload are Changeover with reasons LOAD/UNLOAD); a scanning **CMM** (`cyclic`). Utilities: compressor, chiller, CFRP dust collector, meter. Unit of work: lot (alloy or prepreg system with cure temperature and pressure).

Sizes: S = Two 5-axis centres, cleanroom, one autoclave, one CMM; M = Two 5-axis centres, composites (cleanroom, two autoclaves), CMM, utilities; L = Four 5-axis centres, composites, two CMMs, utilities.

Binding: site SITE-AERO (proposed); 0 existing and 41 proposed nodes at size L.

### Failure modes

| Where | Mode | Category | Driver | Signals that move (at F) | Quality shift | At F |
|---|---|---|---|---|---|---|
| cncMachiningCenter (4x) | `toolWear` Critical cutting tool wear | tooling | usage: ToolCutMinutes P@360 F@540 | ToolMonitorLoad +45 exp; MachinePower running * 0.25 * param.cutKw exp (target) | featureDeviation +18 | Fault TOOLING |
| cncMachiningCenter (4x) | `zAxisBallScrewWear` Z-axis ball screw / support bearing wear | wear | MTBF 15000 h, onset->P 500-1500 h, P-F 500-2000 h | AxisZLoad running * 10 exp (target); AxisZLoad scatter x(1+2p) | featureDeviation +12 | Fault BREAKDOWN |
| cncMachiningCenter (4x) | `rotaryTableBearingWear` Rotary table (B/C axis) bearing wear | bearing | MTBF 12000 h, onset->P 300-1000 h, P-F 300-1000 h | RotaryAxisTorque running * 14 exp (target); RotaryAxisTorque scatter x(1+1.5p) | featureDeviation +8 | Fault BREAKDOWN |
| cncSpindle (4x) | `spindleBearingWear` Spindle bearing wear | bearing | MTBF 10000 h, onset->P 300-1200 h, P-F 300-1000 h | SpindleVibration running * 4.5 exp (target); SpindleBearingTemp running * 14 exp (target) | - | Fault BREAKDOWN |
| cncSpindle (4x) | `drawbarSpringFatigue` Drawbar disc-spring fatigue (clamp force loss) | wear | MTBF 6000 h, onset->P 500-1500 h, P-F 300-900 h | ClampForce x(1-0.38) exp; SpindleVibration scatter x(1+1.5p) | featureDeviation +10 | Fault BREAKDOWN |
| coolantSystem (4x) | `concentrationDrift` Coolant concentration drift (over-dilution) | process | MTBF 700 h, onset->P 24-96 h, P-F 48-168 h | Concentration -3.2 linear (target) | - | Fault COOLANT |
| coolantSystem (4x) | `bacterialDegradation` Bacterial degradation of the fluid (pH loss) | process | MTBF 3000 h, onset->P 100-300 h, P-F 100-400 h | CoolantPh -1.4 linear (target); Concentration -0.8 linear (target) | - | Fault COOLANT |
| coolantSystem (4x) | `coolantFilterClogging` Coolant filter clogging | process | MTBF 1500 h, onset->P 24-120 h, P-F 48-200 h | FilterDp running * 1.4 exp (target); CoolantPressure x(1-0.35) exp (target) | - | Fault FILTER |
| cncControl (4x) | `cabinetCoolerFailure` Cabinet cooler degradation | thermal | MTBF 15000 h, onset->P 48-200 h, P-F 48-240 h | CabinetTemp +18 exp (target) | - | Fault ELECTRICAL + alarm |
| cncControl (4x) | `encoderBatteryDepletion` Absolute encoder battery depletion | electrical | MTBF 9000 h, onset->P 500-1500 h, P-F 300-1000 h | EncoderBatteryV -1.8 linear (target) | - | Fault ELECTRICAL |
| cleanroom (1x) | `ahuFilterLoading` AHU filter bank loading | process | MTBF 4000 h, onset->P 100-400 h, P-F 300-900 h | FilterDp +280 linear (target); SupplyAirflow x(1-0.2) linear (target); RoomDp -7 linear (target) | - | Slow ENV_SPEC |
| cleanroom (1x) | `humidifierFailure` AHU humidifier failure | process | MTBF 3000 h, onset->P 24-120 h, P-F 24-120 h | RoomRh -20 exp (target) | - | Fault ENV_SPEC |
| cleanroom (1x) | `ahuFanBeltWear` AHU fan belt wear / slip | wear | MTBF 5000 h, onset->P 100-300 h, P-F 100-400 h | SupplyAirflow x(1-0.15) exp (target); RoomDp -6 exp (target); Particles05 x(1+0.6) exp (target) | - | Fault BREAKDOWN |
| autoclave (2x) | `heaterBankFailure` Heater bank element failure | electrical | MTBF 4000 h, onset->P 100-500 h, P-F 100-500 h | HeaterOutput running * 30 exp (target); AirTemp phase == 'Ramp' ? -0.012 : 0 exp (target) | cureTempDev -3 | Fault ELECTRICAL |
| autoclave (2x) | `vacuumPumpWear` Vacuum pump wear (bag vacuum loss) | pneumatic | MTBF 6000 h, onset->P 200-600 h, P-F 300-900 h | BagVacuum sp.vacBar < 0 ? 0.25 : 0 linear (target) | porosityPct +1.5 | Fault VACUUM |
| autoclave (2x) | `circulationFanBearingWear` Circulation fan bearing wear | bearing | MTBF 12000 h, onset->P 300-1000 h, P-F 300-900 h | FanVibration running * 6 exp (target); FanMotorTemp running * 15 exp (target) | - | Fault BREAKDOWN |
| autoclave (2x) | `doorSealLeak` Door seal degradation (N2 leak) | pneumatic | MTBF 5000 h, onset->P 48-200 h, P-F 100-400 h | NitrogenFlow sp.pressBar > 0 ? 40 : 0 exp (target) | - | Fault DOOR_SEAL |
| cmm (2x) | `stylusWear` Stylus tip wear (scanning) | tooling | usage: ProbeHits P@200,000 F@300,000 | ProbeQualError +2.5 exp; MeasuredDeviationMax scatter x(1+1p) | - | Fault TOOLING |
| cmm (2x) | `airSupplyDegradation` Air-bearing supply degradation (filter / regulator) | pneumatic | MTBF 4000 h, onset->P 48-200 h, P-F 100-300 h | AirBearingPressure -0.9 exp (target) | - | Fault AIR_SUPPLY |
| cmm (2x) | `labHvacDrift` Metrology lab HVAC degradation | thermal | MTBF 3000 h, onset->P 48-200 h, P-F 48-200 h | LabTemp +2.5 linear (target); TempGradient +0.8 linear (target); MeasuredDeviationMax +8 linear | - | Fault ENV_SPEC |
| airCompressor (1x) | `oilCoolerFouling` Oil cooler fouling (airend runs hot) | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 300-900 h | AirendTemp running * 35 exp (target) | - | Fault OVERTEMP + alarm |
| airCompressor (1x) | `separatorLoading` Air/oil separator element loading | pneumatic | MTBF 4000 h, onset->P 200-800 h, P-F 300-1000 h | SeparatorDp running * 0.8 exp (target); Power x(1+0.07) exp | - | Fault FILTER |
| airCompressor (1x) | `motorBearingWear` Drive motor bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 200-700 h | MotorVibration running * 7 exp (target); MotorBearingTemp running * 18 exp (target) | - | Fault BREAKDOWN |
| chiller (1x) | `refrigerantLeak` Refrigerant leak (undercharge) | thermal | MTBF 15000 h, onset->P 200-1000 h, P-F 300-1200 h | SuctionPressure running * -0.9 exp (target); Superheat running * 9 exp (target); SupplyTemp running * 3.5 exp (target) | - | Fault REFRIGERATION + alarm |
| chiller (1x) | `condenserFouling` Condenser coil fouling | thermal | MTBF 8000 h, onset->P 300-1000 h, P-F 500-1500 h | CondenserPressure running * 3.5 exp (target); CompressorCurrent x(1+0.12) exp (target) | - | Fault REFRIGERATION + alarm |
| dustCollector (1x) | `bagBlinding` Filter bag blinding | process | MTBF 6000 h, onset->P 200-800 h, P-F 300-900 h | DifferentialPressure running * 1100 exp (target); Airflow x(1-0.3) exp (target); FanMotorCurrent x(1-0.12) exp (target) | - | Slow FILTER |
| dustCollector (1x) | `bagRupture` Filter bag rupture (emissions) | process | MTBF 5000 h, onset->P 1-12 h, P-F 4-48 h | Emissions running * 25 exp (target); DifferentialPressure running * -120 linear (target) | - | Fault FILTER + alarm |
| dustCollector (1x) | `fanBearingWear` ID fan bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-900 h | FanVibration running * 8 exp (target) | - | Fault BREAKDOWN |
| plantPowerMeter (1x) | `capacitorBankDegradation` PF-correction capacitor bank degradation | electrical | MTBF 20000 h, onset->P 500-1500 h, P-F 700-2000 h | PowerFactor -0.12 linear (target) | - | Slow POWER_QUALITY |
| plantPowerMeter (1x) | `incomerHotJoint` Loose / oxidised incomer busbar joint | electrical | MTBF 30000 h, onset->P 200-1000 h, P-F 300-1500 h | IncomerJointTemp +45 exp (target); CurrentImbalance +4 exp (target) | - | Fault ELECTRICAL + alarm |

### Detector notes

- Autoclave signals are phase-driven: AirTemp and Pressure ramp at limited rates, and PartTempLag trails AirTemp. **Heater bank failure**: HeaterOutput +30 % (exp) and the Ramp-phase heat-up rate drops from 2.5 to about 1.8 C/min (an effect on the integrate rate), so the load lags into the Dwell. **Vacuum pump wear**: BagVacuum rises linearly from -0.92 toward -0.67 bar g during vacuum phases. **Door seal**: N2 make-up flow up, only under pressure. Fan bearing: vibration plus motor temperature.
- Cleanroom: AHU filter loading is linear (FilterDp up, SupplyAirflow and RoomDp down). Humidifier failure drops RoomRh by 20 points in 24-120 h (lay-up stops below 35 %RH). Fan-belt slip lowers airflow and RoomDp and raises particles. A chiller refrigerant leak warms RoomTemp through peer.*.
- 5-axis: tool wear on ToolCutMinutes (reset at changeover; P at 360 min, F at 540), spindle bearings, drawbar spring fatigue (spindle module: ClampForce down, vibration scatter up), Z ball screw, rotary-table bearing (RotaryAxisTorque), coolant concentration/pH, cabinet cooler and encoder battery.
- CMM: stylus wear on ProbeHits (ProbeQualError exp), air-bearing supply pressure decline, lab HVAC drift (LabTemp/TempGradient linear; MeasuredDeviationMax follows).

## Still unrealistic or open (see the agent D report)

- **Continuous-flow changeovers:** the engine starts one on about 30 % of unit-of-work handoffs whenever
  a machine has more than one product. That frequency cannot be set from a profile; the caster
  changeover is kept short (5-15 min) to compensate.
- **Run-to-failure tooling:** the sim never changes a tool on condition. A cutting tool, tip or socket
  that reaches F breaks, even though a real shop would swap it on a tool-life count. The P/F
  thresholds sit above typical lot lengths, so only long lots fail.
- **Time-driven modes are rare in 14 days:** most have MTBFs of thousands of running hours. Use the
  `faultRate` tunable or injection to see them in a short backfill.
- **HTST divert time:** FlowDiverted is true for about 12 % of the time, because the hold stays low
  through the CIP_DUE fault until the repair clears the fouling.
- **Splay only:** a wet resin dryer shows up in the presses as splayIndex quality events. It does not
  change any press process signal.
