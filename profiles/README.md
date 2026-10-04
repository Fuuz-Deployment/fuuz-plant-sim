# Plant-type profiles (agent D)

Five plant types and the shared archetypes they use. Everything here is data checked by
`node contracts/validate.mjs` (schema, references, expression names, bindings against the
mesIsa95 snapshot). Semantics follow [contracts/profile.md](../contracts/profile.md).

- `_archetypes/`: 48 archetypes. Shared utilities and generic modules are listed below; the
  coil / steel-processing archetypes are agent E's.
- `<plantType>/profile.json` and `../hierarchy/bindings/<plantType>.json` for metal-fab, steel-mill,
  plastics-molding, food-beverage, aerospace.

**This file is written for detector design (agent F).** It says which signals move for each
failure mode and how, so you never need to read `sim_truth`. Effects use the contract curves:
`linear` = p, `exp` = the P-F curve (most of the change near F), `step` = 0 -> 1 at P,
`noise` = scatter x (1 + m*p). Most effects on running machines are written as `running * m`, so
they are present only while the machine runs.

## Shared archetypes (reuse these)

| Archetype | Kind | Use for | Failure modes |
|---|---|---|---|
| `airCompressor` | machine | compressor room (continuousFlow, rateUnit m3) | oilCoolerFouling, separatorLoading, motorBearingWear |
| `plantPowerMeter` | machine | main incomer (continuousFlow, rateUnit kWh, uowDurationMin 1440) | capacitorBankDegradation, incomerHotJoint |
| `chiller` | machine | process / glycol chiller (continuousFlow) | refrigerantLeak, condenserFouling |
| `coolingTower` | machine | open cooling tower + pump (continuousFlow) | fanGearboxBearingWear, fillScaling |
| `dustCollector` | machine | baghouse / fume / dust collector (continuousFlow) | bagBlinding, bagRupture, fanBearingWear |
| `hydraulicStation` | machine | host WorkUnit for a central HPU (put hydraulicPowerUnit modules under it) | accumulatorBladderLeak |
| `hydraulicPowerUnit` | module | any machine-mounted HPU (presses, levelers, EAF regulation, caster segments); reads only running + params | returnFilterLoading, pumpWear, externalSealLeak |
| `gearDrive` | module | main drive motor + gearbox under any machine | gearboxBearingWear, gearToothWear |
| `centrifugalPump` | module | pumps under any machine (descaler, CIP, booster) | pumpBearingWear, impellerWear |
| `conveyor` | module | belt/chain drives under cyclic or flow machines (reads speedPct) | gearboxBearingWear, beltMistracking |
| `robot` | module | robots under cyclic machines (per-cycle torque) | axis2ReducerWear |
| `cncSpindle` | module | milling/turning/grinding spindles | spindleBearingWear |
| `coolantSystem` | module | machine-tool coolant | concentrationDrift, bacterialDegradation, coolantFilterClogging |
| `cncControl` | module | CNC cabinet (ControlModule) | cabinetCoolerFailure, encoderBatteryDepletion |

Shared hydraulic, pump and drive modules read only `running` and `param.*`, so they work under
batch machines too (where `speed`/`speedPct`/`load` are not defined by the contract).

## Tag counts (from the validator)

| Plant type | S | M | L |
|---|---|---|---|
| metal-fab | 6 machines, 169 tags (45 push, 12 B), ~103/s | 17 machines, 445 tags (117 push, 34 B), ~280/s | 20 machines, 526 tags (139 push, 40 B), ~334/s |
| steel-mill | 4 machines, 128 tags (34 push, 8 B), ~84/s | 10 machines, 287 tags (74 push, 20 B), ~183/s | 14 machines, 419 tags (109 push, 28 B), ~268/s |
| plastics-molding | 5 machines, 191 tags (40 push, 10 B), ~121/s | 14 machines, 476 tags (103 push, 28 B), ~301/s | 22 machines, 816 tags (173 push, 44 B), ~523/s |
| food-beverage | 7 machines, 180 tags (44 push, 14 B), ~115/s | 11 machines, 273 tags (68 push, 22 B), ~176/s | 17 machines, 425 tags (105 push, 34 B), ~272/s |
| aerospace | 5 machines, 134 tags (35 push, 10 B), ~78/s | 10 machines, 252 tags (66 push, 20 B), ~155/s | 13 machines, 339 tags (87 push, 26 B), ~207/s |

`push` counts include the four standard pushed tags per WorkUnit (Speed, GoodCount, ScrapCount,
RunHours), which alone are 11-15 % of all tags. Archetype signals push only what an engineer wants
trended in the MES (18-26 % of the archetype signals, about 10 % of all tags), so the total is
21-27 %. Everything else stays at the edge (QuestDB) for the detectors.

## Metal fabrication & machining (Detroit) (`metal-fab`)

Binds to the real **SITE-DETROIT**. AREA-MACHINING and AREA-ASSEMBLY mirror mesIsa95 exactly (MILL-01 with its existing SPINDLE-MILL-01, COOLANT-MILL-01 and PLC-MILL-01; MILL-02; LATHE-01; GRINDER-01; PRESS-01 -> TORQUE-STN-01 coupled with a 20-part buffer). OSP-HEATTREAT is outside processing and is not modelled. Proposed: modules under the existing WorkUnits, AREA-FAB (2 fiber lasers, 3 press brakes, 4 robotic MIG cells, a powder-coat line) and AREA-UTIL (2 compressors, main meter, fume collector). Unit of work: work order. All machines are autonomous `cyclic` except the powder line (`continuousFlow`) and the utilities.

Sizes: S = Existing app equipment only (6 WorkUnits): the first gateway test; M = Existing machining + assembly, one laser, two brakes, two weld cells, powder coat, utilities; L = Everything: two lasers, three brakes, four weld cells.

Binding: site SITE-DETROIT (existing); 19 existing and 47 proposed nodes at size L.

### Failure modes

| Where | Mode | Category | Driver | Signals that move (at F) | Quality shift | At F |
|---|---|---|---|---|---|---|
| cncMachiningCenter (2x) | `toolWear` Critical cutting tool wear | tooling | usage: ToolCutMinutes P@300 F@420 | ToolMonitorLoad +45 exp; MachinePower running * 0.25 * param.cutKw exp | featureDeviation +18 | Fault TOOLING |
| cncMachiningCenter (2x) | `zAxisBallScrewWear` Z-axis ball screw / support bearing wear | wear | MTBF 15000 h, onset->P 500-1500 h, P-F 500-2000 h | AxisZLoad running * 10 exp; AxisZLoad scatter x(1+2p) | featureDeviation +12 | Fault BREAKDOWN |
| cncMachiningCenter (2x) | `drawbarSpringFatigue` Drawbar disc-spring fatigue (clamp force loss) | wear | MTBF 6000 h, onset->P 500-1500 h, P-F 300-900 h | ClampForce -7 exp; ToolMonitorLoad scatter x(1+4p) | featureDeviation +10 | Fault BREAKDOWN |
| cncSpindle (4x) | `spindleBearingWear` Spindle bearing wear | bearing | MTBF 10000 h, onset->P 300-1200 h, P-F 300-1000 h | SpindleVibration running * 4.5 exp; SpindleBearingTemp running * 14 exp | - | Fault BREAKDOWN |
| coolantSystem (4x) | `concentrationDrift` Coolant concentration drift (over-dilution) | process | MTBF 700 h, onset->P 24-96 h, P-F 48-168 h | Concentration -3.2 linear | - | Fault COOLANT |
| coolantSystem (4x) | `bacterialDegradation` Bacterial degradation of the fluid (pH loss) | process | MTBF 3000 h, onset->P 100-300 h, P-F 100-400 h | CoolantPh -1.4 linear; Concentration -0.8 linear | - | Fault COOLANT |
| coolantSystem (4x) | `coolantFilterClogging` Coolant filter clogging | process | MTBF 1500 h, onset->P 24-120 h, P-F 48-200 h | FilterDp running * 1.4 exp; CoolantPressure x(1-0.35) exp | - | Fault FILTER |
| cncControl (2x) | `cabinetCoolerFailure` Cabinet cooler degradation | thermal | MTBF 15000 h, onset->P 48-200 h, P-F 48-240 h | CabinetTemp +18 exp | - | Fault ELECTRICAL + alarm |
| cncControl (2x) | `encoderBatteryDepletion` Absolute encoder battery depletion | electrical | MTBF 9000 h, onset->P 500-1500 h, P-F 300-1000 h | EncoderBatteryV -1.8 linear | - | Fault ELECTRICAL |
| cncLathe (1x) | `insertWear` Turning insert wear | tooling | usage: ToolCutMinutes P@200 F@300 | ToolMonitorLoad +40 exp; MachinePower running * 0.2 * param.cutKw exp | featureDeviation +15 | Fault TOOLING |
| cncLathe (1x) | `turretIndexWear` Turret clamp / Hirth coupling wear | wear | MTBF 12000 h, onset->P 500-1500 h, P-F 300-1000 h | TurretIndexTime +0.6 exp | featureDeviation +8 | Fault BREAKDOWN |
| cncLathe (1x) | `chuckCylinderLeak` Chuck cylinder / rotary union leak | hydraulic | MTBF 8000 h, onset->P 24-200 h, P-F 24-200 h | ChuckPressure -10 exp | featureDeviation +20 | Fault HYDRAULIC + alarm |
| cncGrinder (1x) | `wheelLoading` Wheel loading / glazing between dresses | tooling | usage: PartsSinceDress P@150 F@220 | GrindPower param.grindKw * 0.4 exp | surfaceRa +0.35, featureDeviation +6 | Fault TOOLING |
| cncGrinder (1x) | `wheelImbalance` Wheel imbalance (coolant soak / uneven wear) | process | MTBF 1500 h, onset->P 12-72 h, P-F 24-120 h | WheelImbalance running * 1.6 exp | surfaceRa +0.2 | Fault TOOLING |
| assemblyPress (1x) | `nestWear` Press nest / pilot pin wear | tooling | usage: NestCycles P@30,000 F@45,000 | FinalPosition +0.15 linear; PeakForce scatter x(1+2p) | pressDepth +0.12 | Fault TOOLING |
| assemblyPress (1x) | `cylinderSealBypass` Press cylinder seal bypass | hydraulic | MTBF 6000 h, onset->P 100-400 h, P-F 200-700 h | ApproachTime +0.5 exp; PeakForce x(1-0.06) exp | pressForce -3 | Fault HYDRAULIC |
| hydraulicPowerUnit (4x) | `returnFilterLoading` Return filter loading | hydraulic | MTBF 2500 h, onset->P 50-200 h, P-F 200-600 h | FilterDp running * 3.2 exp | - | Fault FILTER + alarm |
| hydraulicPowerUnit (4x) | `pumpWear` Hydraulic pump internal wear | hydraulic | MTBF 8000 h, onset->P 200-600 h, P-F 300-900 h | CaseDrainFlow running * param.caseDrainLpm * 2.5 exp; OilTemp +7 exp; SystemPressure x(1-0.06) exp; PumpVibration running * 2.5 exp | - | Fault HYDRAULIC |
| hydraulicPowerUnit (4x) | `externalSealLeak` External seal / hose leak | hydraulic | MTBF 5000 h, onset->P 24-120 h, P-F 48-240 h | ReservoirLevel -30 linear | - | Fault HYDRAULIC + alarm |
| torqueStation (1x) | `socketWear` Socket / bit wear (cam-out) | tooling | usage: SocketCycles P@25,000 F@36,000 | FinalAngle +8 exp; FinalAngle scatter x(1+3p); FinalTorque scatter x(1+1.5p) | jointTorque -1 | Fault TOOLING |
| torqueStation (1x) | `nutrunnerGearboxWear` Nutrunner planetary gearbox wear | wear | MTBF 8000 h, onset->P 300-900 h, P-F 300-900 h | RundownTime +0.6 exp; FinalTorque scatter x(1+1.2p) | jointTorque -0.8 | Fault BREAKDOWN |
| fiberLaser (2x) | `windowContamination` Protective window contamination (spatter) | process | MTBF 150 h, onset->P 2-12 h, P-F 6-36 h | WindowContamination running * 70 exp; CuttingHeadTemp running * 25 exp | edgeDross +0.12 | Fault CONSUMABLE |
| fiberLaser (2x) | `nozzleWear` Cutting nozzle wear | tooling | usage: PierceCount P@3,000 F@4,500 | AssistGasFlow x(1+0.3) exp | edgeDross +0.15 | Fault TOOLING |
| fiberLaser (2x) | `diodeDegradation` Laser pump-diode degradation | electrical | MTBF 30000 h, onset->P 1000-3000 h, P-F 1000-3000 h | DiodeCurrentPct running * 18 linear; LaserPower x(1-0.08) exp | - | Fault ELECTRICAL |
| pressBrake (3x) | `toolingWear` Punch / die shoulder wear and galling (stainless, abrasive jobs) | tooling | usage: BendCount P@80,000 F@120,000 | BendAngle +0.9 exp; PeakTonnage +6 exp | bendAngle +0.9 | Fault TOOLING |
| pressBrake (3x) | `proportionalValveDrift` Y1/Y2 proportional valve wear (sync drift) | hydraulic | MTBF 8000 h, onset->P 200-800 h, P-F 300-900 h | RamParallelism +0.35 exp; BendAngle scatter x(1+3p) | bendAngle +0.5 | Fault HYDRAULIC |
| pressBrake (3x) | `safetyValveDegradation` Safety valve block degradation (stopping time) | hydraulic | MTBF 20000 h, onset->P 200-1000 h, P-F 200-700 h | StoppingTime +70 exp | - | Fault SAFETY + alarm |
| weldCell (4x) | `contactTipWear` Contact tip wear (bore ovality) | tooling | usage: TipArcStarts P@1,500 F@2,200 | ArcVoltage scatter x(1+5p); WeldCurrent scatter x(1+5p) | weldLegSize -0.3 | Fault TOOLING |
| weldCell (4x) | `wireFeederSlip` Wire feeder drive-roll wear / liner drag | wear | MTBF 3000 h, onset->P 48-200 h, P-F 48-200 h | WireFeedSpeed scatter x(1+8p); WireFeedSpeed running * -0.6 exp; WireFeedMotorCurrent running * 1.2 exp | weldLegSize -0.4 | Fault BREAKDOWN |
| weldCell (4x) | `gasCoverageLoss` Shielding gas coverage loss (leak / spatter in nozzle) | process | MTBF 1500 h, onset->P 1-12 h, P-F 4-48 h | GasFlow x(1-0.45) exp | porosityIndex +1.2 | Fault QUALITY |
| robot (4x) | `axis2ReducerWear` J2 RV-reducer wear | wear | MTBF 20000 h, onset->P 500-1500 h, P-F 500-1500 h | Axis2TorqueRms +10 exp; Axis2ReducerTemp running * 12 exp; GreaseIronPpm +650 exp | - | Fault BREAKDOWN |
| powderCoatLine (1x) | `cureBurnerDegradation` Cure oven burner degradation | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 200-600 h | CureBurnerOutput +40 exp; CureOvenTemp -14 exp | partMetalTemp -12 | Fault BREAKDOWN |
| powderCoatLine (1x) | `pretreatContamination` Final rinse contamination (DI exhaustion / drag-in) | process | MTBF 800 h, onset->P 24-96 h, P-F 24-96 h | RinseConductivity +120 linear | - | Fault QUALITY |
| powderCoatLine (1x) | `powderPumpWear` Powder pump venturi / throat wear | wear | MTBF 1500 h, onset->P 48-200 h, P-F 100-400 h | PowderFlow x(1-0.28) linear | filmThickness -18 | Fault TOOLING |
| conveyor (1x) | `gearboxBearingWear` Conveyor gearbox bearing wear | bearing | MTBF 10000 h, onset->P 300-1000 h, P-F 200-700 h | GearboxVibration running * 6 exp; GearboxTemp running * 15 exp | - | Fault BREAKDOWN |
| conveyor (1x) | `beltMistracking` Belt mistracking (worn lagging / misaligned idler) | structural | MTBF 3000 h, onset->P 12-72 h, P-F 24-120 h | BeltTracking +30 linear; DriveCurrent x(1+0.1) linear | - | Fault JAM |
| airCompressor (2x) | `oilCoolerFouling` Oil cooler fouling (airend runs hot) | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 300-900 h | AirendTemp running * 35 exp | - | Fault OVERTEMP + alarm |
| airCompressor (2x) | `separatorLoading` Air/oil separator element loading | pneumatic | MTBF 4000 h, onset->P 200-800 h, P-F 300-1000 h | SeparatorDp running * 0.8 exp; Power x(1+0.07) exp | - | Fault FILTER |
| airCompressor (2x) | `motorBearingWear` Drive motor bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 200-700 h | MotorVibration running * 7 exp; MotorBearingTemp running * 18 exp | - | Fault BREAKDOWN |
| plantPowerMeter (1x) | `capacitorBankDegradation` PF-correction capacitor bank degradation | electrical | MTBF 20000 h, onset->P 500-1500 h, P-F 700-2000 h | PowerFactor -0.12 linear | - | Slow POWER_QUALITY |
| plantPowerMeter (1x) | `incomerHotJoint` Loose / oxidised incomer busbar joint | electrical | MTBF 30000 h, onset->P 200-1000 h, P-F 300-1500 h | IncomerJointTemp +45 exp; CurrentImbalance +4 exp | - | Fault ELECTRICAL + alarm |
| dustCollector (1x) | `bagBlinding` Filter bag blinding | process | MTBF 6000 h, onset->P 200-800 h, P-F 300-900 h | DifferentialPressure running * 1100 exp; Airflow x(1-0.3) exp; FanMotorCurrent x(1-0.12) exp | - | Slow FILTER |
| dustCollector (1x) | `bagRupture` Filter bag rupture (emissions) | process | MTBF 5000 h, onset->P 1-12 h, P-F 4-48 h | Emissions running * 25 exp; DifferentialPressure running * -120 linear | - | Fault FILTER + alarm |
| dustCollector (1x) | `fanBearingWear` ID fan bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-900 h | FanVibration running * 8 exp | - | Fault BREAKDOWN |

### Detector notes

- Tool / insert / nest / socket / nozzle / tip wear are **usage-driven**: watch the per-cycle signal (ToolMonitorLoad, FinalPosition, FinalAngle scatter, AssistGasFlow, ArcVoltage scatter) against the usage counter (ToolCutMinutes, NestCycles, SocketCycles, PierceCount, TipArcStarts, BendCount). Counters reset at changeover or repair, so most runs end before P; long runs show the exp rise.
- Bearing modes: vibration (mm/s RMS) and bearing temperature rise together, exp shape, P-F weeks. Normalise by running state: the add effects are gated by `running`, so the symptom vanishes instantly when a machine stops (a sim artefact, see contract notes).
- Press brake **StoppingTime** is a safety trend: an exp rise of up to +70 ms over 200-700 h ends in a severity-5 critical alarm. Detect on the trend, never wait for the alarm.
- Coolant concentration and pH drift linearly (fluid degradation, not sensor drift); a sensor DRIFT fault creeps at 1 % of span per minute, much faster, and goes Bad_OutOfRange.

## Steel mini-mill (EAF, LF, caster, hot strip mill) (`steel-mill`)

Proposed **SITE-MILL**. Melt line(s) as ProcessCell/Unit: **EAF** (`batch`: Charge1, Bore, Melt1, Charge2, Melt2, Refine, Tap; 42-59 min tap-to-tap) -> **ladle furnace** (`batch`: Arrive, Heat1, Alloy, Heat2, Trim, Depart) -> **slab caster** (`continuousFlow`, t/min, one heat per unit of work), coupled with one-heat buffers. Hot rolling: **walking-beam reheat furnace** (`continuousFlow`) -> **hot strip mill** (`cyclic`, one slab per cycle, a unit of work is a rolling schedule between work-roll changes) with a 10-slab buffer. Utilities: cooling tower, EAF baghouse, compressors, 34.5 kV bus meter, central hydraulic station (L). Unit of work: heat (grade, tap weight, tap target, slab width).

Sizes: S = Melt line 1 (EAF, LF, caster) and the EAF baghouse; M = One melt line, reheat furnace, hot strip mill, utilities; L = Two melt lines, hot mill, utilities with a central hydraulic station.

Binding: site SITE-MILL (proposed); 0 existing and 46 proposed nodes at size L.

### Failure modes

| Where | Mode | Category | Driver | Signals that move (at F) | Quality shift | At F |
|---|---|---|---|---|---|---|
| eafFurnace (2x) | `hearthRefractoryWear` Hearth / bottom refractory wear | wear | usage: HearthHeats P@900 F@1,300 | BottomShellTemp +180 exp | - | Fault RELINE + alarm |
| furnaceTransformer (4x) | `insulationDegradation` Winding insulation degradation (DGA) | electrical | MTBF 40000 h, onset->P 300-1000 h, P-F 500-2000 h | DgaHydrogen +600 exp; WindingHotSpot +8 exp | - | Fault ELECTRICAL + alarm |
| furnaceTransformer (4x) | `oilCoolerFouling` Oil-water cooler fouling | thermal | MTBF 10000 h, onset->P 200-800 h, P-F 300-1000 h | TopOilTemp +16 exp; CoolingWaterFlow x(1-0.3) exp | - | Slow POWER_LIMIT |
| waterCooledPanels (2x) | `panelLeak` Water-cooled panel leak | structural | MTBF 4000 h, onset->P 2-24 h, P-F 3-24 h | FlowImbalance +18 exp; OffgasH2 +4 exp | - | Fault WATER_LEAK + alarm |
| hydraulicPowerUnit (6x) | `returnFilterLoading` Return filter loading | hydraulic | MTBF 2500 h, onset->P 50-200 h, P-F 200-600 h | FilterDp running * 3.2 exp | - | Fault FILTER + alarm |
| hydraulicPowerUnit (6x) | `pumpWear` Hydraulic pump internal wear | hydraulic | MTBF 8000 h, onset->P 200-600 h, P-F 300-900 h | CaseDrainFlow running * param.caseDrainLpm * 2.5 exp; OilTemp +7 exp; SystemPressure x(1-0.06) exp; PumpVibration running * 2.5 exp | - | Fault HYDRAULIC |
| hydraulicPowerUnit (6x) | `externalSealLeak` External seal / hose leak | hydraulic | MTBF 5000 h, onset->P 24-120 h, P-F 48-240 h | ReservoirLevel -30 linear | - | Fault HYDRAULIC + alarm |
| ladleFurnace (2x) | `ladleRefractoryWear` Ladle working-lining wear (slag line) | wear | usage: LadleHeats P@65 F@95 | LadleShellTempMax +200 exp | - | Fault LADLE_CHANGE + alarm |
| ladleFurnace (2x) | `porousPlugBlockage` Porous plug blockage (poor stirring) | process | MTBF 400 h, onset->P 6-24 h, P-F 6-48 h | ArgonFlow x(1-0.75) exp; ArgonPressure +3 exp | sulphurPpm +60 | Fault LADLE_CHANGE |
| slabCaster (2x) | `segmentRollBearing` Segment roll bearing seizure | bearing | MTBF 3000 h, onset->P 100-400 h, P-F 100-400 h | StrandDriveTorque running * 25 exp | cornerCrackIndex +0.8 | Fault SEGMENT_CHANGE |
| casterMould (2x) | `senClogging` SEN / nozzle clogging | process | MTBF 60 h, onset->P 2-8 h, P-F 3-10 h | StopperPosition running * 30 exp; MouldLevel scatter x(1+2.5p) | inclusionIndex +1.5 | Fault SEN_CHANGE |
| casterMould (2x) | `oscillatorBearingWear` Oscillator bearing / guide wear | bearing | MTBF 6000 h, onset->P 300-1000 h, P-F 300-900 h | OscillatorVibration running * 5 exp; MouldLevel scatter x(1+0.5p) | - | Fault BREAKDOWN |
| secondaryCooling (2x) | `sprayNozzleClogging` Spray nozzle clogging | process | MTBF 2000 h, onset->P 72-240 h, P-F 72-240 h | Zone1Flow x(1-0.3) linear; SprayHeaderPressure running * 1.2 linear; SurfaceTempExit running * 45 linear | cornerCrackIndex +1.5 | Slow SPRAY_MAINT |
| reheatFurnace (1x) | `skidInsulationLoss` Skid-pipe insulation loss | structural | MTBF 4000 h, onset->P 300-1000 h, P-F 500-1500 h | SkidWaterDeltaT running * 6 linear; HeatingZoneGasFlow x(1+0.1) linear | skidMarkDelta +20 | Slow SKID_REPAIR |
| reheatFurnace (1x) | `combustionFanBearingWear` Combustion air fan bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-900 h | CombustionFanVibration +7 exp; CombustionFanBearingTemp +20 exp | - | Fault BREAKDOWN |
| hotStripMill (1x) | `workRollWear` Finishing work-roll wear (banding / spalling) | wear | usage: WorkRollTonnes P@2,000 F@2,800 | FinishingForce +2.5 exp; ExitThicknessDev scatter x(1+2p) | crownUm +15 | Fault ROLL_CHANGE |
| hotStripMill (1x) | `agcServoValveWear` AGC servo-valve wear | hydraulic | MTBF 6000 h, onset->P 200-800 h, P-F 200-700 h | ExitThicknessDev scatter x(1+3p) | thicknessDevUm +12 | Fault HYDRAULIC |
| hotStripMill (1x) | `laminarHeaderBlockage` Laminar cooling header blockage | process | MTBF 3000 h, onset->P 100-400 h, P-F 100-400 h | CoilingTemp +25 linear | coilingTempDev +25 | Slow COOLING_CAPACITY |
| centrifugalPump (1x) | `pumpBearingWear` Pump bearing wear | bearing | MTBF 12000 h, onset->P 300-1000 h, P-F 200-700 h | BearingVibration running * 6 exp; BearingTemp running * 20 exp | - | Fault BREAKDOWN |
| centrifugalPump (1x) | `impellerWear` Impeller / wear-ring wear | wear | MTBF 15000 h, onset->P 500-1500 h, P-F 700-2000 h | DischargePressure x(1-0.18) linear; Flow x(1-0.12) linear; MotorCurrent x(1-0.08) linear | - | Slow BREAKDOWN |
| gearDrive (1x) | `gearboxBearingWear` Gearbox bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-1000 h | GearboxVibration running * 8 exp; GearboxOilTemp running * 15 exp | - | Fault BREAKDOWN |
| gearDrive (1x) | `gearToothWear` Gear tooth pitting / wear | wear | MTBF 30000 h, onset->P 1000-3000 h, P-F 1000-3000 h | GearboxVibration running * 3 linear; GearboxVibration scatter x(1+1p) | - | Fault BREAKDOWN |
| coolingTower (1x) | `fanGearboxBearingWear` Fan gearbox bearing wear | bearing | MTBF 12000 h, onset->P 300-1200 h, P-F 300-1000 h | GearboxVibration running * 7 exp | - | Fault BREAKDOWN + alarm |
| coolingTower (1x) | `fillScaling` Fill scaling / fouling (approach widens) | thermal | MTBF 20000 h, onset->P 500-2000 h, P-F 1000-3000 h | SupplyTemp +4 linear; FanSpeed +15 linear | - | Slow COOLING_CAPACITY |
| dustCollector (1x) | `bagBlinding` Filter bag blinding | process | MTBF 6000 h, onset->P 200-800 h, P-F 300-900 h | DifferentialPressure running * 1100 exp; Airflow x(1-0.3) exp; FanMotorCurrent x(1-0.12) exp | - | Slow FILTER |
| dustCollector (1x) | `bagRupture` Filter bag rupture (emissions) | process | MTBF 5000 h, onset->P 1-12 h, P-F 4-48 h | Emissions running * 25 exp; DifferentialPressure running * -120 linear | - | Fault FILTER + alarm |
| dustCollector (1x) | `fanBearingWear` ID fan bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-900 h | FanVibration running * 8 exp | - | Fault BREAKDOWN |
| airCompressor (2x) | `oilCoolerFouling` Oil cooler fouling (airend runs hot) | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 300-900 h | AirendTemp running * 35 exp | - | Fault OVERTEMP + alarm |
| airCompressor (2x) | `separatorLoading` Air/oil separator element loading | pneumatic | MTBF 4000 h, onset->P 200-800 h, P-F 300-1000 h | SeparatorDp running * 0.8 exp; Power x(1+0.07) exp | - | Fault FILTER |
| airCompressor (2x) | `motorBearingWear` Drive motor bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 200-700 h | MotorVibration running * 7 exp; MotorBearingTemp running * 18 exp | - | Fault BREAKDOWN |
| plantPowerMeter (1x) | `capacitorBankDegradation` PF-correction capacitor bank degradation | electrical | MTBF 20000 h, onset->P 500-1500 h, P-F 700-2000 h | PowerFactor -0.12 linear | - | Slow POWER_QUALITY |
| plantPowerMeter (1x) | `incomerHotJoint` Loose / oxidised incomer busbar joint | electrical | MTBF 30000 h, onset->P 200-1000 h, P-F 300-1500 h | IncomerJointTemp +45 exp; CurrentImbalance +4 exp | - | Fault ELECTRICAL + alarm |
| hydraulicStation (1x) | `accumulatorBladderLeak` Accumulator bladder / pre-charge loss | hydraulic | MTBF 10000 h, onset->P 100-500 h, P-F 300-1000 h | AccumulatorPrecharge x(1-0.45) linear; HeaderPressure scatter x(1+3p) | - | Slow HYDRAULIC |

### Detector notes

- EAF/LF/caster signals are phase-shaped: compare like with like (e.g. ActivePower only inside Melt phases, Status/Phase tells you which). TapTemp is one value per heat (perCycle at the end of Refine).
- **Refractory** wear is usage-driven per heat: hearth via BottomShellTemp vs HearthHeats (P at 900 heats, far beyond a 14-day run unless injected), ladle via LadleShellTempMax vs LadleHeats (P at 65 heats, about 2.5 days).
- **Panel leak** is short (P-F 3-24 h): FlowImbalance and OffgasH2 rise together; it is hard to catch 24 h ahead by design. **SEN clogging** (P-F 3-10 h) shows as StopperPosition creeping up and MouldLevel scatter (noise) growing; it is a process degradation, not a level-sensor fault.
- Transformer insulation: DgaHydrogen (1-min samples) exp rise to +600 ppm over 500-2000 h with a small WindingHotSpot rise. Cooler fouling: TopOilTemp rise with lower CoolingWaterFlow, ends in Slow (power limited).
- Work-roll wear resets at every roll change (changeoverEnd); only schedules over about 100 slabs reach P. Skid insulation loss and laminar-header blockage are linear and slow.

## Injection moulding plant (`plastics-molding`)

Proposed **SITE-MOLDING**. Lines of four presses (150 t / 250 t hydraulic, 350 t all-electric, 500 t hydraulic with take-out robot), each `cyclic` with nominalCpm = 60 / cycleSec, with barrel (4 heater zones + screw), mould TCU and (hydraulic presses) HPU modules. Barrel and TCU setpoints follow the lot's resin (uow.meltTempC / uow.moldTempC). Each product is pinned to one press position so part weights stay consistent. Auxiliaries: desiccant dryers, process chiller, cooling tower, compressor, main meter. No line coupling (presses are independent). Unit of work: moulding lot.

Sizes: S = One line (4 presses) and the resin dryer; M = Two lines (8 presses), drying, chiller, cooling tower, air, power; L = Four lines (16 presses) and full auxiliaries.

Binding: site SITE-MOLDING (proposed); 0 existing and 89 proposed nodes at size L.

### Failure modes

| Where | Mode | Category | Driver | Signals that move (at F) | Quality shift | At F |
|---|---|---|---|---|---|---|
| injectionMoldingMachine (16x) | `checkRingWear` Check ring (non-return valve) wear | wear | MTBF 4000 h, onset->P 100-300 h, P-F 200-600 h | Cushion -2.5 exp; Cushion scatter x(1+3p); RecoveryTime +0.6 exp | partWeight -0.8 | Fault SCREW_REPAIR |
| injectionMoldingMachine (16x) | `screwBarrelWear` Screw flight / barrel wear | wear | MTBF 20000 h, onset->P 500-1500 h, P-F 1000-3000 h | RecoveryTime +3 linear; Cushion scatter x(1+1.5p) | partWeight -0.4 | Fault SCREW_REPAIR |
| injectionMoldingMachine (16x) | `mouldVentClogging` Mould vent clogging (outgassing deposits) | tooling | usage: MouldShots P@12,000 F@18,000 | InjectionPressurePeak +140 exp | partWeight -0.5 | Fault MOULD_MAINT |
| imBarrel (16x) | `heaterBandFailure` Zone 3 heater band failure | electrical | MTBF 6000 h, onset->P 4-48 h, P-F 4-48 h | Zone3Output +55 exp; Zone3Temp -12 exp | partWeight -0.3 | Fault HEATER + alarm |
| imBarrel (16x) | `nozzleHeaterFailure` Nozzle heater / thermocouple-well degradation | electrical | MTBF 5000 h, onset->P 4-48 h, P-F 4-24 h | NozzleOutput +50 exp; NozzleTemp -15 exp | - | Fault HEATER + alarm |
| moldTcu (16x) | `coolingChannelScaling` Mould cooling-channel scaling | thermal | MTBF 5000 h, onset->P 300-1000 h, P-F 500-1500 h | Flow x(1-0.4) linear; ReturnTemp running * 4 linear | criticalDim +0.06 | Fault MOULD_MAINT |
| hydraulicPowerUnit (12x) | `returnFilterLoading` Return filter loading | hydraulic | MTBF 2500 h, onset->P 50-200 h, P-F 200-600 h | FilterDp running * 3.2 exp | - | Fault FILTER + alarm |
| hydraulicPowerUnit (12x) | `pumpWear` Hydraulic pump internal wear | hydraulic | MTBF 8000 h, onset->P 200-600 h, P-F 300-900 h | CaseDrainFlow running * param.caseDrainLpm * 2.5 exp; OilTemp +7 exp; SystemPressure x(1-0.06) exp; PumpVibration running * 2.5 exp | - | Fault HYDRAULIC |
| hydraulicPowerUnit (12x) | `externalSealLeak` External seal / hose leak | hydraulic | MTBF 5000 h, onset->P 24-120 h, P-F 48-240 h | ReservoirLevel -30 linear | - | Fault HYDRAULIC + alarm |
| robot (4x) | `axis2ReducerWear` J2 RV-reducer wear | wear | MTBF 20000 h, onset->P 500-1500 h, P-F 500-1500 h | Axis2TorqueRms +10 exp; Axis2ReducerTemp running * 12 exp; GreaseIronPpm +650 exp | - | Fault BREAKDOWN |
| resinDryer (2x) | `desiccantDegradation` Desiccant degradation | process | MTBF 8000 h, onset->P 300-1000 h, P-F 500-1500 h | DewPoint +25 linear | - | Slow MATERIAL_WET |
| resinDryer (2x) | `regenHeaterFailure` Regeneration heater failure | electrical | MTBF 6000 h, onset->P 24-120 h, P-F 24-120 h | RegenTemp -90 exp; DewPoint +30 exp | - | Fault HEATER |
| resinDryer (2x) | `processFilterClogging` Process air filter clogging | process | MTBF 2000 h, onset->P 48-200 h, P-F 100-300 h | ProcessAirflow x(1-0.35) exp; FilterDp running * 25 exp | - | Fault FILTER |
| chiller (1x) | `refrigerantLeak` Refrigerant leak (undercharge) | thermal | MTBF 15000 h, onset->P 200-1000 h, P-F 300-1200 h | SuctionPressure running * -0.9 exp; Superheat running * 9 exp; SupplyTemp running * 3.5 exp | - | Fault REFRIGERATION + alarm |
| chiller (1x) | `condenserFouling` Condenser coil fouling | thermal | MTBF 8000 h, onset->P 300-1000 h, P-F 500-1500 h | CondenserPressure running * 3.5 exp; CompressorCurrent x(1+0.12) exp | - | Fault REFRIGERATION + alarm |
| coolingTower (1x) | `fanGearboxBearingWear` Fan gearbox bearing wear | bearing | MTBF 12000 h, onset->P 300-1200 h, P-F 300-1000 h | GearboxVibration running * 7 exp | - | Fault BREAKDOWN + alarm |
| coolingTower (1x) | `fillScaling` Fill scaling / fouling (approach widens) | thermal | MTBF 20000 h, onset->P 500-2000 h, P-F 1000-3000 h | SupplyTemp +4 linear; FanSpeed +15 linear | - | Slow COOLING_CAPACITY |
| airCompressor (1x) | `oilCoolerFouling` Oil cooler fouling (airend runs hot) | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 300-900 h | AirendTemp running * 35 exp | - | Fault OVERTEMP + alarm |
| airCompressor (1x) | `separatorLoading` Air/oil separator element loading | pneumatic | MTBF 4000 h, onset->P 200-800 h, P-F 300-1000 h | SeparatorDp running * 0.8 exp; Power x(1+0.07) exp | - | Fault FILTER |
| airCompressor (1x) | `motorBearingWear` Drive motor bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 200-700 h | MotorVibration running * 7 exp; MotorBearingTemp running * 18 exp | - | Fault BREAKDOWN |
| plantPowerMeter (1x) | `capacitorBankDegradation` PF-correction capacitor bank degradation | electrical | MTBF 20000 h, onset->P 500-1500 h, P-F 700-2000 h | PowerFactor -0.12 linear | - | Slow POWER_QUALITY |
| plantPowerMeter (1x) | `incomerHotJoint` Loose / oxidised incomer busbar joint | electrical | MTBF 30000 h, onset->P 200-1000 h, P-F 300-1500 h | IncomerJointTemp +45 exp; CurrentImbalance +4 exp | - | Fault ELECTRICAL + alarm |

### Detector notes

- Per-shot signals (Cushion, InjectionPressurePeak, RecoveryTime, CycleTime) latch once per cycle; use per-cycle statistics. **Check ring wear**: Cushion mean drops (exp, -2.5 mm) and its scatter triples. **Screw/barrel wear**: RecoveryTime rises linearly (+3 s) over 1000-3000 h.
- **Heater band** (zone 3) and **nozzle heater**: the zone output climbs to near 100 % while the zone temperature sags 12-15 C; P-F 4-48 h. Zone setpoints change with the resin at lot changes; normalise to the lot.
- **Vent clogging** is usage-driven on MouldShots (reset when a mould is hung): injection pressure +140 bar exp from 12k shots.
- Dryer: DewPoint creep (desiccant, linear over weeks) vs a fast RegenTemp collapse plus DewPoint jump (regen heater). Chiller refrigerant leak: SuctionPressure down and Superheat up together.

## Food & beverage (bakery + dairy) (`food-beverage`)

Proposed **SITE-FOODS**. Bakery: **spiral mixer** (`batch`) -> **tunnel oven** (`continuousFlow`, loaves/min) -> **spiral cooler** (`continuousFlow`) -> **slicer/bagger** (`cyclic`) with metal detector and checkweigher modules; coupled with a 2-batch dough buffer and a 400-loaf accumulation. Dairy (ProcessCell/Unit): **HTST** (`continuousFlow`, L/min) -> **rotary jug filler** (`cyclic`, 24 valves) with an 8000 L surge tank, plus a **CIP skid** (`batch`: PreRinse, Caustic, IntRinse, Acid, FinalRinse, Sanitise, Drain) with its supply pump. Utilities: glycol chiller, compressor, flour dust collector, meter. Unit of work: batch (recipe drives bake set, HTST hold set, fill volume and pack weight).

Sizes: S = Bread line 1 and the HTST / filler cell with CIP; M = Bread line 1, dairy cell 1 with CIP, utilities; L = Two bread lines, two dairy cells, utilities.

Binding: site SITE-FOODS (proposed); 0 existing and 51 proposed nodes at size L.

### Failure modes

| Where | Mode | Category | Driver | Signals that move (at F) | Quality shift | At F |
|---|---|---|---|---|---|---|
| spiralMixer (2x) | `driveBeltSlip` Bowl / spiral drive belt slip | wear | MTBF 3000 h, onset->P 48-200 h, P-F 48-240 h | MotorPower x(1-0.18) exp; MixerSpeed x(1-0.06) exp | doughTemp -1.5 | Fault BREAKDOWN |
| gearDrive (2x) | `gearboxBearingWear` Gearbox bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-1000 h | GearboxVibration running * 8 exp; GearboxOilTemp running * 15 exp | - | Fault BREAKDOWN |
| gearDrive (2x) | `gearToothWear` Gear tooth pitting / wear | wear | MTBF 30000 h, onset->P 1000-3000 h, P-F 1000-3000 h | GearboxVibration running * 3 linear; GearboxVibration scatter x(1+1p) | - | Fault BREAKDOWN |
| tunnelOven (2x) | `zone2BurnerFouling` Zone 2 burner / heat-exchanger fouling | thermal | MTBF 3000 h, onset->P 100-400 h, P-F 100-400 h | Zone2BurnerOutput +35 exp; Zone2Temp -12 exp | coreTemp -3, crustColour +4 | Slow OVEN_TEMP |
| tunnelOven (2x) | `bandDriveBearingWear` Band drive drum bearing wear | bearing | MTBF 10000 h, onset->P 300-1000 h, P-F 300-800 h | BandDriveVibration running * 6 exp; BandDriveCurrent x(1+0.15) exp | - | Fault BREAKDOWN |
| tunnelOven (2x) | `bandMistracking` Oven band mistracking | structural | MTBF 2000 h, onset->P 12-72 h, P-F 24-96 h | BandTracking +35 linear | - | Fault JAM |
| spiralCooler (2x) | `defrostFailure` Evaporator defrost failure (frost build-up) | thermal | MTBF 1500 h, onset->P 12-48 h, P-F 24-72 h | CoilDp +180 linear; AirTemp +6 linear; ProductExitTemp running * 8 linear | exitTemp +8 | Slow DEFROST |
| conveyor (2x) | `gearboxBearingWear` Conveyor gearbox bearing wear | bearing | MTBF 10000 h, onset->P 300-1000 h, P-F 200-700 h | GearboxVibration running * 6 exp; GearboxTemp running * 15 exp | - | Fault BREAKDOWN |
| conveyor (2x) | `beltMistracking` Belt mistracking (worn lagging / misaligned idler) | structural | MTBF 3000 h, onset->P 12-72 h, P-F 24-120 h | BeltTracking +30 linear; DriveCurrent x(1+0.1) linear | - | Fault JAM |
| slicerBagger (2x) | `slicerBladeWear` Slicer band-blade wear | tooling | usage: BladeCycles P@300,000 F@420,000 | SlicerMotorCurrent running * 3 exp | sliceThickness +0.6 | Fault TOOLING |
| metalDetector (2x) | `headBalanceDrift` Detector head balance drift | electrical | MTBF 4000 h, onset->P 48-200 h, P-F 100-400 h | BalanceDrift +45 linear; RejectRate running * 2.5 exp | - | Fault QUALITY |
| checkweigher (4x) | `weighBeltWear` Weigh-belt / bearing wear (vibration scatter) | wear | MTBF 3000 h, onset->P 100-300 h, P-F 200-500 h | NetWeight scatter x(1+2p); UnderweightRate +1.5 exp | - | Fault QUALITY |
| htstPasteurizer (2x) | `heatingPlateFouling` Heating-section protein fouling | process | MTBF 10 h, onset->P 1-3 h, P-F 3-6 h | HotWaterTemp +6 exp; HeatingSectionDp running * 0.9 exp; HoldTubeTemp -2.5 exp | holdTempMin -2.5 | Fault CIP_DUE |
| htstPasteurizer (2x) | `regenPlatePinhole` Regenerator plate pinhole / gasket leak | structural | MTBF 8000 h, onset->P 200-800 h, P-F 200-800 h | RegenDiffPressure running * -0.4 linear | - | Fault REGEN_LEAK + alarm |
| centrifugalPump (3x) | `pumpBearingWear` Pump bearing wear | bearing | MTBF 12000 h, onset->P 300-1000 h, P-F 200-700 h | BearingVibration running * 6 exp; BearingTemp running * 20 exp | - | Fault BREAKDOWN |
| centrifugalPump (3x) | `impellerWear` Impeller / wear-ring wear | wear | MTBF 15000 h, onset->P 500-1500 h, P-F 700-2000 h | DischargePressure x(1-0.18) linear; Flow x(1-0.12) linear; MotorCurrent x(1-0.08) linear | - | Slow BREAKDOWN |
| rotaryFiller (2x) | `fillValveSealWear` Fill-valve seal wear | wear | MTBF 3000 h, onset->P 100-300 h, P-F 200-600 h | FillVolume -8 exp; FillVolume scatter x(1+2p) | fillVolume -8 | Fault BREAKDOWN |
| rotaryFiller (2x) | `capperChuckWear` Capper chuck / clutch wear | tooling | usage: CapperChuckCycles P@1,200,000 F@1,800,000 | CapTorque -45 exp; CapTorque scatter x(1+2p) | capTorque -40 | Fault TOOLING |
| cipSkid (1x) | `heatExchangerFouling` CIP heat-exchanger fouling | thermal | MTBF 3000 h, onset->P 200-600 h, P-F 300-900 h | SteamValve +35 exp; SupplyTemp phase == 'Caustic' ? -6 : 0 exp | causticTempMin -5 | Fault CIP_FAIL |
| cipSkid (1x) | `sprayDeviceBlockage` Spray device / return blockage | process | MTBF 2000 h, onset->P 24-120 h, P-F 48-200 h | SupplyPressure running * 1.2 linear; SupplyFlow x(1-0.3) linear | - | Fault CIP_FAIL |
| chiller (1x) | `refrigerantLeak` Refrigerant leak (undercharge) | thermal | MTBF 15000 h, onset->P 200-1000 h, P-F 300-1200 h | SuctionPressure running * -0.9 exp; Superheat running * 9 exp; SupplyTemp running * 3.5 exp | - | Fault REFRIGERATION + alarm |
| chiller (1x) | `condenserFouling` Condenser coil fouling | thermal | MTBF 8000 h, onset->P 300-1000 h, P-F 500-1500 h | CondenserPressure running * 3.5 exp; CompressorCurrent x(1+0.12) exp | - | Fault REFRIGERATION + alarm |
| airCompressor (1x) | `oilCoolerFouling` Oil cooler fouling (airend runs hot) | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 300-900 h | AirendTemp running * 35 exp | - | Fault OVERTEMP + alarm |
| airCompressor (1x) | `separatorLoading` Air/oil separator element loading | pneumatic | MTBF 4000 h, onset->P 200-800 h, P-F 300-1000 h | SeparatorDp running * 0.8 exp; Power x(1+0.07) exp | - | Fault FILTER |
| airCompressor (1x) | `motorBearingWear` Drive motor bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 200-700 h | MotorVibration running * 7 exp; MotorBearingTemp running * 18 exp | - | Fault BREAKDOWN |
| dustCollector (1x) | `bagBlinding` Filter bag blinding | process | MTBF 6000 h, onset->P 200-800 h, P-F 300-900 h | DifferentialPressure running * 1100 exp; Airflow x(1-0.3) exp; FanMotorCurrent x(1-0.12) exp | - | Slow FILTER |
| dustCollector (1x) | `bagRupture` Filter bag rupture (emissions) | process | MTBF 5000 h, onset->P 1-12 h, P-F 4-48 h | Emissions running * 25 exp; DifferentialPressure running * -120 linear | - | Fault FILTER + alarm |
| dustCollector (1x) | `fanBearingWear` ID fan bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-900 h | FanVibration running * 8 exp | - | Fault BREAKDOWN |
| plantPowerMeter (1x) | `capacitorBankDegradation` PF-correction capacitor bank degradation | electrical | MTBF 20000 h, onset->P 500-1500 h, P-F 700-2000 h | PowerFactor -0.12 linear | - | Slow POWER_QUALITY |
| plantPowerMeter (1x) | `incomerHotJoint` Loose / oxidised incomer busbar joint | electrical | MTBF 30000 h, onset->P 200-1000 h, P-F 300-1500 h | IncomerJointTemp +45 exp; CurrentImbalance +4 exp | - | Fault ELECTRICAL + alarm |

### Detector notes

- **HTST fouling** happens every run (MTBF 10 running hours, P-F 3-6 h): HotWaterTemp and HeatingSectionDp climb while HoldTubeTemp sags; at F the hold drops under 72.0 C, FlowDiverted goes true and the unit stops for CIP. **Regen pinhole**: RegenDiffPressure falls linearly toward the 0.14 bar legal minimum; F is a severity-5 critical alarm.
- Bakery: Zone 2 burner output rises while Zone2Temp sags (Slow at F, under-baked coreTemp); band drive bearing = vibration + current; mistracking = linear BandTracking drift. Spiral cooler defrost failure: CoilDp, AirTemp and ProductExitTemp rise linearly.
- Usage: slicer blades (BladeCycles, P at 300k loaves, about 7 days) raise SlicerMotorCurrent; capper chucks (CapperChuckCycles, P at 1.2 M caps) drop CapTorque. Fill-valve seal wear lowers FillVolume (and the checkweigher NetWeight follows it through wu.FillVolume).
- Metal detector head drift is linear BalanceDrift with an exp rise in RejectRate (false rejects). CIP: the heat exchanger opens the SteamValve and misses the caustic temperature only in the Caustic phase.

## Aerospace structures (5-axis machining + composites) (`aerospace`)

Proposed **SITE-AERO**. 5-axis machining centres (`cyclic`, one op of 25-40 min per cycle) for aluminium (24k rpm) and titanium (high torque), each with spindle, 70 bar coolant and CNC-control modules and an extra rotary-table torque signal; an ISO 8 lay-up **cleanroom** (`continuousFlow`, plies/min); cure **autoclaves** (`batch`: Load, LeakCheck, Pressurise, Ramp, Dwell, Cool, Vent, Unload, with temperature and pressure integrated at limited ramp rates); a scanning **CMM** (`cyclic`). Utilities: compressor, chiller, CFRP dust collector, meter. Unit of work: lot (alloy or prepreg system with cure temperature and pressure).

Sizes: S = Two 5-axis centres, cleanroom, one autoclave, one CMM; M = Two 5-axis centres, composites (cleanroom, two autoclaves), CMM, utilities; L = Four 5-axis centres, composites, two CMMs, utilities.

Binding: site SITE-AERO (proposed); 0 existing and 41 proposed nodes at size L.

### Failure modes

| Where | Mode | Category | Driver | Signals that move (at F) | Quality shift | At F |
|---|---|---|---|---|---|---|
| cncMachiningCenter (4x) | `toolWear` Critical cutting tool wear | tooling | usage: ToolCutMinutes P@300 F@420 | ToolMonitorLoad +45 exp; MachinePower running * 0.25 * param.cutKw exp | featureDeviation +18 | Fault TOOLING |
| cncMachiningCenter (4x) | `zAxisBallScrewWear` Z-axis ball screw / support bearing wear | wear | MTBF 15000 h, onset->P 500-1500 h, P-F 500-2000 h | AxisZLoad running * 10 exp; AxisZLoad scatter x(1+2p) | featureDeviation +12 | Fault BREAKDOWN |
| cncMachiningCenter (4x) | `drawbarSpringFatigue` Drawbar disc-spring fatigue (clamp force loss) | wear | MTBF 6000 h, onset->P 500-1500 h, P-F 300-900 h | ClampForce -7 exp; ToolMonitorLoad scatter x(1+4p) | featureDeviation +10 | Fault BREAKDOWN |
| cncMachiningCenter (4x) | `rotaryTableBearingWear` Rotary table (B/C axis) bearing wear | bearing | MTBF 12000 h, onset->P 300-1000 h, P-F 300-1000 h | RotaryAxisTorque running * 14 exp; RotaryAxisTorque scatter x(1+1.5p) | featureDeviation +8 | Fault BREAKDOWN |
| cncSpindle (4x) | `spindleBearingWear` Spindle bearing wear | bearing | MTBF 10000 h, onset->P 300-1200 h, P-F 300-1000 h | SpindleVibration running * 4.5 exp; SpindleBearingTemp running * 14 exp | - | Fault BREAKDOWN |
| coolantSystem (4x) | `concentrationDrift` Coolant concentration drift (over-dilution) | process | MTBF 700 h, onset->P 24-96 h, P-F 48-168 h | Concentration -3.2 linear | - | Fault COOLANT |
| coolantSystem (4x) | `bacterialDegradation` Bacterial degradation of the fluid (pH loss) | process | MTBF 3000 h, onset->P 100-300 h, P-F 100-400 h | CoolantPh -1.4 linear; Concentration -0.8 linear | - | Fault COOLANT |
| coolantSystem (4x) | `coolantFilterClogging` Coolant filter clogging | process | MTBF 1500 h, onset->P 24-120 h, P-F 48-200 h | FilterDp running * 1.4 exp; CoolantPressure x(1-0.35) exp | - | Fault FILTER |
| cncControl (4x) | `cabinetCoolerFailure` Cabinet cooler degradation | thermal | MTBF 15000 h, onset->P 48-200 h, P-F 48-240 h | CabinetTemp +18 exp | - | Fault ELECTRICAL + alarm |
| cncControl (4x) | `encoderBatteryDepletion` Absolute encoder battery depletion | electrical | MTBF 9000 h, onset->P 500-1500 h, P-F 300-1000 h | EncoderBatteryV -1.8 linear | - | Fault ELECTRICAL |
| cleanroom (1x) | `ahuFilterLoading` AHU filter bank loading | process | MTBF 4000 h, onset->P 100-400 h, P-F 300-900 h | FilterDp +280 linear; SupplyAirflow x(1-0.2) linear; RoomDp -7 linear | - | Slow ENV_SPEC |
| cleanroom (1x) | `humidifierFailure` AHU humidifier failure | process | MTBF 3000 h, onset->P 24-120 h, P-F 24-120 h | RoomRh -20 exp | - | Fault ENV_SPEC |
| cleanroom (1x) | `ahuFanBeltWear` AHU fan belt wear / slip | wear | MTBF 5000 h, onset->P 100-300 h, P-F 100-400 h | SupplyAirflow x(1-0.15) exp; RoomDp -6 exp; Particles05 x(1+0.6) exp | - | Fault BREAKDOWN |
| autoclave (2x) | `heaterBankFailure` Heater bank element failure | electrical | MTBF 4000 h, onset->P 100-500 h, P-F 100-500 h | HeaterOutput running * 30 exp; AirTemp phase == 'Ramp' ? -12 : 0 exp | cureTempDev -3 | Fault ELECTRICAL |
| autoclave (2x) | `vacuumPumpWear` Vacuum pump wear (bag vacuum loss) | pneumatic | MTBF 6000 h, onset->P 200-600 h, P-F 300-900 h | BagVacuum sp.vacBar < 0 ? 0.25 : 0 linear | porosityPct +1.5 | Fault VACUUM |
| autoclave (2x) | `circulationFanBearingWear` Circulation fan bearing wear | bearing | MTBF 12000 h, onset->P 300-1000 h, P-F 300-900 h | FanVibration running * 6 exp; FanMotorTemp running * 15 exp | - | Fault BREAKDOWN |
| autoclave (2x) | `doorSealLeak` Door seal degradation (N2 leak) | pneumatic | MTBF 5000 h, onset->P 48-200 h, P-F 100-400 h | NitrogenFlow sp.pressBar > 0 ? 40 : 0 exp | - | Fault DOOR_SEAL |
| cmm (2x) | `stylusWear` Stylus tip wear (scanning) | tooling | usage: ProbeHits P@200,000 F@300,000 | ProbeQualError +2.5 exp; MeasuredDeviationMax scatter x(1+1p) | - | Fault TOOLING |
| cmm (2x) | `airSupplyDegradation` Air-bearing supply degradation (filter / regulator) | pneumatic | MTBF 4000 h, onset->P 48-200 h, P-F 100-300 h | AirBearingPressure -0.9 exp | - | Fault AIR_SUPPLY |
| cmm (2x) | `labHvacDrift` Metrology lab HVAC degradation | thermal | MTBF 3000 h, onset->P 48-200 h, P-F 48-200 h | LabTemp +2.5 linear; TempGradient +0.8 linear; MeasuredDeviationMax +8 linear | - | Fault ENV_SPEC |
| airCompressor (1x) | `oilCoolerFouling` Oil cooler fouling (airend runs hot) | thermal | MTBF 6000 h, onset->P 100-400 h, P-F 300-900 h | AirendTemp running * 35 exp | - | Fault OVERTEMP + alarm |
| airCompressor (1x) | `separatorLoading` Air/oil separator element loading | pneumatic | MTBF 4000 h, onset->P 200-800 h, P-F 300-1000 h | SeparatorDp running * 0.8 exp; Power x(1+0.07) exp | - | Fault FILTER |
| airCompressor (1x) | `motorBearingWear` Drive motor bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 200-700 h | MotorVibration running * 7 exp; MotorBearingTemp running * 18 exp | - | Fault BREAKDOWN |
| chiller (1x) | `refrigerantLeak` Refrigerant leak (undercharge) | thermal | MTBF 15000 h, onset->P 200-1000 h, P-F 300-1200 h | SuctionPressure running * -0.9 exp; Superheat running * 9 exp; SupplyTemp running * 3.5 exp | - | Fault REFRIGERATION + alarm |
| chiller (1x) | `condenserFouling` Condenser coil fouling | thermal | MTBF 8000 h, onset->P 300-1000 h, P-F 500-1500 h | CondenserPressure running * 3.5 exp; CompressorCurrent x(1+0.12) exp | - | Fault REFRIGERATION + alarm |
| dustCollector (1x) | `bagBlinding` Filter bag blinding | process | MTBF 6000 h, onset->P 200-800 h, P-F 300-900 h | DifferentialPressure running * 1100 exp; Airflow x(1-0.3) exp; FanMotorCurrent x(1-0.12) exp | - | Slow FILTER |
| dustCollector (1x) | `bagRupture` Filter bag rupture (emissions) | process | MTBF 5000 h, onset->P 1-12 h, P-F 4-48 h | Emissions running * 25 exp; DifferentialPressure running * -120 linear | - | Fault FILTER + alarm |
| dustCollector (1x) | `fanBearingWear` ID fan bearing wear | bearing | MTBF 15000 h, onset->P 300-1000 h, P-F 300-900 h | FanVibration running * 8 exp | - | Fault BREAKDOWN |
| plantPowerMeter (1x) | `capacitorBankDegradation` PF-correction capacitor bank degradation | electrical | MTBF 20000 h, onset->P 500-1500 h, P-F 700-2000 h | PowerFactor -0.12 linear | - | Slow POWER_QUALITY |
| plantPowerMeter (1x) | `incomerHotJoint` Loose / oxidised incomer busbar joint | electrical | MTBF 30000 h, onset->P 200-1000 h, P-F 300-1500 h | IncomerJointTemp +45 exp; CurrentImbalance +4 exp | - | Fault ELECTRICAL + alarm |

### Detector notes

- Autoclave signals are phase-driven: AirTemp and Pressure ramp at limited rates, PartTempLag trails AirTemp. **Heater bank failure**: HeaterOutput +30 % (exp) and a ramp lag of up to 12 C only in the Ramp phase. **Vacuum pump wear**: BagVacuum rises linearly from -0.92 toward -0.67 bar g during vacuum phases. **Door seal**: N2 make-up flow up only under pressure. Fan bearing: vibration + motor temperature.
- Cleanroom: AHU filter loading is linear (FilterDp up, SupplyAirflow and RoomDp down); humidifier failure drops RoomRh 20 points in 24-120 h (lay-up stops below 35 %RH); fan belt slip lowers airflow and RoomDp and raises particles.
- 5-axis: tool wear on ToolCutMinutes (reset at changeover; titanium lots are long and reach F), spindle bearings, drawbar spring fatigue (ClampForce down, ToolMonitorLoad scatter up), Z ball screw, rotary-table bearing (RotaryAxisTorque), coolant concentration/pH, cabinet cooler and encoder battery.
- CMM: stylus wear on ProbeHits (ProbeQualError exp), air-bearing supply pressure decline, lab HVAC drift (LabTemp/TempGradient linear, MeasuredDeviationMax follows).

## Known modelling limits (see the report for the proposed contract changes)

- Effects apply to the published value, not to a behaviour's target, so a `running * m` effect on a
  temperature disappears in one tick when a machine stops while the base value cools with its tau.
- Usage counters start at 0 at sim start, so long-life usage modes (EAF hearth, press-brake tooling
  near the end of a 14-day run) need injection via the control API to be seen.
- Machines cannot read each other: plant power is shaped by the meter's own shift state, and a wet
  resin dryer cannot cause splay in the presses.
- Batch machines do not define `speed`/`speedPct`/`load`; their archetypes use `running`, `phase`
  and `sp.*` only.
