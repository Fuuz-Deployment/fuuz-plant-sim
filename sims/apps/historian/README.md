# historian: an on-premise plant historian (QuestDB) with weeks of history

For the Fuuz training scenario **"Set up an on-premise historian"**: a time-series historian on the plant network,
already holding four weeks of 1-minute history from three of the simulated plants, that Fuuz reaches through the
on-premise device gateway to **read history** and to **write sim tag values** into.

The historian is a real, unmodified [QuestDB](https://questdb.com) 10.0.1 (Apache-2.0): SQL over REST and the
PostgreSQL wire protocol, ingest over the InfluxDB line protocol. A small Node **feeder** (this app's code) creates
the tables, backfills the history on first start and appends one value per tag every minute after that.

| | |
|---|---|
| Containers | `historian` (QuestDB, `plant-floor` **172.30.0.124**, hostname `historian`), `historian-feeder` (172.30.0.125), `historian-hf` (172.30.0.127, the 10 Hz edge data) |
| HTTP: web console, REST, ILP | `http://172.30.0.124:9000` (host `:9124`): console at `/`, SQL at `GET /exec?query=…`, line protocol at `POST /write` |
| PostgreSQL wire | `172.30.0.124:8812` (host `:8824`), database `qdb` |
| Line protocol over TCP | `172.30.0.124:9009` (host `:9224`), no auth |
| Logon | `admin` / `quest` (QuestDB's own defaults; **sim only**) for HTTP (Basic) and PostgreSQL; `HISTORIAN_USER` / `HISTORIAN_PASSWORD` override |
| Feeder status | `http://localhost:7124/status` (backfill progress, last minute written), `/health`, `/catalog`; high-rate feeder `http://localhost:7127/status`, `/tags` |
| History | 3 sites, 41 tags, 1-minute samples, the last 24 hours plus live minutes; events (alarms, stops, communication losses). QuestDB keeps a day (TTL, `HISTORIAN_TTL_HOURS`), so the database stays small however long it runs |
| High-rate edge data | 96 condition-monitoring tags at 10 Hz (~960 rows/s) in `tag_raw`, kept 4 hours ([below](#high-rate-edge-data)) |
| Fuuz | [fuuz/](fuuz/README.md): HTTP Client device `simsHistorian`, 6 System flows. [fuuz-edge/](fuuz-edge/README.md): edge data reduction (edge flow aggregating `tag_raw` every 5 minutes, data model `SimsEdgeAggregate`) |

```powershell
cd sims; docker compose -f apps/historian/docker-compose.yml up -d --build
# about 10 s after QuestDB is healthy the feeder reports "ready" on http://localhost:7124/status
```

**Reset:** the history lives in the `historian-data` volume and survives restarts; after a stop the feeder fills
only the missing minutes. To start over: `docker compose -f apps/historian/docker-compose.yml down -v` (deletes the
volume), or `HISTORIAN_RESET=1` for one start (drops and refills the tables). Values Fuuz wrote are lost either way.

## Data model

Three tables, deliberately plain (the long, one-row-per-sample layout most historians export):

**`tag_history`** (`PARTITION BY DAY`, WAL, `DEDUP UPSERT KEYS(ts, site, tag)`)

| Column | Type | |
|---|---|---|
| `ts` | TIMESTAMP | the designated timestamp (UTC) |
| `site` | SYMBOL | `BARDSTOWN`, `DETROIT`, `SPARTANBURG` (or whatever a writer uses) |
| `asset` | SYMBOL | the unit: `FV1`, `HTST01`, `PL1` … |
| `tag` | SYMBOL | the tag **as the simulator's UI names it**: `FV1.Temperature`, `HTST01.HoldTubeTemp`, `PL1/SPM` |
| `value` | DOUBLE | |
| `unit` | SYMBOL | `degC`, `bar`, `L/h` … |
| `quality` | SYMBOL | `GOOD`, `UNCERTAIN`, `BAD` |
| `source` | SYMBOL | `seed` (backfill), `live` (feeder), `fuuz` (the package's Write flow) |

**`events`** (`PARTITION BY MONTH`, WAL, deduplicated): `ts, site, asset, tag, kind, state, code, severity, message,
value, source`. `kind` / `state`: `alarm` ACTIVE / CLEARED (code, severity and text from the simulator's alarm
definition), `downtime` START / END (an unplanned stop and its reason), `comm` LOST / RESTORED.

**`tags`**: the catalog, one row per tag: `site, asset, tag, unit, description, data_type, decimals, range_lo,
range_hi, alarm_lo, alarm_hi, source_app, source_protocol, source_endpoint, source_address` (where the live value
is: Modbus register, OPC UA node id or UNS topic, so the learner can read the same tag from the simulator).

Writing the same `(ts, site, tag)` again replaces the value instead of adding a row, so the backfill can be re-run
and a client that retries after a timeout does no harm.

```sql
-- hourly profile of a fermenter over the last week
SELECT ts, avg(value), min(value), max(value) FROM tag_history
WHERE tag = 'FV2.Temperature' AND ts > dateadd('d', -7, now()) SAMPLE BY 1h ALIGN TO CALENDAR;
-- the current value of every tag of a site
SELECT * FROM tag_history WHERE site = 'DETROIT' LATEST ON ts PARTITION BY tag;
-- alarms raised in the last 24 hours
SELECT ts, site, tag, message, value FROM events WHERE kind = 'alarm' AND state = 'ACTIVE' AND ts > dateadd('d', -1, now());
-- minutes each press state took on one day (PL1/State: 0 idle, 1 running, 4 fault, 6 die change, 7 break)
SELECT value AS state, count() AS minutes FROM tag_history WHERE tag = 'PL1/State' AND ts IN '2026-11-30' GROUP BY value;
```

## What is in it

Tag names, units, decimals, ranges and alarm limits come from the simulators' presets through
[catalog/tags.json](catalog/tags.json), generated by `node tools/make-catalog.mjs` (a test fails when it is stale).
Which tags, and how each behaves over a week, is [src/plants.mjs](src/plants.mjs).

| Site | Simulator (how Fuuz reads it live) | Tags |
|---|---|---|
| `BARDSTOWN` | [modbus-distillery](../modbus-distillery/README.md), Modbus TCP 172.30.0.93:502 | `Cooker.MashTemp`, `Cooker.SteamFlow`, `FV1.Temperature`, `FV2.Temperature`, `FV3.Temperature`, `FV1.ABV`, `FV1.SpecificGravity`, `BeerStill.BeerFeed`, `BeerStill.TopTemp`, `BeerStill.SteamFlow`, `BeerWell.Level`, `Doubler.SpiritSafeTemp`, `Boiler.SteamHeaderPressure`, `Warehouse.RickhouseTemp`, `Warehouse.RickhouseRH`, `Bottling.BottlesPerMinute` |
| `DETROIT` | [opcua-food-plant](../opcua-food-plant/README.md) (dairy), OPC UA opc.tcp://172.30.0.11:4840 | `RCV01.MilkTemp`, `SILO01.Level`, `SILO01.Temp`, `HTST01.HoldTubeTemp`, `HTST01.TimingPumpFlow`, `HOM01.Stage1Pressure`, `FILLER01.CurMachSpeed`, `CW01.ActualWeight`, `COLD01.RoomTemp`, `NH3COMP01.DischargePressure`, `BOILER01.SteamPressure`, `AIR01.HeaderPressure`, `MCC01.PlantDemand`, `CIP01.SupplyTemp` |
| `SPARTANBURG` | [mqtt-auto-plant](../mqtt-auto-plant/README.md), MQTT 172.30.0.95:1883 (UNS `acme/spartanburg/…`) | `PL1/State`, `PL1/SPM`, `PL1/TonnagePct`, `PL1/LubeOilTemp`, `BIW-UB/WeldCurrent`, `BIW-LINE/BodiesPerHour`, `PT/BathTemp`, `ED/Voltage`, `ED-OVEN/Temperature`, `BOOTH-BC/Temperature`, `BOOTH-BC/Humidity` |

The plants run to a week, in local time (all three are on US Eastern, modelled as a fixed **UTC-5**):

- **Shifts and weekends.** The press shop, body shop and e-coat run Monday to Friday 06:00–23:00 with breaks
  (10:00, 12:00 lunch, 18:00, 20:00) and a die change at 14:30; paint ovens and baths set back at the weekend and
  warm up on Monday morning (low-temperature alarms while they do). The dairy filler runs Monday to Saturday
  06:00–22:00 and is cleaned at 22:30; the HTST pasteurizer runs around the clock with its clean-in-place
  02:00–04:00 every night (hot water, no product). The distillery cooks a batch every 8 hours on weekdays,
  ferments in three fermenters on a staggered 78-hour cycle (ABV rising, gravity falling), runs its stills
  Monday 06:00 to Saturday 06:00 and bottles on one day shift.
- **Unplanned stops** of a few minutes to an hour, drawn per unit and day, with a reason (`downtime` events);
  a stopped unit's flows and speeds drop to zero and temperatures drift with a first-order lag.
- **Alarm excursions** on fixed calendar days (every 6 to 15 days per tag, so any four weeks holds each of them):
  FV2 cooling failure (above 34 °C for most of an hour), HTST hold tube below 72 °C (flow diversion), cooler
  above 4.4 °C, NH3 discharge pressure high-high, e-coat oven over 195 °C, press tonnage over 97 % and others.
  The alarm events are computed from the stored values with the presets' limits, deadbands and delays, and are
  suppressed while a unit is stopped, as a SCADA would.
- **Data quality.** Communication losses leave **gaps**: the rickhouse sensors (every 10 days, 6 h), the dairy
  cooler (every 14 days, 3 h) and the base-coat booth (every 12 days, 4 h); the last value is repeated once
  with `BAD` quality, then no rows until `comm` RESTORED. The checkweigher reports `UNCERTAIN` for 90 minutes a
  week (calibration overdue).

Every value is a pure function of the seed (`HISTORIAN_SEED`, default `20261203`), the tag and the minute: the
same minute always has the same value, whenever and in whatever pieces it is generated. History therefore lines up
across restarts, and the tests and docs can name exact days (for example the FV2 excursion of 2026-11-24).

## Connecting from Fuuz

The gateway reaches the historian at `172.30.0.124` once it is on `plant-floor` (sims/PLAN.md § 5;
`docker network connect plant-floor <gateway container>`), or at `<docker host>:9124` from anywhere else.

**Route used by the package: HTTP Client.** One device on the gateway calls QuestDB's REST API, like the SAP
packages reach their on-premise systems:

| Device setting | Value |
|---|---|
| Name / id | `simsHistorian` |
| Driver | **HTTP Client** (`HTTPClient`) |
| Gateway | `plant-sim-gateway` |
| `baseUrl` | `http://172.30.0.124:9000` |
| `headers` | `{ "Authorization": "Basic YWRtaW46cXVlc3Q=", "Accept": "application/json" }` (`admin:quest`) |

Reads are `HTTPRequest` `GET /exec?query=<url-encoded SQL>` (answer `{ columns, dataset, count }`); writes are
`POST /write` with line-protocol text, for example
`tag_history,site=BARDSTOWN,asset=FV1,tag=FV1.Temperature,unit=degC,quality=GOOD,source=fuuz value=31.4 1796104800000000000`
(answer 204). The [package's flows](fuuz/README.md) wrap both: `simsHistorianTags`, `History`, `Latest`, `Events`,
`Query` and `Write`.

**The exercise, in short:** create (or install) the device; run `simsHistorianTags` and `simsHistorianHistory` for
`FV2.Temperature` over the last week to find the cooling failure; then read a live tag from a simulator through its
own gateway device (for example `FV1.Temperature`, Modbus input register 1102, float32 low word first, from
`modbus-distillery`) on a schedule and pass it to `simsHistorianWrite` with `site: "BARDSTOWN"`; finally read it back
with `simsHistorianHistory` (`source: "fuuz"`) next to the feeder's own values.

**Other routes.** The gateway catalog also lists a **`questdb` driver** (type timeseries; installed in this repo's
`plant-sim-gateway` as of 2026-11-29, see [SIMULATOR-OPPORTUNITIES.md](../../SIMULATOR-OPPORTUNITIES.md) and
`contracts/questdb-notes.md` at the repo root): configuration `server`, `ilpPort` 9000, `pgPort` 8812, `user`,
`password`, `tls`, with a query function over PostgreSQL wire (`$1…$n` parameters) and a line-protocol write. Point it
at `172.30.0.124` with `admin` / `quest` and it reads this historian too; its request and answer shapes are not
verified here, so the package does not use it. A **Microsoft SQL / PostgreSQL** gateway driver is not the way in:
`postgreSql` was not installed on the gateway, and QuestDB's PostgreSQL wire is not full PostgreSQL. Other tools
(Grafana, Power BI, psql) connect over PostgreSQL wire on 8812.

## High-rate edge data

For the scenario **"slow edge data down with edge flows, then historize it in the cloud"**
([fuuz-edge/](fuuz-edge/README.md)).

The `historian-hf` container runs the same image as the feeder, with another entry point (`src/hf-feeder.mjs`). It
writes condition-monitoring data from SPARTANBURG into its own table, `tag_raw`, at a rate no one would send to the
cloud sample by sample:

- **Assets:** 8 drives and pumps: the press main motor and lube pump, 4 body-shop conveyors, 2 e-coat pumps.
- **Signals, 12 per asset:** vibration RMS x / y / z, drive-end and non-drive-end bearing temperature, winding
  temperature, phase currents A / B / C, speed, power, load.
- **Rate:** 96 tags at 10 Hz, about 960 rows a second (57 600 a minute, about 83 million a day).

**`tag_raw`** (`PARTITION BY HOUR TTL 4 HOURS`, WAL, `DEDUP UPSERT KEYS(ts, tag)`) has the columns `ts, site, asset,
tag, value, unit, quality`, the narrow layout of `tag_history`. Tags are named `<asset>/<signal>`, for example
`BIW-CV03/VibX` or `PL1-MAIN/CurrentA`.

QuestDB's TTL drops each hourly partition once it is older than 4 hours. The table therefore holds about 14 million
rows and stays around half a gigabyte, however long the stack runs.

**Starting and restarting:** on first start the feeder fills the last 15 minutes, so the first edge run has a full
window. After a restart it fills the time it was down, up to the TTL.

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
-- what the edge flow asks every 5 minutes (one row per tag)
SELECT ts, tag, count(), avg(value), min(value), max(value), stddev_samp(value) FROM tag_raw
WHERE ts >= dateadd('m', -5, now()) SAMPLE BY 5m ALIGN TO CALENDAR;
-- rows held on-prem and the time they cover
SELECT count(), min(ts), max(ts) FROM tag_raw;
SELECT name, numRows, diskSizeHuman FROM table_partitions('tag_raw');
```

| Variable (compose) | Default | |
|---|---|---|
| `HISTORIAN_HF_ASSETS` | `8` | assets, 12 tags each: 1 to 16 (12 to 192 tags) |
| `HISTORIAN_HF_RATE_HZ` | `10` | samples per second per tag |
| `HISTORIAN_HF_TTL_HOURS` | `4` | raw retention (QuestDB TTL on hourly partitions) |
| `HISTORIAN_HF_BACKFILL_MINUTES` | `15` | how much the first start fills |
| `HISTORIAN_HF_PORT` | `7127` | host port of its status page |

`HISTORIAN_SEED` and `HISTORIAN_RESET` apply to it too. A reset empties `tag_raw`.

To leave the high-rate data out, start only the other two services:
`docker compose -f apps/historian/docker-compose.yml up -d historian historian-feeder`.

## Feeder settings (environment)

| Variable (compose) | Default | |
|---|---|---|
| `HISTORIAN_HTTP_PORT` / `HISTORIAN_PG_PORT` / `HISTORIAN_ILP_PORT` | `9124` / `8824` / `9224` | host ports of QuestDB |
| `HISTORIAN_FEEDER_PORT` | `7124` | host port of the feeder's status page |
| `HISTORIAN_USER` / `HISTORIAN_PASSWORD` | `admin` / `quest` | QuestDB HTTP and PostgreSQL logon (the feeder uses it too) |
| `HISTORIAN_HISTORY_DAYS` | `28` | how far back the first backfill reaches, never past the TTL |
| `HISTORIAN_TTL_HOURS` | `24` | QuestDB TTL on `tag_history` and `events` (daily partitions, so rounded up to whole days); older days are dropped. `0` keeps everything. A historian from 0.2.0 (events by month) has both tables rebuilt once |
| `HISTORIAN_HISTORY_END` | (now) | ISO time to end the history at, for a fixed data set; turns live appending off |
| `HISTORIAN_LIVE` | `1` | `0`: no live minutes |
| `HISTORIAN_SEED` | `20261203` | another seed, another (equally plausible) history |
| `HISTORIAN_RESET` | `0` | `1`: drop and refill the tables on start |
| `HISTORIAN_JVM` | `-Xms128m -Xmx384m` | QuestDB's Java heap (about 400 MB resident) |

## Not like a real plant historian

- **It is QuestDB, a general time-series database**, not a PI / AVEVA / Canary / Proficy historian: no tag server
  with its own security model, no point attributes such as exception / compression deviation, no swinging-door
  compression (every minute is stored), no interpolated or "plot" retrieval modes, no asset framework beyond the
  `site` / `asset` columns, no digital state sets (state codes are plain numbers), no annotations, no buffering
  service on the data source side. "Interpolation" is QuestDB's `SAMPLE BY … FILL(LINEAR)`.
- **One minute is the only resolution**; real historians store on exception, often seconds apart.
- **The history is synthetic**: a model per tag (targets by state, lag, smooth noise, daily swing, batch
  profiles), not the simulators' own engines, so a live value read from a simulator will not continue the stored
  curve exactly. Shifts ignore holidays and daylight saving time.
- **Security is a sim's**: one shared logon, Basic auth over plain HTTP, line protocol over TCP without auth.
  The Query flow's read-only check is a guard for the exercise only.
- Writes Fuuz makes are kept in the volume like any other row; the feeder never overwrites them (it writes whole
  minutes, Fuuz writes at the moment of the read; if both use the same minute, site and tag, the later one wins).

## Tests

`npm ci` then `npm test` (in this folder, Node 22): the model (determinism across chunk sizes, shifts, cleaning,
events against the presets' limits, gaps, line protocol), the catalog against the presets, the Fuuz package and
every flow against a QuestDB stand-in ([test/stub.mjs](test/stub.mjs)) filled with four days of history.
`test/hf-model.test.mjs` and `test/edge.test.mjs` cover the high-rate model and the edge package (its flows on ten minutes of 10 Hz data).
`npm run test:e2e` runs the same flow checks, the schema, both feeders' restart behavior and the `tag_raw` table (hourly, TTL, dedup) against a real
`questdb/questdb:10.0.1` it starts in Docker and removes afterwards (or set `HISTORIAN_TEST_URL` to use a running
QuestDB; **its tables are dropped and refilled**).

## Licenses

QuestDB is Apache-2.0, run from the official image unmodified. This app's code is the project's own and has no
runtime npm dependencies; jsonata (MIT) is used by the tests. See [NOTICE](NOTICE).
