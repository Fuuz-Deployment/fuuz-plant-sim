# plant-sims: equipment simulators

Small simulators that each act like one kind of real equipment, on its native protocol and port,
in its own container, with a configuration UI. Plan and decisions: [PLAN.md](PLAN.md). Per-app
protocol research: `apps/<app>/PROTOCOL.md`.

**Status (wave 0 done):** the shared core, the config UI, the template app, workspace, Docker and
the plant-floor network. The seven protocol apps come in waves 1 and 2.

| Folder | What |
|---|---|
| `core/` | `@plant-sim/sim-core`: tags, generators, faults, alarms, scenarios, state model, control API + WebSocket ([API.md](core/API.md)), persistence |
| `ui/` | `@plant-sim/sim-ui`: the config UI every app serves (one build; app-specific fields come from `/api/meta`) |
| `apps/_template/` | a working app with a toy line protocol; copy it for a new app |
| `apps/<protocol>-<subject>/` | the simulators (research notes there now, code from wave 1) |
| `tools/new-app.mjs` | scaffolds an app from the template |

## Run natively (Node 22)
```
cd sims
npm install
npm run build                                  # the config UI
npm test                                       # core, template, UI smoke
node apps/_template/src/main.mjs               # UI on http://localhost:8080, protocol on :7000
```
`UI_PORT`, `PROTOCOL_PORT`, `PRESET`, `STATE_FILE`, `DEVICE_NAME`, `SEED`, `TIME_FACTOR` override
the defaults (see `core/src/index.mjs`). `SIM_ALLOWED_ORIGINS` and `SIM_API_TOKEN` control who may change a
simulator through its control API (core/API.md § Access). On a shared network or a customer's PC, set a token. For UI work: run an app, then `npm run dev -w @plant-sim/sim-ui`
(Vite on :5180, proxying `/api` and `/ws` to `SIM_URL`, default `http://localhost:8080`).

## Run in Docker
```
cd sims
cp .env.example .env
docker compose --profile template up -d --build     # template on http://localhost:7090
```
Each device sits on the `plant-floor` network (`172.30.0.0/24`) at a static IP and its real port
(PLAN.md § 5). To let the Fuuz gateway from `../docker` reach them, add the network to the gateway
service there (`networks: [default, plant-floor]`, and `plant-floor: { external: true }`), then
start this stack first.

## What every app gets from the core
- **Device:** rename (the protocol reports the new name), identity fields, run / stop (values
  freeze, writes still accepted), power off, a state model (auto or held), time acceleration.
- **Tags:** add / edit / clone / delete live; 13 generator types (sine, walk, counter, expression,
  follow, by-state …), noise, decimals, arrays; per-tag rate, rate groups, device rate; CSV / JSON
  import and export; manual writes.
- **Faults:** tag (stuck, drift, spikes, noise, flatline, out of range, bad quality, NaN) and
  device (power off, comm loss, refuse, latency, flapping, protocol errors, not running), manual,
  timed, scripted or random by MTBF.
- **Alarms:** limit alarms per tag (hi-hi … lo-lo, deviation, discrete; deadband, delay), a
  discrete catalog per device, raise / clear / ack, history.
- **Scenarios:** timed scripts of the above.
- **Clients and log:** who is connected, request rates, decoded protocol trace.
- **Persistence:** saved to `/data/config.json`; reset to any preset.

## Adding an app
```
npm run new-app -- s7-siemens --title "Siemens S7 simulator" --protocol S7comm --ip 172.30.0.41 --ui-port 7041
npm install
```
Then replace `src/server/` with the protocol, write `presets/`, and set `meta` and
`validateAddress` in `src/main.mjs`. The template's server header lists the seven things every
protocol server must do with the core (power, link, clients, latency / errors, reads and writes,
live edits, logging).
