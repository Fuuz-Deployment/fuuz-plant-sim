# Industrial weigh scale simulator (MT-SICS compatible)

A 60 kg stainless platform scale on an industrial weigh terminal at a filling station (device `WS-FILL-01`). It weighs
what is put on it, detects motion, zeroes and tares, goes over and under capacity, and checks the net weight against a
target with fine feed, spill and ± tolerance, setting a produce output once per fill. A fill sequence (container, tare,
fast feed, fine feed, cut-off, settle, produce, hold, unload) runs it on its own.

Three terminal protocols run at once on TCP, each with several clients:

- **MT-SICS compatible** host commands (Level 0, 1 and part of Level 2), port 4001.
- **Continuous output**: a status-and-weight frame 10 times a second, with no request, port 4002.
- **Shared data**: read, write and callback of named fields (weights, setpoints, status, configuration), port 1701.
  Writes to setpoint and configuration fields change the live scale.

It is built on the shared simulator core, so it has the same UI as every other simulator (Device & Rates, Tags,
Faults, Alarms, Scenarios, Clients, Protocol Log, Config). The Live View draws the platform, the feed chute and the
terminal (weight, STABLE / NET / ZERO / FEED, the target bar, PRODUCE / UNDER / OVER, the fill count), with buttons to
add or remove weight, zero, tare, change the unit, write the target and tolerances, run fills, and the event log. The
drawing is original, not vendor artwork, and no scale maker's name or branding is used.

| | |
|---|---|
| Where it runs | On your computer, in the fuuz-sim app; the Fuuz gateway (in Docker) reaches it at `host.docker.internal` |
| Page, control API, scale REST API | `7141` in the fuuz-sim app (`UI_PORT`, default 8080) |
| MT-SICS | `4001` (`SICS_PORT`) |
| Continuous output | `4002` (`CONTINUOUS_PORT`) |
| Shared data | `1701` (`SHARED_DATA_PORT`) |
| Preset | `platform-scale-60kg`: capacity 60 kg, d = 0.01 kg, target 25 kg net, fine feed 2 kg, spill 0.2 kg, ±0.05 kg |

`ADVERTISE_HOST` (localhost) is the host the page shows clients. Every port is configurable; none is shared with
another simulator of the suite.

```
npm ci                                                       # in sims/
PRESET=platform-scale-60kg UI_PORT=7141 npm start            # as the fuuz-sim app runs it
npm test
npm run e2e                                                  # 3 fill cycles over every protocol (tools/e2e.mjs)
```

## The scale

| Setting | Default | |
|---|---|---|
| Capacity, increment d | 60 kg, 0.01 kg | 6000 divisions |
| Units | kg (display and host) | g, kg, lb, oz, t, custom. lb = 0.45359237 kg exactly, oz = lb / 16, t = 1000 kg. The custom unit counts pieces (weight / piece weight, default `pcs` at 0.05 kg) or applies a factor per kg. The increment in another unit is d converted and rounded to the nearest 1-2-5 step (0.02 lb, 0.5 oz, 10 g, 1 pcs) |
| Motion detection | band 1 d over 0.3 s | stable when every sample of the last motion period is within the band of the current reading |
| Settling | 1.2 s | a load change swings the reading around the new load and dies out in this time |
| Zero range | ±2 % of capacity | Z and ZI outside it answer `+` / `-`; after power on the zero is not captured until the first stable reading in range |
| Overload / underload | capacity + 9 d / -20 d | no weight is shown: MT-SICS answers `S +` / `S -` |
| Target, fine feed, spill | 25 kg, 2 kg, 0.2 kg | fast feed until target - fine feed, fine feed until target - spill, then the material in flight lands |
| Tolerance | ±0.05 kg (weight) or % of target | in tolerance = stable, in range and target - tol- <= net <= target + tol+ |
| Latch mode | latch | the produce output latches the first time a fill is in tolerance (one produce event, fill count + 1) and resets on unload (net under 10 % of target), tare, zero, tare clear or a latch reset. Latch mode off: the output follows in tolerance, still one event per fill |

The model runs in 50 ms steps. A fill: the container (1.2 kg) goes on once the zero is captured, is tared when stable,
fast feed at 2.5 kg/s, fine feed at 0.25 kg/s, cut-off at target - spill (the spill varies ±15 % from fill to fill),
settle, produce if in tolerance (otherwise an out-of-tolerance event), hold 3 s, unload, then the next fill. `POST
/api/scale/fill { cycles: 0 }` fills until stopped.

## MT-SICS compatible commands (port 4001)

ASCII, one command per line, CR LF. Answers: `<cmd> <status> [<weight, 10 characters right aligned> <unit>]`, e.g.
`S S      12.34 kg`.

| Status | |
|---|---|
| `S` / `D` | stable / dynamic weight |
| `+` / `-` | overload / underload (or outside the zero range for Z, ZI; above capacity for T, TA) |
| `I` | not executable now: no stable weight in 3 s, powered off |
| `A` / `B` | done / more lines follow |
| `ES` / `ET` / `EL` | syntax error (unknown, not uppercase) / transmission error (over 255 characters, non-printable bytes, an injected protocol error) / logic error (bad parameters) |

| Level | Command | Answer |
|---|---|---|
| 0 | `@` | reset: stops SIR, answers `I4 A "<serial>"` |
| 0 | `I0` | every command, `I0 B <level> "<cmd>"` ... `I0 A 2 "SU"` |
| 0 | `I1`, `I2`, `I3`, `I4` | level and versions; `"WS-60 60.00 kg"`; software version; serial number |
| 0 | `S` | the next stable weight (host unit), or `S I` after 3 s |
| 0 | `SI` | the weight now, `S S` or `S D` |
| 0 | `SIR` | `SI` repeated (10 a second, `sirHz`) until the next command |
| 0 | `Z` / `ZI` | zero when stable / zero now: `Z A`, `ZI D`, `+`, `-`, `I` |
| 1 | `T` / `TI` | tare when stable / now: `T S      1.20 kg` |
| 1 | `TA` / `TA <value> <unit>` | the tare / preset a tare: `TA A       1.20 kg` |
| 1 | `TAC` | clear the tare: `TAC A` |
| 1 | `D "text"` / `DW` | text on the display / back to the weight |
| 1 | `DY` / `DY <target> <unit> <tol+> <unit> <tol-> <unit>` | read or set the target and tolerances; `%` as the tolerance unit = % of target: `DY 20 kg 1 % 1 %` |
| 2 | `M21` / `M21 <0\|1>` / `M21 <0\|1> <code>` | read or set a unit: 0 host (S, SI, T, TA, Z), 1 display (SU, SIU, the continuous output, shared data); unit codes 0 g, 1 kg, 2 t, 7 lb, 8 oz, 26 piece / 28 custom unit: `M21 1 7`; a bad channel or code answers `M21 L` |
| 2 | `SU` / `SIU` | `S` / `SI` in the display unit: `SU S      22.04 lb` |

## Continuous output (port 4002)

No requests: every client gets a frame `continuousHz` times a second (default 10):

```
STX  SWA  SWB  SWC  W W W W W W  T T T T T T  CR  CHK
0x02                6 weight     6 tare       0x0D
```

Weight (net when a tare is on, else gross) and tare are the displayed values, six ASCII digits with no point and no
sign. SWA: bits 0-2 decimal point (100 = XXXX.XX), bits 3-4 increment (01 x1, 10 x2, 11 x5), bit 5 = 1. SWB: bit 0 net,
1 negative, 2 out of range, 3 motion, 4 kg (metric), 5 = 1, 6 zero not captured. SWC: bits 0-2 unit (000 lb/kg, 001 g,
010 t, 011 oz, 111 custom), bit 3 print request, bit 4 expanded, bit 5 = 1. CHK = the two's complement of the low 7
bits of the sum of every byte before it (`continuousChecksum`, default on). 12.34 kg gross, stable:
`02 2C 30 20 30 30 31 32 33 34 30 30 30 30 30 30 0D 2B`. `src/continuous.ts` has `decodeFrame()` for clients.

## Shared data (port 1701)

One command per line. Answers `00R<seq>~<value>~<unit>~...` and errors `99R<seq>~<reason>~`; callbacks push
`00C<seq>~<field>=<value>^<field>=<value>` (`seq` counts 001-999 per connection).

| Command | |
|---|---|
| `user <name>` / `pass <password>` | log in, only when `sharedUser` is set (default: open) |
| `read <field> ...` / `r` | `read wt0101 wt0103` → `00R001~12.34~kg~kg~~` |
| `write <field>=<value> ...` / `w <field> <value>` | `write sp0105=20 sp0111=0.1` → `00R002~OK~` |
| `callback <field> ...` / `xcallback [<field> ...]` | the current values at once, then every change (checked every 100 ms) |
| `help`, `noop`, `quit` | |

| Field | | Field | |
|---|---|---|---|
| `wt0101` | gross | `st0101` | motion (1 / 0) |
| `wt0102` | net | `st0102` | produce latched |
| `wt0103` | display unit | `st0103` / `st0104` | feeding / fast feed |
| `wt0104` | tare | `st0105` / `st0106` / `st0107` | under / over / in tolerance |
| `sp0105` | target (writable) | `st0108` | fill count |
| `sp0106` | latch mode 1 / 0 (writable) | `ce0126` | motion band, d (writable) |
| `sp0107` | latch reset: write 1 | `ce0127` | motion period, s (writable) |
| `sp0109` / `sp0110` | spill / fine feed (writable) | | |
| `sp0111` / `sp0112` | tolerance + / - (writable; in the mode of an `sp0113` in the same write) | | |
| `sp0113` | tolerance mode 0 weight, 1 % (writable) | | |

Weights are in the display unit. `wt*` and `st*` are read-only.

## REST API (UI port, next to the core's control API)

| | |
|---|---|
| `GET /api/scale` | the whole status: gross, net, tare, unit, stable, over / under, target band, in tolerance, latched, feeding, phase, fill count, motion settings, the last events, the ports |
| `GET /api/scale/events?since=&limit=` | the event log (produce, tare, zero, fill steps, unloads, latch resets) |
| `GET /api/scale/fields` | every shared-data field with value and unit |
| `POST /api/scale/load` `{ add \| remove \| set, unit? }`, `POST /api/scale/unload` | the platform |
| `POST /api/scale/zero`, `/tare`, `/tare/preset { value, unit? }`, `/tare/clear`, `/print`, `/latch/reset` | the terminal's keys; zero and tare answer `{ code }` (409 when refused) |
| `PUT /api/scale/settings` `{ target, fineFeed, spill, tolPlus, tolMinus, tolMode, unit, weightUnit, latchMode, motionBand, motionPeriod, settleTime }` | written, then read back: `{ ok, wrote, readBack, confirmed, mismatches }`; 400 with the reason when a value is invalid |
| `POST /api/scale/fill` `{ target?, cycles?, holdS?, fastRate?, fineRate?, container?, autoTare? }`, `POST /api/scale/fill/stop` | the fill sequence |

## Writing back from Fuuz

The Fuuz package (Plant Sim Weigh Scale 1.0.0, [fuuz/](fuuz/README.md)) reads `/api/scale` every 2 s through the
gateway and writes through the System flow `simsScaleWrite`: the settings with `PUT /api/scale/settings`, the keys with
their `POST`, then `GET /api/scale` again. A write is **confirmed** only when the read-back shows it (weights within
half an increment, everything else exactly). Its dashboard's Scale settings tab is the form for it.

## Conditions and faults

Every core fault applies to all three ports: **power off** closes them and powers the scale off (the zero is lost
until the power-up zero), **comm loss** drops the connections, **refuse** turns new ones away, **latency** delays every
answer, a **protocol error** answers `ET` on MT-SICS, `99R` on shared data and sends frames with a bad checksum on the
continuous output. The device state follows the scale: `Ready`, `Filling`, `InTolerance`, `Overload`, `Underload`,
`Off`; Overload and Underload are alarm tags.

## Tags

Gross, Net, Tare, Unit, Stable, Overload, Underload, Target, InTolerance, Produce, Feeding, FastFeed, FillCount and
Phase follow the scale (mirrored every 200 ms). A tag's address can name a shared-data field (`sdf: wt0101`).

## Tests (`npm test`, node:test)

`units` (exact conversions, increments, rounding), `scale` (settling, motion band and period, zero range, tare,
over / under, the latch once per fill, percent tolerance, the fill sequence, power-up zero), `protocols` (MT-SICS
parser and every command, continuous frames checked against hand-computed bytes, shared-data read / write / callback /
login), `servers` (real TCP clients on all three ports, several at once, SIR, the produce callback during a fill, REST,
every fault), `schemas`, and `fuuz` (the package matches its builder, the poll flow's shape transform and the
write-back flow's JSONata run against the live simulator, the Native tab decodes the snapshot). `npm run e2e` starts it
as the fuuz-sim app does and runs 3 fill cycles over every protocol with 0 failed reads.
