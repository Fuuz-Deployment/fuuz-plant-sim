# modbus-energy: energy meters and a drive on Modbus TCP

Energy equipment that a Modbus client (the Fuuz gateway's **Modbus TCP** driver, Kepware, Ignition, pymodbus)
reads the way it reads the real devices: the vendors' own register numbers, data types, word order, N/A values
and exception codes. What the sim implements, map by map: [PROTOCOL.md](PROTOCOL.md).
Hand checks: [ACCEPTANCE.md](ACCEPTANCE.md).

| Device (`INSTANCES`) | Preset | Pretends to be | Fuuz gateway (in Docker) | Modbus TCP | UI |
|---|---|---|---|---|---|
| `msb1` | `schneider-link150-pm5560` | Schneider **Link150** Ethernet gateway with four **PowerLogic PM5560** meters on its RS-485 bus | `host.docker.internal:5565`, units 1-4 | 5565 | 7065 |
| `drive` | `abb-acs880-fena21` | **ABB ACS880-01-045A-5** drive with an **FENA-21** Modbus/TCP adapter (ABB Drives Enhanced profile), running the Line 3 filler main motor | `host.docker.internal:5566`, any unit id | 5566 | 7066 |

## The meters (Link150 + 4 × PM5560)

| Unit | Meter name | Load |
|---|---|---|
| 1 | `MSB-1 MAIN`: main incomer | the three below + the rest of the plant (~870 kW in production) |
| 2 | `MCC-3 LINE 3`: Line 3 feeder | ~170 kW running, ~25 kW idle |
| 3 | `CMP-2 AIR`: air compressor | load / unload cycle, 74 / 23 kW |
| 4 | `CH-1 CHILLER`: chiller | ~120 kW, slow swing |

The plant's state (Production, Reduced, Break, Changeover, Idle) sets the loads. Each meter derives its other
values from its load the way real power does: kVA = kW / PF, kVAR, I = kVA / (√3·V), per-phase values with a
fixed imbalance, 480 V with drift, 60 Hz. Energy counters integrate the load from a realistic starting reading.
Demand and THD are included too.

Main registers (FC3, float32 high word first, wire address = register − 1):

| What | Register | Wire address |
|---|---|---|
| Current A / B / C / N / avg | 3000 / 3002 / 3004 / 3006 / 3010 | 2999 … |
| Voltage L-L avg / L-N avg | 3026 / 3036 | 3025 / 3035 |
| Active / reactive / apparent power total | 3060 / 3068 / 3076 | 3059 / 3067 / 3075 |
| Power factor total (4-quadrant encoding) | 3084 | 3083 |
| Frequency | 3110 | 3109 |
| Active energy delivered, float32 kWh / INT64 Wh | 2700 / 3204 | 2699 / 3203 |
| Demand present / peak (read-only, as on the meter) | 3766 / 3770 | 3765 / 3769 |
| THD current A / voltage A-N | 21300 / 21330 | 21299 / 21329 |
| Meter name / model / manufacturer (20 registers each) | 30 / 50 / 70 | 29 / 49 / 69 |
| Product ID (15235) / serial (uint32) | 90 / 130 | 89 / 129 |

Gateway behavior:
- **Shared bus:** requests to the serial bus queue behind each other and take serial time at 19200 baud.
- **Silent units:** a unit id with no meter, or an unplugged meter (`present: false`), gets exception `0B` after the 3 s response timeout.
- **Broadcast:** unit 0 gets no reply.
- **Gaps and limits:** gaps inside a documented register block read the N/A filler (`0x8000`); addresses outside any block get exception `02`.
- **Other function codes:** FC4 answers zeros, and FC43/14 identifies the meter.

## The drive (ACS880 + FENA-21)

| Register | Wire | What |
|---|---|---|
| 400001 / 400002 / 400003 | 0 / 1 / 2 | control word, REF1 speed (20000 = 1800 rpm), REF2: **writable** |
| 400051 / 400052 / 400053 | 50 / 51 / 52 | status word, ACT1 speed, ACT2 torque (10000 = 100 %) |
| 400054 / 55 / 56 | 53 / 54 / 55 | DATA IN 1-3 = 01.14 power, 01.07 current, 01.11 DC voltage |
| 400000 + 100 × group + index | | parameters, 16-bit: 01.01 speed, 01.06 frequency, 01.07 current, 01.10 torque, 01.11 DC voltage, 01.13 output voltage, 01.14 power, 01.18-01.20 GWh / MWh / kWh, 01.31 ambient, 04.01 tripping fault, 05.01 / 05.02 on / run days, 05.10 board temp, 05.11 inverter temp %, 46.01 speed scaling |

The control word drives the state machine:
- `0x047E` stops the drive with a 4 s linear ramp.
- `0x047F` runs it. Bits 4-6 drive the ramp as the ABB Drives profile defines: bit 4 = 0 ramps the output to zero, bit 5 = 0 holds it, bit 6 = 0 zeroes the ramp input.
- A trip sets TRIPPED and the fault code in 04.01.
- Bit 10 = 0 (REMOTE_CMD off): only bits 0-2 are taken, the last control word and reference stay in use.
- A rising edge on bit 7 resets the fault and clears its alarm, e.g. `0x04FE` → `0x047E` → `0x047F`.

The status word builds from the real bit meanings: RDY_ON, RDY_RUN, RDY_REF, TRIPPED, OFF2/OFF3, ALARM, AT_SETPOINT, REMOTE, ABOVE_LIMIT and EXT_RUN_ENABLE.

Adapter behavior:
- **Function codes:** FC 03, 06, 16, 23 and 43 only. Anything else, FC4 included, gets exception `01`.
- **Unmapped registers:** exception `02`. A write to a read-only register (status, actual values, parameters) gets exception `04`.
- **Connections:** two at most; a third is refused.
- **Unit id:** any unit id answers.

## Faults and scenarios

The shared core's faults apply to both devices:

| Fault | Effect |
|---|---|
| Power off | port closed |
| Comm loss / flap | connections dropped |
| Latency | slow replies |
| Protocol error | exception `04` |
| Bad-quality tag | the N/A value: `0xFFC00000` for a float, `0x8000` for an int16 |

Gateway scenarios:
- Utility voltage sag.
- Compressor meter pulled off the bus (unit 3 answers `0B` for 2 min). It writes the preset's `units` setting at the start and the end: edits to `units` are lost, and stopping it early leaves unit 3 off (`present: false`).
- Plant idle.
- Slow gateway.

Drive scenarios:
- Overcurrent trip `2310`.
- PLC stop and restart.
- Hot cabinet (inverter temperature warning).

Energy totals (kWh) start again from the preset's readings when the simulator restarts; only the configuration is saved.

## Settings (Device page → Protocol settings)

- **Bus and connections:** `mode` (`gateway` / `device`), `serialBaud`, `serialTimeoutMs`, `missingUnit` (`exception0B` / `exception0A` / `silent`), `unitIdPolicy` (device mode), `maxConnections`, `connectionLimit` (`refuse` / `closeOldest`), `idleTimeoutS`, `fc43`.
- **`units[]`**, edited as JSON, one entry per meter or drive:
  - `unit`, `name`, `model`
  - `wordOrder`, `unmapped` (`zero` / `ffff` / `exception`), `blocks`
  - `inputRegisters` (`map` / `zero` / `mirror`), `functions`
  - `present` (false = off the bus)
  - `identity`, the FC43 strings
- **Tag addresses:** `{ unit, table, address (0-based), format, words, scale }`. `table` may be `internal` for a model value with no register.
- **Presets** are generated by [tools/make-presets.mjs](tools/make-presets.mjs) (`npm run make-presets`).

## Run
The fuuz-sim app starts both devices in one process with the environment in [install/sim.json](install/sim.json)
(README.md, "Two devices in one process"). From source (Node.js 22.18 or later; it runs the TypeScript in `src/` directly, and `npm run typecheck` in `sims/` type-checks it), in PowerShell:

```powershell
npm ci
$env:INSTANCES="msb1,drive"; $env:UI_PORT="7065"; $env:MSB1_PRESET="schneider-link150-pm5560"; $env:MSB1_PROTOCOL_PORT="5565"
$env:DRIVE_PRESET="abb-acs880-fena21"; $env:DRIVE_UI_PORT="7066"; $env:DRIVE_PROTOCOL_PORT="5566"; npm start   # both devices
node src/main.ts                                           # one device: Link150 preset; UI :8080, Modbus :502
npm test                                                   # modbus-serial, raw frames and the launcher
```

## Reading it from Fuuz

The gateway's **Modbus TCP** driver (`modbusTCP`, subscription type `modbusValues`) reads both directly:
- **Meters:** a Modbus device at `host.docker.internal:5565` with the unit id per meter (1-4). Holding registers at the wire addresses above, float32 big-endian (ABCD), and int64 for Wh.
- **Drive:** a device at `host.docker.internal:5566`. Status word at 50, ACT1 at 51, parameters at `100 × group + index − 1` (16-bit, scaled as listed).

Keep each read inside one register block (the meter answers `02` past a block's end). Poll the four meters with one device each, because they share the 19200-baud bus.

**The Fuuz package** (`simsEnergy`, defined in `sims/fuuz/packages.json` and `sims/tools/fuuz-wire-extra.mjs`): `simsEnergyMsb1` (7 PM5560 blocks) and `simsEnergyDrive` (6 FENA-21 blocks), one dashboard for both. **Limitation:** the gateway's `modbusTCP` driver has no unit-id setting (not on the device, the subscription or its read functions), so through the Link150 it reads the gateway's default unit only: unit 1, the MSB-1 main incomer. Units 2-4 (Line 3 feeder, compressor, chiller) need a driver with a unit id.
