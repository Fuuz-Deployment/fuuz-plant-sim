# MQTT automotive plant simulator (ACME Motors, Spartanburg)

A vehicle assembly plant publishing to an MQTT broker the way a modern OEM plant feeds a
Unified Namespace: **UNS JSON** topics `acme/spartanburg/<area>/<device>/<metric>` (retained) and
**Sparkplug B 3.0** (group `ACME-Spartanburg`, one edge node per shop, one device per cell), both
from the same plant model. Every metric is published **about every 5 s** (setting); andon, line states,
current VINs and alarm text also publish **on change**. Design and sources: [PROTOCOL.md](PROTOCOL.md).
Manual checks: [ACCEPTANCE.md](ACCEPTANCE.md).

| | |
|---|---|
| Broker | the shared MQTT broker (in Docker next to the Fuuz gateway): `mqtt://localhost:1883` from the simulator, `mqtt://mqtt-broker:1883` from the gateway |
| Publisher | config UI + API on port **7094**; an MQTT client, no protocol port |
| Default broker | `BROKER_URL=mqtt://localhost:1883`, or the **Broker URL** setting |

## The plant (`presets/acme-spartanburg.json`, 23 devices, 240 tags)

| Area (UNS) | Edge node | Devices (UNS device) | What it does |
|---|---|---|---|
| `press` | Press-GW | `press-line-1` (5-press tandem, 2500 t), `press-line-2` (servo transfer, 2500 t) | Die runs of 300–1400 hits at 12–18 rated SPM (90 % override), tonnage per stroke, die id / part, run id, good / scrap panels, SMED die changes (~8 / ~4.5 min), faults |
| `body` | Body-GW | `underbody` (8 robots), `framing` (12), `respot` (10), `biw-line` | Synchronous BIW line, ~56 s cycle, 4600 spot welds per body, weld current kA / weld time ms, tip dressing, electrode cap life and cap changes, robot faults, bodies / welds per hour, body store |
| `paint` | Paint-GW | `pretreatment`, `ecoat`, `ecoat-oven`, `booth-base`, `booth-clear`, `topcoat-oven`, `paint-line` | 30-position conveyor (PT → ED → ED oven → sealer → base → clear → topcoat oven → inspection), booth 23 °C / 62 %RH / 0.4 m/s, ovens 180 / 140 °C, film build, first-time-through, painted body store (PBS) |
| `assembly` | Assembly-GW | `ga-line` (30 stations T1-01…FN-30), `andon` | Moving line indexing every takt (60 s, writable), JPH, station-1 VIN / model / trim / color, andon pulls (station, reason, ACTIVE → ACKNOWLEDGED → CLEARED, line stop at the end of the takt) |
| `eol` | EOL-GW | `alignment`, `roll-test`, `brake-test`, `water-test`, `summary` | Every vehicle through 4 stands: toe / camber / thrust, roll speed, brake forces and imbalance, water leak; pass / fail, FTT, repair, shipped |
| `plant` | Plant-GW | `oee`, `shift`, `alarms` | OEE (A × P × Q) for press, body, paint, assembly and plant; shift A/B/C, plan / plan-to-date / actual / variance; active alarm count and latest alarm |

Vehicles carry a body id and a 17-character VIN with a valid check digit (`5AC…VS123456`: fictional
WMI, model year 2027, plant S) and a model / trim / color from the order mix (RX5, RX7, RC6 coupe,
RX5e BEV). Bodies are born at the underbody cell and move through the body store, paint, PBS, GA and
EOL, so a VIN seen at GA station 1 appears at EOL about 35 min later. Shifts: 3 × 8 h from 06:00
plant time (UTC−5) with breaks at +2 h (10 min), +4 h (30 min) and +6 h (10 min); BIW, press and GA
stop for breaks, paint and EOL keep running. The core's **time acceleration** applies to everything.

State codes (every `State`): `0 IDLE, 1 RUNNING, 2 STARVED, 3 BLOCKED, 4 FAULT, 5 ANDON STOP,
6 CHANGEOVER, 7 BREAK`, with the text in `StateText`.

## Fuuz subscriptions

Fuuz device: driver **mqttClient**, broker `mqtt://mqtt-broker:1883` (from the gateway, which runs in Docker
next to the broker; `mqtt://localhost:1883` from the PC), anonymous, no TLS. Two subscriptions:

| Subscription | Config |
|---|---|
| UNS | `{ "topics": ["acme/spartanburg/#"], "payloadEncoding": "json" }` |
| Sparkplug B | `{ "topics": ["spBv1.0/ACME-Spartanburg/#"], "payloadEncoding": "json" }`, see the note below |

UNS topics are `acme/spartanburg/<area>/<device>/<metric>` (2-segment prefix, area, device, then
the metric, which may contain `/`). Every payload, including `<device>/_status`, is JSON
`{"value": …, "timestamp": <epoch ms>, "quality": "GOOD", "unit": "…"}` (`unit` only when the tag has
one; `quality` is `BAD` while a sensor fault is active). Messages are retained, so a new subscription
gets the current value of every topic at once. Sparkplug payloads are protobuf, not JSON: if the
gateway cannot decode Sparkplug B, use the UNS subscription for the dashboard and keep the second one
for a Sparkplug-aware consumer.

Key UNS topics for the dashboard:

| key | topic | type | unit | range | meaning |
|---|---|---|---|---|---|
| ga_takt | `acme/spartanburg/assembly/ga-line/TaktTime` | float | s | 45–90 (60) | GA takt time (writable via `…/TaktTime/cmd`) |
| ga_jph | `acme/spartanburg/assembly/ga-line/JPH` | float | jobs/h | 0–65 (~55) | Jobs per hour off GA, rolling 15 min |
| ga_state | `acme/spartanburg/assembly/ga-line/State` | int | | 0–7 | GA line state code (1 RUNNING, 5 ANDON STOP, 7 BREAK …) |
| ga_state_text | `acme/spartanburg/assembly/ga-line/StateText` | string | | RUNNING, STARVED, ANDON STOP, FAULT, BREAK | GA line state text |
| ga_vin_st1 | `acme/spartanburg/assembly/ga-line/Station1/VIN` | string | | 17 chars | VIN of the vehicle at GA station 1 (changes every takt) |
| andon_active | `acme/spartanburg/assembly/andon/ActiveCount` | int | | 0–3 | Andon pulls not yet cleared |
| andon_station | `acme/spartanburg/assembly/andon/Latest/Station` | string | | T1-01…FN-30 | Station of the latest andon pull |
| andon_reason | `acme/spartanburg/assembly/andon/Latest/Reason` | string | | Quality concern, Missing / short part … | Reason of the latest andon pull |
| press_spm | `acme/spartanburg/press/press-line-1/SPM` | float | SPM | 0–16 | Press line 1 strokes per minute (0 when stopped) |
| press_die | `acme/spartanburg/press/press-line-1/Die/Id` | string | | DIE-1101… | Die in press line 1 (changes at each die change) |
| biw_welds_hr | `acme/spartanburg/body/biw-line/WeldsPerHour` | int | welds/h | 0–300000 (~250000) | Spot welds per hour, all BIW cells |
| booth_temp | `acme/spartanburg/paint/booth-base/Temperature` | float | degC | 22–24 (alarm < 21.5 / > 24.5) | Basecoat booth air temperature |
| booth_rh | `acme/spartanburg/paint/booth-base/Humidity` | float | %RH | 55–70 (alarm < 52 / > 72) | Basecoat booth relative humidity |
| oven_temp | `acme/spartanburg/paint/ecoat-oven/Temperature` | float | degC | 175–185 (alarm < 170) | E-coat cure oven temperature |
| eol_ftt | `acme/spartanburg/eol/summary/FTT` | float | % | 85–99 (alarm < 90) | End-of-line first-time-through, rolling 1 h |
| plant_oee | `acme/spartanburg/plant/oee/Plant/OEE` | float | % | 55–90 (~78) | Plant OEE = GA availability × GA performance × paint FTT × EOL FTT |
| shift_actual | `acme/spartanburg/plant/shift/Actual` | int | vehicles | 0–480 | Vehicles off GA this shift (plan: `…/plant/shift/PlanToDate`) |
| alarm_text | `acme/spartanburg/plant/alarms/Latest/Text` | string | | "No active alarms" or text | Text of the most recent active alarm |

Every other metric follows the same pattern; the full list is the Tags page (address = device + metric)
or a `mosquitto_sub -t 'acme/spartanburg/#' -v` against the broker.

## On the wire

- **UNS** (`<unsPrefix>/<unsPath>/<metric>`, prefix `acme/spartanburg`, unsPath `<area>/<device>`):
  retained, QoS 0, one message per metric every publish interval; tags with `address.onChange` also
  when they change. `<device>/_status` retained `{"value":"online"}`, Will `{"value":"offline"}`.
  Writes: publish a JSON value (or `{"value":…}`) to `<topic>/cmd` for writable metrics: GA
  `TaktTime`, press `SpeedOverride`, BIW `WeldCurrentSetpoint`. A setpoint outside its range takes the limit; a value
  that is not a number is refused and logged.
- **Sparkplug B 3.0** (`spBv1.0/ACME-Spartanburg/…`), the mqtt-factory edge layer: one session per edge
  node, Will = NDEATH with a `bdSeq` kept in its own store (`bdseq.json` next to the config file), NBIRTH (`seq` 0, Rebirth, node properties,
  `Alarms/Active`, `Alarms/Summary`), DBIRTH per device with names, datatypes, aliases, `engUnit` /
  `engLow` / `engHigh`; DDATA every interval (aliases only) and immediately for on-change metrics;
  NCMD Rebirth; DCMD writes. Timestamps are real UTC even with time acceleration.

## Faults and scenarios

Equipment faults come on exponential clocks (`settings.plant.*MtbfS`): press faults (double blank,
transfer, die protection …), robot faults per cell, paint and GA conveyor faults, andon pulls (mean
every 7 min). Catalog alarms are raised and cleared by the model; limit alarms on booth climate, oven
and bath temperatures, e-coat voltage, weld current, press tonnage, PBS level, paint FTT and EOL FTT
trip from the process. A random BAD-quality fault on the basecoat humidity sensor (MTBF 4 h) is on.

| Scenario | Effect |
|---|---|
| Paint booth HVAC failure | Booth humidity drifts up 15 min: RH high alarms, paint repairs rise, FTT drops |
| E-coat oven burner trip | Burner alarm, oven cools below cure: below-cure alarm, undercured bodies to repair |
| Andon: material shortage at CH-14 | Andon held 5 min: GA stops at the end of the takt (ANDON STOP), line-stop minutes |
| Framing robot fault | BIW line FAULT 2–8 min, body store drains |
| Underbody weld current drop | Current setpoint 7.6 kA for 10 min: low current alarm, weld defects |
| Press line 1 die change now / Press line 2 fault | SMED die change; press fault 2–10 min |
| Paint conveyor down 40 min | PBS drains, GA runs STARVED |
| Water test leaks | 25 % water test failures for 30 min, EOL FTT below 90 % |
| Network loss 60 s | Every session drops: NDEATH and `_status` offline via the Wills, then bdSeq + 1 |

Scenario controls are tags with address `{ plantControl }` (not published): `Sim_AndonPull` (station
1–30), `Sim_AndonReason`, `Sim_AndonHoldS`, `Sim_PressFault` / `Sim_PressDieChange` (line 1 or 2),
`Sim_RobotFault` (cell 1–3), `Sim_PaintStopS`, `Sim_EolLeakRate`.

## Settings

MQTT (Device page → Protocol settings): `brokerUrl`, `username`, `password`, `mqttVersion`,
`publishIntervalMs` (5000), `publishMode`, `groupId` (`ACME-Spartanburg`), `aliases`, `primaryHostId`,
`unsPrefix` (`acme/spartanburg`), `unsEnvelope`, `unsTimestamp`, `reconnectDelayMs`; per device under
`devices.<id>`: `edgeNode`, `unsPath`, `styles`. Plant model (JSON editor, `settings.plant`; changes do
not reconnect MQTT): `startTime` (ISO; empty = now), `utcOffsetH` (−5), `firstShiftStartH` (6),
`shiftHours` (8), `breaks`, `bodyCycleS` (56), `paintCycleS` (57), `eolCycleS` (52), `bodyStoreCap`
(40), `pbsCap` (60), `initialBodyStore`, `initialPbs`, `andonMtbfS` (420), `pressMtbfS` (3000),
`robotMtbfS` (5400, per cell × 3), `paintMtbfS`, `gaMtbfS`, `pressScrapRate`, `paintDefectBase`,
`weldDefectKa`, `tipDressWelds`, `capLifeDresses`, `capChangeS`, `eolRepairS` (`{ min, max }`, seconds). Buffers hold at most 10000 vehicles. An empty `groupId` or
`unsPrefix` means the plant's own.

## Run from source

Node.js 22.18 or later, and an MQTT broker (the fuuz-sim app uses the shared one on `localhost:1883`). From the repo
root:

```
npm ci
npm test                                   # aedes broker in-process, ~10 s
PRESET=acme-spartanburg BROKER_URL=mqtt://localhost:1883 UI_PORT=7094 npm start
npm run make-preset                        # regenerate the preset
```

`npm start` runs `node src/main.ts` (Node runs the TypeScript directly; `npm run typecheck` in `sims/` checks it). The environment it reads: `BROKER_URL` (default `mqtt://localhost:1883`; the
Broker URL setting overrides it), plus the core's `PRESET`, `STATE_FILE`, `UI_PORT`, `DEVICE_NAME`, `SEED` and
`TIME_FACTOR`; `BDSEQ_FILE` moves the Sparkplug bdSeq store (default `bdseq.json` next to the config file). The fuuz-sim app starts it with the environment in [install/sim.json](install/sim.json).
