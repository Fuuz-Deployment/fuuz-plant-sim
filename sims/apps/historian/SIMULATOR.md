# historian: an on-premise plant historian (InfluxDB) with a day of history

For the Fuuz training scenario **"Set up an on-premise historian"**: a time-series historian on the plant network,
already holding a day of 1-minute history from three of the simulated plants, that Fuuz reaches through the
on-premise device gateway to **read history** and to **write sim tag values** into.

The historian is a real, unmodified [InfluxDB 3 Core](https://github.com/influxdata/influxdb) 3.12.4 (MIT or
Apache-2.0): SQL and InfluxQL queries and line-protocol writes over one HTTP API. It is one native program per
operating system, so no Java and no containers. The historian's start script ([src/main.ts](src/main.ts)) downloads
it once into the data folder, checks its SHA-256 against [src/influxdb-release.json](src/influxdb-release.json),
runs it as a child process and stops it on exit. Two small Node **feeders** (this app's code) create the databases,
backfill the history on first start and append one value per tag every minute (and 10 Hz edge data) after that.

| | |
|---|---|
| Page | `http://localhost:7124/`: what runs where, row counts, the feeders' state; `/api/health`, `/api/status`, `/api/catalog` |
| InfluxDB HTTP API | `http://localhost:9124`: SQL at `GET /api/v3/query_sql?db=…&q=…&format=json` (or POST), InfluxQL at `/api/v3/query_influxql`, line protocol at `POST /api/v3/write_lp?db=…&precision=nanosecond`, `/health` (also at `/`, which the gateway checks), `/ping`. From the Fuuz gateway (Docker): `http://host.docker.internal:9124` |
| Databases | `historian` (`tag_history`, `events`), `historian_catalog` (`tags`), `historian_raw` (`tag_raw`, the 10 Hz edge data) |
| Logon | none: the historian's InfluxDB runs with `--without-auth` (**sim only**). InfluxDB listens on a loopback port of its own and the historian forwards port 9124 on all interfaces (`HISTORIAN_BIND`) to it, so the gateway reaches it through the historian's Node process (a firewall needs no rule for `influxdb3`) |
| High-rate feeder status | `http://localhost:7127/status`, `/health`, `/tags` |
| History | 3 sites, 41 tags, 1-minute samples, the last 24 hours plus live minutes; events (alarms, stops, communication losses). The `historian` database keeps a day (retention, `HISTORY_TTL_HOURS`), so it stays small however long it runs |
| High-rate edge data | 96 condition-monitoring tags at 10 Hz (~960 rows/s) in `tag_raw`, kept 4 hours ([below](#high-rate-edge-data)) |
| Fuuz | the package **Plant Sim Historian** (the `.fuuz` in this folder): HTTP Client device `simsHistorian`, 6 System flows ([fuuz/](fuuz/README.md)) |

## Install and run

**Install:** the fuuz-sim installer (Factory Simulation Suite) for Windows, macOS and Linux runs this simulator; pick
it in the setup wizard and turn it on in the dashboard.

**Run from source** (developers; Node 22.18 or later, which runs the TypeScript in `src/` directly; `npm run typecheck` in `sims/` type-checks it; one runtime npm dependency, `effect`, for its Schema):

```
npm ci
UI_PORT=7124 STATE_FILE=.data/config.json npm start        # node src/main.ts
# then http://localhost:7124/ ; /api/health answers 200 once the history is filled (a few seconds), 503 while a feeder cannot write
```

The first start downloads InfluxDB 3 Core for this computer (about 100 MB) into the data folder (the folder of
`STATE_FILE`), next to its database files (`influxdb-data/`). InfluxData publishes builds for Windows x64, Linux x64
and arm64, and macOS on Apple silicon; on other computers (macOS on Intel) set `HISTORIAN_INFLUXDB` to an `influxdb3`
program or `HISTORIAN_URL` to a running InfluxDB 3.

**Reset:** the history lives in the data folder and survives restarts; after a stop the feeder fills only the missing
minutes. To start over, delete `influxdb-data/` in the data folder while the historian is stopped, or start once with
`RESET=1` (deletes and refills the `historian` database) and `HF_RESET=1` (`historian_raw`). Values Fuuz wrote are
lost either way.

## Data model

Three tables, deliberately plain (the long, one-row-per-sample layout most historians export). InfluxDB creates a
table with its first line of line protocol; its time column is `time` (UTC; InfluxDB answers it without a zone, e.g.
`2026-11-24T00:00:00`). Only the identity columns are InfluxDB tags, so InfluxDB keeps one row per time and identity:
writing the same `(time, site, asset, tag)` again replaces the value instead of adding a row, so the backfill can be
re-run and a client that retries after a timeout does no harm.

**`tag_history`** (database `historian`)

| Column | InfluxDB type | |
|---|---|---|
| `time` | time | the sample time (UTC) |
| `site` | tag | `BARDSTOWN`, `DETROIT`, `SPARTANBURG` (or whatever a writer uses) |
| `asset` | tag | the unit: `FV1`, `HTST01`, `PL1` … |
| `tag` | tag | the tag **as the simulator's UI names it**: `FV1.Temperature`, `HTST01.HoldTubeTemp`, `PL1/SPM` |
| `value` | float field | |
| `unit` | string field | `degC`, `bar`, `L/h` … |
| `quality` | string field | `GOOD`, `UNCERTAIN`, `BAD` |
| `source` | string field | `seed` (backfill), `live` (feeder), `fuuz` (the package's Write flow) |

**`events`** (database `historian`): tags `site, asset, tag, kind, state`; fields `code, severity` (integer),
`message, value, source`. `kind` / `state`: `alarm` ACTIVE / CLEARED (code, severity and text from the simulator's
alarm definition), `downtime` START / END (an unplanned stop and its reason), `comm` LOST / RESTORED.

**`tags`** (database `historian_catalog`, kept forever, written at one fixed time): the catalog, one row per tag:
`site, asset, tag` (tags) and `unit, description, data_type, decimals, range_lo, range_hi, alarm_lo, alarm_hi,
source_app, source_protocol, source_endpoint, source_address` (where the live value is: Modbus register, OPC UA node
id or UNS topic, so the learner can read the same tag from the simulator).

Retention is per database in InfluxDB 3 Core, which is why the catalog and the 10 Hz data have databases of their own.

```sql
-- hourly profile of a fermenter over the last day (database historian)
SELECT date_bin(INTERVAL '1 hour', time) AS ts, avg(value), min(value), max(value) FROM tag_history
WHERE tag = 'FV2.Temperature' AND time > now() - INTERVAL '1 day' GROUP BY 1 ORDER BY 1;
-- the current value of every tag of a site
SELECT DISTINCT ON (tag) time, tag, value, unit, quality FROM tag_history WHERE site = 'DETROIT' ORDER BY tag, time DESC;
-- alarms raised in the last 24 hours
SELECT time, site, tag, message, value FROM events WHERE kind = 'alarm' AND state = 'ACTIVE' AND time > now() - INTERVAL '1 day';
-- minutes each press state took today (PL1/State: 0 idle, 1 running, 4 fault, 6 die change, 7 break)
SELECT value AS state, count(*) AS minutes FROM tag_history WHERE tag = 'PL1/State' AND time >= date_trunc('day', now()) GROUP BY value;
```

## What is in it

Tag names, units, decimals, ranges and alarm limits come from the simulators' presets through
[catalog/tags.json](catalog/tags.json), generated by `node tools/make-catalog.mjs` (a test fails when it is stale).
Which tags, and how each behaves over a week, is [src/plants.ts](src/plants.ts).

| Site | Simulator (how Fuuz reads it live) | Tags |
|---|---|---|
| `BARDSTOWN` | `modbus-distillery` ([apps/modbus-distillery](../modbus-distillery)), Modbus TCP | `Cooker.MashTemp`, `Cooker.SteamFlow`, `FV1.Temperature`, `FV2.Temperature`, `FV3.Temperature`, `FV1.ABV`, `FV1.SpecificGravity`, `BeerStill.BeerFeed`, `BeerStill.TopTemp`, `BeerStill.SteamFlow`, `BeerWell.Level`, `Doubler.SpiritSafeTemp`, `Boiler.SteamHeaderPressure`, `Warehouse.RickhouseTemp`, `Warehouse.RickhouseRH`, `Bottling.BottlesPerMinute` |
| `DETROIT` | `opcua-food-plant` ([apps/opcua-food-plant](../opcua-food-plant), dairy), OPC UA | `RCV01.MilkTemp`, `SILO01.Level`, `SILO01.Temp`, `HTST01.HoldTubeTemp`, `HTST01.TimingPumpFlow`, `HOM01.Stage1Pressure`, `FILLER01.CurMachSpeed`, `CW01.ActualWeight`, `COLD01.RoomTemp`, `NH3COMP01.DischargePressure`, `BOILER01.SteamPressure`, `AIR01.HeaderPressure`, `MCC01.PlantDemand`, `CIP01.SupplyTemp` |
| `SPARTANBURG` | `mqtt-auto-plant` ([apps/mqtt-auto-plant](../mqtt-auto-plant)), MQTT (UNS `acme/spartanburg/…`) | `PL1/State`, `PL1/SPM`, `PL1/TonnagePct`, `PL1/LubeOilTemp`, `BIW-UB/WeldCurrent`, `BIW-LINE/BodiesPerHour`, `PT/BathTemp`, `ED/Voltage`, `ED-OVEN/Temperature`, `BOOTH-BC/Temperature`, `BOOTH-BC/Humidity` |

The plants run to a week, in local time (all three are on US Eastern, modelled as a fixed **UTC-5**):

- **Shifts and weekends.** The press shop, body shop and e-coat run Monday to Friday 06:00–23:00 with breaks
  (10:00, 12:00 lunch, 18:00, 20:00) and a die change at 14:30; paint ovens and baths set back at the weekend and
  warm up on Monday morning (low-temperature alarms while they do). The dairy filler runs Monday to Saturday
  06:00–22:00 and is cleaned at 22:30; the HTST pasteurizer runs around the clock with its clean-in-place
  02:00–04:00 every night (hot water, no product). The distillery cooks a batch every 8 hours on weekdays,
  ferments in three fermenters on a staggered 78-hour cycle (ABV rising, gravity falling), runs its stills
  Monday 06:00 to Saturday 06:00 and bottles on one day shift.
- **No two batches alike.** A batch's steps run up to 5 % of its cycle early or late, and a filling and emptying tank
  peaks up to 12 % lower than its highest level.
- **Unplanned stops** of a few minutes to an hour, drawn per unit and day, with a reason (`downtime` events);
  a stopped unit's flows and speeds drop to zero and temperatures drift with a first-order lag.
- **Alarm excursions** on fixed calendar days (every 6 to 15 days per tag, so a day holds only a few; `HISTORY_TTL_HOURS=0` keeps
  the 28 days of backfill, which hold each of them):
  FV2 cooling failure (above 34 °C for most of an hour), HTST hold tube below 72 °C (flow diversion), cooler
  above 4.4 °C, NH3 discharge pressure high-high, e-coat oven over 195 °C, press tonnage over 97 % and others.
  The alarm events are computed from the stored values with the presets' limits, deadbands and delays, and are
  suppressed while a unit is stopped, as a SCADA would.
- **Data quality.** Communication losses leave **gaps**: the rickhouse sensors (every 10 days, 6 h), the dairy
  cooler (every 14 days, 3 h) and the base-coat booth (every 12 days, 4 h); the last value is repeated once
  with `BAD` quality, then no rows until `comm` RESTORED. The checkweigher reports `UNCERTAIN` for 90 minutes a
  week (calibration overdue).

Every value is a pure function of the seed (`SEED`, default `20261203`), the tag and the minute: the
same minute always has the same value, whenever and in whatever pieces it is generated. History therefore lines up
across restarts, and the tests and docs can name exact days (for example the FV2 excursion of 2026-11-24).

## Connecting from Fuuz

The Fuuz gateway (`sims-gateway`) runs in Docker on the same computer and reaches the historian's InfluxDB on the
host: `http://host.docker.internal:9124`.

**Route used by the package: HTTP Client.** One device on the gateway calls InfluxDB's HTTP API, like the SAP
packages reach their on-premise systems:

| Device setting | Value |
|---|---|
| Name / id | `simsHistorian` |
| Driver | **HTTP Client** (`HTTPClient`) |
| Gateway | `sims-gateway` |
| `baseUrl` | `http://host.docker.internal:9124` |
| `headers` | `{ "Accept": "application/json" }` (no logon; an InfluxDB with authentication on wants `Authorization: Bearer <token>`) |

Reads are `HTTPRequest` `GET /api/v3/query_sql?db=historian&format=json&q=<url-encoded SQL>` (answer: a JSON array of
rows; a column that is null in a row is left out of it); writes are `POST /api/v3/write_lp?db=historian&precision=nanosecond`
with line-protocol text, for example
`tag_history,site=BARDSTOWN,asset=FV1,tag=FV1.Temperature value=31.4,unit="degC",quality="GOOD",source="fuuz" 1796104800000000000`
(answer 204). The [package's flows](fuuz/README.md) wrap both: `simsHistorianTags`, `History`, `Latest`, `Events`,
`Query` and `Write`; they answer in the same shapes as before the move to InfluxDB.

**The exercise, in short:** create (or install) the device; run `simsHistorianTags` and `simsHistorianHistory` for
`FV2.Temperature` over the last day for its profile (its cooling failure comes every 11 days; `simsHistorianEvents`
lists the alarms of the day); then read a live tag from a simulator through its own
gateway device (for example `FV1.Temperature`, Modbus input register 1102, float32 low word first, from
`modbus-distillery`) on a schedule and pass it to `simsHistorianWrite` with `site: "BARDSTOWN"`; finally read it back
with `simsHistorianHistory` (`source: "fuuz"`) next to the feeder's own values.

**Other routes.** Anything that speaks the InfluxDB 3 HTTP API reads it too: Grafana (InfluxDB data source, SQL or
InfluxQL), the `influxdb3` CLI (`influxdb3 query --host http://localhost:9124 --database historian "SELECT …"`), or the
InfluxDB v1 / v2 compatible endpoints (`/query`, `/write`, `/api/v2/write`). There is no PostgreSQL wire protocol.

## High-rate edge data

For the scenario **"slow edge data down with edge flows, then historize it in the cloud"** (its edge package is
[sims/fuuz/historian/edge](../../fuuz/historian/edge/README.md) in
fuuz-plant-sim, Plant Sim Edge Aggregation).

The high-rate feeder ([src/hf-feeder.ts](src/hf-feeder.ts), started by src/main.ts next to the 1-minute one) writes
condition-monitoring data from SPARTANBURG into its own table, `tag_raw` in the database `historian_raw`, at a rate no
one would send to the cloud sample by sample:

- **Assets:** 8 drives and pumps: the press main motor and lube pump, 4 body-shop conveyors, 2 e-coat pumps.
- **Signals, 12 per asset:** vibration RMS x / y / z, drive-end and non-drive-end bearing temperature, winding
  temperature, phase currents A / B / C, speed, power, load.
- **Rate:** 96 tags at 10 Hz, about 960 rows a second (57 600 a minute, about 83 million a day).

**`tag_raw`** has the columns `time, site, asset, tag` (tags) and `value, unit, quality` (fields), the narrow layout of
`tag_history`. Tags are named `<asset>/<signal>`, for example `BIW-CV03/VibX` or `PL1-MAIN/CurrentA`.

The `historian_raw` database keeps 4 hours (InfluxDB retention), so it holds about 14 million rows however long the
historian runs.

**Starting and restarting:** on first start the feeder fills the last 15 minutes, so the first edge run has a full
window. After a restart it fills the time it was down, up to the retention.

**What the data shows:**

- **Stops:** each asset stops now and then for a few minutes. Speed and current go to zero, and temperatures sag.
- **Impulses:** vibration has short impulses, one sample in a thousand at 2 to 4 times the level. A 5-minute average
  hides them; `max` and `stddev` catch them.
- **A failing bearing:** BIW-CV03's drive-end bearing fails on a 2-hour cycle. Its vibration roughly triples and its
  bearing temperature rises about 14 °C before the "repair".
- **Quality:** about 0.3 % of 5-second stretches per tag are `BAD` (sensor dropouts), and about 1 % of 30-second
  stretches are `UNCERTAIN`.

Values are a pure function of the seed, the tag and the instant, as in the 1-minute model. Any window's aggregates can
therefore be recomputed, and the tests do that.

```sql
-- what an edge flow asks every 5 minutes (one row per tag; database historian_raw)
SELECT tag, count(*), avg(value), min(value), max(value), stddev(value) FROM tag_raw
WHERE time >= now() - INTERVAL '5 minutes' GROUP BY tag ORDER BY tag;
-- rows held on-prem and the time they cover
SELECT count(*), min(time), max(time) FROM tag_raw;
```

| Variable | Default | |
|---|---|---|
| `HF_ASSETS` | `8` | assets, 12 tags each: 1 to 16 (12 to 192 tags) |
| `HF_RATE_HZ` | `10` | samples per second per tag |
| `HF_TTL_HOURS` | `4` | raw retention (of the `historian_raw` database), at least 1 |
| `HF_BACKFILL_MINUTES` | `15` | how much the first start fills |
| `HF_STATUS_PORT` | `7127` | port of its status page; empty: none |
| `HF_SEED` | `20261203` | its model seed |
| `HF_RESET` | `0` | `1`: delete and refill `historian_raw` on start |

## Settings (environment)

The fuuz-sim app starts the historian with the `env` of [install/sim.json](install/sim.json) and sets `UI_PORT` and
`STATE_FILE`.

| Variable | Default | |
|---|---|---|
| `UI_PORT` | `7124` | the page |
| `STATE_FILE` | `.data/config.json` | its folder is the data folder: the InfluxDB program and its database files |
| `HISTORIAN_DB_PORT` | `9124` | InfluxDB's HTTP API |
| `UI_HOST` | `HISTORIAN_BIND` | the address the page and the 10 Hz status listen on; the fuuz-sim app sets `127.0.0.1` |
| `HISTORIAN_BIND` | `0.0.0.0` | the address InfluxDB's API (forwarded to InfluxDB on loopback) listens on |
| `HISTORIAN_URL` | (none) | use this InfluxDB 3 instead of starting one (`HISTORIAN_TOKEN`: its token) |
| `HISTORIAN_INFLUXDB` | (none) | the `influxdb3` program to run instead of downloading the pinned one |
| `HISTORIAN_QUERY_FILE_LIMIT` | `20000` | InfluxDB's `--query-file-limit` (its default, 432 files, covers about 72 hours) |
| `HISTORIAN_INFLUXDB_MEMORY` | (caps) | `default` keeps InfluxDB's own memory settings, which size its caches from the computer's RAM; otherwise the historian caps them (512 MB query pool, 64 MB file cache, snapshot at 128 MB, 2 query threads) |
| `HISTORY_DAYS` | `28` | how far back the first backfill reaches, never past the retention |
| `HISTORY_TTL_HOURS` | `24` | retention of the `historian` database (`tag_history`, `events`); `0` keeps everything |
| `HISTORY_END` | (now) | ISO time to end the history at, for a fixed data set; turns live appending off |
| `LIVE` | `1` | `0`: no live minutes |
| `SEED` | `20261203` | another seed, another (equally plausible) history |
| `RESET` | `0` | `1`: delete and refill the `historian` database on start |

## Not like a real plant historian

- **It is InfluxDB, a general time-series database**, not a PI / AVEVA / Canary / Proficy historian: no tag server
  with its own security model, no point attributes such as exception / compression deviation, no swinging-door
  compression (every minute is stored), no interpolated or "plot" retrieval modes, no asset framework beyond the
  `site` / `asset` columns, no digital state sets (state codes are plain numbers), no annotations, no buffering
  service on the data source side. "Interpolation" is SQL's `date_bin_gapfill` with `interpolate()`.
- **One minute is the only resolution**; real historians store on exception, often seconds apart.
- **The history is synthetic**: a model per tag (targets by state, lag, smooth noise, daily swing, batch
  profiles), not the simulators' own engines, so a live value read from a simulator will not continue the stored
  curve exactly. Shifts ignore holidays and daylight saving time.
- **Security is a sim's**: no logon at all, plain HTTP. The Query flow's read-only check is a guard for the exercise only.
- Writes Fuuz makes are kept like any other row; the feeder never overwrites them (it writes whole minutes, Fuuz
  writes at the moment of the read; if both use the same minute, site, asset and tag, the later one wins).

## Tests

`npm ci` then `npm test` (Node 22.18): the model (determinism across chunk sizes, shifts, cleaning, events against the
presets' limits, gaps, line protocol), the catalog against the presets, the databases and their layout, the Fuuz
flows' JSONata and the package edit ([fuuz/influx-package.mjs](fuuz/influx-package.mjs)), and the high-rate model.
`npm run test:e2e` starts InfluxDB 3 Core the way the historian does (downloaded once into
`HISTORIAN_TEST_CACHE`, default `<tmp>/factory-sim-historian-influxdb3`, and checked), fills it with four days of
history and runs every Fuuz flow against it ([test/flows.mjs](test/flows.mjs)), then both feeders' backfill and
restart. `HISTORIAN_TEST_URL` uses a running InfluxDB 3 instead; **its historian databases are deleted and refilled**.

## Licenses

InfluxDB 3 Core is MIT or Apache-2.0 (InfluxData), downloaded from InfluxData unmodified. This app's code is the
project's own and has no runtime npm dependencies; jsonata (MIT) is used by the tests. See [NOTICE](NOTICE).
