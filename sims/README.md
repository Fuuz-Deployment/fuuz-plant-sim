# Factory Simulation Suite: the shared gateway and broker, and the Fuuz packages

The simulators themselves live in their own repos, one per simulator (`Fuuz-Deployment/factory-sim-*`), and each is
offered on the Fuuz Marketplace once Fuuz approves its release. They run on the user's computer in the **fuuz-sim** app
(Windows, macOS, Linux: a setup wizard, a dashboard and an MCP server); its installer is not released yet. The Fuuz
device gateway (`sims-gateway`) and the plant-floor MQTT broker stay in Docker next to them, and the gateway reaches each
simulator at `host.docker.internal:<host port>`, except the EtherNet/IP PLCs, which have fixed addresses of their own on
the computer (198.18.0.31, .32 and .92, port 44818: [install/README.md](install/README.md)). This folder holds what ships around them:

| Folder | What |
|---|---|
| `install/` | the suite's release (the gateway and broker compose files, the listings) and its bundles ([install/README.md](install/README.md)) |
| `gateway/` | the shared Fuuz device gateway and its console (Docker) |
| `broker/` | the shared plant-floor MQTT broker (Docker) |
| `fuuz/` | the Fuuz packages: native dashboards, gateway drivers, the Plant Sim Labels app ([fuuz/README.md](fuuz/README.md)) |
| `apps/<sim>/fuuz` | Fuuz packages that go with one simulator (SAP ECC, S/4HANA, …), with their tests in `apps/<sim>/test` |
| `fuuz/historian` (`edge/`) | the historian's Fuuz packages (InfluxDB flows; edge data reduction), with their tests in `fuuz/historian/test`; they run against `apps/historian` |
| `conformance/` | the simulators checked against the protocol specs, official schemas and test kits |
| `sources.json` | each simulator's repo and the release this repo builds and tests against |
| `tools/` | fetch-sims.mjs and sims-e2e.mjs (below), the Fuuz wiring scripts |

**What each simulator is and why to use it:** [install/marketplace/README.md](install/marketplace/README.md).
Plan and history: [PLAN.md](PLAN.md).

## The simulators' source

The Fuuz packages' tests and the conformance suite run against the simulators as released.
`tools/fetch-sims.mjs` downloads the release `sources.json` pins for each one into `.sims/<id>` (not in git) and runs
`npm ci` there:

```
cd sims
npm ci
node tools/fetch-sims.mjs all       # every simulator; with no argument, only the ones the tests import
npm run test:all                    # gateway console, Fuuz dashboards and drivers, Fuuz packages, labels, builders
node tools/fetch-sims.mjs --check   # sources.json against the Fuuz Marketplace's approved versions
```

When a simulator has a new approved release, move its `tag` in `sources.json`, fetch again and run the tests.
To change a simulator, work in its own repo; a new simulator starts from the factory-sim template and the SDK
(`@fuuz-sims/sdk`), not here.

To run one simulator from its fetched source, follow its own README (`.sims/<id>/README.md`): `npm ci`, then start it
with the environment its `install/sim.json` lists (`env`), the way the fuuz-sim app does.

## End to end: every simulator, as the app runs it, read as the gateway reads it

`tools/sims-e2e.mjs` installs, tests and uninstalls each simulator in turn, several times, then all of them at once:

- **install**: the simulator's branch (`tools/sims-e2e.json`) copied into a work folder (`git archive`, or the GitHub
  tarball) and `npm ci`-ed, then started as the fuuz-sim app starts it: `node <start script>` with `install/sim.json`'s
  `env`, `UI_PORT` and `STATE_FILE` in a fresh data folder. Its health answers 200 and every port in `ports` listens.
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
```

Sources come from `--root` (default: the folder that holds this repo's main folder) as `<root>/<repo>`, at
`origin/<ref>` after a `git fetch` (`--no-fetch` skips it); `--from github` downloads the branch's tarball instead and
needs no local repos. With a Docker engine inside WSL on Windows, `host.docker.internal` is the WSL switch's address
(found on its own; `--host-ip` sets it). The coil line and the plant-sim engine both use port 4850: stop the engine first.
