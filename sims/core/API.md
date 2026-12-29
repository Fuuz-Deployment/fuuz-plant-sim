# Control API (every simulator)

Served by `@fuuz-sims/sdk` on the app's UI port (container `8080`), next to the config UI.
JSON in and out. Errors: `{ error, details? }` with 400
(invalid, `details` lists `{ path, message }`), 401 (token), 403 (read-only, origin or host name), 404, 409 (exists / in use), 413.

## Access
| | |
|---|---|
| Browsers | A page may call the API only from the simulator's own host name, on any port: its config UI, or the sims portal reached by the same name (`localhost`, an IP address, a tailnet name such as `fuuz-sims` or `pc.tailXXXX.ts.net`, `*.local`, `*.lan`, `*.internal`). Any other origin gets no CORS grant, its writes are refused with 403 `code: 'origin'`, and its WebSocket is closed. Public DNS names do not count as "the same host" (DNS rebinding). |
| `SIM_ALLOWED_ORIGINS` | Comma list of extra origins, e.g. `https://acme.fuuz.app,http://bench-pc:8099`. `*` allows any origin, as before. |
| `SIM_API_TOKEN` | When set, every write (POST, PUT, DELETE under `/api/`) needs the token in `x-sim-token: <token>` or `Authorization: Bearer <token>`, else 401 `code: 'token'`. Reads and `/ws` stay open. `/api/meta` reports `tokenRequired`. The config UI and the portal ask for it once and keep it in the browser. |
| Host name | `/api/` and `/ws` answer only under a name that cannot be a public site pointed at this machine: `localhost`, an IP address, a single-label name, `*.local`, `*.lan`, `*.internal` (`host.docker.internal`), `*.home.arpa`, `*.ts.net`, and the hosts in `SIM_ALLOWED_ORIGINS`. Any other `Host` gets 403 `code: 'host'`, reads included. |
| No `Origin` header | The Fuuz gateway, flows, `curl` and scripts send none, so they are unaffected unless `SIM_API_TOKEN` is set. |

Device protocols (OPC UA, Modbus, the AMR fleet REST, SAP SOAP and so on) are not covered: they behave like the equipment they simulate. The AMR fleet REST and SAP's HTTP endpoint do refuse a write from another web site's page (403, same origin rule, `SIM_ALLOWED_ORIGINS`); their reads stay open.

## Device
| | |
|---|---|
| `GET /api/health` | `{ ok, app, device, uptimeS }`; 503 with `ok: false` and `error` while every tick of the simulation fails |
| `GET /api/meta` | app id/title/protocol, the app's `addressFields`, `identityFields`, `endpoints`, and the core's data types, generator types, fault types, limit types, step actions, presets |
| `GET /api/snapshot` | everything the UI shows, in one call |
| `GET /api/device` | config + live: `state`, `states`, `stateHeld`, `running`, `simTimeS`, `uptimeS`, `link` |
| `PUT /api/device` | patch `name`, `description`, `identity` (merged), `updateMs`, `timeFactor`, `run` (`run`/`stop`), `seed`, `irregularity` (`off`/`low`/`normal`/`high`, see Irregularity) |
| `POST /api/device/state` | `{ state, hold? }` set the model state (held by default) · `{ release: true }` back to automatic |
| `GET/PUT /api/model` | the state model `{ initial, states }` |
| `GET/PUT /api/settings` | the app's own settings (`meta.settingsFields`); PUT merges, `?replace=1` replaces them all |
| `GET/PUT /api/groups` | rate groups `[{ id, name, updateMs }]` |

## Tags
| | |
|---|---|
| `GET /api/tags` | all tags with `value`, `quality`, `ts`, `intervalMs` · `?format=csv` downloads CSV |
| `POST /api/tags` | add a tag → 201 |
| `GET/PUT/DELETE /api/tags/:id` | one tag; the id cannot change; PUT is a patch, `null` clears an optional field; delete is refused with 409 while another tag, a scenario, a random fault, a posting or the alarm acknowledgment uses it |
| `POST /api/tags/:id/write` | `{ value }` written as the UI (allowed on read-only tags); a numeric tag takes finite numbers only, else 400 |
| `POST /api/tags/import` | JSON `[tags]` / `{ tags, mode }`, or `text/csv`; `?mode=merge` (default) or `replace` |

## Faults, alarms, scenarios
| | |
|---|---|
| `GET /api/faults` | `{ active, random }` |
| `POST /api/faults` | `{ target: 'device'|<tagId>, type, params?, durationS? }` → 201 |
| `DELETE /api/faults/:id` · `DELETE /api/faults[?target=]` | clear one / all (for a target) |
| `PUT /api/faults/random` | `[{ target, type, params, mtbfS, durationS: n | {min,max}, enabled }]` |
| `GET /api/alarms` | `{ active, catalog, ackTags }` |
| `PUT /api/alarms/ack-tags` | `{ tag?, allTag? }` acknowledgment over the device protocol: a client writes an alarm key, id or code to `tag` (string or numeric, writable), or `true` to `allTag` (bool, writable); the simulator acks and resets the tag |
| `GET /api/alarms/history` | last 500 events |
| `PUT /api/alarms/catalog` | `[{ id, code, text, severity 1-1000, category }]` |
| `POST /api/alarms/:id/raise` · `/clear` · `/ack` · `POST /api/alarms/ack-all` | `:id` is a catalog id, or an alarm `key` for ack |
| `GET/PUT /api/scenarios` · `POST /api/scenarios/:id/run` · `/stop` | see `src/scenarios.ts` for step actions; stop also clears the faults a finished scenario left on, and a rerun replaces them |

## Production postings (label printing)
| | |
|---|---|
| `GET /api/postings` | `{ defined, status: [{ id, count, sinceLast, everyN, seq, waiting, queued }], history }` (last 100) |
| `PUT /api/postings` | `[{ id, name, counter, everyN, everyNTag?, fields: [{ name, expr, tag? }], seq?, request?, ack?, topic? }]` |
| `POST /api/postings/:id/post` | post now with the units counted since the last posting → 201 (409 when none) |
| `POST /api/postings/:id/ack` | acknowledge the waiting posting, as a client writing the ack tag would |

Every N units of `counter` the simulator posts a message `{ type: 'PostProduction', posting, name, device, seq,
timestamp, counter, count, qty, source, context: { <field>: value } }`. Field expressions see the tag ids plus `qty`,
`seq`, `count`, `everyN`, `device`. With `request`/`ack` (bool tags) it is the PLC handshake: fields written, request
= 1, the client writes ack = 1, both drop, the next waiting posting follows. MQTT apps also publish the message on
`<prefix>/<topic>`. Event `posting` (WebSocket `posting`). See `src/postings.ts`.

## Clients, log, config
| | |
|---|---|
| `GET /api/fuuz/status` | `{ gateway, clients, publisher }`: whether the gateway answers and who reads this simulator; 404 when not installed with one |
| `GET /api/clients` · `POST /api/clients/:id/kick` | connected protocol clients |
| `GET /api/log?since=<seq>` · `DELETE /api/log` · `PUT /api/log { on }` | decoded protocol trace (last 1000) |
| `GET /api/config/export` · `POST /api/config/import` | the whole config; an import needs `device` and `tags` |
| `GET /api/presets` · `POST /api/config/reset { preset? }` | reset to a shipped preset |
| app routes | `startSim({ routes: (route, sim) => … })` adds an app's own `/api/...` routes (e.g. `sap-ecc`'s `/api/ecc/*` object browser) |

## WebSocket `/ws`
First message `{ type: 'hello', meta, snapshot }`, then `{ type, data, … }`:
`values` (coalesced every 100 ms, `[{ id, value, quality, ts }]`), `structure` (`{ op, tag }`, a
full `snapshot` on reload), `device` (also every 1 s), `settings`, `alarm` (+ `active`), `fault` (+ `active`),
`scenario` (+ `running`), `posting` (+ `postings`), `client` (+ `clients`), `log`, `config` (no data: something in the config changed).

## For protocol servers (in-process, not HTTP)
`sim.get(id)` → `{ value, quality, ts, tag }` · `sim.tags()` · `sim.write(id, v, 'client')` (throws
400 not a finite number for a numeric tag / 403 / 404: answer your protocol's error) · `sim.link()` → `{ powered, accept, up, latencyMs, error, running }` · `sim.clients.add()`
· `sim.log.add()` · events `values`, `structure`, `device`, `state`, `run`, `link`, `alarm`. See the
template's `src/server/index.ts` for the pattern every server follows.

OPC UA servers (node-opcua): `trustAnyClientCertificate(new OPCUACertificateManager({ rootFolder }), StatusCodes)`
trusts any client certificate in memory, instead of `automaticallyAcceptUnknownCertificate`, which writes each one
to `pki/trusted` (and, watched there, holds an open file per certificate on macOS). See `src/opcua-pki.ts`.

## `startSim(options)`
Returns `{ sim, api, port, store, presets, shutdown() }`. Only the first three are required.

| | |
|---|---|
| `app` | `{ id, title, protocol, version }` |
| `appDir` | the app folder; `presets/<id>.json` are full configs |
| `defaultPreset` | the preset of the first boot |
| `meta` | what the UI shows: `addressFields`, `identityFields`, `settingsFields` (`[{ key, label, type, options?, hint? }]`), `endpoints` (a list or `sim => [{ label, url }]`), `notes`, `postingTopic` |
| `routes` | `(route, sim) => void`: the app's own `/api/...` routes |
| `validateAddress(tag, { tags, settings })`, `validateIdentity(identity)`, `validateSettings(settings)` | the app's rules; each returns a list of messages |
| `equipment` | `{ unit, kind }` for every tag, or `tag => { unit, kind }`: the machine a tag belongs to (`kind`: a key of `RHYTHMS`, `src/irregular.ts`); `null` = a controller clock, kept exact; without it the whole device is one machine |
| `modelFactory(model, rng, sim)` | the app's own device model instead of the state model (`DeviceModel` in `src/model.ts`) |
| `env`, `stateFile`, `uiPort`, `uiDir`, `handleSignals`, `clock` | overrides, mostly for tests; an environment variable wins over its option |

| Environment | |
|---|---|
| `PRESET`, `DEVICE_NAME`, `SEED`, `TIME_FACTOR` | first boot only (no saved config yet) |
| `IRREGULARITY` | `off`, `low`, `normal` (default) or `high`: first boot, and a saved config from before the setting |
| `STATE_FILE` | the saved config; default `/data/config.json`, else `<app>/.data/config.json`. One that cannot be used is kept as `<file>.rejected-<time>` (the newest 5) and the preset starts |
| `UI_PORT`, `UI_HOST` | default 8080 on 0.0.0.0, every address. Fuuz Kōjō sets 127.0.0.1, except for a page a Fuuz package reads |
| `SIM_ALLOWED_ORIGINS`, `SIM_API_TOKEN` | see Access |
| `SIM_PORTAL_URL`, `SIM_VERSION` | the "All simulators" link; the version shown |
| `FUUZ_GATEWAY_NAME`, `_URL`, `_PROBE`, `FUUZ_PACKAGE_NAME`, `_VERSION`, `_URL`, `FUUZ_DASHBOARD_ROUTE`, `FUUZ_ROLE`, `FUUZ_DEVICES` | the Connect to Fuuz page; set by Fuuz Kōjō |
| `FUUZ_GATEWAY_HOSTS` | name fragments of hosts whose connections count as the gateway |

## Irregularity
`device.irregularity` (`normal` unless a config, `IRREGULARITY` or the Device tab says otherwise) makes a simulator keep
time like a real machine. Each machine has its own process clock: cycles run long and short, the rate drifts, and it
waits a few seconds now and then, as its kind of equipment does. Its counters and signals follow that clock and stay in
step; heartbeats, hours and energy keep exact time. Values arrive up to 45 % of their rate late, never early, and about
every 7 minutes not at all for 1 to 4 s; rates below 200 ms are exact. The same `seed` gives the same behaviour
from a start. With `off` everything keeps exact time.

In an expression `t` is the machine's own uneven clock and `dt` exact time. A tag that the app's own model writes is as
uneven as that model: the building, label printer, historian and SAP ECC simulators set their own variation.

An app's own model uses `sim.pace(unit, kind)`: `advance(dt)` for the seconds of work in `dt`, `share(dt)` for a rate, `sim.worked(unit, kind)` to
keep step with the tags of a unit, and `sim.every(ms, fn)` in place of `setInterval` (the work must follow the time
passed, not the calls).

## Config
`{ device, model, groups, tags, alarms, scenarios, randomFaults, postings, alarmAck, settings }`. A tag:

| | |
|---|---|
| `id` | letters, digits, `_`; the name in expressions |
| `name`, `description`, `unit`, `address` | `address` holds the app's own fields |
| `dataType` | `bool`, `int8`-`int64`, `uint8`-`uint64`, `float32`, `float64`, `string`, `datetime`; + `arrayLength`, `maxLength` (strings) |
| `writable` | a protocol client may write it |
| `updateMs` or `group` | its own rate (from 50 ms), or a rate group's; else the device's |
| `range { min, max }`, `decimals` (0-10), `noise { sigma }` | |
| `alarms` | limit alarms `[{ type, limit, deadband?, delayS?, severity?, code?, text? }]` |
| `generator` | `{ type, … }`, times in simulated seconds |

| Generator | Fields |
|---|---|
| `constant`, `manual` | `value` |
| `sine`, `ramp`, `triangle` | `min`, `max`, `periodS` (`phaseDeg` for `sine`) |
| `square` | `low`, `high`, `periodS`, `duty` |
| `random`, `walk` | `min`, `max`; `walk` also `start`, `stepSigma`, `revert`, `mean` |
| `counter` | `start`, `ratePerS`, `increment`, `when` (an expression), `rollover` |
| `steps` | `values` (a list), `dwellS` |
| `expr` | `expr`: `t`, `dt`, `state`, `index` and every tag id |
| `follow` | `tag`, `gain`, `offset`, `tauS` |
| `state` | `values` `{ <state>: a value or a generator }`, `default` |
