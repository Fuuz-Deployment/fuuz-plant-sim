# Fuuz package: plant historian over the InfluxDB 3 HTTP API

System flows that read history from the plant historian (factory-sim-historian, InfluxDB 3 Core) and write values
into it, with one **HTTP Client** device on the gateway. They are the flows of **Plant Sim Historian**
(`sims/apps/historian/Plant Sim Historian@<version>.fuuz`). Up to 0.1.0 the
historian was QuestDB and the device logged on with Basic auth; 0.2.0 has neither.

| File | |
|---|---|
| [flows.mjs](flows.mjs) | the flows' JSONata and the device configuration: a copy of factory-sim-historian's `fuuz/flows.mjs`. Change them there, then copy the file here |
| [config.json](config.json) | tenant, gateway, module, device `baseUrl`, package id and version |
| [build.mjs](build.mjs) | the device and the flows; `node build.mjs` writes `dist/fuuz-historian.json` |
| [package.mjs](package.mjs) | Package Builder definition; `node package.mjs` writes `dist/package-definition.json` (`--emit <dir>` adds GraphQL for the API Explorer) |

## Device

`simsHistorian`, driver `HTTPClient`, bound to `sims-gateway`. Configuration:

| Setting | Value |
|---|---|
| `baseUrl` | `http://host.docker.internal:9124` (the historian's InfluxDB on this computer, as the gateway in Docker reaches it; from a gateway on another computer, `http://<this computer>:9124`) |
| `headers` | `Accept: application/json`. No `Authorization`: the historian's InfluxDB runs without a logon (sim only). For an InfluxDB 3 with a logon add `Authorization: Bearer <token>` |

## Flows

Every flow is `request -> try { call } catch { fail } -> response` and answers `{ data: … }`, in the same shapes as
0.1.0. Reads go to `GET /api/v3/query_sql` (SQL on database `historian`, the tag catalog in `historian_catalog`),
writes to `POST /api/v3/write_lp` (line protocol). An InfluxDB error is `{ ok: false, status, error: { message, … } }`;
the historian not reachable goes down the catch path as `{ ok: false, error }`. Times are ISO 8601, epoch
milliseconds, or relative to now: `"-8h"`, `"-30m"`, `"-7d"` (the historian keeps a day unless `HISTORY_TTL_HOURS` says otherwise).

| Flow | Input | Answer |
|---|---|---|
| `simsHistorianTags` | `{ site?, asset?, search? }` | `{ ok, count, tags: [ … ] }` |
| `simsHistorianHistory` | `{ tag, site?, from?, to?, interval?, fill?, source?, limit? }` | `{ ok, tag, from, to, interval, unit, count, points }`, `limitReached` (true: there may be more; at most `limit` rows, 10000 samples or 100000 intervals) |
| `simsHistorianLatest` | `{ site?, asset?, tags?, from? }` (`from` reads less of a long history) | `{ ok, count, values }` |
| `simsHistorianEvents` | `{ site?, asset?, tag?, kind?, state?, from?, to?, limit? }` | `{ ok, from, to, count, events }` (newest first) |
| `simsHistorianQuery` | `{ query, limit? }` (read-only SQL, one statement) | `{ ok, count, total, rows }` (`total`: all rows of the query, of which at most `limit` come back) |
| `simsHistorianWrite` | `{ site, tag, value, … }` or `{ site?, values: [ … ] }` | `{ ok, written, rows }` |

Each flow's own description (in `flows.mjs`) gives the details.

### Examples

```json
{ "tag": "FV2.Temperature", "site": "BARDSTOWN", "from": "-24h", "interval": "1h" }
{ "site": "DETROIT", "asset": ["HTST01", "HOM01"] }
{ "kind": "alarm", "state": "ACTIVE", "from": "-24h" }
{ "query": "SELECT tag, avg(value), max(value) FROM tag_history WHERE site = 'SPARTANBURG' AND time >= '2026-11-30T00:00:00Z' AND time < '2026-12-01T00:00:00Z' GROUP BY tag" }
{ "site": "BARDSTOWN", "values": [ { "tag": "FV1.Temperature", "value": 31.4, "unit": "degC" }, { "tag": "BeerWell.Level", "value": 62.5, "unit": "%" } ] }
```

## Tests

`test/fuuz.test.mjs` (in `npm run test:fuuz` in `sims/`) checks the records, that every transform is valid JSONata that
calls only the InfluxDB 3 API, and the catch path. Every flow runs against a real InfluxDB 3 Core in the historian
simulator's own e2e (`sims/apps/historian`, `npm run test:e2e`: `test/influxdb.e2e.test.mjs`).

The edge data reduction package ([edge](edge), Plant Sim Edge Aggregation 0.2.0) reads the 10 Hz table `tag_raw` of
database `historian_raw` over the same API; its flows run against an InfluxDB stand-in that checks every query against
the simulator's schema (`npm run test:fuuz`) and against a real InfluxDB 3 Core (`npm run test:historian:e2e`).
