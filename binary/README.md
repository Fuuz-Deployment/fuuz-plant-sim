# fuuz-sim as one executable (spike)

One file per OS that runs the engine, OPC UA, the control API and the console, with the plant
catalogue inside. No Node, Docker or npm on the customer's computer.

```
fuuz-sim                       # opens the dashboard; pick a plant from there
fuuz-sim open                  # the dashboard, starting fuuz-sim when it is not running
fuuz-sim install-shortcuts     # the Fuuz Sim app shortcut (made on the first start anyway)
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

## The dashboard and the Fuuz Sim shortcut
The dashboard at http://localhost:4880 is the one place to start from. It shows:
- **The plant engine**: running or not, its plant, OPC UA endpoint and control API, and links into
  the console. When its ports are taken (4850 is also the coil-line simulator's), the dashboard
  still comes up and says which port, instead of fuuz-sim failing to start.
- **The Factory Simulation Suite simulators installed on this computer**: name, Running / Stopped,
  the link to its own UI (`install/sim.json` `ui`), and its Fuuz dashboard route
  (`fuuz.dashboardRoute`; with the Fuuz app URL saved on the page, a link). Start and Stop run
  the ones fuuz-sim manages. One that runs already (started by the e2e test or a terminal) shows as
  "Running (not started here)", without Stop. Ports that two simulators, or a simulator and the
  engine, both declare are flagged.
- **Quit fuuz-sim**, which also stops every simulator it started.

A simulator is a folder as its release unpacks: `install/sim.json` (schema v2, factory-sim-sdk
`sdk/sim.schema.json`), `package.json` and `node_modules`. fuuz-sim looks in `<data>/sims/<folder>`
and in each `--sims-dir <folder>` (or `FUUZ_SIM_SIMS_DIRS`, separated like PATH); links and
junctions count. Start does what `sims/tools/sims-e2e.mjs` does: `node <start script>` in the folder
with sim.json's `env`, `UI_PORT`, `STATE_FILE=<data>/sim-data/<id>/config.json` and the `FUUZ_*`
variables from its `fuuz` block; output goes to `<data>/sim-data/<id>/sim.log`. The Node is the
executable itself (`fuuz-sim <file.mjs>` runs a script, and so do the processes a simulator forks),
so the computer needs no Node. API: `GET /api/hub/info`, `GET /api/hub/sims`,
`POST /api/hub/sims/<id>/start|stop`, `POST /api/hub/settings`, `POST /api/hub/quit` (same origin only).

**Shortcuts.** The first start makes them (not with `--no-shortcuts` or `FUUZ_SIM_NO_SHORTCUTS=1`);
`fuuz-sim install-shortcuts` makes or refreshes them and `fuuz-sim uninstall-shortcuts` removes
them. They are all in the user's own folders: no sudo or admin. Installing again changes only what
differs. `<data>/shortcuts.json` records them: a later start remakes them only when the executable
moved, and never after an uninstall.

| OS | What | Clicking it |
|---|---|---|
| macOS | `~/Applications/Fuuz Sim.app` (Finder > Applications, Launchpad, Spotlight); `--desktop` adds a Desktop alias | A stay-open AppleScript app (compiled with `osacompile`, ad hoc signed, our icon). It starts fuuz-sim and stays in the Dock while it runs; every click opens the dashboard; Quit stops fuuz-sim. If fuuz-sim was already running (from a terminal), it opens the dashboard and quits. |
| Windows | Start Menu `Fuuz Sim.lnk` and Desktop `Fuuz Sim.lnk` (`--no-desktop` skips it; OneDrive Desktops are found) | Runs `fuuz-sim open`, minimised: it opens the dashboard, or first starts fuuz-sim in a console window of its own (its log; closing it stops fuuz-sim). |
| Linux | `~/.local/share/applications/fuuz-sim.desktop`; `--desktop` adds `~/Desktop/fuuz-sim.desktop` | Runs `fuuz-sim open`; fuuz-sim runs detached and logs to `<data>/fuuz-sim.log`. |

The icon is drawn in code (`src/icon.mjs`, a factory on a navy-to-teal square) and written as ICNS,
ICO and PNG; icons other than the macOS app's live in `<data>/icons/`.

Why macOS needs the applet: macOS ends whatever an app leaves running when the app exits (a launchd
job it registers too), and a second click on an app that is still running only brings it forward.
A shell-script app can do neither, so the app has to stay and handle "reopen".

### Checked (2026-12-20)
- `npm test` (`test/shortcuts.test.mjs`, `test/hub.test.mjs`): the shortcut files for each OS with
  the paths passed in, install twice / first start / uninstall in a scratch folder, an app or a
  Desktop entry that is not ours left alone, the icons' formats, finding simulators (folders,
  junctions, broken ones), start command and environment, port clashes, and start / list / stop of a
  real Node process. Windows: 15 pass (the 2 macOS-only ones skipped). macOS: all 17 pass, including a
  real `osacompile` build.
- `test/smoke.mjs` on Windows: the dashboard at `/`, the console at `/console`, the hub API.
- Windows (home pc): the Start Menu shortcut, started in the logged-in session, started fuuz-sim in
  its own window and the dashboard answered in 3 to 5 s; it listed the 25 suite simulators
  installed there; a second click opened the dashboard without a second fuuz-sim. A copy of the
  food plant on spare ports started from the dashboard on fuuz-sim's own Node (UI and OPC UA up in
  2.5 s), its state file kept across a restart, and Stop and Quit left no process behind.
- macOS (Mac Studio): `Fuuz Sim.app` shows in Spotlight; a click started fuuz-sim and the dashboard
  in about 1 s; a second click opened the dashboard again with one fuuz-sim; Quit from the app and
  Quit fuuz-sim on the dashboard each stopped both.

### Not done yet
- **Installing simulators.** The dashboard lists and runs what is unpacked into `<data>/sims`;
  downloading a release, `npm ci` and putting it there is still by hand (or `--sims-dir` to a
  folder that has them). Next: an Install button per simulator from the suite's release list.
- **The shared services** a simulator `needs` (the MQTT broker), and the EtherNet/IP simulators'
  loopback addresses (198.18.0.31/.32/.92): not set up by the app yet.
- **Ports.** The engine's ports come only from flags, which the shortcuts do not pass; the 4850 clash
  with the coil-line simulator stays until one of them moves.
- **The console has no link back** to the dashboard (it is the `ui/` app the Docker stack also
  serves); the browser's Back button or http://localhost:4880 does it.

## How it is built
- `src/launcher.cjs` is the code inside the executable, a Node single executable application.
  1. On the first start of a version, it unpacks the one asset it carries, `runtime.pack`, to
     `<data>/runtime/<id>/`.
  2. It then loads `app.cjs` from there.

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

macOS executables have to be built on a Mac because of codesign. `node build.mjs pack` runs anywhere.
Copy the `dist/` pack to the Mac and run `node build.mjs exe --target darwin-arm64` there with Node 22.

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
- **Linux.** It should work the same way (`--target linux-x64`), but it has not been run.

## The gateway
The Fuuz Gateway also ships as a Windows application or service (Fuuz help, "Gateway Deployment &
Architecture"). On Windows, this executable plus the native gateway needs no Docker at all. On macOS
and Linux, the gateway is the Docker container (`sims-gateway`) as today. The other choice there is
pointing a gateway that already runs elsewhere at this machine's OPC UA endpoint.
