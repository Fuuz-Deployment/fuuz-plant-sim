# plant-sims: equipment simulators

Small simulators that each act like one kind of real equipment, on its native protocol and port,
in its own container, with a configuration UI. Plan and decisions: [PLAN.md](PLAN.md). Per-app
protocol research: `apps/<app>/PROTOCOL.md`.

**What each simulator is and why to use it:** [install/marketplace/README.md](install/marketplace/README.md) (also the
front page of the public installer repo and the Fuuz Marketplace listing). Installing them on a customer's computer:
[install/README.md](install/README.md). Their Fuuz packages: [fuuz/README.md](fuuz/README.md).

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
`docker compose up -d --build` (no profile) starts every app in the root compose, including the coil and e-coat
process lines (published images `ghcr.io/fuuz-deployment/plant-sim-coil-line` / `-ecoat-line`, pinned in their compose files
until the app source is on this branch; UIs on 7131 / 7132) and the SAP OData mock (http://localhost:8122/health).

**Windows.** The compose files use no bind mounts (broker configs and the portal page are copied into local images),
so they start from PowerShell against Docker Desktop or against Docker Engine installed inside WSL
(`DOCKER_HOST=tcp://localhost:2375`). `.gitattributes` keeps every text file LF even with `core.autocrlf=true`.
With Docker Engine in WSL, note:
- Published ports answer on the PC's `localhost` only (WSL NAT networking), not on its LAN address. Reach the sims
  from other machines through the portal on your tailnet, or add `netsh interface portproxy` rules (admin).
- The launch panel's launcher (portal/launcher.mjs) runs on Windows and is reached from the portal's container at the
  Windows end of the WSL switch; gen.mjs and the launcher find that address themselves (portal/host.mjs). If Windows
  Firewall asks, allow Node on that network. Override with `PORTAL_LAUNCHER` / `LAUNCHER_HOST`.
- `docker compose exec` and attached `docker run` print nothing from Git Bash over the TCP engine; use PowerShell or WSL.

Every published port is bound to `${SIMS_BIND:-127.0.0.1}`: this PC only. `SIMS_BIND=0.0.0.0` in `.env` (or the
environment) opens them to the network. The portal (`portal/`) joins `plant-floor` and reaches the sims there, so it
and its tailnet name work either way.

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
