# Timestamps

One page on which clock stamps what. Code: `sim/src/live.mjs` (clock), `sim/src/engine.mjs` (tag store),
`sim/src/sensor.mjs` (sensor effects), `sim/src/opcua.mjs` (the wire).

## Two clocks
| Clock | What it is | Where it shows |
|---|---|---|
| **Sim time** | the engine clock: `simNow = anchorSim + (wallNow − anchorWall) × timeFactor`, stepped on a fixed grid of `stepMs` (100–1000 ms) from the plant's start time | OPC UA `sourceTimestamp`, fact/event `occurredAt`, command `receivedAt`, `/state.simTime`, QuestDB `ts` |
| **Wall clock** | the host's real UTC time | OPC UA `serverTimestamp`, QuestDB `rt`, control-API `appliedAt`, the roofing heartbeat and Fuuz watchdog (`wallNow`), log lines |

A fresh `POST /plant` starts sim time at the wall clock (rounded up to the step grid). A restart resumes at
`max(wall now, persisted simTime + 1 s)`, so after a fast run sim time can be ahead of the wall clock.

## OPC UA
- **sourceTimestamp** = the sim time of the sample that produced the value (`engine.ts[i]`). Signals are stamped
  when they are sampled (every `sampleMs`; with irregularity a little before the grid, below), Status tags when the WorkUnit publishes them, `Events/Ring` and
  `PLC/Facts/Ring` with the sim time of their newest record. A tag with no sample yet carries the plant start time.
- **serverTimestamp** = the wall clock at the moment the server reads the value.
- The command mailbox (`PLC/Cmd/Request`) and the roofing watchdog are plain values: node-opcua stamps both
  timestamps with the wall clock when they are read.
- **Speed change** (`POST /params {timeFactor}`): the clock re-anchors at the current sim time, so sim time never
  jumps. It only runs faster or slower from then on; at a factor above 1 source timestamps run ahead of the wall.
- **Pause**: sim time stops. No samples, so values and source timestamps stay where they were; server timestamps
  keep moving. A monitored item with the default trigger (StatusValue) gets no notifications while paused.
- **Irregularity** (`/params {irregularity}`, on by default): a machine's signals are sampled up to 45 % of a step before
  the step ends, the same for all of them, and about every 7 minutes none is published for up to 4 s of sim time; the
  counts go on meanwhile (a slow signal whose sample falls in such a gap waits for its next `sampleMs`). Timestamps never go back. Status tags, events and facts keep the exact step time. At 0 every
  sample is on the grid.
- **Host lag**: the engine catches up in bounded steps; samples keep their timestamps even when they are
  published late. More than 60 sim-s × timeFactor behind (the computer slept), sim time jumps to the wall clock, as
  after a restart: `max(wall now, engine time)`, so it never goes back. The skipped time is never simulated: machines
  carry on from the state they were in, and history has a gap.
- **Sensor effects** (profile.md § Sensor faults and effects):

| Effect | Value | Quality | sourceTimestamp |
|---|---|---|---|
| COMMS | frozen | BadNotConnected | **frozen** at the last good sample |
| STALE | frozen | UncertainLastUsableValue | **frozen** at the last good sample |
| GAP (a dropped sample), DEADBAND (a change inside the band) | nothing published | unchanged | unchanged (no new sample) |
| FLATLINE | frozen | Uncertain | moving |
| STUCK | frozen | **Good** | moving: the silent failure, only the value tells |
| DRIFT, NOISE, OUTLIER, SPIKE, QUANTIZE, COUNTER_RESET | changed | Good (DRIFT: BadOutOfRange outside lo–hi) | moving |

  Several effects on one tag compose; the worst quality wins and any freezing effect freezes the timestamp.
- A non-finite engine value reads BadOutOfRange with a null value, stamped like any other sample (namespace.md).

## Re-applies and backfill
- `POST /plant` starts a new engine at the wall clock; NodeIds that survive the re-apply keep streaming, and their
  source timestamps continue from the new engine's start (namespace.md § Re-applying a plant).
- `POST /backfill` runs a separate headless engine over `[from, to)` of **sim time** (default `to` = the live start)
  as fast as it can; every row carries its sim timestamp and `src=backfill`. The headless engine uses sim time for
  `wallNow` too. The backfill sink records every sample at its sample time, including the frozen values of a
  COMMS / STALE fault; it skips what GAP / DEADBAND dropped.

## Historian and gateway
- The collector writes `ts` = the OPC UA sourceTimestamp, falling back to the serverTimestamp, then receipt time
  (collector/README.md § Time), and `rt` = the wall clock. With a time factor above 1, `ts` runs ahead of `rt`.
- Facts carry `occurredAt` (sim time); consumers dedupe on `<WorkUnit>:<seq>`, never on time.

## Other protocols (the device sims in `sims/`)
- **Sparkplug B**: payload and metric timestamps are **real UTC** (wall clock), also under time acceleration.
- **UNS JSON (MQTT)**: the default payload is `{value, timestamp, quality, unit}` (per-device preset); see each
  app's PROTOCOL.md for how its timestamp behaves under time acceleration.
- **Modbus TCP**: registers carry no timestamp or quality; the client (the gateway) stamps each value when it polls.
