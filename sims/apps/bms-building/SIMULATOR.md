# bms-building: building management system simulator

**ACME Columbus, Building 1**: a two-floor, 38,000 ft² office and light-assembly building behind one
building automation controller (`ACME-CMH-B1-BAS01`). It serves about 280 points over **Modbus TCP** and
**OPC UA** at the same time:

- two VAV air handlers (AHU-1 offices, AHU-2 assembly) with economizer, mixed air, chilled water and hot water coils,
  supply fan VFD, duct static and filter dP
- eight VAV boxes with reheat and their zones (space temperature, setpoints, occupancy sensor, people, CO2, airflow)
- a central plant: a 150-ton water-cooled chiller, CHW pump, condenser water pump, cooling tower with fan VFD,
  a 2,000 MBH hot water boiler on outside-air reset and its pump
- nine lighting zones (eight interior with occupancy sweep and daylight dimming, plus exterior on a photocell)
- metering: main electric (kW, kWh, 15-minute demand, today's peak, PF, V, A, HVAC / lighting / plug sub-meters),
  domestic and cooling-tower makeup water, gas

Built like the other apps on `sims/core`: presets, tag and device faults, alarms, scenarios, the shared UI
(Device, Tags, Faults, Alarms, Scenarios, Clients, Log and a **Live View** drawing of the building), the control API
(`sims/core/API.md`).

## Why Modbus TCP and OPC UA (and not BACnet)

Real buildings mostly speak BACnet/IP, but the Fuuz device gateway has no BACnet driver: it reads OPC UA,
EtherNet/IP, Modbus TCP, MQTT and Sparkplug. A building integrated with an MES today usually reaches it the same way,
through the supervisory controller's (or a BACnet gateway's) **Modbus TCP server** or **OPC UA server**. The simulator
plays that supervisory controller and serves both, so either Fuuz driver can read it:

- **Modbus TCP** for the register-block style a gateway polls (one read per block, see the point map);
- **OPC UA** for browsing the equipment tree by name.

BACnet/IP is left out on purpose: no Fuuz driver could read it, and there is no maintained Node BACnet *server*
library to build a faithful device on (object model, COV, priority arrays, BBMD), so it would be a large, untestable
half-implementation. It can be added later as a third server on the same tags if a BACnet client needs it.

## Run it

The fuuz-sim app runs it with the environment in [install/sim.json](install/sim.json):

| | from this PC | from the Fuuz gateway (in Docker) |
|---|---|---|
| Modbus TCP | `localhost:5611`, unit 1 (any unit id answered by default) | `host.docker.internal:5611` |
| OPC UA | `opc.tcp://localhost:4911/UA/BMS` (None, anonymous) | `opc.tcp://host.docker.internal:4911/UA/BMS` |
| Config UI + API | http://localhost:7111 | — |

From source (Node.js 22.18 or later; it runs the TypeScript in `src/` directly, and `npm run typecheck` in `sims/` checks its types), in the repo root:

```
npm ci
npm test
PRESET=acme-columbus-b1 PROTOCOL_PORT=5611 OPCUA_PORT=4911 ADVERTISE_PORT=5611 ADVERTISE_OPCUA_PORT=4911 UI_PORT=7111 npm start
```

`npm start` runs `node src/main.ts`. Without `PROTOCOL_PORT` and `OPCUA_PORT` it uses Modbus 502 (needs
privileges on most systems) and OPC UA 4840. The environment it reads: `PROTOCOL_PORT`, `OPCUA_PORT`, `OPCUA_PATH`
(default `/UA/BMS`), `OPCUA_ALT_HOSTS`, `OPCUA_ADVERTISED_ENDPOINTS`, `ADVERTISE_HOST` / `ADVERTISE_PORT` /
`ADVERTISE_OPCUA_PORT` (what the Device page shows), `PKI_DIR`, plus the core's `PRESET`, `STATE_FILE`, `UI_PORT`,
`DEVICE_NAME`, `SEED` and `TIME_FACTOR`.

## Presets

| Preset | Plant clock | Use |
|---|---|---|
| `acme-columbus-b1` (default) | the real clock, `utcOffsetH` −5 | runs with today's date and time; weather follows the season |
| `acme-columbus-b1-july` | starts Monday 13 July 2026 05:00 at every load | cooling season: cooldown, chiller and tower, hot afternoons |
| `acme-columbus-b1-january` | starts Monday 11 January 2027 05:00 at every load | heating season: warmup, boiler, chiller locked out, winter economizer |

## How the building behaves

- **Plant clock and schedule.** Occupied 07:00–18:00 Monday–Friday (holding registers 38–40, writable). Before the
  occupied period **optimal start** brings the zones to their occupied band: Warmup (85 °F supply air, outside air closed,
  reheat off) or Cooldown, starting 15 minutes per °F of error, 15–120 minutes early. Unoccupied, the air handlers are
  off and **night cycle** when a zone leaves the setback band (60 / 85 °F). Holding the device state (UI or HMI) forces
  Occupied, Unoccupied, Warmup, Cooldown or Stopped; releasing it returns to the schedule.
- **Weather.** Outside air follows Columbus, Ohio monthly normals for the plant date (daily minimum near 06:00, maximum
  near 15:00), plus a wandering anomaly (fronts) and cloud cover; relative humidity, wet bulb and solar irradiance
  follow. `weatherOffsetF` and `weatherVariability` tune it.
- **Zones.** Each zone is a two-node thermal model (room air and building mass) with people, plug, lighting and solar
  gains, envelope losses, coupling to its neighbours, and the VAV box's supply air. Each VAV box runs cooling and
  heating PI loops on the **sensed** space temperature (a stuck or offset sensor fault misleads it as it would a real
  controller), with minimum airflow when occupied and reheat from the hot water loop. **Change a setpoint and the zone
  moves**: about 1–2 °F in the first half hour.
- **Air handlers.** Supply fan speed follows the VAV boxes' total airflow (fan power by the cube law), economizer below
  65 °F outside when the outside air is cooler than the return, minimum outside air while occupied, coils limited by
  what the plants deliver (no chilled water: the cooling valve goes to 100 % and the supply air rises). Filters load
  with the air through them (`filterLoadingPerDay`), raising dP and fan power; the FilterReplaced coil cleans them.
  Mixed air below 38 °F for a minute trips the **freeze stat**. It stays tripped until the unit is switched off (`AHU1_Enable` / `AHU2_Enable` = 0, from any
  client) with the mixed air back above 40 °F, or the alarm is cleared in the UI.
- **Central plant.** The chiller starts after 3 minutes of cooling demand above the 50 °F lockout (2-minute start),
  holds CHWS until the load exceeds its capacity, and its kW/ton depends on load and condenser water. The tower fan
  holds condenser water at its setpoint from the wet bulb; above 95 °F condenser water the chiller trips on high head
  pressure (auto reset after 15 minutes). The boiler fires on heating demand below the 65 °F lockout (90 s purge), with
  hot water reset from `SP_HWSMax` at 0 °F to 140 °F at 60 °F outside.
- **Lighting.** Interior zones on during the schedule while the occupancy sensor saw someone in the last 15 minutes,
  perimeter zones dimmed by daylight; exterior lights on below 25 W/m² and at 50 % 23:00–05:00. Override coils turn
  any zone on for `overrideMin`.
- **Meters** integrate everything: kWh and 15-minute demand, peak today, water and gas totals; "today" counters
  reset at local midnight.

## Alarms

| Code | Alarm | Raised by |
|---|---|---|
| 901 | `FIRE_ALARM` fire alarm: air handlers shut down, building mode 5 | UI, scenario |
| 111 / 112 | `AHU1_SF_FAIL` / `AHU2_SF_FAIL` supply fan failure | UI, scenario, random fault |
| 121 / 122 | `AHU1_FREEZE` / `AHU2_FREEZE` freeze stat | the model (mixed air below 38 °F) |
| 131 / 132 | AHU-1 / AHU-2 filter dirty (dP above 1.0 inWC for 5 minutes) | limit alarm on `AHU<n>_FilterDP` |
| 401 | `CH1_TRIP` chiller trip | UI, scenario, random fault, the model (high head pressure) |
| 402 | `CHWP1_FAIL` chilled water pump failure (the chiller trips too) | UI, scenario, random fault |
| 403 | `CT1_FAN_FAIL` cooling tower fan VFD fault | UI, scenario, random fault |
| 411 | `BLR1_LOCKOUT` boiler flame failure lockout | UI, scenario, random fault |
| 1101–1108 | `Z<n>_HI_TEMP` zone high temperature: occupied, sensed temperature above the cooling setpoint + 4 °F for 10 minutes | the model |
| 1201–1208 | `Z<n>_LO_TEMP` zone low temperature: occupied, below the heating setpoint − 4 °F for 10 minutes | the model |
| 1301–1308 | zone CO2 above 1200 ppm for 10 minutes | limit alarm on `Z<n>_CO2` |

Zone alarms are suppressed while unoccupied and clear when the cause is gone. Random equipment faults
(`autoFaults`, MTBF `equipmentMtbfDays` = 20 simulated days) clear themselves after 20–90 minutes. `BLD_AlarmCode`
/ `BLD_AlarmText` show the highest-severity active alarm; coil 0 (`CMD_AlarmAck`) acknowledges all.

## Scenarios

`chiller-trip`, `dirty-filter`, `heat-wave`, `supply-fan-failure`, `boiler-lockout`, `tower-fan-fault`,
`fire-alarm`, `stuck-zone-sensor`, `network-flap` (descriptions in the preset and the Scenarios page). Run them with
`timeFactor` 30–60 to watch the consequences in minutes. `heat-wave` sets `weatherOffsetF` to 15 and back to 0 at its end;
if you stop it early, set the offset back yourself.

## Device faults

From the core: power off (Modbus port and OPC UA endpoint closed), comm loss and flap (connections dropped, listeners
suspended), refuse connections, latency / jitter, protocol errors (Modbus exception 04, OPC UA BadCommunicationError),
controller not running (values freeze). Tag faults (stuck, offset, drift, noise, bad quality…) apply to any point; on
sensors the controls react to the faulted reading.

## Settings

Only the configuration is saved: meter totals and temperatures start over when the simulator restarts.

Building: `clockStart`, `utcOffsetH`, `weatherOffsetF`, `weatherVariability`, `optimalStart`, `overrideMin`,
`chillerLockoutF`, `boilerLockoutF`, `econHighLimitF`, `filterLoadingPerDay`, `filterAlarmInWC`, `zoneAlarmDevF`,
`zoneAlarmDelayMin`, `autoFaults`, `equipmentMtbfDays`. Modbus: `wordOrder` (`highFirst` default), `unitIdPolicy`,
`unitId`, `unmapped`, `maxConnections`, `idleTimeoutS`. OPC UA: `enterprise`, `site`, `security`, `allowAnonymous`,
`username`, `password`, `alternateHostnames` (a change restarts the OPC UA server).

## Point map

Every point has a Modbus address and an OPC UA node. **Modbus:** wire addresses are 0-based (most front ends show
them +1: input register 4 = 300005); float32 / uint32 take two registers, **high word first** (ABCD, setting
`wordOrder`); strings two characters per register, first in the high byte. Reads beyond the map get exception 02,
writes outside a setpoint's range exception 03. **OPC UA:** `ns=1;s=ACME/COLUMBUS-B1/<path>` (the enterprise and site
folders are settings), browse path `Objects/ACME/COLUMBUS-B1/<path>`; numeric points with a unit are AnalogItemType;
setpoints, commands and overrides are writable, everything else answers BadNotWritable.

Zone paths are `Zones/<id>-<name>/…`: `Z101-OfficeNorth`, `Z102-OfficeSouth`, `Z103-OfficeCore`, `Z104-Conference`,
`Z201-AssemblyEast`, `Z202-AssemblyWest`, `Z203-QALab`, `Z204-BreakRoom`; lighting paths `Lighting/<id>-<name>/…` with
the same names and `LTEXT-Exteriorandparking`.

Suggested Fuuz Modbus blocks (one read each): input 0 × 46 (building), 100 × 42 and 150 × 42 (AHUs), 200 × 160
(zones: two reads of 80), 400 × 60 (plant), 500 × 36 (lighting), 600 × 36 (meters), discrete 0 × 39, holding 0 × 41,
coils 0 × 29.

### Building and weather (input registers 0-45)

| Address | Point | Type | Unit | OPC UA path | Notes |
|---|---|---|---|---|---|
| 0 | `BLD_Mode` | uint16 |  | Building/Mode | 0 Unoccupied, 1 Occupied, 2 Warmup, 3 Cooldown, 4 Stopped, 5 Fire shutdown |
| 1 | `BLD_AlarmCount` | uint16 |  | Building/AlarmCount |  |
| 2 | `BLD_AlarmCode` | uint16 |  | Building/AlarmCode | Code of the highest-severity active alarm, 0 = none |
| 3 | `BLD_Heartbeat` | uint16 |  | Building/Heartbeat | Counts once a second while the controller runs |
| 4 | `WX_OAT` | float32 | degF | Weather/OutsideAirTemp |  |
| 6 | `WX_OARH` | float32 | % | Weather/OutsideAirRH |  |
| 8 | `WX_WetBulb` | float32 | degF | Weather/WetBulbTemp |  |
| 10 | `WX_Solar` | float32 | W/m2 | Weather/SolarIrradiance |  |
| 12 | `BLD_AvgZoneTemp` | float32 | degF | Building/AverageZoneTemp |  |
| 14 | `BLD_OccupiedZones` | uint16 |  | Building/OccupiedZones | Zones whose occupancy sensor sees people |
| 15 | `BLD_People` | uint16 |  | Building/PeopleCount |  |
| 16 | `BLD_DayOfWeek` | uint16 |  | Building/DayOfWeek | Plant clock: 0 Sunday … 6 Saturday |
| 17 | `BLD_MinuteOfDay` | uint16 | min | Building/MinuteOfDay | Plant clock: minutes after local midnight |
| 18 | `BLD_ModeText` | string[16] |  | Building/ModeText |  |
| 26 | `BLD_AlarmText` | string[40] |  | Building/AlarmText |  |

### Air handlers: AHU-1 at input register 100, AHU-2 at 150 (base + offset)

| Address | Point | Type | Unit | OPC UA path | Notes |
|---|---|---|---|---|---|
| +0 | `AHU<n>_Mode` | uint16 |  | AHU-<n>/Mode | 0 Off, 1 Occupied, 2 Night cycle, 3 Warmup, 4 Cooldown, 5 Shutdown (safety or fault) |
| +1 | `AHU<n>_FanState` | uint16 |  | AHU-<n>/SupplyFan/State | 0 Off, 1 Starting, 2 Running (proven), 3 Failed |
| +2 | `AHU<n>_SAT` | float32 | degF | AHU-<n>/SupplyAirTemp |  |
| +4 | `AHU<n>_RAT` | float32 | degF | AHU-<n>/ReturnAirTemp |  |
| +6 | `AHU<n>_MAT` | float32 | degF | AHU-<n>/MixedAirTemp |  |
| +8 | `AHU<n>_SATSPActive` | float32 | degF | AHU-<n>/SupplyAirTempSetpointActive |  |
| +10 | `AHU<n>_FanSpeed` | float32 | % | AHU-<n>/SupplyFan/Speed |  |
| +12 | `AHU<n>_FanKW` | float32 | kW | AHU-<n>/SupplyFan/Power |  |
| +14 | `AHU<n>_DuctStatic` | float32 | inWC | AHU-<n>/DuctStaticPressure |  |
| +16 | `AHU<n>_FilterDP` | float32 | inWC | AHU-<n>/FilterDifferentialPressure |  |
| +18 | `AHU<n>_OADamper` | float32 | % | AHU-<n>/OutsideAirDamper |  |
| +20 | `AHU<n>_RADamper` | float32 | % | AHU-<n>/ReturnAirDamper |  |
| +22 | `AHU<n>_CoolValve` | float32 | % | AHU-<n>/CoolingValve |  |
| +24 | `AHU<n>_HeatValve` | float32 | % | AHU-<n>/HeatingValve |  |
| +26 | `AHU<n>_SupplyCFM` | float32 | cfm | AHU-<n>/SupplyAirflow |  |
| +28 | `AHU<n>_OutdoorCFM` | float32 | cfm | AHU-<n>/OutsideAirflow |  |
| +30 | `AHU<n>_CoolingTons` | float32 | tons | AHU-<n>/CoolingCoilLoad |  |
| +32 | `AHU<n>_HeatingMBH` | float32 | MBH | AHU-<n>/HeatingCoilLoad |  |
| +34 | `AHU<n>_ModeText` | string[16] |  | AHU-<n>/ModeText |  |

### Zones and VAV boxes: input register 200 + 20·i (i = 0 Z101, 1 Z102, 2 Z103, 3 Z104, 4 Z201, 5 Z202, 6 Z203, 7 Z204)

| Address | Point | Type | Unit | OPC UA path | Notes |
|---|---|---|---|---|---|
| +0 | `Z<n>_Temp` | float32 | degF | Zones/<zone>/SpaceTemp |  |
| +2 | `Z<n>_HeatSP` | float32 | degF | Zones/<zone>/EffectiveHeatingSetpoint |  |
| +4 | `Z<n>_CoolSP` | float32 | degF | Zones/<zone>/EffectiveCoolingSetpoint |  |
| +6 | `Z<n>_CFM` | float32 | cfm | Zones/<zone>/Airflow |  |
| +8 | `Z<n>_CFMSP` | float32 | cfm | Zones/<zone>/AirflowSetpoint |  |
| +10 | `Z<n>_Damper` | float32 | % | Zones/<zone>/DamperPosition |  |
| +12 | `Z<n>_Reheat` | float32 | % | Zones/<zone>/ReheatValve |  |
| +14 | `Z<n>_DAT` | float32 | degF | Zones/<zone>/DischargeAirTemp |  |
| +16 | `Z<n>_CO2` | float32 | ppm | Zones/<zone>/CO2 |  |
| +18 | `Z<n>_People` | uint16 |  | Zones/<zone>/PeopleCount |  |
| +19 | `Z<n>_Mode` | uint16 |  | Zones/<zone>/Mode | 0 No air (AHU off), 1 Deadband, 2 Cooling, 3 Heating |

### Central plant (input registers 400-459)

| Address | Point | Type | Unit | OPC UA path | Notes |
|---|---|---|---|---|---|
| 400 | `CH1_State` | uint16 |  | CentralPlant/Chiller-1/State | 0 Off, 1 Starting, 2 Running, 3 Tripped, 4 Locked out (outside air below the chiller lockout) |
| 401 | `BLR1_State` | uint16 |  | CentralPlant/Boiler-1/State | 0 Off, 1 Purge, 2 Firing, 3 Lockout, 4 Locked out (outside air above the boiler lockout) |
| 402 | `CH1_CHWS` | float32 | degF | CentralPlant/Chiller-1/ChilledWaterSupplyTemp |  |
| 404 | `CH1_CHWR` | float32 | degF | CentralPlant/Chiller-1/ChilledWaterReturnTemp |  |
| 406 | `CH1_Tons` | float32 | tons | CentralPlant/Chiller-1/Load |  |
| 408 | `CH1_LoadPct` | float32 | % | CentralPlant/Chiller-1/LoadPercent |  |
| 410 | `CH1_KW` | float32 | kW | CentralPlant/Chiller-1/Power |  |
| 412 | `CH1_KWPerTon` | float32 | kW/ton | CentralPlant/Chiller-1/Efficiency |  |
| 414 | `CHW_GPM` | float32 | gpm | CentralPlant/ChilledWater/Flow |  |
| 416 | `CHWP1_Speed` | float32 | % | CentralPlant/Pumps/CHWP-1/Speed |  |
| 418 | `CHWP1_KW` | float32 | kW | CentralPlant/Pumps/CHWP-1/Power |  |
| 420 | `CT1_CWS` | float32 | degF | CentralPlant/CoolingTower-1/CondenserWaterSupplyTemp |  |
| 422 | `CT1_CWR` | float32 | degF | CentralPlant/CoolingTower-1/CondenserWaterReturnTemp |  |
| 424 | `CT1_FanSpeed` | float32 | % | CentralPlant/CoolingTower-1/FanSpeed |  |
| 426 | `CT1_FanKW` | float32 | kW | CentralPlant/CoolingTower-1/FanPower |  |
| 428 | `CWP1_KW` | float32 | kW | CentralPlant/Pumps/CWP-1/Power |  |
| 430 | `BLR1_HWS` | float32 | degF | CentralPlant/Boiler-1/HotWaterSupplyTemp |  |
| 432 | `BLR1_HWR` | float32 | degF | CentralPlant/Boiler-1/HotWaterReturnTemp |  |
| 434 | `BLR1_HWSSP` | float32 | degF | CentralPlant/Boiler-1/HotWaterSupplySetpoint | Outside-air reset: SP_HWSMax at 0 °F outside, 140 °F at 60 °F |
| 436 | `BLR1_FiringRate` | float32 | % | CentralPlant/Boiler-1/FiringRate |  |
| 438 | `BLR1_GasCFH` | float32 | cfh | CentralPlant/Boiler-1/GasFlow |  |
| 440 | `HW_GPM` | float32 | gpm | CentralPlant/HotWater/Flow |  |
| 442 | `HWP1_KW` | float32 | kW | CentralPlant/Pumps/HWP-1/Power |  |
| 444 | `BLR1_LoadMBH` | float32 | MBH | CentralPlant/Boiler-1/Load |  |
| 446 | `CT1_MakeupGPM` | float32 | gpm | CentralPlant/CoolingTower-1/MakeupWaterFlow |  |
| 448 | `CH1_StateText` | string[12] |  | CentralPlant/Chiller-1/StateText |  |
| 454 | `BLR1_StateText` | string[12] |  | CentralPlant/Boiler-1/StateText |  |

### Lighting: input register 500 + 4·k (k = 0..7 as the zones, 8 LTEXT)

| Address | Point | Type | Unit | OPC UA path | Notes |
|---|---|---|---|---|---|
| +0 | `LT<n>_Level` | float32 | % | Lighting/<light>/Level |  |
| +2 | `LT<n>_KW` | float32 | kW | Lighting/<light>/Power |  |

### Metering (input registers 600-635)

| Address | Point | Type | Unit | OPC UA path | Notes |
|---|---|---|---|---|---|
| 600 | `EM_KW` | float32 | kW | Metering/Electric/Main/Demand |  |
| 602 | `EM_KWh` | uint32 | kWh | Metering/Electric/Main/Energy | Main meter energy register (rolls over at 2^32) |
| 604 | `EM_DemandKW` | float32 | kW | Metering/Electric/Main/IntervalDemand | Average of the last completed 15-minute interval |
| 606 | `EM_PeakKW` | float32 | kW | Metering/Electric/Main/PeakDemandToday |  |
| 608 | `EM_PF` | float32 |  | Metering/Electric/Main/PowerFactor |  |
| 610 | `EM_VoltsLL` | float32 | V | Metering/Electric/Main/VoltageLL |  |
| 612 | `EM_Amps` | float32 | A | Metering/Electric/Main/Current |  |
| 614 | `EM_HVACKW` | float32 | kW | Metering/Electric/HVAC/Demand |  |
| 616 | `EM_LightingKW` | float32 | kW | Metering/Electric/Lighting/Demand |  |
| 618 | `EM_PlugKW` | float32 | kW | Metering/Electric/PlugAndProcess/Demand |  |
| 620 | `EM_KWhToday` | float32 | kWh | Metering/Electric/Main/EnergyToday |  |
| 622 | `WM_DomGPM` | float32 | gpm | Metering/Water/Domestic/Flow |  |
| 624 | `WM_DomTotalGal` | uint32 | gal | Metering/Water/Domestic/Total |  |
| 626 | `WM_CTTotalGal` | uint32 | gal | Metering/Water/CoolingTowerMakeup/Total |  |
| 628 | `WM_GalToday` | float32 | gal | Metering/Water/TotalToday |  |
| 630 | `GM_CFH` | float32 | cfh | Metering/Gas/Main/Flow |  |
| 632 | `GM_Therms` | float32 | therm | Metering/Gas/Main/Total |  |
| 634 | `GM_ThermsToday` | float32 | therm | Metering/Gas/Main/TotalToday |  |

### Setpoints and schedule (holding registers, writable)

| Address | Point | Type | Unit | OPC UA path | Notes |
|---|---|---|---|---|---|
| 2·i | `Z<n>_SP` | float32 | degF | Zones/<zone>/Setpoint | Occupied setpoint; heating = SP - deadband/2, cooling = SP + deadband/2; range 60..85; default 72 |
| 16 | `SP_UnoccHeat` | float32 | degF | Building/Setpoints/UnoccupiedHeating | range 45..70; default 60 |
| 18 | `SP_UnoccCool` | float32 | degF | Building/Setpoints/UnoccupiedCooling | range 75..95; default 85 |
| 20 | `SP_Deadband` | float32 | degF | Building/Setpoints/ZoneDeadband | range 0.5..8; default 2 |
| 22 | `AHU1_SATSP` | float32 | degF | AHU-1/SupplyAirTempSetpoint | range 50..70; default 55 |
| 24 | `AHU2_SATSP` | float32 | degF | AHU-2/SupplyAirTempSetpoint | range 50..70; default 56 |
| 26 | `AHU1_StaticSP` | float32 | inWC | AHU-1/DuctStaticSetpoint | range 0.5..3; default 1.5 |
| 28 | `AHU2_StaticSP` | float32 | inWC | AHU-2/DuctStaticSetpoint | range 0.5..3; default 1.25 |
| 30 | `SP_MinOAPct` | float32 | % | Building/Setpoints/MinimumOutsideAir | Minimum outside air damper while occupied; range 0..100; default 20 |
| 32 | `SP_CHWS` | float32 | degF | CentralPlant/Chiller-1/ChilledWaterSupplySetpoint | range 38..55; default 44 |
| 34 | `SP_CWS` | float32 | degF | CentralPlant/CoolingTower-1/CondenserWaterSetpoint | range 65..90; default 80 |
| 36 | `SP_HWSMax` | float32 | degF | CentralPlant/Boiler-1/HotWaterResetMax | Hot water supply at 0 °F outside; range 140..200; default 180 |
| 38 | `SP_OccStartMin` | uint16 | min | Building/Schedule/OccupiedStart | Minutes after local midnight (420 = 07:00); later than the end = a night schedule; range 0..1439; default 420 |
| 39 | `SP_OccEndMin` | uint16 | min | Building/Schedule/OccupiedEnd | Minutes after local midnight (1080 = 18:00); range 1..1440; default 1080 |
| 40 | `SP_OccDays` | uint16 |  | Building/Schedule/OccupiedDays | Bit mask, bit 0 Sunday … bit 6 Saturday (62 = Monday-Friday); range 0..127; default 62 |

### Status (discrete inputs)

| Address | Point | Type | Unit | OPC UA path | Notes |
|---|---|---|---|---|---|
| 0 | `BLD_Occupied` | bool |  | Building/Occupied | The schedule (or a held Occupied state) says occupied |
| 1 | `BLD_AlarmActive` | bool |  | Building/AlarmActive |  |
| 2 | `BLD_FireAlarm` | bool |  | Building/FireAlarm | Fire alarm panel input: air handlers shut down |
| 3 | `AHU1_FanStatus` | bool |  | AHU-1/SupplyFan/Status | Supply fan proven (current switch) |
| 4 | `AHU2_FanStatus` | bool |  | AHU-2/SupplyFan/Status |  |
| 5 | `AHU1_Economizer` | bool |  | AHU-1/EconomizerActive |  |
| 6 | `AHU2_Economizer` | bool |  | AHU-2/EconomizerActive |  |
| 7 | `AHU1_FilterDirty` | bool |  | AHU-1/FilterDirty | Filter dP at or above settings.filterAlarmInWC |
| 8 | `AHU2_FilterDirty` | bool |  | AHU-2/FilterDirty |  |
| 9 | `AHU1_FreezeStat` | bool |  | AHU-1/FreezeStat | Low-limit (freeze) thermostat tripped: unit shut down until reset (AHU1_Enable off once the mixed air is above 40 °F) |
| 10 | `AHU2_FreezeStat` | bool |  | AHU-2/FreezeStat | As AHU1_FreezeStat, reset with AHU2_Enable |
| 11 | `CH1_Running` | bool |  | CentralPlant/Chiller-1/Running |  |
| 12 | `CHWP1_Running` | bool |  | CentralPlant/Pumps/CHWP-1/Running |  |
| 13 | `CWP1_Running` | bool |  | CentralPlant/Pumps/CWP-1/Running |  |
| 14 | `CT1_FanRunning` | bool |  | CentralPlant/CoolingTower-1/FanRunning |  |
| 15 | `BLR1_Firing` | bool |  | CentralPlant/Boiler-1/Firing |  |
| 16 | `HWP1_Running` | bool |  | CentralPlant/Pumps/HWP-1/Running |  |
| 20 + i | `Z<n>_Occupied` | bool |  | Zones/<zone>/OccupancySensor |  |
| 30 + k | `LT<n>_On` | bool |  | Lighting/<light>/On |  |

### Commands and overrides (coils, writable)

| Address | Point | Type | Unit | OPC UA path | Notes |
|---|---|---|---|---|---|
| 0 | `CMD_AlarmAck` | bool |  | Building/AlarmAcknowledge | Write 1: acknowledge all alarms (the controller resets it to 0); default false |
| 1 | `AHU1_Enable` | bool |  | AHU-1/Enable | Auto enable: off = the unit stays off whatever the schedule; default true |
| 2 | `AHU2_Enable` | bool |  | AHU-2/Enable | default true |
| 3 | `CH1_Enable` | bool |  | CentralPlant/Chiller-1/Enable | Chilled water plant auto enable; default true |
| 4 | `BLR1_Enable` | bool |  | CentralPlant/Boiler-1/Enable | Hot water plant auto enable; default true |
| 5 | `AHU1_FilterReset` | bool |  | AHU-1/FilterReplaced | Write 1 after changing the filters: loading back to clean (resets to 0); default false |
| 6 | `AHU2_FilterReset` | bool |  | AHU-2/FilterReplaced | default false |
| 10 + i | `Z<n>_Override` | bool |  | Zones/<zone>/OccupancyOverride | Thermostat override button: 1 = occupied for settings.overrideMin minutes outside the schedule (the controller resets it when it expires); write 0 to cancel; default false |
| 20 + k | `LT<n>_Override` | bool |  | Lighting/<light>/Override | Lights on for settings.overrideMin minutes (the controller resets it when it expires); default false |

## Tests

`npm test` (from this folder, or `npm test -w @plant-sim/bms-building` from `sims/`): the point map against the README,
Modbus (modbus-serial client) and OPC UA (node-opcua client) reads and writes, exceptions and status codes, device
faults, and the building under time acceleration — a July day (cooldown, occupied band, chiller and tower, evening
setback), a setpoint moving a zone, a chiller trip raising zone alarms, filter loading and replacement, a January
morning (warmup, boiler reset, chiller lockout, exterior lights), an after-hours override and the fire alarm.
About three minutes.

`node scripts/day.mjs [preset] [hours]` prints a simulated day hour by hour (weather, AHUs, zones, plant, kW).
`node scripts/make-preset.mjs` rewrites the presets; `node scripts/point-map.mjs` prints the point-map tables above.
