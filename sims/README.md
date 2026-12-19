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
| `apps/<sim>/fuuz`, `fuuz-edge` | Fuuz packages that go with one simulator (SAP ECC, S/4HANA, historian, …), with their tests in `apps/<sim>/test` |
| `conformance/` | the simulators checked against the protocol specs, official schemas and test kits |
| `sources.json` | each simulator's repo and the release this repo builds and tests against |
| `tools/` | fetch-sims.mjs (below), the Fuuz wiring scripts |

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
