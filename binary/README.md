# Fuuz Kōjō: fuuz-sim as one executable (spike)

The app is called **Fuuz Kōjō** (工場, factory); the command stays `fuuz-sim`. The display name is
one constant, `APP_NAME` in `src/brand.mjs`, with the machine name `kojo` (bundle id `com.fuuz.kojo`).

One file per OS that runs the engine, OPC UA, the control API and the console, with the plant
catalogue inside. No Node, Docker or npm on the customer's computer.

```
fuuz-sim                       # opens the dashboard; pick a plant from there
fuuz-sim open                  # the dashboard, starting fuuz-sim when it is not running
fuuz-sim install-shortcuts     # the Fuuz Kōjō app shortcut (made on the first start anyway)
fuuz-sim --plant food-beverage --size S --time-factor 30
fuuz-sim mcp-config            # how to connect Claude (or another MCP client) to build plants
fuuz-sim types                 # any plant-sim command: new, save, validate, preview, start, inject, …
fuuz-sim --help
```

Two ways in:
- **Pick a plant.** The console lists the shipped plants and the user's own, marked Custom.
- **Build one with an AI assistant.** `fuuz-sim mcp` is an MCP server over stdio. The client starts
  it; `fuuz-sim mcp-config` prints the exact setup for Claude Code and Claude Desktop. The assistant
  reads the vocabulary, builds a plant into `<data>/plants/`, validates it, starts it on the running
  sim and injects failures to show they work. The console lists the new plant without a restart.

| | Default |
|---|---|
| dashboard | http://localhost:4880 (`--port`); the console is http://localhost:4880/console |
| control API | http://localhost:4851 (`--api-port`), same as the Docker stack |
| OPC UA | opc.tcp://<host>:4850/UA/PlantSim (`--opcua-port`), same as the Docker stack |
| data | `%LOCALAPPDATA%\FuuzSim`, `~/Library/Application Support/FuuzSim`, `~/.local/share/fuuz-sim` (`FUUZ_SIM_HOME`) |
| your plants | `<data>/plants/profiles/<id>/profile.json`, `<data>/plants/profiles/_archetypes/<id>.json`; the schemas are kept in `<data>/plants/contracts/` for editors |

## The home page and the Fuuz Kōjō shortcut
The home page at http://localhost:4880 is laid out like the Fuuz platform: a Fuuz blue (#4E25E2) top bar (the white Fuuz wordmark followed by "Kōjō" in amber,
page title, and status chips for the engine and the running simulators), a breadcrumb row
(Kōjō / section / page), a dark navigation drawer on the left (topped, as in Fuuz, by the active
tenant: its name and connection state; a click lists every tenant with its state dot to switch to,
and Manage tenants) (pinned, or collapsed to icons that
open on hover; the choice is remembered), a content card with an uppercase tab strip, and a status
bar (version, tenant, connection, engine, simulators running).

| Menu | Page (route) | Tabs |
|---|---|---|
| SIMULATORS | All simulators (`#/sims`) | All, Running, Ports |
| | Plant engine (`#/engine`) | Overview, Connect a gateway |
| | Scenarios (`#/scenarios`) | All, Runs, Import |
| | Running, and By protocol (OPC UA, MQTT, Modbus TCP, EtherNet/IP, Siemens S7, MTConnect, Open Protocol, SAP, Other): one item per simulator, `#/sims/<id>` | Overview, Live data (its own page, framed), Fuuz package, Logs |
| FUUZ | Packages (`#/fuuz/packages`) | Installed state, Update available, Failed, Install by URL |
| | Dashboards (`#/fuuz/dashboards`) | Dashboards |
| | Cloud (`#/cloud`) | Simulators, Keys, Tunnel, Request log (the cloud tunnel, below) |
| (the tenant box above the menu) | Tenants (`#/fuuz/tenant`) | Tenants, Add or edit |
| AGENTS | MCP (`#/agents/mcp`) | Connect, Instructions, Skills, Tools |
| HELP | Setup wizard (`#/setup`) | Steps |
| | Help (`#/help`) | Getting started, Installing simulators, Connecting a gateway, Installing a package, Tenants, MCP and agents, Scenarios, Port 102 on Linux, Troubleshooting, Cloud tunnel |
| | Authoring (`#/agents/authoring`) | Build a plant, Commands |
| SYSTEM | Settings (`#/system/settings`), Logs (`#/system/logs`), About (`#/system/about`) | Logs: fuuz-sim, Simulators |

Every page and tab is a link: `#/<page>/<tab>` (for example `#/sims/coil-line/fuuz`,
`#/agents/mcp/skills`), or `?page=<page>&tab=<tab>`. `fuuz-sim open --page <page>[/<tab>]` opens one,
starting fuuz-sim first when needed.

What the pages hold:
- **The plant engine**: running or not, its plant, OPC UA endpoint and control API, and links into
  the console (`/console`). When its ports are taken (4850 is also the coil-line simulator's), the
  page still comes up and says which port, instead of fuuz-sim failing to start.
- **The Factory Simulation Suite simulators installed on this computer**: name, protocol, Running /
  Stopped, the link to its own UI (`install/sim.json` `ui`), Start / Stop for the ones fuuz-sim
  manages, its Fuuz side (below), and its log. One that runs already (started by the e2e test or a
  terminal) shows as "Running (not started here)", without Stop. Ports that two simulators, or a
  simulator and the engine, both declare are flagged.
- **MCP**: the steps and copy buttons for Claude Code (`claude mcp add fuuz-sim -- <exe> mcp`),
  Claude Desktop (the `mcpServers` JSON and where its config file is on this OS) and any other stdio
  client (command and arguments), the same as `fuuz-sim mcp-config`; and what the server serves: its
  instructions, its skills (with resources and digests) and its tools.
- **Logs**: the last 500 lines of fuuz-sim's own log, and each simulator's `sim.log`. A log file over 5 MB is moved
  to `<name>.1` (one copy is kept) and starts again.
- **Quit** (top bar), which also stops every simulator it started.

**The look** is the Fuuz platform's: the fuuz-design `--fp-*` tokens as the shared UI kit carries them
(`ui/src/kit/theme/DenseTheme.tsx` in factory-sim-sdk / fuuz-shared-ui, variant P "amber +
charcoal": primary #FF9804 on #101010 / #222222 cards, Roboto, 4 px spacing, 4/6/8 px radii, the
status colours), dark or light with the OS. The Fuuz wordmark is the kit's `fuuz-logo.svg`
(`src/fuuz-logo.svg`, white parts drawn in the header's colour). The simulators' own launch panels
use the SDK's violet brand (`fuuzBrand.js`); this page follows the Fuuz app header instead. The
icon (`src/icon.mjs`, drawn in code, written as ICNS, ICO and PNG) is the Fuuz logo and word mark (read from `src/fuuz-logo.svg`) over a faint rule and "Kōjō" (a macron bar over each O), on charcoal; at 32 px and below, and as the dashboard's tab icon, it is the Fuuz mark alone.

### Installing, updating and removing simulators
One release of the suite carries every simulator: a listing, `sims.json` (`sims/install/build-sims.mjs`), and one
archive per simulator (compiled JavaScript with its production `node_modules`, one top folder `<id>/`). All
simulators › **Install and update** reads the listing (`src/release.mjs`) and shows each simulator's title, version,
ports, what it needs, its Fuuz package and size, with **Install**, **Update to x.y.z** (the listing's version is
newer than the installed `install/release.json`, or there is none), **Update** (same version, but a newer release whose
files differ: `content`, a hash of the simulator's files) and **Remove**; each simulator's page has the same,
plus **Remove with its data**.

- **Where from**: Settings › Simulator release, else `SIMS_RELEASE_REPO`, else
  `Fuuz-Deployment/factory-simulation-suite`: `owner/name` reads
  `https://github.com/owner/name/releases/latest/download/sims.json`, `owner/name@1.2.0` pins
  `.../releases/download/v1.2.0/sims.json`; also an https URL of a `sims.json`, or a folder (or `sims.json`) on this
  computer with the archives next to it. Archives come from each entry's `url`, else next to the listing.
- **Install**: download, check the size and sha256 against the listing (a mismatch stops it, nothing changes), unpack
  into `<data>/sims/<id>.tmp-<pid>` (Node only, no `tar` needed; entries outside the folder are refused), check its
  `install/sim.json` id, then move it to `<data>/sims/<id>`.
- **Update**: as install, then stop the simulator (if fuuz-sim runs it; one started elsewhere must be stopped first),
  move the old folder aside (`<id>.old-<pid>`), move the new one in, delete the old one, and start it again if it was
  running. Other folders in `<data>/sims` with the same simulator (a release from before the suite, `factory-sim-*`)
  go the same way, so there is only ever one copy. Its data (`<data>/sim-data/<id>`) stays.
- **Remove**: stop it and delete its folder in `<data>/sims`; `sim-data/<id>` stays unless **Remove with its data**.
  Simulators in a `--sims-dir` or a suite checkout are never deleted.
- **Start**: as before, `fuuz-sim <start>` (the release's `dist/main.js`) in the folder with `sim.json`'s env,
  `UI_PORT` and `STATE_FILE`, on fuuz-sim's own Node 22 (so `node:sqlite` for sap-ecc).
- **What it needs**: a simulator with `needs: ["broker"]` shows "Needs the shared MQTT broker" until port 1883
  answers, with the `docker compose -p fuuz-sims-broker -f broker.compose.yml up -d` command; one whose env binds an
  address this computer does not have (198.18.0.x) shows the command to add it for this OS (as
  `sims/install/README.md`).
- **Its Fuuz package URL** is `https://raw.githubusercontent.com/<owner>/<repo>/main/<repository.directory>/<package>@<version>.fuuz`
  (the default base is now `…/{owner}/{repo}/{ref}/{dir}`): the simulator's own folder, `sims/apps/<id>/`, the
  only place the suite keeps its current `.fuuz`. A HEAD request checks it; the page says when it is not there yet.
- With a suite checkout (`--suite`), its simulators run from it and the release's are not installed over them.

### Simulators from a suite checkout
The simulators are moving into this repository (`sims/apps/<id>`, npm workspaces in `sims/`, the
shared engine in `sims/core`, the config UI in `sims/ui`). Given a checkout (`--suite <folder>`,
`FUUZ_SIM_SUITE`, or Settings › Suite checkout; the checkout or its `sims` folder), each simulator in
`sims/apps` (not `_template`) runs from there in place of its installed release, which the page
names as not used; every other simulator still runs from its release. Without a checkout nothing
changes. The first start runs, in `sims/`, `npm ci` (when `node_modules/.package-lock.json` is
missing or older than `package-lock.json`) and `npm run build:ui` (when `ui/dist/index.html` is
missing), shown as "Preparing", logged to the simulator's log, once at a time; then the app's
`package.json` start script (`node src/main.ts`, run by fuuz-sim's own Node 22.19, which strips the
types) with `install/sim.json`'s environment, as for a release. It needs Node.js and npm on the
computer (a developer checkout has them); without npm the start fails and says so.

Checked against a checkout of `wt/sims-batch1` (#109) on the home pc, with the releases installed:
the four simulators there (opcua-mes, opcua-aerospace, openprotocol-torque, sap-odata-mock) were
listed from the checkout, the other 21 from their releases; starting opcua-mes ran npm ci and the UI
build and started it in 40 s (its UI and `/api/fuuz/status` answered); openprotocol-torque then
started at once.

### Scenarios
Simulators › **Scenarios** (`#/scenarios`) has ready-made demos that drive the simulators running here, so a
dashboard in Fuuz has something to show. They use only what the simulators already expose: the control API every
suite simulator has (`sims/core/API.md`: faults, tag writes, run / stop, the model state, alarms, its own scenarios),
the plant engine's control API (`scenarios/inject`, `scenarios/clear`), and Kōjō's own start and stop
(`src/scenarios.mjs`).

| Built in | What happens | Needs |
|---|---|---|
| Line stop and recovery | comm loss on the S7-1516 for 2 min, then restored | s7-siemens |
| Quality drift | the pasteurizer's hold tube temperature drifts down 0.3 °C/min for 10 min (the FDV diverts), skim fat creeps up; then both recover | opcua-food-plant |
| Shift change | the S7-1516 line speed setpoint ramps 120 → 40 in 1 min, runs slow 3 min, ramps back over 3 min | s7-siemens |
| Power outage | power off on the food plant, both S7 PLCs, the energy meter and the drive; back at 60, 90 and 120 s | opcua-food-plant, s7-siemens, modbus-energy |
| Pasteurizer divert | the food plant's own `pasteurizer-divert` scenario | opcua-food-plant |
| Plant engine: a machine failure | the first failure mode not active starts developing (held), cleared after 3 min | the plant engine |

- **The page**: each scenario with what it does, its steps, how long it takes and the simulators it needs (green
  running, amber stopped, red not installed; Run is greyed out until all run). A running scenario shows a bar that
  fills as it goes with a mark per step, and **Stop and restore**. **Runs** has the last 20 runs: every step's
  status and result, what was restored, and the log. **Import** takes a JSON file or pasted JSON, checked before it
  is saved (errors say where); every row has **Export**; your own can be removed.
- **A scenario** is a JSON file: `{ id, name, description?, restore?: true, steps: [{ at, sim, instance?, action,
  label?, … }] }`. `at` is seconds from the start (fractions allowed); `sim` the simulator id; `instance` one PLC of
  a simulator that runs several (`INSTANCES`, e.g. `s7-1215c`; its API is on `<ID>_UI_PORT`). Actions: `fault`
  (`fault: { target: "device" | <tag id>, type, params?, durationS? }`, the core's device and tag fault types),
  `clearFaults` (the faults this run started there), `write` (`tag`, `value`), `ramp` (`tag`, `to`, `from?`,
  `overS`, `everyS?`), `run`, `stop`, `state` (`state`, `hold?`), `releaseState`, `alarm` / `clearAlarm` (`id`),
  `simScenario` / `stopSimScenario` (`id`), `startSim` / `stopSim`, and for the plant engine `inject` (`machine?`,
  `failureMode?`, `startP?`, `hold?`) and `clear`; `note` writes to the log. The check is `validateScenario`
  (hand-written, like the rest of `binary/`, which has no schema library).
- **Restore**: every change a run makes is kept with its undo. **Stop**, or the end of the run (unless
  `"restore": false`), undoes what is still in effect, newest first: its faults cleared (only its own), tags written
  back to their value before the run, run / stop and held states put back, alarms cleared, a simulator's own
  scenario stopped, simulators it started stopped (and ones it stopped started), engine failures cleared. Quit stops
  every running scenario first.
- Built-in scenarios are `src/scenarios/*.json`, in the executable; yours are `<data>/scenarios/<id>.json` (a
  built-in id cannot be reused). Scenario runs are kept in memory; each line also goes to fuuz-sim's log.
- **API**: `GET /api/hub/scenarios` (with each one's needs and readiness, the runs, the action reference),
  `GET /api/hub/scenarios/<id>` (`?download=1` as a file), `POST /api/hub/scenarios` (import: the scenario, or
  `{ scenario, replace }`), `POST /api/hub/scenarios/<id>/run` (`{ force }` runs one whose simulators are missing),
  `…/stop`, `…/delete`, `GET /api/hub/scenario-runs[/<runId>]`.
- **MCP** (`src/scenario-tools.mjs`): `list_scenarios`, `run_scenario`, `scenario_runs`, `stop_scenario` and
  `save_scenario`, through the running Kōjō like the Fuuz tools.

### Ports below 1024: S7comm 102 on Linux and macOS
The Siemens S7 simulator's 1516 PLC speaks S7comm on TCP 102 (`S7_1516_PROTOCOL_PORT` in its `install/sim.json`).
Linux lets only privileged programs listen below 1024; the simulator then exits with `listen EACCES`. macOS has
allowed it since 10.14; Windows always does. On Linux and macOS, Kōjō tries the port (a listen and close, cached
30 s) while the simulator is stopped, and again before it starts it: refused, the start stops with a 409 that says
so, and the simulator's card and Overview show the fixes (also after a start that failed with `EACCES` in its log):

1. `sudo setcap 'cap_net_bind_service=+ep' <the fuuz-sim executable>` (Linux): the simulators run on the same
   executable, so they get the right too. A new file (an update) loses it.
2. `sudo sysctl -w net.ipv4.ip_unprivileged_port_start=102`, kept with
   `echo 'net.ipv4.ip_unprivileged_port_start=102' | sudo tee /etc/sysctl.d/60-fuuz-kojo.conf`.
3. **Move the port**: the Overview's *Move port 102 to* (default 10102), or `POST /api/hub/sims/<id>/ports`
   `{ "map": { "102": 10102 } }` (`{ "map": null }` puts it back). It is kept in `<data>/hub.json` `simPorts`; at
   start every `*_PORT` variable of the simulator's env with that value, and its ports, take the new one. Its
   `install/sim.json` is not changed, and its Fuuz package is unaffected: the package reads the PLCs over OPC UA
   (4941, 4942). Only S7comm clients (the gateway's S7 connection) use `host.docker.internal:10102`. Any port of
   any simulator can be moved this way (two copies of the suite on one computer, a port another program holds).

Help › Port 102 on Linux says the same for users.

### Help and the setup wizard
Help pages are inside the app; none link out to a knowledge base. The setup wizard (from the banner on
All simulators until it is finished, and from Help) takes the user from a tenant to live data in
Fuuz, and keeps its place in `<data>/hub.json` `setup`:
1. **Tenant**: pick or add one (the tenant profiles below).
2. **Gateway**: download the compose file (served by the app at `/api/hub/gateway/docker-compose.yml`,
   so it works offline, and linked on GitHub: `sims/gateway/install/docker-compose.yml`), create the
   `plant-floor` network, `docker compose -p fuuz-sims-gateway -f docker-compose.yml up -d`, each with
   a copy button. Checks: Docker installed, running, the network, the gateway container (and its
   health), each failure with what to do.
3. **Pair**: http://localhost:5990, Fuuz email, password and domain, the tenant, Create/Log in user;
   it pairs as `sims-gateway`. Checks the gateway page answers; the pairing itself is confirmed by the
   user.
4. **Start a simulator** (the OPC UA Food Plant first): checks it runs, its port clashes, its tenant.
5. **Its Fuuz package** by URL (`install/sim.json` `fuuz.package` / `packageVersion`), with the
   Manual Installation link in the simulator's tenant. Checked when the tenant has an API key.
6. **The Plant Simulators role** (confirmed by the user).
7. **Restart the gateway**: done when the container started after the package was installed.
8. **Data streaming**: polls the simulator's `GET /api/fuuz/status` (`{ gateway, clients }`, through
   `/api/hub/sims/<id>/fuuz-status`) every 3 s; with the gateway connected it shows "Data is streaming"
   and the link to the simulator's dashboard in its tenant. Each simulator with a package now starts
   with `FUUZ_GATEWAY_NAME=sims-gateway`, `FUUZ_GATEWAY_URL` and `FUUZ_GATEWAY_PROBE`
   (`http://127.0.0.1:5990`), which turn on that endpoint and the simulator's own Connect to Fuuz guide.

"Streaming" means the gateway holds a connection to the simulator; which tenant it sends to is the
one it was paired with (step 3), which the wizard cannot read.

### Fuuz tenants
Several Fuuz tenants can be connected, for app tenants tested side by side. Each is a profile: name,
URL (the host, e.g. `build.mfgx.fuuz.app`), API key, optional gateway name and API URL; added,
edited and removed on the Tenants page. One is active: the tenant box at the top of the menu shows it
and switches it, and the choice is kept. Each simulator follows the active tenant unless it is given
its own (its Fuuz package tab, or the `set_simulator_tenant` MCP tool) because its gateway is in
another tenant. A simulator's Fuuz tab, dashboard link, install URL and package state use its own
tenant; the Packages page shows the active tenant; All simulators shows each simulator's tenant and
can show only the active tenant's. Profiles are in `<data>/hub.json` (`tenants`, `activeTenant`,
`simTenants`); the single tenant of before (`tenantHost`, `<data>/fuuz-api-key`) becomes the first
profile the first time it is read. Removing a tenant removes its key; its simulators go back to the
active one.

### Each simulator's Fuuz package
From the simulator's `install/sim.json` `fuuz` block (`package`, `packageVersion`, `dashboardRoute`):
- **Open dashboard**: `https://<tenant>/<dashboardRoute>` in the simulator's tenant (for example
  `build.mfgx.fuuz.app`).
- **Copy install URL**, and the how-to under the table: in Fuuz, Package Management > Fuuz Packages >
  Manual Installation > Install From URL, paste, leave Standalone unticked, install. "Open Package
  Management" goes to `https://<tenant>/system/configuration/installedPackages?component=ManualInstallation`.
  The URL is `<base><file>`, the file `<package>@<version>.fuuz` with every reserved character
  escaped (space %20, ( %28, ) %29, + %2B, @ %40). The default base is
  `https://raw.githubusercontent.com/{owner}/{repo}/{ref}/`, where `{owner}/{repo}` is the simulator's
  GitHub repository (`package.json` `repository`, else `Fuuz-Deployment/<folder>`) and `{ref}` is
  `main`. Settings can point the base elsewhere (the Fuuz-Marketplace repository later). fuuz-sim
  checks each URL with a HEAD request (remembered for 10 minutes) and says when the file is not there
  yet: on the home pc the suite's local copies are one version ahead of what their `main` has.
- **Installed state** in the tenant, with an API key: Not installed, Installed X.Y.Z, Update
  available (installed older than the simulator's `packageVersion`), Installing (stage), or Failed
  with the error log's message. One query per tenant per minute (`src/fuuz.mjs` `PACKAGES_QUERY`, checked
  against a tenant's schema) to `https://api.<tenant>/application` reads `installedPackage` with its
  `currentInstallation` and its latest `packageInstallations` entry and that entry's error / fatal
  logs. The latest installation decides: a package that is installed but whose last install errored
  (`packageInstallationStageId: errored`, as with the shared-flow version clashes) shows as Failed,
  with the version still installed. `InstalledPackage.version` stays at the first install's version,
  so the version shown is `currentInstallation.version`. Without a key: "Unknown: tenant has no API key".
- **Each tenant's API key** goes to `<data>/fuuz-api-keys/<tenant id>`, readable by this user only (mode 0600; on Windows
  the user's own `%LOCALAPPDATA%`). It is sent only as the Bearer header to the tenant's API, never
  logged, and never sent back to the page (the page only learns that one is saved; it can replace or
  remove it). Errors never include it. Changing the tenant's API address removes the key: enter it again.

A simulator is a folder as its release unpacks: `install/sim.json` (schema v2, factory-sim-sdk
`sdk/sim.schema.json`), `package.json` and `node_modules`. fuuz-sim looks in `<data>/sims/<folder>`
and in each `--sims-dir <folder>` (or `FUUZ_SIM_SIMS_DIRS`, separated like PATH); links and
junctions count. Start does what `sims/tools/sims-e2e.mjs` does: `node <start script>` in the folder
with sim.json's `env`, `UI_PORT`, `STATE_FILE=<data>/sim-data/<id>/config.json` and the `FUUZ_*`
variables from its `fuuz` block; output goes to `<data>/sim-data/<id>/sim.log`. The Node is the
executable itself (`fuuz-sim <file.mjs>` runs a script, and so do the processes a simulator forks),
so the computer needs no Node. API: `GET /api/hub/info`, `GET /api/hub/sims` (`?tenant=<id>` for one
tenant's view), `GET /api/hub/tenants` (with each one's state; `?refresh=1` reads them now),
`GET /api/hub/fuuz`, `GET /api/hub/mcp`, `GET /api/hub/log`, `GET /api/hub/sims/<id>/log`,
`POST /api/hub/sims/<id>/start|stop`, `POST /api/hub/sims/<id>/tenant` (`{tenant}`, null to follow
the active one), `POST /api/hub/tenants` (add, or edit with `id`; `apiKey`, `removeApiKey`),
`POST /api/hub/tenants/<id>/activate|delete`, `POST /api/hub/settings` (`packageBase`),
`POST /api/hub/sims/<id>/ports` (`{ map }`, ports moved), the scenario calls (Scenarios above),
`POST /api/hub/quit`. The dashboard (4880) and the control API (4851) listen on
127.0.0.1 and ::1 only, answer only a `localhost` Host, and take changes only from their own page (Origin). OPC UA and
the simulators' own ports stay reachable from the network, for the Fuuz gateway.

**Shortcuts.** The first start makes them (not with `--no-shortcuts` or `FUUZ_SIM_NO_SHORTCUTS=1`);
`fuuz-sim install-shortcuts` makes or refreshes them and `fuuz-sim uninstall-shortcuts` removes
them. They are all in the user's own folders: no sudo or admin. Installing again changes only what
differs. `<data>/shortcuts.json` records them: a later start remakes them only when the executable
moved, and never after an uninstall; an install removes the ones an earlier name made.

| OS | What | Clicking it |
|---|---|---|
| macOS | `~/Applications/Fuuz Kōjō.app` (Finder > Applications, Launchpad, Spotlight); `--desktop` adds a Desktop alias | A stay-open AppleScript app (compiled with `osacompile`, bundle id `com.fuuz.kojo`, ad hoc signed, our icon). It starts fuuz-sim and stays in the Dock while it runs; every click opens the home page; Quit stops fuuz-sim. If fuuz-sim was already running (from a terminal), it opens the page and quits. |
| Windows | Start Menu `Fuuz Kōjō.lnk` and Desktop `Fuuz Kōjō.lnk` (`--no-desktop` skips it; OneDrive Desktops are found) | Runs `fuuz-sim open`, minimised: it opens the home page, or first starts fuuz-sim in a console window of its own (its log; closing it stops fuuz-sim). |
| Linux | `~/.local/share/applications/fuuz-kojo.desktop` (Name=Fuuz Kōjō); `--desktop` adds `~/Desktop/fuuz-kojo.desktop` | Runs `fuuz-sim open`; fuuz-sim runs detached and logs to `<data>/fuuz-sim.log`. |

Why macOS needs the applet: macOS ends whatever an app leaves running when the app exits (a launchd
job it registers too), and a second click on an app that is still running only brings it forward.
A shell-script app can do neither, so the app has to stay and handle "reopen".

## The MCP server: instructions and skills, by the spec
`fuuz-sim mcp` (`cli/src/mcp.mjs`) follows the MCP specification at modelcontextprotocol.io and
gives the assistant its instructions and the plant authoring skill through the spec's own mechanisms:
- **Both protocol eras.** 2025-11-25 (and older) clients use `initialize`
  ([Lifecycle, Initialization](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)):
  the result carries `instructions` and `serverInfo` (name, title "Fuuz Kōjō", version, description).
  2026-07-28 clients send `server/discover` and the protocol version in each request's `_meta`
  ([2026-07-28 lifecycle](https://modelcontextprotocol.io/specification/2026-07-28/basic/lifecycle));
  the result has `supportedVersions`, `capabilities`, `instructions` and the server info in `_meta`,
  results carry `resultType`, and lists and reads carry `ttlMs` / `cacheScope` (caching). An
  unsupported version gets -32602 with the supported ones.
- **Skills extension** `io.modelcontextprotocol/skills`
  ([Skills extension overview](https://modelcontextprotocol.io/extensions/skills/overview), SEP-2640,
  spec in modelcontextprotocol/ext-skills): declared in `capabilities.extensions`; `skills/list` and
  `skills/get` return each skill's `uri`, `frontmatter` and its files with `sha256` digests and sizes.
- **Resources** ([Server, Resources](https://modelcontextprotocol.io/specification/2025-11-25/server/resources)):
  each skill file is a resource, `skill://plant-sim-authoring/SKILL.md`, in `resources/list` and
  `resources/read` (not found: -32002 in 2025-11-25, -32602 in 2026-07-28).
- **Prompts** ([Server, Prompts](https://modelcontextprotocol.io/specification/2025-11-25/server/prompts)):
  each skill is also a prompt, for clients without the extension.
- **Scenario tools** (`src/scenario-tools.mjs`): `list_scenarios`, `run_scenario`, `scenario_runs`,
  `stop_scenario`, `save_scenario` (Scenarios above).
- **Fuuz tools** (`src/fuuz-tools.mjs`), added by fuuz-sim to the plant tools: `list_tenants`,
  `fuuz_packages` (each simulator's package state, dashboard link and install URL in a tenant, by id
  or name, default the active one) and `set_simulator_tenant`. They ask the running Fuuz Kōjō
  (`--hub-port`, default 4880), which holds the profiles and keys, so no API key reaches the
  assistant.
- The `instructions` tell the assistant to read the skill first. The skills come from the repo's
  `.claude/skills/`; the build copies them into the executable.
- `cli/test/mcp.test.mjs` runs `initialize` and `server/discover` and checks the instructions, the
  skill listing, reads and errors; `test/smoke.mjs` does it through the executable.

### Checked: help and the setup wizard (2026-12-20)
- `test/hub.test.mjs`: the gateway checks (Docker missing, stopped, running; network; container and
  health; the gateway page), the cached check, a simulator's Fuuz status (polling, not polling, no
  gateway), the wizard's progress kept and checked, local-only, the compose download, the status
  proxy, the new simulator variables. Windows and macOS.
- `test/smoke.mjs` through the Windows executable: the compose file served from the executable, the
  setup checks (they found the home pc's running, healthy `sims-gateway`).
- In the browser on the home pc: steps 1 and 2 passed on their own checks; step 3 found the gateway
  page; step 4 started the Food Plant; step 8 showed "Data is streaming" within seconds (the home
  pc's gateway, already paired, polled it: 1 connection). The Food Plant was stopped after.

### Checked: Fuuz tenants (2026-12-20)
- `test/hub.test.mjs`: profiles (ids, checks, edit keeps the key, removing one removes its key and
  frees its simulators), the active tenant kept, a simulator's own tenant, the migration of the single
  tenant and its key file (mode 0600), one key file per tenant, `/api/hub/sims` reading every tenant in
  play with links to each simulator's own tenant, switching, local-only changes on every new call, and
  the three MCP tools against a fake hub. Windows 12 pass (2 POSIX skipped), macOS 14 pass, `cli` 25.
- `test/smoke.mjs` through the Windows executable: two tenants added on the hub API, listed and read
  through `fuuz-sim mcp` (27 tools). SMOKE OK.
- In the browser on the home pc (a scratch data folder seeded with the real `hub.json`): the old
  tenant became the first profile; a second added on the page and one through the API; the switcher;
  the distillery moved to the second tenant (its dashboard link and Package Management link follow);
  the Packages page in the active tenant; the filter (24 of 25).

### Checked (2026-12-20)
- `npm test` (`test/shortcuts.test.mjs`, `test/hub.test.mjs`): the shortcut files for each OS with
  the paths passed in, install twice / first start / uninstall in a scratch folder, an app or a
  Desktop entry that is not ours left alone, renamed shortcuts removed, the icons' formats, finding
  simulators (folders, junctions, broken ones), start command and environment, port clashes,
  start / list / stop of a real Node process, the settings' checks, install URL escaping and bases,
  package states (installed but last install errored is Failed; update available), the key file's
  mode and that no answer or error contains the key, local-only changes, the URL check.
  Windows: 19 pass (4 POSIX or macOS-only skipped). macOS: 23 pass, including a real `osacompile`
  build. `cli` tests on Windows: 24 pass.
- `test/smoke.mjs` on Windows: the home page (title, wordmark), the console at `/console`, the hub
  API (logs, MCP page data), the MCP setup, and through the executable `initialize` (title, instructions), `skills/list`
  and the skill's text.
- Windows (home pc): `Fuuz Kōjō.lnk` in the Start Menu and on the Desktop replaced the earlier
  shortcuts; the page listed the 25 suite simulators with dashboard links and install URLs. Earlier
  (same day): a Start Menu click started fuuz-sim in its own window in 3 to 5 s, a second click made
  no second fuuz-sim, and a food plant copy started from the page on fuuz-sim's Node and stopped clean.
- macOS (Mac Studio): `Fuuz Kōjō.app` (`com.fuuz.kojo`) replaced the earlier app; a click starts
  fuuz-sim and the page in about 1 s; Quit from the app or the page stops both.
- Package state against a tenant with a key was not checked end to end here (no key on this
  machine); the query was validated against a tenant's schema and the states are unit-tested.

### Not done yet
- **Scenarios across simulators** are on the Scenarios page (above). A step can start one of a simulator's own
  scenarios by id, but the page does not list them: each simulator's own page (Live data) does.
- **Darwin x64 and Linux arm64** are built and started (`--version`, `types --json`) only in CI; the full
  `test/smoke.mjs` has not run on them.
- **Marketplace latest version.** "Update available" compares with the simulator's own
  `packageVersion`; checking the marketplace's latest waits for the packages to be listed there.
- **The OS keychain.** The API key is in a user-only file, not the macOS Keychain or Windows
  Credential Manager.
- **The data folder** is still `FuuzSim` / `fuuz-sim` (the command's name), not Kōjō.
- **The shared services** a simulator `needs` (the MQTT broker), and the EtherNet/IP simulators'
  loopback addresses (198.18.0.31/.32/.92): the page checks them and gives the commands, but does
  not run them (Docker, administrator).
- **Ports.** The engine's ports come only from flags, which the shortcuts do not pass; the 4850 clash
  with the coil-line simulator stays until one of them moves.
- **The console has no link back** to the home page (it is the `ui/` app the Docker stack also
  serves); the browser's Back button or http://localhost:4880 does it.

### Checked: scenarios, port 102, build targets (2026-12-20)
- `test/scenarios.test.mjs`: the scenario check (every built-in passes; mistakes say where), needs and readiness
  (instances, the engine, a scenario that starts its simulator), the store (import, built-in ids kept, replace,
  export that imports again, a broken file listed, remove), runs against a fake simulator control API (steps on
  time, a ramp, a clear step that clears only its own faults, a failed step that does not stop the run, the restore
  at the end), stop (restore, skipped steps, two instances on their own ports, a simulator's own scenario, the
  engine's inject and clear), refused and forced runs, the hub API (only from this computer), the MCP tools, ports
  moved (env, ports, the API, back again), the port-below-1024 fix and refused start (with an injected check), and
  a real `EACCES` on port 102 as an unprivileged Linux user. Windows: 36 pass, 6 skipped (POSIX, macOS, Linux
  only). WSL Ubuntu as root: 40 pass, 2 skipped; `scenarios.test.mjs` as uid 65534: 9 of 9, port 102 refused.
- `test/smoke.mjs` (now also: the six built-in scenarios in the executable, `engine-failure` run on the live
  engine through MCP, then stopped and restored): SMOKE OK with the Windows executable and with the linux-x64 one
  under WSL.
- Real simulators (home pc, a scratch data folder, Kōjō on 24880): the food plant, the S7 PLCs and the energy
  meters, from their installed releases, all moved to free ports through `POST /api/hub/sims/<id>/ports`, S7comm
  102 → 10102 (it listened there). Power outage: all five devices powered off (ports closed), the food plant back
  at 60 s, Stop at 75 s restored the other four. Shift change: SpeedSP ramped 120 → 100 in 16 s, Stop wrote 120
  back. An imported scenario (a tag offset, a write on the drive instance, the food plant's own `cooler-door`) ran
  to its end and restored itself. In the browser: the list, a run's timeline and Stop, Runs with steps and log,
  Import (a bad one refused, a good one listed, then removed), the S7 Overview with its moved ports.
- Builds: win-x64 on Windows; linux-x64 and linux-arm64 (cross) under WSL. darwin-arm64 and darwin-x64 not built
  here (they need a Mac; this work ran on the pc only).

## Cloud tunnel (phase 1)
A Fuuz **cloud** connector (an HTTP connection with a Bearer Token field) can read the HTTP simulators running in
Kōjō without a Fuuz gateway, through a tunnel. Phase 1 is the Kōjō side: exposure, keys, the listener, the
allowlist and a pluggable tunnel provider. The Fuuz tunnel service that hands out hostnames and connector tokens
is phase 2.

```
Fuuz ──https──▶ <random>.sims.fuuz.app ──cloudflared──▶ 127.0.0.1:4895 (Kōjō's tunnel listener) ──▶ 127.0.0.1:<simulator port>
                                        Authorization: Bearer kojo_<install id>_<key>
```

### Setting it up: Cloud › Get started
The Cloud page opens on **Get started**, a checklist of five steps that tick themselves from live state. A step
that is done folds to one line; a step that is not says what to do next. Ways in: **Use from Fuuz cloud** on every
simulator's page (opens `#/cloud/start?sim=<id>` with that simulator picked), a line on the home page, and
"No gateway? Use the cloud connector" on the setup wizard's last step.

1. **Tunnel.** The Fuuz tunnel service that will hand out a hostname and a connector token does not exist yet.
   Until it does, bring your own: in Cloudflare (a zone you own) Zero Trust › Networks › Tunnels › Create a
   tunnel, copy its token, give it a public hostname (e.g. `kojo.example.com`) with the service
   `http://127.0.0.1:4895`; download cloudflared; on Cloud › Tunnel choose cloudflared and give its path, the token
   and the hostname. **Local only** works for trying the steps (`http://127.0.0.1:4895`), but Fuuz cloud cannot
   reach it; the step says so and shows as done with a caveat.
2. **Expose a simulator**: pick one and switch on Expose to Fuuz cloud, right there.
3. **Generate a key**: label (the active tenant's name), scope (that simulator), access, expiry. The key is shown
   once, with each face's real base URL and a copy button, and stays in the page (not stored) for step 5.
4. **Create the Fuuz connection**: the exact values with copy buttons. Connector **HTTP**; base URL
   `https://<hostname>/s/<simulator>/<face>/` per face (e.g.
   `https://kojo.example.com/s/mtconnect-cnc/mtconnect-fanuc-lathe/`); a connection name (`kojo-<simulator>-<face>`);
   authentication **Bearer Token** with the key (Fuuz sends `Authorization: Bearer kojo_...`); and an example path
   per face, its first useful allowed GET (`current` for MTConnect, `api/tags` for the control API). In a data flow
   the HTTP node takes the connection, method get and the path. MTConnect answers XML as a string: add an
   xmlToJson node.
5. **Test**: **Test through the tunnel** has Kōjō call `<base>/s/<simulator>/<face>/<example path>` itself with
   the key the page still holds (after a reload it asks you to paste it, and does not keep it), and shows the
   status, time, the first 300 characters and what they mean. Then "Waiting for the first request from Fuuz…"
   turns green when the request log shows an accepted request with that key that is not Kōjō's own test.

Reading the answers (the test explains them, and Help › Cloud connector lists them):
- **200**: it works.
- **401**: Kōjō refused the key (wrong, malformed, revoked, expired, not scoped to the simulator); the request log
  says which, as it does for "simulator not exposed".
- **404 "... is not an allowed route"**: the key works, but the path is not one Kōjō forwards (often the
  connection's base URL is another face's, such as `api/` instead of the MTConnect machine). The answer lists the
  base URLs that work.
- **403 "Just a moment..."**: Cloudflare bot protection. With **Bot Fight Mode** on in the tunnel's zone, Fuuz's
  calls (from AWS, user agent axios) get a challenge page and never reach Kōjō. Turn it off (Security › Bots).
  With the future Fuuz tunnel service, Fuuz runs the zone.
- **403 "you have been blocked"**: a Cloudflare edge rule (WAF), often for a request with no Authorization header.
- **No answer in 10 s, 530 or error 1033**: the tunnel is down; check cloudflared and `cloud/cloudflared.log`.
- **502 "the simulator is not running"**: the tunnel and key work; start the simulator.

- **Nothing is exposed by default.** Cloud › Simulators has an "Expose to Fuuz cloud" switch per simulator; there
  is no "expose all". Exposure ends when the switch goes off. "Keep after quit" (pinned) is on by default: the
  exposure survives a quit, a crash or a reboot, and when Kōjō starts again the tunnel comes back and Kōjō starts
  that simulator, so the Fuuz connection keeps working. Untick it to end the exposure on quit. A simulator whose `install/sim.json` says
  `"realDevice": true` or `"cloud": { "expose": false }`, or that is set up against something real (the historian
  with `HISTORIAN_URL`), is refused. No simulator in the suite has such a flag today.
- **Its own listener** (`src/cloud.mjs`): a separate HTTP server on 127.0.0.1, port 4895 (Cloud › Tunnel, or
  `--cloud-port`), running only while something is exposed. It is never the console port, so the console,
  settings, MCP, fault injection, run/stop, plant swap, upload and backfill are not reachable through it.
- **The allowlist** (`src/cloud-routes.mjs`, data): per simulator, its faces (an HTTP port from its sim.json env)
  and the routes allowed on each. A request is `/s/<simulator>/<face>/<path>`, for example
  `/s/sap-s4hana/odata/sap/opu/odata/sap/API_PRODUCT_SRV/A_Product`, `/s/mtconnect-cnc/mtconnect-fanuc-lathe/current`,
  `/s/opcua-food-plant/api/api/tags`. Only GET/HEAD reads: the control API's read side (tags, device, alarms,
  postings), OData (S/4HANA, the OData mock), MTConnect (`interval=` streaming refused), i3X (its POST queries
  too), the historian's status and read-only SQL, the AMR fleet REST, the data-centre's DCGM/Prometheus/Redfish/Slurm,
  the coil line's plant API reads, ZPL label reads, SAP ECC's object browser and RFC listing. Never: faults,
  scenarios, config, presets, log, clients, reset, import, upload, backfill, `/api/hub`, `/mcp`, `/ws`, dot
  segments or encoded slashes. Every simulator in `sims/apps` has an entry (a test checks the ports against each
  sim.json). **Writes** are a separate opt-in per simulator, limited to named fields (the control API's
  `POST /api/tags/<field>/write`), and need a read-write key.
- **Keys** (`src/cloud-keys.mjs`): `kojo_<install id>_<256 random bits, base64url>`, one per tenant connection,
  issued on Cloud › Keys with a label (the tenant), a scope (simulators; read or read-write) and an expiry
  (90 days by default). Kōjō stores only the SHA-256 (`<data>/cloud/keys.json`, mode 0600), shows the key once and
  never logs it. Rotate issues the new key first and keeps the old one working for 24 hours; Revoke stops it at
  once. The table shows created, expiry, last use and request count.
- **Every request** is checked: `Authorization: Bearer <key>`, a constant-time compare of its hash with every
  stored hash (no early exit, malformed keys too), not expired, revoked or retired, the simulator exposed and in
  the key's scope, the route on the allowlist. A request without a good key for that simulator gets
  `401 {"error":"unauthorized"}` and nothing more; the reason goes to the request log on this computer only. A good
  key on a route the allowlist does not forward gets 404, naming the route and listing the simulator's base URLs
  (so a connection with the wrong base URL says so in Fuuz). Failed attempts are logged (never the key) and
  limited to 10 a minute per source (then 429; a good key from the same source still works); 300 requests a minute per source and 600
  per simulator; bodies up to 64 KB (413); a 15 s response timeout (504); 10 s to send the request. The source
  is the caller's address, or cloudflared's `cf-connecting-ip` with the cloudflared provider.
- **Credentials of a simulator** (SAP's Basic users) go in `X-Sim-Authorization`, which is sent on as
  `Authorization`. The Kōjō key, cookies and every other header stay behind; `Set-Cookie` does not come back.
- **Tunnel providers** (`src/cloud-tunnel.mjs`): `local` (nothing leaves this computer: the listener at
  http://127.0.0.1:4895; the tests use it) and `cloudflared`: Kōjō runs the cloudflared binary at the path given
  in Cloud › Tunnel as `cloudflared tunnel --no-autoupdate run`, with the connector token in `TUNNEL_TOKEN`
  (cloudflared's variable for `--token`, so the token is not in the process list), restarts it with backoff
  (1, 2, 5, 10, 30 s) when it exits, and stops it with the last exposure and on quit. Without a binary or a
  token, the Tunnel tab says what is missing. Kōjō never downloads cloudflared or contacts Cloudflare.
- **Secrets**: binary/ has no OS keychain helper yet, so the connector token (`<data>/cloud/connector-token`) and
  this install's id and Ed25519 key pair (`<data>/cloud/install.json`, for the tunnel service in phase 2) are
  user-only files (0600), like the tenant API keys. Neither is ever sent to the page.
- **The tunnel test** (`POST /api/hub/cloud/test`, `{ key, sim, face, path? }`): the key must look like a Kōjō
  key, the simulator must be exposed, and the path (the face's example unless given) must be a GET the allowlist
  lets through, with no query. Kōjō calls only its configured base (`https://<hostname>` with cloudflared, the
  listener with Local only), never a URL from the page, does not follow redirects, and gives up after 10 s. The
  key is not logged, kept or returned. The request carries a per-run marker header, so the log tells Kōjō's own
  test from Fuuz.
- **The Cloud page** (FUUZ › Cloud, `#/cloud`): Get started (above), Simulators (the switches, each one's paths, keys, writable
  fields), Keys (issue, rotate, revoke), Tunnel (provider, cloudflared path, token, hostname, port, the listener's
  state), Request log. While anything is exposed a banner on every page and the status bar show what, the
  hostname and the request count. Help › Cloud connector follows the same five steps, with Troubleshooting and a
  short security note.
- API: `GET /api/hub/cloud`, `POST /api/hub/cloud/expose` (`{ sim, on, pinned, writes }`),
  `POST /api/hub/cloud/keys` (`{ label, sims, access, days }`; the answer is the only time the key is shown),
  `POST /api/hub/cloud/keys/<id>/revoke|rotate`, `POST /api/hub/cloud/settings`
  (`{ provider, cloudflaredPath, hostname, port, token, removeToken }`), `POST /api/hub/cloud/test`,
  `GET /api/hub/cloud/log`. Local-only, as the rest of `/api/hub`. `GET /api/hub/cloud` also gives `base` (where
  Fuuz calls) and each face's `example` path.

### Checked: the cloud tunnel (2026-12-20)
- `test/cloud.test.mjs` (Windows, home pc): keys (format, hash only, expiry, revoke, rotate with overlap, use
  counts), the constant-time compare over every key, the allowlist (every suite simulator; allowed and refused
  routes per simulator; console, MCP and hub unreachable; named-field writes), the listener on localhost with the
  local provider (200 with a key; 401 without, with a wrong key, a forbidden route, another simulator, revoked;
  headers not passed on; the key in no log), the 64 KB limit, failed-attempt and per-source limits, the response
  timeout, exposure ending on off and on quit unless pinned, the cloudflared provider with a fake cloudflared
  (token in `TUNNEL_TOKEN` not argv, restart after a crash, stop), and the hub API.
- `test/cloud-e2e.mjs`: the MTConnect CNC simulator from the suite started on free ports, exposed, read through
  the listener with a key (MTConnect `/current` and the control API: 200), then without a key, a wrong key,
  fault injection, config export, streaming, the console API and MCP (401), and after revoke (401).

### Checked: Get started (2026-12-21)
- `test/cloud-guide.test.mjs`: every face of every suite simulator has an example path the allowlist lets
  through; the steps for each state (nothing set up, cloudflared missing pieces or failed, a simulator picked or
  not exposable, keys in memory, older, revoked, expired, retired or of another scope, the connection, a test
  passed and waiting, failed, Kōjō's own test versus Fuuz); every status-code explanation; the test endpoint with a
  fake fetch (validation before any call, only the configured hostname, the bearer, no redirects, 10 s timeout,
  the key in no answer, log or file) and end to end through the real local listener and the hub API.
- Screenshots of Get started in each state, from the built exe on a temp home (Local only):
  `D:\dev\.wt\kojo-demo-scripts\cloud-guide\`.

### Phase 2 (not done)
- **The Fuuz tunnel service**: issues a hostname (`<random>.sims.fuuz.app`) and a cloudflared connector token per
  install (registered with the install's public key), sets the tunnel's ingress to `http://127.0.0.1:<cloud port>`,
  and revokes it. Kōjō then fetches the token and hostname instead of the user pasting them.
- **A Cloudflare account** (zone `sims.fuuz.app`, a tunnel per install or per tenant) behind that service.
- **The Fuuz package Cloud variants**: each simulator's package with an HTTP connection (base URL
  `https://<hostname>/s/<simulator>/<face>/`, Bearer Token) in place of the gateway connection.
- Reads that are POSTs today (SAP ECC RFC calls of read-only function modules, OData `$batch` of GETs), i3X
  writes by element, the OS keychain for the token and keys.

## How it is built
- `src/launcher.cjs` is the code inside the executable, a Node single executable application.
  1. On the first start of a version, it unpacks the one asset it carries, `runtime.pack`, to
     `<data>/runtime/<id>/`.
  2. It then loads `app.cjs` from there.

  Versions that share a data folder can run at the same time. Each process marks the version it runs
  in `<data>/runtime/in-use/<id>/<pid>`, and a start removes only the versions whose marks all belong
  to ended processes. Builds from before these marks leave none, so their folders are kept (about
  26 MB each; delete them by hand when that version is not running). Those older builds still delete
  every other version's folder when they first unpack.

  Loading from disk keeps every path the bundled code computes true. node-opcua finds its nodeset
  XML beside its own source, and the backfill worker and the DDL are found beside `sim/src`.
- `src/app.mjs` dispatches: no command or `serve` runs the sim and the dashboard (`src/hub.mjs`,
  `src/hub.html`); `open`, `install-shortcuts` and `uninstall-shortcuts` are `src/shortcuts.mjs`; a
  `.js`/`.mjs`/`.cjs` file as the first argument runs that script; `mcp` serves `cli/src/mcp.mjs`;
  `mcp-config` prints client setup; any `cli/src/cli.mjs` command runs that command. All of them
  read the catalogue as [the packed plants, `<data>/plants`] and write only to the second.
- Serving is `sim/src/main.mjs`'s start-up, plus a console server:
  - it serves the `ui/` build;
  - it hands `/api/sim/*` to the control API in-process;
  - it answers `/api/{qdb,collector,harness,netctl}` with 503, because those parts run only in the
    Docker stack.
- `build.mjs pack`:
  1. Bundles the app with esbuild. Every `import.meta.*` is rewritten to the same path inside the
     runtime folder.
  2. Bundles the backfill worker.
  3. Copies the data: the plants, hierarchy, schemas, DDL, console build, nodesets, and the
     `package.json` of packages that look themselves up.
  4. Gzips everything into `runtime.pack`.
- `build.mjs exe --target <os-arch>`:
  1. Makes the SEA blob with this Node (22.x).
  2. Injects it (postject) into the official Node binary of the same version for the target. For
     other targets, that binary is downloaded once into `.cache/` and checked against SHASUMS256.
  3. On macOS only, removes the code signature before injecting and ad-hoc signs after.

```bash
npm install                                   # esbuild, postject (build machine only)
node build.mjs                                # pack + exe for this machine -> dist/
node test/smoke.mjs                           # starts the exe twice and checks it
```

The app reports `0.0.0-dev` unless the pack is given a version: `node build.mjs pack --version 1.0.0-rc.2`. The
release workflow passes the release's version and stops if an executable reports another one.

macOS executables have to be built on a Mac because of codesign. `node build.mjs pack` runs anywhere.
Copy the `dist/` pack to the Mac and run `node build.mjs exe --target darwin-arm64` there with Node 22.

### Build targets
| Target | Built on | Node runtime inside | Checked |
|---|---|---|---|
| `win-x64` | Windows (or any OS: the official zip is downloaded) | node-v22 win-x64 | `npm test`, `test/smoke.mjs`, by hand on the home pc; CI starts it |
| `darwin-arm64` | a Mac (codesign) | node-v22 darwin-arm64 | `test/smoke.mjs` on the Mac Studio (spike); CI starts it |
| `darwin-x64` | a Mac, arm64 or Intel (codesign) | node-v22 darwin-x64, downloaded | CI only: started under Rosetta 2 on the arm64 runner |
| `linux-x64` | Linux (or any OS but macOS-only signing does not apply) | node-v22 linux-x64 | `npm test` and `test/smoke.mjs` under WSL (Ubuntu); CI starts it |
| `linux-arm64` | Linux x64 (cross) | node-v22 linux-arm64, downloaded | built under WSL (an aarch64 ELF, 126 MB); started only in CI, under QEMU |

A target other than the build machine's own takes the official Node binary of the same version as the Node running
the build (`nodejs.org/dist/<v>/node-<v>-<os>-<arch>.tar.gz`, `.zip` for Windows), downloaded once into `.cache/`
and checked against that release's `SHASUMS256.txt`. The release workflow
(`.github/workflows/sims-installer-release.yml`, job `app`) builds `win-x64` on Windows, `darwin-arm64` and
`darwin-x64` on macOS, `linux-x64` and `linux-arm64` on Ubuntu, then starts each one where the runner can:
`--version` and `types --json` (which unpacks the runtime and reads the plant catalogue), darwin-x64 with
`arch -x86_64`, linux-arm64 in an arm64 Debian container under QEMU (`docker/setup-qemu-action`). Nothing more runs on
those two: the full smoke test needs the real machines.

## Spike results (2026-12-18)
| | Windows x64 (home pc) | macOS arm64 (Mac Studio) |
|---|---|---|
| executable | 89 MB | 113 MB |
| runtime unpacked | 25.6 MB (192 files) | same |
| first start, ready | 2.4 s (unpack about 0.2 s) | 1.5 s |
| later starts | 1.0 s | 0.5 s |
| `test/smoke.mjs` | pass | pass, including the clean Ctrl+C stop |

The smoke test checks:
- the console page, the SPA fallback, and the 503 for the Docker-only APIs;
- all six plant types listed;
- a plant swap, and an OPC UA read of a live signal (Good);
- that the plant choice survives a restart.

In the browser, the console's Plant, Floor and live tabs work. The Historian says "QuestDB is not
reachable".

## Step 2: custom plants and the MCP server (2026-12-18)
`test/smoke.mjs` now also starts `fuuz-sim mcp` as a client would and, through MCP tools, creates a
plant in the home's plants folder, validates it, checks the running console lists it as custom,
starts it, injects a failure mode and reads the machine back. It then runs `fuuz-sim types --json`
and `fuuz-sim mcp-config`. Windows: pass (24 tools; executable 89 MB).

## What it does not do yet
- **Starting the sim from the assistant.** The live tools need fuuz-sim running; when it is not,
  they say so and the assistant asks the user to start it.
- **QuestDB and the historian, the collector, analytics and netctl.** They stay in the Docker stack.
- **The device simulators** (Logix, FANUC, S7, MTConnect, …). They live in their own repos on a
  different core, and each one needs porting in as a protocol module.
- **Signing.** Windows gets a SmartScreen warning, and macOS quarantines a downloaded executable
  that is only ad-hoc signed. Shipping needs an Authenticode certificate, plus an Apple Developer ID
  with notarization.
- **Linux** x64: built and smoke-tested under WSL (Ubuntu, below). Not yet on a real Linux desktop (shortcuts,
  `xdg-open`).

## The gateway
The Fuuz Gateway also ships as a Windows application or service (Fuuz help, "Gateway Deployment &
Architecture"). On Windows, this executable plus the native gateway needs no Docker at all. On macOS
and Linux, the gateway is the Docker container (`sims-gateway`) as today. The other choice there is
pointing a gateway that already runs elsewhere at this machine's OPC UA endpoint.

### Windows Firewall
On Windows, the gateway's reads reach Kōjō inbound over the WSL / Docker virtual switch, so
`fuuz-sim.exe` needs an inbound Allow rule. Windows asks on first run: choose Allow (Private
networks). Started without a desktop (over ssh, or as a service), there is no prompt and the reads
are dropped silently. Add the rule yourself in that case, naming the exe's real path (a folder on a
mounted volume, such as a drive mounted into a folder, does not match):

```powershell
New-NetFirewallRule -DisplayName "Fuuz Kojo" -Direction Inbound -Action Allow -Program "C:\Path\To\fuuz-sim.exe" -Profile Private
```

On macOS, if the firewall is on, allow incoming connections for `fuuz-sim` when asked.
