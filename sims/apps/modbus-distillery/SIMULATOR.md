# Bourbon distillery (Modbus TCP) simulator

**ACME Distilling, Bardstown KY**: a Kentucky bourbon distillery run by one PLC, modelled on an
AutomationDirect Productivity2000 (P2-622 CPU) acting as a Modbus TCP server. A Modbus client
sees the whole plant, from the grain mill to the bottling line, in the PLC's four Modbus tables.
Research, sources and every assumed number: [PROTOCOL.md](PROTOCOL.md). Client checklist:
[ACCEPTANCE.md](ACCEPTANCE.md).

| | Port (fuuz-sim app) | Env var (default from source) |
|---|---|---|
| Modbus TCP | 5593, unit 1 | `PROTOCOL_PORT` (502) |
| Config UI + API | 7093 | `UI_PORT` (8080) |

The fuuz-sim app starts it with the environment in [install/sim.json](install/sim.json). The Fuuz device gateway
(`sims-gateway`, in Docker) reaches it at `host.docker.internal:5593`.

Run from source (Node.js 22.18 or later; it runs the TypeScript in `src/` directly, and `npm run typecheck` in `sims/` checks its types):

```
npm ci
UI_PORT=7093 PROTOCOL_PORT=5593 npm start   # node src/main.ts; PRESET defaults to acme-bardstown; port 502 needs admin on Linux
npm test                                    # 17 tests with modbus-serial (+1 pymodbus test when SIMS_PYTHON / .venv-test has pymodbus)
node scripts/make-preset.mjs                # regenerate presets/acme-bardstown.json (219 tags)
```

Other env vars: `PRESET`, `DEVICE_NAME`, `TIME_FACTOR`, `SEED`, `STATE_FILE` (default `.data/config.json`),
`ADVERTISE_HOST` / `ADVERTISE_PORT` (what the Device page shows clients to use).

## The plant

The mash bill is 75 % corn, 13 % rye and 12 % malted barley, made as a sour mash. Each area has
its own state machine. Every vessel carries litres and litres of pure alcohol (LPA), so ABV, proof
and proof gallons agree from the fermenter to the bottle.

| Area | Units | What happens |
|---|---|---|
| Mill + cook | hammer mill, meal hopper, 1 mash cooker | The cook is a batch: Filling (strike water 66 °C with backset) → Heating → Corn cook at 99 °C for 30 min → Cool to rye at 77 °C → Rye rest → Cool to malt at 64 °C → Malt rest (conversion, gravity rises to about 1.062) → Transfer. 12 000 kg of grain makes about 50 000 L of mash. A cook starts only when a fermenter is clean and free. |
| Fermentation | FV1..FV6, 60 000 L | Each fermenter: Empty → Filling → Pitched (lag) → Fermenting (72 h) → Complete → Dropping → CIP. Gravity falls from about 1.062 to 0.998–1.000 and ABV rises to about 8.3 %. Heat from fermentation raises the temperature from 25 °C, and jacket cooling holds it at 32 °C. CO2 output follows the activity curve. |
| Distillation | beer well, beer still (column), low wine tank, doubler (pot) | The beer still runs continuously at 64 L/min of beer and gives low wines at about 125 proof. The doubler runs in batches: charge 4 000 L of low wines → heat → **Heads** (spirit safe above 74 %) → **Hearts** (74 % → 63 %, about 69 % average, under 160 proof) → **Tails** (down to 10 %) → discharge. Heads and tails (feints) go back to the low wine tank. |
| Spirit receiver | high wine cistern | Hearts collect here, giving a proof-gallons-today count and an excise-style counter of proof gallons produced. |
| Filling + warehouse | filling station, rickhouse | Spirit is reduced to 120 proof (the bourbon limit is 125) and run into 53-gallon barrels, about 182 kg net each. Barrels get serial numbers, about 67 are filled a day, and about 38 000 sit in bond. The rickhouse temperature swings with the season and the time of day. The angel's share is about 4 %/year and rises with temperature. Average and oldest age are tracked. |
| Bottling | dump tank, 750 mL line | Barrels are dumped and reduced to 90 proof (45 %). The line runs at 60 bpm to a daily schedule of `dumpBarrelsPerDay` barrels (default 60, about 5 h), then stops for the day, and rejects bottles for fill level, label and cap. Cases are 12 bottles. OEE = availability × performance × quality per 8 h shift (06/14/22 h plant clock). It has random labeler and capper micro-stops (MTBF 45 min). |
| Plant | boiler, cooling water | Steam header about 9.8 bar and cooling water about 22 °C. Both are generator tags that the model reads, so a fault on them reaches the process. The plant also publishes the active alarm code and text, and a heartbeat. |

The device state is the plant state: **Production** (default) or **Standby**. In Standby no new
cooks, doubler runs, barrels or bottles start. Fermenters keep working. Time acceleration
(`timeFactor`, env `TIME_FACTOR`) applies to everything: at 60 a 72 h fermentation takes 72 min.

## Address map (0-based wire addresses; Productivity Suite, Kepware and Ignition show 1-based: input 0 = 300001)

| Table | Wire | Content |
|---|---|---|
| Input registers (FC 4) | 0-47 | Mill + cooker: state, step time, mash temp, batch (uint32), temp SP, volume, grain, gravity, agitator, steam, destination FV, mill state/rate/amps/total, mash bill kg, pH, state text (16 ch), hopper, batch id text |
| | 100-111 | Fermentation summary: lead (most active) fermenter, its state/temp/ABV/SG/hours, active and ready counts |
| | 1100 + 30·(n-1) | FVn (n = 1..6): +0 state, +1 cooling valve %, +2 temp, +4 SG, +6 ABV, +8 volume, +10 batch (uint32), +12 CO2 kg/h, +14 hours, +16 pH, +18 state text (12 ch) |
| | 200-263 | Beer still state, doubler state (cut), low wines proof, spirit safe ABV, beer feed, steam, column temps and ΔP, beer well, low wines, pot, spirit safe temp/flow/proof, run number, cut text, hearts LPA, state texts |
| | 300-313 | Spirit receiver: PG today, volume, ABV, LPA, PG, PG produced (uint32), proof |
| | 400-435 | Filling + rickhouse: barrels today, fill state, barrels in bond (uint32), rickhouse temp / RH, PG in bond, average / oldest age, angel's share, entry proof, last barrel serial, net weight, flow, total barrels, dumped today, fill %, top floor temp, state text |
| | 500-536 | Bottling: state, shift, bpm, OEE, A, P, Q, good / reject bottles, cases (uint32), fill volume, ABV, dump tank, label / cap / fill rejects, state text, stop reason |
| | 550-570 | Production posting: posting number (uint32), bottles (uint32), cases, good-bottle count at the posting (uint32), SKU (16 ch), lot (12 ch) |
| | 600-635 | Plant: active alarm code, alarm count, plant state, heartbeat, steam pressure, cooling water temp, steam flow, alarm text (40 ch), state text |
| Holding registers (FC 3/6/16) | 0-49 | Setpoints (writable, range-checked): grain per cook, strike / corn / rye / malt temps, pitch temp, FV cooling temp, ferment hours, beer feed, heads / hearts / tails-end cuts, barrel entry proof, bottling proof, bottling speed, mash bill % (uint16), product code and SKU (strings) |
| | 60-66 | Bottling lot (12 ch), bottles per posting (uint16, 0 = 120) |
| Discrete inputs (FC 2) | 0-16 | 0 plant running, 1 cooker running, 2 mill running, 3 beer still running, 4 doubler on hearts, 5 filling, 6 bottling running, 7 any alarm active, 8 steam OK, 9 cooker agitator, 10-15 FV1..FV6 cooling on, 16 posting request |
| Coils (FC 1/5/15) | 0-6, 16 | 0 cook auto, 1 beer still run, 2 doubler auto, 3 fill auto, 4 bottling run, 5 alarm acknowledge (pulse; the PLC resets it), 6 bottling shift reset (pulse), 16 posting ack |

**Encodings:** int16/uint16 use one register. int32, uint32 and float32 use two, **low word first
(CDAB)** by default. Change this with the `wordOrder` setting, or per tag with
`address.wordOrder`. Strings put 2 characters in each register, first character in the high byte.
State codes are uint16 and each has a matching text string.

**Exceptions:** 01 for any function other than 1, 2, 3, 4, 5, 6, 15, 16. 02 for an address beyond
65535, beyond the end of a table's map, a write to an unmapped address, or a write to a read-only
tag. 03 for a quantity out of range (reads 1..125 words / 2000 bits, writes 123 / 1968), a byte
count mismatch, a coil value other than FF00/0000, or a setpoint outside its range (the whole
request is refused and nothing is written). 04 for an injected protocol-error fault. Gaps inside a
table's map read 0 (`unmapped: range`). `zero` and `exception` are the other options.

**Unit id:** any unit id is answered and echoed (`unitIdPolicy: any`, the default, like a
Productivity CPU's built-in server). With `strict`, only `unitId` (default 1) is answered and other
unit ids get no reply, so the client times out.

## Fuuz subscriptions

The Fuuz `modbusTCP` driver reads register blocks. Each subscription config is
`{ address, length, registerType, swapEndianness: false }` and delivers the block as an array of
16-bit words (or bits). Eight blocks carry the 20 dashboard points. Each block is one Modbus
request of at most 60 words, and every word in a block is mapped. Device connection: host
**host.docker.internal**, port **5593** (the gateway runs in Docker; from the PC: localhost:5593), unit id **1**. Addresses are 0-based.

| key | registerType | address | length | meaning |
|---|---|---|---|---|
| COOK | Input Register | 0 | 20 | Mash cooker + mill |
| FERM | Input Register | 100 | 12 | Fermentation summary (the most active fermenter) |
| STILL | Input Register | 200 | 16 | Beer still + doubler / spirit safe |
| SPIRIT | Input Register | 300 | 14 | Spirit receiver, proof gallons |
| WHSE | Input Register | 400 | 16 | Barrel filling + rickhouse |
| BOTTLE | Input Register | 500 | 18 | Bottling line, OEE |
| PLANT | Input Register | 600 | 10 | Active alarm, plant state, utilities |
| STATUS | Discrete Input | 0 | 16 | Status bits |

float32 decoding: words `arr[i]` = **low** word and `arr[i+1]` = high word, i.e.
`new DataView(buf).setUint16(0, arr[i+1]); setUint16(2, arr[i]); getFloat32(0)`. uint32 decodes as
`arr[i] + arr[i+1] * 65536`. Scale is 1 for every point.

**COOK** (Input Register 0, length 20)

| name | offset | wire | type | scale | unit | typical range | meaning |
|---|---|---|---|---|---|---|---|
| COOK_State | 0 | 0 | uint16 | 1 | code | 0–8 | 0 Idle, 1 Filling, 2 Heating, 3 Corn cook, 4 Cool to rye, 5 Rye rest, 6 Cool to malt, 7 Malt rest, 8 Transfer |
| COOK_MashTemp | 2 | 2–3 | float32 low-word-first | 1 | °C | 35–100 | Mash temperature in the cooker |
| COOK_Batch | 4 | 4–5 | uint32 low-word-first | 1 | – | 26047 + 1 per cook | Cook batch number (the fermenter it fills takes this batch number) |

**FERM** (Input Register 100, length 12)

| name | offset | wire | type | scale | unit | typical range | meaning |
|---|---|---|---|---|---|---|---|
| FV_Lead | 0 | 100 | uint16 | 1 | – | 1–6 | Fermenter shown (the most active one, by CO2 rate) |
| FV_LeadState | 1 | 101 | uint16 | 1 | code | 2–3 | 0 Empty, 1 Filling, 2 Pitched, 3 Fermenting, 4 Complete, 5 Dropping, 6 CIP |
| FV_LeadTemp | 2 | 102–103 | float32 low-word-first | 1 | °C | 24–33 (alarm > 34) | Fermenter temperature |
| FV_LeadABV | 4 | 104–105 | float32 low-word-first | 1 | % ABV | 0–8.6 | Alcohol by volume of the fermenting beer |

**STILL** (Input Register 200, length 16)

| name | offset | wire | type | scale | unit | typical range | meaning |
|---|---|---|---|---|---|---|---|
| DBL_Cut | 1 | 201 | uint16 | 1 | code | 0–6 | Doubler: 0 Idle, 1 Charging, 2 Heating, 3 Heads, 4 Hearts, 5 Tails, 6 Discharge (3–5 are the cuts) |
| BS_LowWinesProof | 2 | 202–203 | float32 low-word-first | 1 | US proof | 120–130 (0 when stopped) | Beer still low wines strength (proof = 2 × ABV) |
| DBL_SafeABV | 4 | 204–205 | float32 low-word-first | 1 | % ABV | heads 81–74, hearts 74–63, tails 63–10, 0 idle | Spirit safe distillate strength |

**SPIRIT** (Input Register 300, length 14)

| name | offset | wire | type | scale | unit | typical range | meaning |
|---|---|---|---|---|---|---|---|
| SR_PGToday | 0 | 300–301 | float32 low-word-first | 1 | proof gal | 0–5 000, resets at midnight | Proof gallons of hearts produced today |

**WHSE** (Input Register 400, length 16)

| name | offset | wire | type | scale | unit | typical range | meaning |
|---|---|---|---|---|---|---|---|
| WH_BarrelsFilledToday | 0 | 400 | uint16 | 1 | barrels | 0–90, resets at midnight | Barrels filled today |
| WH_BarrelsInBond | 2 | 402–403 | uint32 low-word-first | 1 | barrels | 30 000–38 100 | Barrels in the rickhouses |
| WH_RickhouseTemp | 4 | 404–405 | float32 low-word-first | 1 | °C | 0–32 (seasonal) | Rickhouse temperature |

**BOTTLE** (Input Register 500, length 18)

| name | offset | wire | type | scale | unit | typical range | meaning |
|---|---|---|---|---|---|---|---|
| BT_State | 0 | 500 | uint16 | 1 | code | 0–3 | 0 Stopped, 1 Running, 2 Starved, 3 Faulted |
| BT_BPM | 2 | 502–503 | float32 low-word-first | 1 | bottles/min | 0–65 | Line speed |
| BT_OEE | 4 | 504–505 | float32 low-word-first | 1 | % | 60–95 | OEE this shift |

**PLANT** (Input Register 600, length 10)

| name | offset | wire | type | scale | unit | typical range | meaning |
|---|---|---|---|---|---|---|---|
| PL_AlarmCode | 0 | 600 | uint16 | 1 | code | 0 = none | Highest-severity active alarm (codes below) |

**STATUS** (Discrete Input 0, length 16)

| name | offset | wire | type | scale | unit | typical range | meaning |
|---|---|---|---|---|---|---|---|
| PL_Running | 0 | DI 0 | bit index 0 | – | bool | true | Plant in Production, no E-stop |
| DBL_OnHearts | 4 | DI 4 | bit index 4 | – | bool | true ~45 % of the time | Doubler is collecting hearts |

Other words in these blocks (for richer dashboards): COOK +1 step minutes, +6 temp SP, +8 volume,
+12 mash gravity, +18 destination FV, +19 cooks today. FERM +6 SG, +8 hours, +10 active count.
STILL +0 beer still state (0 Stopped, 1 Warming, 2 Running, 3 Tripped), +6 beer feed L/min,
+10/12 column top/base °C, +14 ΔP. SPIRIT +2 volume, +4 ABV, +8 PG, +10 PG produced (uint32),
+12 proof. WHSE +1 fill state, +6 RH, +8 PG in bond, +10 average age, +14 angel's share. BOTTLE +1
shift, +6/8/10 A/P/Q %, +12 good bottles (uint32), +16 cases (uint32). PLANT +1 alarm count,
+2 plant state (1 Production, 2 Standby, 3 E-stop), +3 heartbeat, +4 steam bar, +6 cooling water °C,
+8 steam kg/h.

### Alarm codes (PL_AlarmCode)

| Code | Alarm | Effect |
|---|---|---|
| 101 | Cooker agitator motor trip | cook held |
| 102 | Hammer mill choked | grinding stops |
| 103 | Cooker mash above 102 °C (limit) | – |
| 201 | Fermenter cooling water failure | jacket cooling off, fermenters heat up |
| 211–216 | FV1..FV6 temperature above 34 °C (limit) | – |
| 301 | Beer still feed pump trip | beer still Tripped |
| 302 | Steam header below 7 bar (limit) | below 6.5 bar the beer still trips and the doubler and cooker stop heating |
| 303 | Spirit safe above 30 °C (limit) | doubler throttles steam above 32 °C |
| 305 | Beer well above 95 % (limit) | – |
| 401 | Barrel filling scale fault | filling stops |
| 402 | Barrel entry proof above 125 (limit) | – |
| 403 | Rickhouse above 40 °C (limit) | – |
| 501 / 502 | Labeler jam / capper fault | bottling Faulted (random, MTBF setting) |
| 901 | Plant emergency stop | everything stops, plant state 3 |

## Production posting (label printing)

Every 120 good bottles (or the value in holding register 66) the PLC posts production for a pallet
label: it writes the posting into input registers 550-570 and sets discrete input 16 (**Request**).
A client reads the block, prints the label and writes coil 16 (**Ack**) = 1; the PLC clears Request
and Ack, then presents the next waiting posting (up to 100 wait). A shift reset restarts the count.

| Wire | Tag | Content |
|---|---|---|
| IR 550 | `BT_Post_Seq` | posting number (uint32) |
| IR 552 | `BT_Post_Bottles` | bottles in this posting (uint32) |
| IR 554 | `BT_Post_Cases` | cases, 12 bottles each |
| IR 555 | `BT_Post_Count` | good-bottle counter when it fired (uint32) |
| IR 557 | `BT_Post_SKU` | SKU (16 ch) |
| IR 565 | `BT_Post_Lot` | lot (12 ch, from holding 60) |
| DI 16 | `BT_Post_Request` | 1 = a posting is waiting |
| Coil 16 | `BT_Post_Ack` | write 1 after printing |
| HR 60 / 66 | `BT_Lot`, `BT_Post_EveryN` | lot text; bottles per posting (0 = 120) |

The **Production Posting** page shows progress to the next posting, the handshake, a *Post now*
button (a short pallet) and every message. Change N, the fields or the tags there.

## Scenarios (one click on the Scenarios page)

| Scenario | What you see |
|---|---|
| Fermenter cooling failure | 201 for 6 simulated hours; the fermenter at its peak passes 34 °C (21n), then recovers. At `timeFactor` 60 this takes about 6 min. |
| Beer still feed pump trip | 301, the beer still Trips, the beer well fills, then the still warms up again after 15 min |
| Boiler steam pressure drop | steam header −3.5 bar for 10 min: 302, beer still Tripped, doubler stops heating |
| Condenser water hot | cooling water +12 °C for 15 min: spirit safe above 30 °C (303), doubler throttled |
| Labeler jam | 501 for 5 min, bottling Faulted, OEE availability drops |
| Barrel entry proof too high | the entry proof setpoint is set to 127: the next barrel trips 402 until it is set back to 120 |
| Plant E-stop | 901 for 2 min |
| Network flap | 10 s up / 5 s down and 300 ms latency for 2 min |

Random faults: rickhouse RH sensor spikes (MTBF 6 h), steam header dips (MTBF 48 h), bottling
micro-stops (model, `bottlingMtbfMin`). A comm-loss fault is defined but disabled.

## Settings (Device → Protocol settings)

`wordOrder` (lowFirst | highFirst), `unitIdPolicy` (any | strict), `unitId`, `unmapped`
(range | zero | exception), `partialWrite` (merge | exception: a write of one word of a
32-bit value), `maxConnections` (8; when the limit is reached the oldest connection is closed), `idleTimeoutS`. Process settings: `angelsSharePctYr`, `bottlingMtbfMin`, `autoFaults`,
`doublerChargeL`, `doublerWaterL`, `beerWellCapacityL`, `barrelGal`, `initialBarrels`, `dumpBarrelsPerDay`,
`utcOffsetH` (plant clock, −5).

## Known simplifications

- Malt is what corn and rye leave of the mash bill (rye is limited to 100 − corn); `SP_MaltPct` is informational.
- A low wine tank (20 000 L) or spirit receiver (30 000 L) that is full loses what overflows. Only spirit that
  reaches the receiver counts as proof gallons.
- Volumes, counters and totals start over when the simulator restarts; only the configuration is saved.
- Bottling runs to a daily schedule: it dumps `dumpBarrelsPerDay` barrels (setting, default 60), bottles
  them out and stops for the day (state 0, not counted in OEE). That is below the fill rate (about 67/day),
  so barrels in bond hold steady to slightly growing, as in a maturing bourbon house.
- `SP_FermentHours` below about 24 h cannot be held at 32 °C by the jacket cooling, so the FV
  temperature alarm trips. The tests use 2 h on purpose.
- A model-written tag shows a fault (offset, stuck…) only between the model's 250 ms writes.
  Scenario faults therefore target the generator tags `BLR_SteamPressure`, `UT_CoolingWaterTemp`
  and `WH_RickhouseRH`, which the model reads.
