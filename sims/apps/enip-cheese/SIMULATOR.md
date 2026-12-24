# enip-cheese: cheese plant on a ControlLogix (EtherNet/IP)

**ACME Creamery, site Green Bay.** One Allen-Bradley ControlLogix 5580 controller,
`1756-L85E/B` rev 35.11 (product code 168) in slot 0, controller name `CHEESE_PLANT`, runs the
whole make room. Clients talk to it the way they talk to a real Logix controller: EtherNet/IP
on 44818, route `1,0`, CIP Logix tag services, UDTs and program-scoped tags.

The EtherNet/IP + CIP server, tag image, UDT support, browsing and the controller identity and
status word come from [enip-logix](../enip-logix) (imported, not copied). This app adds the plant
program ([src/plant.ts](src/plant.ts)) and its preset. Research, sources and every number,
marked confirmed or assumed: [PROTOCOL.md](PROTOCOL.md). Manual checks: [ACCEPTANCE.md](ACCEPTANCE.md).

## The plant

| Area | Units | What moves |
|---|---|---|
| Milk reception | `Bay1`, `Bay2` (RECEIVING_BAY), `Silo1`-`Silo4` (RAW_SILO, 120 000 L) | A tanker (21 000-24 500 L) arrives about every 50 min, is sampled (beta-lactam test, 8 min), unloads at ~800 L/min into the emptiest silo, then the bay rinses. Warm loads (> 7 °C) trip a limit alarm; positive or > 10 °C loads are rejected. |
| HTST pasteurizer | `HTST` (HTST_PASTEURIZER) | 45 000 L/h, hold tube at 73.0 °C (cut-in 72.0 °C), hold time 16.2 s (≥ 15 s), regeneration ~90 %, cooled to the vat set temperature. Below 72.0 °C the flow diversion valve diverts and filling stops. CIP after 16 h of running. |
| Cheese vats | `Vat1`-`Vat6` (CHEESE_VAT, 18 000 L) | One batch state machine per vat: Filling → Ripening (starter, pH 6.65 → 6.58) → Setting (rennet, firmness) → Cutting → Cooking (31 → 38.5 °C) → Stirring (until pH 6.20) → Draining → CIP → Idle; Held on an agitator fault, E-stop or HMI hold. Vats 1-5 make `CHEDDAR-MILD`, vat 6 `MOZZ-LMPS`. A make takes ~3.5 h; the HTST fills one vat at a time. |
| Cheddaring / blocks | `Cheddar` (CHEDDARING) | Each drained vat is a curd lot on the cheddaring belt; its pH falls from ~6.2 to the milling pH 5.40 in ~2 h, then it is milled (4 500 kg/h), salted (2.6 %), and formed into 18.3 kg (40 lb) blocks. |
| Mozzarella + brine | `Mozz` (MOZZ_LINE), `Brine` (BRINE_SYSTEM) | The mozzarella lot acidifies to pH 5.25, is stretched (75 °C water, curd out ~60 °C), molded into 2.72 kg loaves and brined 8 h at 21 % salt, 10 °C; salt dosing tops the brine up. |
| Ripening rooms | `Room1`-`Room3` (RIPENING_ROOM) | 8 / 8 / 10 °C, RH ~86 %, CO2; inventory in blocks, average age in days; new blocks go into the youngest room, the oldest ships (250 blocks/h with every room full, less with less stock). |
| Packaging | `Pkg` (PACKAGING_LINE) | Vacuum packer → checkweigher (reject < 18.14 kg / 40.0 lb) → metal detector → case; 3.6 blocks/min against a design rate of 4. OEE per shift = availability × performance × quality. |
| Plant | `Plant` (PLANT_STATUS), `HMI` (HMI_CMD) | Yield (kg cheese per 100 kg milk, ~10.2 % cheddar), milk to vats, cheese, whey, whey silo; most severe active alarm code + text, alarm words; HMI command bits. |

Programs: `MainProgram`, `Reception` (`RawMilk_L`, `MilkReceived_L`, `TankersWaiting`), `Vats`
(`FillsEnabled`, `ActiveBatches`, `CultureActivity`), `Packaging` (`ShiftGood`).
240 core tags (234 in the controller) in 22 controller-scoped UDT tags and 4 programs, 25 catalog
alarms, 18 limit alarms, 9 scenarios.

### HMI commands (writable)
`HMI.StartFills`, `HMI.StopFills`, `HMI.FaultReset` (clears equipment / process alarms, not
safety or food-safety ones), `HMI.AckAll`, `HMI.HTST_CIP` (BOOL, momentary: the logic resets
them), `HMI.VatHold` / `HMI.VatResume` (DINT: write a vat number). Setpoints: `HTST.HoldTempSP`,
`HTST.FlowSP`, `Cheddar.SaltPct`, `Brine.SaltSP`, `Brine.TempSP`, `Room1-3.TempSP`, `Pkg.SpeedSP`.

### Alarms
`Plant.AlarmCode` is the most severe active alarm: catalog alarms by number (1101 antibiotic
positive, 2101 HTST diverted, 2102 steam valve, 31xx vat agitators, 3201 slow acid, 41xx mill /
salt / block former, 51xx stretcher / brine chiller, 6101 room refrigeration, 71xx packaging,
9001 E-stop, 420 major fault), limit alarms as 10000 + the number in their code (12001 hold tube < 72.0 °C,
1110x warm tanker, 1500x brine, 1600x rooms, 18001 whey silo). `Plant.AlarmWord1/2` carry the
catalog alarm bits. Random equipment faults (agitators, mill jam, seal bar, block-former vacuum,
receiving pump, stretcher) come with an MTBF and are repaired after 8-25 min
(`settings.cheese.equipmentFaults`, `faultMtbfH`).

### Scenarios
`htst-steam-fault` (divert), `antibiotic-positive`, `slow-starter` (phage: slow acid, extended
make), `vat3-agitator-trip`, `ripening-refrigeration` (room 2 > 13 °C), `brine-chiller-trip`,
`metal-contamination`, `estop`, `major-fault` (controller mode 5, logic stops). The enip-logix
device faults (power off, comm loss, latency, protocol error, PROGRAM mode) all apply too.

## Run
The fuuz-sim app starts it with the environment in [install/sim.json](install/sim.json): EtherNet/IP on
198.18.0.92:44818 (TCP + UDP), UI http://localhost:7092. That address has to exist on the computer first
(README.md, "The controller's IP address"). From source (Node.js 22.18 or later; it runs the TypeScript in `src/` directly, and `npm run typecheck` in `sims/` checks its types):
```
npm ci
UI_PORT=7092 BIND_HOST=198.18.0.92 ADVERTISE_IP=198.18.0.92 ADVERTISE_HOST=198.18.0.92 npm start
node src/main.ts                  # UI + API http://localhost:8080, EtherNet/IP tcp/udp 44818 on every address
npm test
node scripts/make-preset.mjs      # regenerate presets/ab-1756-l85e-cheese.json
```
`BIND_HOST` is the address EtherNet/IP listens on (default: every address); `PROTOCOL_PORT` its port (default
44818). ListIdentity reports `ADVERTISE_IP`. Time acceleration: Device page → time factor (phase durations are
simulated seconds; at 60 a make takes ~3.5 min).

Connect a client: pycomm3 `LogixDriver('host/0')`, pylogix `PLC('host')` with slot 0,
st-ethernet-ip `controller.connect(host, 0)`, Kepware / Ignition Logix driver path `1,0`.

The plant program's settings are `settings.cheese` (Protocol settings → JSON): `recipes`
(per recipe: fill, temperatures, phase minutes, pH targets, yield; a key left out keeps the
default of that recipe or product), `vatRecipes` (one name per vat), `tankerIntervalMin`, `unloadLpm`, `htstCipAfterH`, `millCapacityKgph`, `packIdealBpm`,
`equipmentFaults`, `faultMtbfH` … Process tags are found by id (`Vat1_pH` …): rename their Logix
paths freely, but keep the ids.

## Fuuz subscriptions

The Fuuz gateway's `ethernetIpPlc` driver (st-ethernet-ip) reads these scalar points. Device:
IP `198.18.0.92` (the driver always uses port 44818), slot 0. Each subscription is `{ tag, type, scope? }` from the
table; `scope` only for program tags (then `tag` is the name inside the program). All of them
are checked with st-ethernet-ip in `test/fuuz-face.test.mjs`.

| Key | Tag | Type | Scope | Unit | Typical range | Meaning |
|---|---|---|---|---|---|---|
| `rcv_raw_milk` | `RawMilk_L` | REAL | `Reception` | L | 150 000-450 000 | Raw milk in the four silos |
| `bay1_milk_temp` | `Bay1.MilkTemp` | REAL | - | °C | 2-7 (alarm > 7.0) | Temperature of the load at bay 1 |
| `htst_hold_temp` | `HTST.HoldTemp` | REAL | - | °C | 72.9-73.1 (diverts < 72.0) | HTST hold tube outlet |
| `htst_state` | `HTST.StateText` | STRING | - | - | Forward flow, Diverted, Standby, Startup, CIP, Stopped | HTST state |
| `htst_forward` | `HTST.FDVForward` | BOOL | - | - | true while filling a vat | Flow diversion valve in forward flow |
| `vat1_phase` | `Vat1.Phase` | DINT | - | - | 0-9 | Vat 1 phase: 0 Idle, 1 Filling, 2 Ripening, 3 Setting, 4 Cutting, 5 Cooking, 6 Stirring, 7 Draining, 8 CIP, 9 Held |
| `vat1_phase_text` | `Vat1.PhaseText` | STRING | - | - | Idle … Held | Vat 1 phase name |
| `vat1_batch` | `Vat1.BatchID` | STRING | - | - | `CH-261129-V1-0642` | Vat 1 batch (lot) id: date, vat and time (UTC) its fill started |
| `vat1_temp` | `Vat1.Temp` | REAL | - | °C | 31 set, 38.5 cook, 50 CIP, 20 idle | Vat 1 curd / whey temperature |
| `vat1_ph` | `Vat1.pH` | REAL | - | pH | 6.65 → 6.15 in the make, 7.0 empty | Vat 1 pH |
| `mill_ph` | `Cheddar.MillpH` | REAL | - | pH | 5.30-5.55 (mills at ≤ 5.40) | Curd pH at the mill |
| `blocks_formed` | `Cheddar.BlocksFormed` | DINT | - | blocks | counter | 40 lb blocks formed |
| `brine_salt` | `Brine.SaltPct` | REAL | - | % | 20.5-21.3 (alarm < 18) | Mozzarella brine salt |
| `room1_temp` | `Room1.Temp` | REAL | - | °C | 7.9-8.1 (alarm > 13) | Ripening room 1 |
| `pkg_oee` | `Pkg.OEE` | REAL | - | % | 50-85 | Packaging OEE this shift |
| `plant_yield` | `Plant.YieldPct` | REAL | - | % | 9.8-11.0 | Yield of the last batch, kg cheese per 100 kg milk |
| `alarm_code` | `Plant.AlarmCode` | DINT | - | - | 0 = none | Most severe active alarm (see Alarms) |
| `alarm_text` | `Plant.AlarmText` | STRING | - | - | "No active alarms" | Text of that alarm |

STRING points are Logix `STRING` (LEN DINT + 82 SINT): st-ethernet-ip returns the 88-byte
structure from a plain `Tag` read; the text is `DATA[0 .. LEN-1]`.

## Production posting (label printing)

Every pallet of 40 good blocks (or `PkgPost.EveryN`) the packaging line posts production into the
`PkgPost` tag (UDT `PROD_POSTING`) and sets `PkgPost.Request`. Read the context, print the pallet
label, then write `PkgPost.Ack` = 1: the logic clears Request and Ack and presents the next waiting
pallet (up to 100 wait).

| Member | Type | Content |
|---|---|---|
| `PkgPost.Request` | BOOL | 1 = a pallet posting is waiting |
| `PkgPost.Ack` | BOOL | write 1 after printing |
| `PkgPost.Seq` | DINT | posting number |
| `PkgPost.EveryN` | DINT | blocks per pallet, 0 = 40 |
| `PkgPost.Blocks` | DINT | blocks (= cases) on this pallet |
| `PkgPost.NetWeight` | REAL | kg (18.3 kg per block) |
| `PkgPost.Lot` | STRING | cheddaring lot |
| `PkgPost.Product` | STRING | `CHEDDAR 40LB BLOCK` |
| `PkgPost.GoodCount` | DINT | `Pkg.GoodCount` when it fired |

The **Production Posting** page shows the progress, the handshake, *Post now* and every message.

## Not implemented
Everything enip-logix does not implement (multi-dimensional arrays, class 1 I/O, module tags).
The plant is one deterministic-ish model: no separate CIP circuits, no whey processing, no
recipe download from the HMI (recipes are settings), mozzarella loaves leave the brine as a count
(not packaged on the block line).
