# fuuz-sim as one executable (spike)

One file per OS that runs the engine, OPC UA, the control API and the console, with the plant
catalogue inside. No Node, Docker or npm on the customer's computer.

```
fuuz-sim                       # opens the console; pick a plant there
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
| console | http://localhost:4880 (`--port`) |
| control API | http://localhost:4851 (`--api-port`), same as the Docker stack |
| OPC UA | opc.tcp://<host>:4850/UA/PlantSim (`--opcua-port`), same as the Docker stack |
| data | `%LOCALAPPDATA%\FuuzSim`, `~/Library/Application Support/FuuzSim`, `~/.local/share/fuuz-sim` (`FUUZ_SIM_HOME`) |
| your plants | `<data>/plants/profiles/<id>/profile.json`, `<data>/plants/profiles/_archetypes/<id>.json`; the schemas are kept in `<data>/plants/contracts/` for editors |

## How it is built
- `src/launcher.cjs` is the code inside the executable, a Node single executable application.
  1. On the first start of a version, it unpacks the one asset it carries, `runtime.pack`, to
     `<data>/runtime/<id>/`.
  2. It then loads `app.cjs` from there.

  Loading from disk keeps every path the bundled code computes true. node-opcua finds its nodeset
  XML beside its own source, and the backfill worker and the DDL are found beside `sim/src`.
- `src/app.mjs` dispatches: no command or `serve` runs the sim; `mcp` serves `cli/src/mcp.mjs`;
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
