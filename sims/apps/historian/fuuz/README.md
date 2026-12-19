# Fuuz package: plant historian over QuestDB's REST API

System flows that read history from the [plant historian](../README.md) and write values into it, with one
**HTTP Client** device on the gateway. They work against any QuestDB (the same REST API) by changing the device's
address and logon.

| File | |
|---|---|
| [config.json](config.json) | tenant, gateway, module, device (baseUrl, user), row limits, package id and version |
| [build.mjs](build.mjs) | the device and the flows; `node build.mjs` writes `dist/fuuz-historian.json` |
| [package.mjs](package.mjs) | Package Builder definition; `node package.mjs` writes `dist/package-definition.json` (`--emit <dir>` adds GraphQL for the API Explorer) |

## Device

`simsHistorian`, driver `HTTPClient`, bound to `sims-gateway`. Configuration:

| Setting | Value |
|---|---|
| `baseUrl` | `http://host.docker.internal:9124` (the historian's QuestDB HTTP port on this computer, as the gateway in Docker reaches it; from a gateway on another computer, `http://<this computer>:9124`) |
| `headers` | `Authorization: Basic YWRtaW46cXVlc3Q=` (user `admin`, password `quest`: the simulator's QuestDB defaults), `Accept: application/json` |

`dist/fuuz-historian.json` carries a placeholder instead of the password; `build()` (used when installing into a
tenant) puts the real header in, from `HISTORIAN_PASSWORD` (default `quest`). Like the SAP packages, the password
lives in the device's headers and nowhere else. The driver's status check (`GET` on the base URL) answers 200 from QuestDB's web console.

## Flows

Every flow is `request -> try { call } catch { fail } -> response` and answers `{ data: … }`. A QuestDB error (bad
SQL, a value the table refuses) is `{ ok: false, status, error: { message, … } }`; the historian not reachable or a
refused logon go down the catch path as `{ ok: false, error }`. Times are ISO 8601, epoch milliseconds, or relative
to now: `"-8h"`, `"-30m"`, `"-7d"`.

| Flow | Calls | Input | Answer |
|---|---|---|---|
| `simsHistorianTags` | `GET /exec` on `tags` | `{ site?, asset?, search? }` | `{ ok, count, tags: [ { site, asset, tag, unit, description, alarm_lo, alarm_hi, source_protocol, source_address, … } ] }` |
| `simsHistorianHistory` | `GET /exec` on `tag_history` | `{ tag, site?, from?, to?, interval?, fill?, source?, limit? }` | `{ ok, tag, from, to, interval, unit, count, points: [ { ts, value, quality, source } ] }`; with `interval` (`15m`, `1h`, `1d`) `points: [ { ts, value (avg), min, max, samples } ]` |
| `simsHistorianLatest` | `GET /exec`, `LATEST ON ts PARTITION BY site, tag` | `{ site?, asset?, tags? }` | `{ ok, count, values: [ { ts, site, asset, tag, value, unit, quality, source } ] }` |
| `simsHistorianEvents` | `GET /exec` on `events` | `{ site?, asset?, tag?, kind?, state?, from?, to?, limit? }` | `{ ok, from, to, count, events: [ { ts, site, asset, tag, kind, state, code, severity, message, value } ] }` (newest first) |
| `simsHistorianQuery` | `GET /exec` | `{ query, limit? }` (SELECT, WITH, SHOW, EXPLAIN, DESCRIBE; one statement) | `{ ok, count, rows }` |
| `simsHistorianWrite` | `POST /write` (line protocol) | `{ site, tag, value, asset?, unit?, quality?, ts?, source? }` or `{ site?, values: [ … ] }` | `{ ok, written, rows }` |

Defaults: History reads the last 24 hours, Events the last 7 days (1000 events), raw rows stop at 10 000
(`limit`, at most 100 000). `site`, `asset`, `tags`, `kind` and `state` take one value or a list. `fill` (`NULL`,
`PREV`, `LINEAR`) shows intervals without data, such as a communication loss.

Write: `asset` defaults to the part of the tag before the first `.` or `/` (`FV1.Temperature` → `FV1`), `quality`
to `GOOD` (`UNCERTAIN`, `BAD`), `ts` to the time the flow runs, `source` to `fuuz`. Booleans are written as 1 / 0,
numeric strings as numbers. A second value with the same `ts`, `site` and `tag` replaces the first (the table
deduplicates on those keys). The read-only check of `simsHistorianQuery` is a guard for the exercise, not security:
anyone holding the device's logon can write to QuestDB directly.

### Examples

```json
{ "tag": "FV2.Temperature", "site": "BARDSTOWN", "from": "-7d", "interval": "1h" }
{ "site": "DETROIT", "asset": ["HTST01", "HOM01"] }
{ "kind": "alarm", "state": "ACTIVE", "from": "-24h" }
{ "query": "SELECT tag, avg(value), max(value) FROM tag_history WHERE site = 'SPARTANBURG' AND ts IN '2026-11-30' GROUP BY tag" }
{ "site": "BARDSTOWN", "values": [ { "tag": "FV1.Temperature", "value": 31.4, "unit": "degC" }, { "tag": "BeerWell.Level", "value": 62.5, "unit": "%" } ] }
```

## Tests

`test/fuuz.test.mjs` (in `npm test` of the app) evaluates every flow's transform with JSONata, with
`$executeDeviceFunction` making real HTTP requests the way the HTTP Client driver does, against a QuestDB stand-in
(`test/stub.mjs`) filled with four days of the model's history, and checks the answers against the model.
`npm run test:e2e` runs the same checks against a real `questdb/questdb:10.0.1` started in Docker.
