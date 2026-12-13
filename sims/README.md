# Factory Simulation Suite: installers, launch panel and Fuuz packages

The simulators themselves live in their own repos, one per simulator (`Fuuz-Deployment/factory-sim-*`), and each is
offered on the Fuuz Marketplace once Fuuz approves its release. This folder holds what ships around them:

| Folder | What |
|---|---|
| `install/` | the installers (install.ps1, install.sh), the suite's bundles and its release ([install/README.md](install/README.md)) |
| `portal/` | the launch panel: installs, removes and updates the marketplace's approved simulators |
| `gateway/` | the shared Fuuz device gateway and its console |
| `broker/` | the shared plant-floor MQTT broker |
| `fuuz/` | the Fuuz packages: native dashboards, gateway drivers, the Plant Sim Labels app ([fuuz/README.md](fuuz/README.md)) |
| `apps/<sim>/fuuz`, `fuuz-edge` | Fuuz packages that go with one simulator (SAP ECC, S/4HANA, historian, …), with their tests in `apps/<sim>/test` |
| `conformance/` | the simulators checked against the protocol specs, official schemas and test kits |
| `sources.json` | each simulator's repo and the release this repo builds and tests against |
| `tools/` | fetch-sims.mjs (below), the Fuuz wiring scripts |

**What each simulator is and why to use it:** [install/marketplace/README.md](install/marketplace/README.md).
Plan and history: [PLAN.md](PLAN.md).

## The simulators' source

The Fuuz packages, the panel's tests and the conformance suite run against the simulators as released.
`tools/fetch-sims.mjs` downloads the release `sources.json` pins for each one into `.sims/<id>` (not in git) and runs
`npm ci` there:

```
cd sims
npm ci
node tools/fetch-sims.mjs all       # every simulator; with no argument, only the ones the tests import
npm run test:all                    # gateway console, Fuuz dashboards and drivers, Fuuz packages, labels, panel, builders
node tools/fetch-sims.mjs --check   # sources.json against the Fuuz Marketplace's approved versions
```

When a simulator has a new approved release, move its `tag` in `sources.json`, fetch again and run the tests.
To change a simulator, work in its own repo; a new simulator starts from the factory-sim template and the SDK
(`@fuuz-sims/sdk`), not here.

## Run the whole stack in Docker (development)

```
cd sims
node tools/fetch-sims.mjs all
cp .env.example .env
docker compose up -d --build
```

`docker-compose.yml` includes each fetched simulator's own compose file. Customers don't use it: they install from the
marketplace with the installers or the launch panel.

**Windows.** The compose files use no bind mounts, so they start from PowerShell against Docker Desktop or against
Docker Engine installed inside WSL (`DOCKER_HOST=tcp://localhost:2375`). `.gitattributes` keeps every text file LF even
with `core.autocrlf=true`. With Docker Engine in WSL, published ports answer on the PC's `localhost` only, and
`docker compose exec` prints nothing from Git Bash over the TCP engine (use PowerShell or WSL).

Every published port is bound to `${SIMS_BIND:-127.0.0.1}`: this PC only. `SIMS_BIND=0.0.0.0` in `.env` opens them to
the network. Each device sits on the `plant-floor` network (`172.30.0.0/24`) at a static IP and its real port
(PLAN.md § 5), where the shared gateway reaches it.
