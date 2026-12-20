# Factory Simulation Suite: the simulators, the shared gateway and broker, and the Fuuz packages

Every simulator's source is here, in `apps/<id>` (TypeScript, one npm workspace each), and the suite's one release
ships them all: each simulator built as compiled JavaScript with its own production `node_modules`
(`sim-<id>-<version>.tar.gz`, listed in `sims.json`, [install/README.md](install/README.md)), next to the fuuz-sim app
(Fuuz Kojo). The `Fuuz-Deployment/factory-sim-*` repos they used to be released from are retired.
They run on the user's computer in the **fuuz-sim** app (Windows, macOS, Linux: a dashboard to install and run them,
and an MCP server). The Fuuz
device gateway (`sims-gateway`) and the plant-floor MQTT broker stay in Docker next to them, and the gateway reaches each
simulator at `host.docker.internal:<host port>`, except the EtherNet/IP PLCs, which have fixed addresses of their own on
the computer (198.18.0.31, .32 and .92, port 44818: [install/README.md](install/README.md)). This folder holds what ships around them:

| Folder | What |
|---|---|
| `install/` | the suite's release (every simulator's archive and `sims.json`, the gateway and broker compose files, the listings) and its bundles ([install/README.md](install/README.md)) |
| `gateway/` | the shared Fuuz device gateway and its console (Docker) |
| `broker/` | the shared plant-floor MQTT broker (Docker) |
| `fuuz/` | the Fuuz packages: native dashboards, gateway drivers, the Plant Sim Labels app ([fuuz/README.md](fuuz/README.md)) |
| `apps/<sim>/fuuz` | Fuuz packages that go with one simulator (SAP ECC, S/4HANA, …), with their tests in `apps/<sim>/test` |
| `fuuz/historian` (`edge/`) | the historian's Fuuz packages (InfluxDB flows; edge data reduction), with their tests in `fuuz/historian/test`; they run against `apps/historian` |
| `conformance/` | the simulators checked against the protocol specs, official schemas and test kits |
| `apps/<id>` | the simulators (TypeScript; `npm ci` in `sims/` installs them all as workspaces) |
| `sources.json` | every simulator the release ships (id), with the names the README and installers use (title, short) |
| `tools/` | sims-e2e.mjs (below), the Fuuz wiring scripts |

**What each simulator is and why to use it:** [install/marketplace/README.md](install/marketplace/README.md).
Plan and history: [PLAN.md](PLAN.md).

## The simulators' source

The simulators are in `apps/<id>`, and the Fuuz packages' tests, their builders and the conformance suite import them
from there: nothing is fetched.

```
cd sims
npm ci                              # every workspace, simulators included
npm run test:all                    # gateway console, Fuuz dashboards and drivers, Fuuz packages, labels, builders
npm run test:release                # every simulator built as the release ships it; four started from their archives
npm run build:sims                  # the same build into install/dist (sim-<id>-<version>.tar.gz, sims.json)
```

A checkout runs the TypeScript straight (`node src/main.ts`, Node 22.18 or later strips the types); only the release is
compiled (`tsconfig.build.json`), and its `package.json` files point `start` and `main` at `dist/`.

To run one simulator, follow its README (`apps/<id>/README.md`): from `sims/` after `npm ci`, start it with the
environment its `install/sim.json` lists (`env`), the way the fuuz-sim app does. A new simulator starts from
`apps/_template` and the SDK (`core`, `@fuuz-sims/sdk`).

## End to end: every simulator, as the app runs it, read as the gateway reads it

`tools/sims-e2e.mjs` installs, tests and uninstalls each simulator in turn, several times, then all of them at once:

- **install**: the simulator from `apps/<id>` of this checkout (a `{ repo, ref }` entry in `tools/sims-e2e.json`: that
  branch copied into a work folder with `git archive` or the GitHub tarball, and `npm ci`-ed), then started as
  the fuuz-sim app starts it: `node <start script>` with `install/sim.json`'s `env`, `UI_PORT` and `STATE_FILE` in a fresh data folder. Its health answers 200 and every port in `ports` listens.
- **test**: every device in its Fuuz package (the repo root's `<package>@<version>.fuuz`, else `install/packages`),
  reached from a container set up like the shared gateway (`plant-floor`, the gateway's DNS and `extra_hosts`), the way
  the gateway's driver reaches it: OPC UA (the device's security, endpoint checked, every subscribed node read twice),
  Modbus TCP (every subscribed block), EtherNet/IP (every subscribed tag with pycomm3 and pylogix), MQTT (a message
  from this run on every subscription at the shared broker), HTTP Client (the calls the package's flows make), Open
  Protocol (MID 0001 and 0060). Simulators without a package get what their README says Fuuz calls (`extra`). Every
  read must be Good or non-error; a device that cannot be reached fails.
- **uninstall**: the process stopped (its children, e.g. the historian's InfluxDB, must stop with it), its ports free,
  the data folder deleted, no test container left.

It needs Node 22, Docker, the shared gateway's `plant-floor` network and broker running (`install/README.md`) and the
EtherNet/IP addresses on the computer. The client image (`sims-e2e-client:1`: node-opcua, mqtt, pycomm3, pylogix,
python-snap7) is built on first use.

```
cd sims
node tools/sims-e2e.mjs --plan                              # what it would read for each simulator
node tools/sims-e2e.mjs --cycles 3 --all-at-once            # the full run; a table at the end, JSON in --out
node tools/sims-e2e.mjs --cycles 1 --only historian,sap-ecc # some (repo names, factory-sim- optional)
node install/build-sims.mjs --folders <dir>                 # the release's folders, then:
node tools/sims-e2e.mjs --cycles 1 --built <dir>            # the same reads against the release build (plain node, JS)
```

A `{ repo, ref }` entry (none in `tools/sims-e2e.json` now; it is how a baseline of the old repos is run) comes from
`--root` (default: the folder that holds this repo's main folder) as `<root>/<repo>`, at
`origin/<ref>` after a `git fetch` (`--no-fetch` skips it); `--from github` downloads the branch's tarball instead and
needs no local repos. With a Docker engine inside WSL on Windows, `host.docker.internal` is the WSL switch's address
(found on its own; `--host-ip` sets it). The coil line and the plant-sim engine both use port 4850: stop the engine first.
